import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { fetchSecFilings } from "@/lib/research/sec-edgar";
import { WATCH_UNDERLYINGS } from "@/lib/options/types";
import { getMarketCalendar } from "@/lib/market/calendar-server";
import { dueSymbols, earningsPhase, etClock, inRefreshWindow, refreshHealth, secCategory, type EarningsPhaseResult, type SecEventRow } from "./earnings-phase";

// SEC filings feed for the record-only earnings tag (2026-11-28, user: "build the
// record-only earnings tag"). On weekdays 06:20-17:35 ET each single name's recent EDGAR
// submissions are upserted into sec_events about every 50 minutes (a symbol is due when
// its last attempt is older than that, so a skipped or cut-off tick retries a minute
// later). Earnings 8-Ks land ~16:05-16:30 (after close) or ~06:00-09:05 (pre-open), so
// the morning runs catch every release before the next open. The SEC identity comes only
// from SEC_USER_AGENT (owner-set); without it every refresh fails and the tag reports
// status "stale" — visible on each entry, never a silent "other".

const NO_FILINGS = new Set(["QQQ", "SLV", "GLD", "SPY", "SPX"]);
export const SEC_SYMBOLS: string[] = WATCH_UNDERLYINGS.filter(symbol => !NO_FILINGS.has(symbol));
const STALE_AFTER_MIN = 3 * 60;

const RUN_BUDGET_MS = 25_000;
const SYMBOL_BUDGET_MS = 8_000;

