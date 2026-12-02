// Monitor rows are keyed by contract (one row per OCC symbol, paper and Robinhood
// alike), so a contract bought AGAIN after an earlier holding was sold finds the old,
// closed row. Before 2026-12-02 the worker read that row as the live position's state:
// SPCX 12/02 138C, held 11/30 and re-bought 12/02 11:50, inherited the 11/30 opened_at,
// looked "held overnight", and the 9:45 overnight rule sold it at 11:51. The old peak,
// exit mode and close-order fields leaked the same way.
//
// A row is the old holding's when it is closed AND the latest buy came after it opened
// (with a minute of slack for fill-vs-journal timestamps). A closed row with no newer buy
// is a broker-list blip on the SAME holding and keeps its state (peak, chosen mode).
export function isReopenedHolding(row: { status?: string | null; opened_at?: string | null } | null | undefined, latestBuyAt: number | null | undefined): boolean {
  if (row?.status !== "closed" || latestBuyAt == null || !Number.isFinite(latestBuyAt)) return false;
  const openedAt = row.opened_at ? Date.parse(row.opened_at) : Number.NaN;
  return !Number.isFinite(openedAt) || latestBuyAt > openedAt + 60_000;
}
