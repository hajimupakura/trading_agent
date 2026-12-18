import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Bar, Contract } from "./types";

// SPX index bars self-assembled from the option chain the every-minute cron already fetches
// (no native SPX index feed on Alpaca). Spot preference:
// snapshot underlying price, else ATM put-call parity (SPX ~= strike + call mid - put mid,
// accurate for a cash-settled European index near expiry).

const etMinutes = (date: Date) => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  return Number(parts.find(part => part.type === "hour")?.value) * 60 + Number(parts.find(part => part.type === "minute")?.value);
};
const etDate = (date: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(date);
const median = (values: number[]) => { const sorted = values.slice().sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]!; };

export function deriveSpxSpot(contracts: Contract[]): { price: number; source: "underlying_asset" | "put_call_parity" } | null {
  // FRESH QUOTES ONLY (2026-11-20): an expired-but-still-listed series keeps serving
  // its final quotes — the AM-settled SPX monthly stopped trading Thursday evening,
  // and parity over its frozen book produced the identical 7175.22 every minute of
  // Friday: a flat bar series that looked healthy on every panel. No sample at all
  // (the staleness alarm fires) beats a fabricated one.
  const live = contracts.filter(contract => contract.quoteUpdatedAt != null && Date.now() - contract.quoteUpdatedAt < 10 * 60_000);
  if (!live.length) return null;
  const direct = live.map(contract => contract.underlyingPrice).filter((price): price is number => price != null && Number.isFinite(price) && price > 0);
  if (direct.length) return { price: median(direct), source: "underlying_asset" };
  const nearest = Math.min(...live.map(contract => contract.dte));
  const byStrike = new Map<number, { call?: number; put?: number }>();
  for (const contract of live) {
    if (contract.dte !== nearest || contract.bid <= 0 || contract.ask <= 0) continue;
    const entry = byStrike.get(contract.strike) ?? {};
    entry[contract.side] = (contract.bid + contract.ask) / 2;
    byStrike.set(contract.strike, entry);
  }
  const estimates = [...byStrike.entries()]
    .filter(([, pair]) => pair.call != null && pair.put != null)
    .map(([strike, pair]) => ({ estimate: strike + pair.call! - pair.put!, atmDistance: Math.abs(pair.call! - pair.put!) }))
    .sort((a, b) => a.atmDistance - b.atmDistance)
    .slice(0, 7)
    .map(item => item.estimate)
    .filter(value => Number.isFinite(value) && value > 0);
  return estimates.length ? { price: median(estimates), source: "put_call_parity" } : null;
}

export async function recordSpxSample(contracts: Contract[], now = new Date()): Promise<void> {
  const minutes = etMinutes(now);
  if (minutes < 570 || minutes >= 960) return; // regular session only
  const spot = deriveSpxSpot(contracts);
  if (!spot) return;
  const barTime = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
  const { error } = await createAdminClient().from("index_bar_samples").upsert(
    { symbol: "SPX", bar_time: barTime, price: spot.price, source: spot.source },
    { onConflict: "symbol,bar_time" },
  );
  if (error) throw new Error(`SPX sample persistence failed: ${error.message}`);
}

export async function getSampledSpxBars(now = new Date()): Promise<Bar[]> {
  const day = etDate(now);
  const { data, error } = await createAdminClient()
    .from("index_bar_samples")
    .select("bar_time,price")
    .eq("symbol", "SPX")
    .gte("bar_time", new Date(now.getTime() - 24 * 60 * 60_000).toISOString())
    .order("bar_time", { ascending: true });
  if (error) throw new Error(`SPX sample read failed: ${error.message}`);
  const rows = (data ?? []).filter(row => etDate(new Date(row.bar_time)) === day);
  return rows.map((row, index) => {
    const close = Number(row.price);
    const open = index > 0 ? Number(rows[index - 1]!.price) : close;
    return { timestamp: Date.parse(row.bar_time), open, high: Math.max(open, close), low: Math.min(open, close), close, volume: 0, vwap: null };
  });
}

// ---- Prior-session levels + gap repair (2026-12-18) -------------------------------
// SPX has no index feed: every SPX bar is a sample the per-minute refresh writes. When
// the refresh can't run (the 12/16-17 database outage: no samples 11:22 ET 12/16 to
// 10:10 ET 12/17), the series has a hole, and nothing filled it. On 12/17:
//   - priorDay was built from 12/16's truncated morning (close = 11:22 price), so
//     the gap and "cleared yesterday's high" math compared against the wrong levels;
//   - today's opening range was the first 15 SAMPLES (10:10-10:24), not 9:30-9:45;
// and SPX rose 4% with zero signals. Repair: fill missing minutes from SPY's real
// 1-minute tape scaled by the SPX/SPY ratio measured where both exist, tagged
// source "spy_scaled". Real samples are never overwritten.

