// Entry-order management: buys are submitted at the option midpoint (see the app's
// paper-trading route); this engine escalates the working limit toward the ask if
// unfilled, and cancels a stale entry — the signal that justified it is gone by then.
export const ENTRY_RULES = { stepOneMs: 15_000, stepTwoMs: 30_000, cancelMs: 75_000 } as const;

export type EntryPlan = { action: "hold" } | { action: "cancel" } | { action: "reprice"; price: number };

// ENTRY CAP (owner call 2026-12-16): a buy never climbs above the ask the entry decision
// saw (paper_trade_orders.decision_ask). Since 11/28, fills more than 2% above that ask
// closed 3 wins in 36 trades for -$4,674 (avg -19.9% vs -12.1% for fills at or below
// it): the escalation was chasing a running price. Capped orders still cancel at
// cancelMs; the worker logs those as entry_cap_skip so the cost of the cap is measured.
export function planEntryOrder(input: { ageMs: number; ask: number; midpoint: number; currentLimit: number; maxPrice?: number | null }): EntryPlan {
  if (input.ageMs >= ENTRY_RULES.cancelMs) return { action: "cancel" };
  let target = input.ageMs >= ENTRY_RULES.stepTwoMs ? input.ask
    : input.ageMs >= ENTRY_RULES.stepOneMs ? (input.midpoint + input.ask) / 2
    : input.midpoint;
  if (input.maxPrice != null && input.maxPrice > 0) target = Math.min(target, input.maxPrice);
  const price = Math.max(.01, Number(target.toFixed(2)));
  // Only ever raise a buy limit, and only when the move is at least a cent.
  return price > input.currentLimit + .009 ? { action: "reprice", price } : { action: "hold" };
}
// True when the cap is what is keeping the order from the market: the live ask sits
// above the decision ask by at least a cent.
export function capBinding(ask: number, maxPrice: number | null | undefined): boolean {
  return maxPrice != null && maxPrice > 0 && ask > maxPrice + .009;
}
