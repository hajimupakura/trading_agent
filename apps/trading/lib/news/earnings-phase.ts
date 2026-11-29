// Earnings phase of a single-name entry, from SEC filings only (2026-11-28). PURE and
// point-in-time: only filings accepted strictly before `now` count. Record-only context
// for risk_snapshot.entryContext.earnings — it never gates an entry. The history test
// (scratchpad edgar/, Codex-reviewed) found no edge in skipping earnings days, trading
// with the post-earnings drift or with the reaction-day gap; this tag lets the live
// record re-test those ideas forward with real fills.
//
// Same rules as the study: an earnings 8-K (item 2.02) accepted before a session's
// close belongs to THAT session (pre-open = reaction at the open, intraday = reaction
// from the filing on); one accepted after the close, or on a non-session day, belongs
// to the next session. Phase: react (that session), drift_1..drift_5 (sessions after),
// else other.
import { addDays, type MarketCalendar } from "@/lib/market/calendar";

export type SecEventRow = { category: string; form: string; items: string; acceptedAt: string; accession: string };
export type EarningsPhase = "react" | "drift_1" | "drift_2" | "drift_3" | "drift_4" | "drift_5" | "other";
export type EarningsPhaseResult = {
  phase: EarningsPhase;
  sessionsSinceRelease: number | null;
  lastRelease: { acceptedAt: string; accession: string; reactionSession: string } | null;
  news8k: { count: number; items: string[] };   // non-earnings 8-Ks since the prior session's close
  form144Prior5: number;                          // planned insider sales filed in the 5 sessions before today
};

const ET_PARTS = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function etClock(date: Date): { dateKey: string; minutes: number } {
  const parts = Object.fromEntries(ET_PARTS.formatToParts(date).map(part => [part.type, part.value]));
  return { dateKey: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function prevSession(calendar: MarketCalendar, dateKey: string): string | null {
  for (let cursor = addDays(dateKey, -1), step = 0; step < 21; cursor = addDays(cursor, -1), step++) if (calendar.isTradingDay(cursor)) return cursor;
  return null;
}

export function reactionSession(calendar: MarketCalendar, acceptedAt: Date): string | null {
  const { dateKey, minutes } = etClock(acceptedAt);
  const session = calendar.session(dateKey);
  if (session && minutes < session.closeMin) return dateKey;
  return calendar.nextSession(dateKey);
}

export function earningsPhase(events: SecEventRow[], now: Date, calendar: MarketCalendar): EarningsPhaseResult {
  const known = events.filter(event => Date.parse(event.acceptedAt) < now.getTime());
  const today = etClock(now).dateKey;
  const out: EarningsPhaseResult = { phase: "other", sessionsSinceRelease: null, lastRelease: null, news8k: { count: 0, items: [] }, form144Prior5: 0 };
  // Study precedence (Codex 11/28): any release reacting today wins; otherwise the OLDEST
  // release still inside its 1-5 session drift window labels the day; otherwise the
  // newest release is reported with phase "other".
  const releases = known.filter(event => event.category === "E")
    .map(event => ({ event, react: reactionSession(calendar, new Date(event.acceptedAt)) }))
    .filter((row): row is { event: SecEventRow; react: string } => row.react != null && row.react <= today)
    .sort((a, b) => a.react.localeCompare(b.react) || Date.parse(a.event.acceptedAt) - Date.parse(b.event.acceptedAt));
  const label = (row: { event: SecEventRow; react: string }, phase: EarningsPhase) => {
    out.phase = phase; out.sessionsSinceRelease = calendar.tradingDaysBetween(row.react, today);
    out.lastRelease = { acceptedAt: row.event.acceptedAt, accession: row.event.accession, reactionSession: row.react };
  };
  const reacting = releases.find(row => row.react === today);
  const drifting = releases.find(row => { const since = calendar.tradingDaysBetween(row.react, today); return since >= 1 && since <= 5; });
  if (reacting) label(reacting, "react");
  else if (drifting) label(drifting, `drift_${calendar.tradingDaysBetween(drifting.react, today)}` as EarningsPhase);
  else if (releases.length) label(releases[releases.length - 1], "other");
  const prev = prevSession(calendar, today);
  if (prev) {
    const prevClose = calendar.session(prev)?.closeMin ?? 960;
    const news = known.filter(event => {
      if (event.category !== "K") return false;
      const { dateKey, minutes } = etClock(new Date(event.acceptedAt));
      return dateKey > prev || (dateKey === prev && minutes >= prevClose);
    });
    out.news8k = { count: news.length, items: [...new Set(news.flatMap(event => event.items.split(",").map(item => item.trim()).filter(Boolean)))].sort() };
  }
  const window = new Set<string>();
  for (let cursor: string | null = today, step = 0; step < 5; step++) { cursor = cursor ? prevSession(calendar, cursor) : null; if (cursor) window.add(cursor); }
  out.form144Prior5 = known.filter(event => event.category === "S" && window.has(etClock(new Date(event.acceptedAt)).dateKey)).length;
  return out;
}

// Same buckets as the SQL export behind the history test.
export function secCategory(form: string, items: string): string | null {
  if (form === "8-K" || form === "8-K/A") return items.includes("2.02") ? "E" : "K";
  if (["10-Q", "10-K", "10-Q/A", "10-K/A", "6-K", "20-F", "40-F"].includes(form)) return "Q";
  if (form === "4" || form === "4/A") return "I";
  if (form === "144" || form === "144/A") return "S";
  if (form.startsWith("424B") || form.startsWith("S-3") || form.startsWith("S-1") || form === "FWP") return "O";
  if (/13D|13G/i.test(form)) return "H";
  return null;
}

// --- refresh schedule for the filings feed (pure; used by sec-events.ts)
const REFRESH_EVERY_MIN = 50;
// Weekdays 06:20-17:35 ET. Inside the window a symbol is DUE when its last attempt is
// older than 50 minutes (2026-11-28 audit: the first version ran only at exactly :23, so
// one busy tick lost the whole hour with no retry). A skipped or cut-off tick now simply
// picks up the remaining symbols a minute later.
export function inRefreshWindow(now: Date): boolean {
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" }).format(now);
  if (weekday === "Sat" || weekday === "Sun") return false;
  const { minutes } = etClock(now);
  return minutes >= 6 * 60 + 20 && minutes <= 17 * 60 + 35;
}

export function dueSymbols(symbols: string[], lastAttempt: Map<string, number>, nowMs: number): string[] {
  return symbols.filter(symbol => { const at = lastAttempt.get(symbol); return at == null || !Number.isFinite(at) || nowMs - at > REFRESH_EVERY_MIN * 60_000; });
}


// Health for the heartbeat, read from the PERSISTED state rather than from one tick's
// return value (Codex 11/28: a refresh cut off by the tick cap finished in the background
// and its failure never reached the heartbeat). Failing = at least one symbol has been
// attempted and none of the attempted symbols' latest attempts succeeded.
export function refreshHealth(rows: Array<{ symbol: string; ok: boolean; error: string | null }>): string[] {
  if (!rows.length || rows.some(row => row.ok)) return [];
  return [`all ${rows.length} attempted symbols failed: ${rows.find(row => row.error)?.error ?? "unknown"}`];
}