export interface SpxSample { t: number; price: number }
export interface SpyMinute { t: number; close: number }

export function etMinuteOf(ms: number) { return etMinutes(new Date(ms)); }

/** Missing RTH minutes (09:30 up to `untilMinute`, exclusive) filled from SPY x ratio. Pure. */
export function planSpxBackfill(input: { spx: SpxSample[]; spy: SpyMinute[]; untilMinute: number; fallbackRatio?: number | null }): { rows: Array<{ bar_time: string; price: number }>; ratio: number | null } {
  const minuteKey = (ms: number) => Math.floor(ms / 60_000);
  const spxByMinute = new Map(input.spx.map(sample => [minuteKey(sample.t), sample.price]));
  const ratios = input.spy
    .filter(bar => spxByMinute.has(minuteKey(bar.t)) && bar.close > 0)
    .map(bar => spxByMinute.get(minuteKey(bar.t))! / bar.close)
    .filter(value => Number.isFinite(value) && value > 5 && value < 15);
  const ratio = ratios.length >= 5 ? median(ratios) : (input.fallbackRatio ?? null);
  if (ratio == null) return { rows: [], ratio: null };
  const rows = input.spy
    .filter(bar => { const minute = etMinuteOf(bar.t); return minute >= 570 && minute < Math.min(960, input.untilMinute) && !spxByMinute.has(minuteKey(bar.t)) && bar.close > 0; })
    .map(bar => ({ bar_time: new Date(minuteKey(bar.t) * 60_000).toISOString(), price: Math.round(bar.close * ratio * 100) / 100 }));
  return { rows, ratio };
}

/** A prior session counts as complete when it covers the open through the close. */
export function sessionLevels(samples: SpxSample[]): { high: number; low: number; close: number; complete: boolean } | null {
  const valid = samples.filter(sample => Number.isFinite(sample.price) && sample.price > 0).sort((a, b) => a.t - b.t);
  if (valid.length < 30) return null;
  const first = etMinuteOf(valid[0]!.t); const last = etMinuteOf(valid[valid.length - 1]!.t);
  return { high: Math.max(...valid.map(s => s.price)), low: Math.min(...valid.map(s => s.price)), close: valid[valid.length - 1]!.price, complete: first <= 575 && last >= 955 && valid.length >= 300 };
}

/** Yesterday's SPX levels from the most recent sampled session before `today`. Reads newest-first (a 1000-row API cap can't truncate it). */
export async function spxPriorSessionLevels(today: string) {
  const { data, error } = await createAdminClient().from("index_bar_samples").select("bar_time,price").eq("symbol", "SPX")
    .lt("bar_time", `${today}T09:00:00Z`) // before today's 09:30 ET open in any season
    .order("bar_time", { ascending: false }).limit(800);
  if (error) throw new Error(`SPX prior-session read failed: ${error.message}`);
  const rows = (data ?? []).map(row => ({ t: Date.parse(String(row.bar_time)), price: Number(row.price), day: etDate(new Date(String(row.bar_time))) })).filter(row => row.day < today);
  const lastDay = rows[0]?.day;
  if (!lastDay) return null;
  const levels = sessionLevels(rows.filter(row => row.day === lastDay));
  return levels ? { ...levels, date: lastDay } : null;
}