// health: null = outside the refresh window (did not run), [] = healthy, [..] = failing.
export async function refreshSecEvents(now = new Date(), options?: { force?: boolean }): Promise<{ ran: boolean; ok: string[]; failed: Record<string, string>; health: string[] | null }> {
  if (!options?.force && !inRefreshWindow(now)) return { ran: false, ok: [], failed: {}, health: null };
  const admin = createAdminClient();
  const { data: stateRows, error: stateReadError } = await admin.from("sec_event_refresh").select("symbol,refreshed_at,ok,error");
  if (stateReadError) { const message = `sec_event_refresh read: ${stateReadError.message}`; return { ran: true, ok: [], failed: { "*": message }, health: [message] }; }
  const state = new Map((stateRows ?? []).map(row => [String(row.symbol), { symbol: String(row.symbol), at: Date.parse(String(row.refreshed_at)), ok: row.ok === true, error: row.error == null ? null : String(row.error) }]));
  const lastAttempt = new Map([...state.values()].map(row => [row.symbol, row.at]));
  // Never-attempted first, then the stalest: one bad symbol cannot hold the front of the queue.
  const due = (options?.force ? [...SEC_SYMBOLS] : dueSymbols(SEC_SYMBOLS, lastAttempt, now.getTime()))
    .sort((a, b) => (Number.isFinite(lastAttempt.get(a)) ? lastAttempt.get(a)! : 0) - (Number.isFinite(lastAttempt.get(b)) ? lastAttempt.get(b)! : 0));
  const since = new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  const runDeadline = Date.now() + RUN_BUDGET_MS;
  const ok: string[] = []; const failed: Record<string, string> = {};
  for (const symbol of due) {
    // Out of run time BEFORE starting a symbol: leave it un-stamped for the next tick.
    if (Date.now() > runDeadline - 1_000) break;
    try {
      // Each symbol gets its own budget, so a slow one fails alone, is stamped, and the
      // loop moves on (Codex 11/28: an un-stamped timeout starved every later symbol).
      const { filings, missing } = await fetchSecFilings({ symbols: [symbol], since }, Math.min(runDeadline, Date.now() + SYMBOL_BUDGET_MS));
      if (missing.length) throw new Error(`no SEC CIK for ${symbol}`);
      const rows = filings.flatMap(filing => {
        const category = secCategory(filing.form, filing.items);
        const accepted = Date.parse(filing.accepted);
        return category && Number.isFinite(accepted) ? [{ accession: filing.acc, symbol, category, form: filing.form, items: filing.items ?? "", accepted_at: new Date(accepted).toISOString(), filed: filing.filed }] : [];
      });
      if (rows.length) {
        const { error } = await admin.from("sec_events").upsert(rows, { onConflict: "accession", ignoreDuplicates: true });
        if (error) throw new Error(`sec_events upsert: ${error.message}`);
      }
      const { error: stateError } = await admin.from("sec_event_refresh").upsert({ symbol, refreshed_at: new Date().toISOString(), ok: true, error: null, rows: rows.length, last_ok_at: new Date().toISOString() });
      if (stateError) throw new Error(`sec_event_refresh upsert: ${stateError.message}`);
      ok.push(symbol); state.set(symbol, { symbol, at: Date.now(), ok: true, error: null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed[symbol] = message; state.set(symbol, { symbol, at: Date.now(), ok: false, error: message });
      await admin.from("sec_event_refresh").upsert({ symbol, refreshed_at: new Date().toISOString(), ok: false, error: message.slice(0, 300), rows: 0 }).then(() => undefined, () => undefined);
      if (message.includes("SEC_USER_AGENT")) break; // the same for every symbol; do not hammer
    }
  }
  return { ran: due.length > 0, ok, failed, health: refreshHealth([...state.values()].filter(row => SEC_SYMBOLS.includes(row.symbol))) };
}

export type EarningsTag =
  | ({ status: "ok"; dataAgeMin: number; nextReport: { date: string; timing: string; sessionsAway: number } | null; nextReportError?: string } & EarningsPhaseResult)
  | { status: "no-filer" }
  | { status: "stale"; dataAgeMin: number | null; error: string | null }
  | { status: "error"; error: string };

// Record-only. Never throws: any problem becomes a status the review can count.
// Point-in-time like the study: only filings accepted before the START of the signal bar
// count (Codex 11/28). Callers pass that bar's timestamp; without one (or if it is in the
// future) the bar before the current wall-clock minute stands in.
export async function earningsTag(symbol: string, signalBarStart?: number, now = new Date()): Promise<EarningsTag> {
  if (!SEC_SYMBOLS.includes(symbol)) return { status: "no-filer" };
  const fallback = Math.floor(now.getTime() / 60_000) * 60_000 - 60_000;
  const cutoff = new Date(Number.isFinite(signalBarStart) && (signalBarStart as number) > 0 ? Math.min(signalBarStart as number, fallback) : fallback);
  try {
    const admin = createAdminClient();
    const [{ data: refresh, error: refreshError }, { data: rows, error }, calendar, { data: next, error: nextError }] = await Promise.all([
      admin.from("sec_event_refresh").select("last_ok_at,error").eq("symbol", symbol).maybeSingle(),
      admin.from("sec_events").select("category,form,items,accepted_at,accession").eq("symbol", symbol).gte("accepted_at", new Date(now.getTime() - 40 * 86_400_000).toISOString()).lt("accepted_at", cutoff.toISOString()),
      getMarketCalendar(now),
      admin.from("earnings_calendar").select("report_date,timing").eq("symbol", symbol).gte("report_date", etClock(now).dateKey).order("report_date").limit(1).maybeSingle(),
    ]);
    if (error) return { status: "error", error: `sec_events read: ${error.message}` };
    if (refreshError) return { status: "error", error: `sec_event_refresh read: ${refreshError.message}` };
    const lastOk = refresh?.last_ok_at ? Date.parse(String(refresh.last_ok_at)) : NaN;
    const dataAgeMin = Number.isFinite(lastOk) ? Math.round((now.getTime() - lastOk) / 60_000) : null;
    if (dataAgeMin == null || dataAgeMin > STALE_AFTER_MIN) return { status: "stale", dataAgeMin, error: refresh?.error ? String(refresh.error) : null };
    const events: SecEventRow[] = (rows ?? []).map(row => ({ category: String(row.category), form: String(row.form), items: String(row.items ?? ""), acceptedAt: String(row.accepted_at), accession: String(row.accession) }));
    const phase = earningsPhase(events, cutoff, calendar);
    const today = etClock(now).dateKey;
    const nextReport = next?.report_date ? { date: String(next.report_date), timing: String(next.timing ?? ""), sessionsAway: calendar.tradingDaysBetween(today, String(next.report_date)) } : null;
    return { status: "ok", dataAgeMin, nextReport, ...(nextError ? { nextReportError: nextError.message } : {}), ...phase };
  } catch (error) {
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}
