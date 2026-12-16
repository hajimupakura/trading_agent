// 2026-11-30 owner call: one daily control for cards and autonomous paper;
// paper spreads two counted equity entries across a rolling twenty minutes.
export const ENTRY_POLICY = {
  defaultStartMinute: 585, paperWindowMinutes: 20, paperMaxEntries: 2,
  // Non-SPX card pace 10 -> 30 min plus a 5-a-day cap (owner call 2026-12-16); both are
  // enforced in SQL (tg_card_pace_open / tg_reserve_card, migration 20261216000000).
  cardWindowMinutes: 30, cardDailyMax: 5, cardCooldownMinutes: 20, cardLifetimeMinutes: 15,
  candidateFreshMs: 120_000, quoteFreshMs: 10 * 60_000,
} as const;
export type EntryControl = { day: string; startMinute: number; paused: boolean; resumeAfter?: number };
export function etClock(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now).map(part => [part.type, part.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
}
export function effectiveControl(value: unknown, now = new Date()): EntryControl {
  const today = etClock(now).day;
  const v = value as Partial<EntryControl> | null;
  if (v?.day !== today) return { day: today, startMinute: ENTRY_POLICY.defaultStartMinute, paused: false };
  if (!Number.isInteger(v.startMinute) || v.startMinute! < 570 || v.startMinute! > 930 || typeof v.paused !== "boolean" || (v.resumeAfter != null && !Number.isFinite(v.resumeAfter))) throw new Error("Invalid entry control");
  return v as EntryControl;
}
export function controlBlock(control: EntryControl, now = new Date()): string | null {
  if (control.paused) return "entries paused by owner";
  return etClock(now).minute < control.startMinute ? `opening hold: starts ${minuteText(control.startMinute)} ET` : null;
}
export const minuteText = (minute: number) => `${Math.floor(minute / 60)}:${String(minute % 60).padStart(2, "0")}`;
export function parseControlCommand(text: string): { action: "start" | "pause" | "resume" | "status"; minute?: number } | null {
  const simple = /^\/?(pause|resume|status)$/i.exec(text);
  if (simple) return { action: simple[1].toLowerCase() as "pause" | "resume" | "status" };
  const start = /^\/?start\s+(\d{1,2}):(\d{2})$/i.exec(text);
  if (!start || Number(start[2]) > 59) return null;
  const minute = Number(start[1]) * 60 + Number(start[2]);
  return minute >= 570 && minute <= 930 ? { action: "start", minute } : null;
}
// Explore (outside-budget) primary entries count too (owner call 2026-11-30). The other
// outside-budget rows — twins, kickers, swarm, the SPX delta arm — stay outside the pace.
export function countedEquityEntry(row: { underlying?: unknown; risk_snapshot?: unknown }): boolean {
  const risk = row.risk_snapshot as { strategy?: string; dteTest?: { role?: string } } | null;
  return !["SPX", "SPY"].includes(String(row.underlying))
    && risk?.strategy !== "convexity-swarm" && !String(risk?.strategy ?? "").endsWith("-kicker") && risk?.dteTest?.role !== "twin";
}
export function paperPaceReason(count: number): string | null {
  return count >= ENTRY_POLICY.paperMaxEntries ? `over pace: ${count} entries in the last ${ENTRY_POLICY.paperWindowMinutes} minutes` : null;
}
