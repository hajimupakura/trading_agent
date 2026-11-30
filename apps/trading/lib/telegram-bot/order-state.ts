// Unknown broker states must never unlock an uncertain placement.
export function reconciledOrderState(order: any): { state: string; outcome: "executed" | "failed" | "uncertain" } {
  const state = String(order?.state ?? order?.status ?? order?.order?.state ?? order?.order?.status ?? "unknown").trim().toLowerCase();
  if (["rejected", "cancelled", "canceled", "failed", "expired"].includes(state)) return { state, outcome: "failed" };
  if (["queued", "unconfirmed", "confirmed", "pending", "pending_new", "pending_cancel", "pending_replace", "new", "accepted", "open", "partially_filled", "filled"].includes(state)) return { state, outcome: "executed" };
  return { state, outcome: "uncertain" };
}