async function spyMinutes(date: string): Promise<SpyMinute[]> {
  const { STOCK_FEED } = await import("@/lib/alpaca/data-plan");
  const key = process.env.ALPACA_API_KEY_ID; const secret = process.env.ALPACA_API_SECRET_KEY;
  if (!key || !secret) return [];
  const out: SpyMinute[] = []; let pageToken: string | undefined; let pages = 0;
  do {
    const url = new URL("https://data.alpaca.markets/v2/stocks/SPY/bars");
    url.searchParams.set("timeframe", "1Min"); url.searchParams.set("start", `${date}T13:00:00Z`); url.searchParams.set("end", `${date}T21:30:00Z`);
    url.searchParams.set("feed", STOCK_FEED); url.searchParams.set("adjustment", "raw"); url.searchParams.set("sort", "asc"); url.searchParams.set("limit", "1000");
    if (pageToken) url.searchParams.set("page_token", pageToken);
    const response = await fetch(url, { headers: { "APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret }, cache: "no-store", signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error(`SPY minute bars ${response.status} for ${date}`);
    const payload = await response.json() as { bars?: Array<{ t: string; c: number }>; next_page_token?: string | null };
    for (const bar of payload.bars ?? []) if (etDate(new Date(bar.t)) === date) out.push({ t: Date.parse(bar.t), close: bar.c });
    pageToken = payload.next_page_token ?? undefined;
  } while (pageToken && ++pages < 3);
  return out;
}

async function previousSpySessions(today: string, count: number): Promise<string[]> {
  const { STOCK_FEED } = await import("@/lib/alpaca/data-plan");
  const key = process.env.ALPACA_API_KEY_ID; const secret = process.env.ALPACA_API_SECRET_KEY;
  if (!key || !secret) return [];
  const url = new URL("https://data.alpaca.markets/v2/stocks/SPY/bars");
  url.searchParams.set("timeframe", "1Day"); url.searchParams.set("start", new Date(Date.parse(`${today}T12:00:00Z`) - 10 * 86_400_000).toISOString().slice(0, 10));
  url.searchParams.set("feed", STOCK_FEED); url.searchParams.set("limit", "20");
  const response = await fetch(url, { headers: { "APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret }, cache: "no-store", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) return [];
  const days = ((await response.json() as { bars?: Array<{ t: string }> }).bars ?? []).map(bar => etDate(new Date(bar.t))).filter(day => day < today);
  return days.slice(-count).reverse(); // newest first
}

async function backfillSession(date: string, untilMinute: number, fallbackRatio: number | null): Promise<{ inserted: number; ratio: number | null }> {
  const { data, error } = await createAdminClient().from("index_bar_samples").select("bar_time,price").eq("symbol", "SPX")
    .gte("bar_time", `${date}T13:00:00Z`).lte("bar_time", `${date}T21:30:00Z`).order("bar_time", { ascending: true }).limit(1000);
  if (error) throw new Error(`SPX sample read failed: ${error.message}`);
  const spx = (data ?? []).map(row => ({ t: Date.parse(String(row.bar_time)), price: Number(row.price) }));
  const spy = await spyMinutes(date);
  const plan = planSpxBackfill({ spx, spy, untilMinute, fallbackRatio });
  if (plan.rows.length < 3) return { inserted: 0, ratio: plan.ratio }; // a stray missed minute is not worth a write
  const { error: writeError } = await createAdminClient().from("index_bar_samples").upsert(
    plan.rows.map(row => ({ symbol: "SPX", bar_time: row.bar_time, price: row.price, source: "spy_scaled" })),
    { onConflict: "symbol,bar_time", ignoreDuplicates: true },
  );
  if (writeError) throw new Error(`SPX backfill write failed: ${writeError.message}`);
  return { inserted: plan.rows.length, ratio: plan.ratio };
}

let lastRepair: { at: number; priorDoneFor: string | null } = { at: 0, priorDoneFor: null };
/** Fill holes in today's and the prior session's SPX series. Every 5 min at most; cheap when there is nothing to fill. */
export async function repairSpxSamples(now = new Date()): Promise<{ today: number; prior: number } | null> {
  const minute = etMinutes(now);
  if (minute < 575 || minute >= 965 || Date.now() - lastRepair.at < 5 * 60_000) return null;
  lastRepair.at = Date.now();
  const today = etDate(now);
  const todayResult = await backfillSession(today, minute, null);
  // Once a day per process: the last 5 sessions, not just yesterday (2026-12-18). An
  // outage can span days — 12/16's afternoon was still a hole after 12/17 was repaired.
  let prior = 0;
  if (lastRepair.priorDoneFor !== today) {
    const sessions = await previousSpySessions(today, 5);
    let failed = false;
    for (const date of sessions) {
      const result = await backfillSession(date, 960, todayResult.ratio).catch(error => { failed = true; console.error(`SPX repair of ${date} failed`, error); return { inserted: 0, ratio: null }; });
      prior += result.inserted;
    }
    const levels = await spxPriorSessionLevels(today);
    if (!failed && sessions.length && levels?.date === sessions[0] && levels.complete) lastRepair.priorDoneFor = today;
  }
  if (todayResult.inserted || prior) console.warn(`SPX series repaired from SPY x ratio: ${todayResult.inserted} minute(s) today, ${prior} across the last 5 sessions`);
  return { today: todayResult.inserted, prior };
}
