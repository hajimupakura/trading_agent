// Which exit profile a paper position runs under. Pure, so the race rules are testable.
//
// A stored mode normally wins (the user can change it, and it must survive restarts).
// The exception is the ADOPTION RACE: the worker adopts any filled position that has no
// journal row yet, and a 3+ day contract adopted that way is stored as "trend" (RIDE).
// When the app's own journal then lands, a stored "trend" is a leftover of that race, not
// a choice, for:
//   - a next-expiry test contract (always same-day rules; Codex review 2026-11-28), and
//   - a swarm that was adopted before its journal landed (SNDK 78C, 11/25; Codex review
//     2026-11-28): it must get the time-only convexity profile back, or it carries a
//     premium stop and loses its day+2 exit.
// The swarm recovery is ONE-TIME: store.ts writes convexity back and marks the adoption
// row reconciled, after which `wasAdopted` is false and a deliberate RIDE choice sticks.
export type ExitMode = "burst" | "trend" | "scalp" | "drive" | "thesis" | "convexity";
const MODES: readonly string[] = ["trend", "scalp", "drive", "thesis", "convexity"];

export function resolveExitMode(input: {
  hasMonitor: boolean; storedMode: string | null | undefined;
  swarm: boolean; testTwin: boolean; wasAdopted: boolean;
  setup: string | null | undefined; dte: number;
}): ExitMode {
  const racedTrend = input.storedMode === "trend" && (input.testTwin || (input.swarm && input.wasAdopted));
  if (input.hasMonitor && !racedTrend) return MODES.includes(String(input.storedMode)) ? input.storedMode as ExitMode : "burst";
  // First sighting (or a raced "trend"): swarms get the time-only convexity profile; a
  // next-expiry test contract gets the same-day mode regardless of its own expiry; scalp
  // signals the scalp profile; opening drives the drive profile; other 3+ day contracts
  // are swings defaulting to trend (RIDE).
  if (input.swarm) return "convexity";
  if (input.testTwin) return input.setup === "opening_drive" ? "drive" : "burst";
  return input.setup === "scalp_reclaim" ? "scalp" : input.setup === "opening_drive" ? "drive" : input.dte >= 3 ? "trend" : "burst";
}
