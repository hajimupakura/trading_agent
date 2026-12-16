import type { AlpacaOrder } from "./types.js";

// MANUAL FILLS (user call 2026-12-16: "record manual Alpaca sales in the journal").
// Orders placed by hand in the Alpaca dashboard never reached paper_trade_orders, so
// trade reviews, lane P&L and the daily review missed them. On 12/04 a hand-placed
// sale of 104 NVDA 12/11 138P (13 bought by the convexity sleeve, 91 bought by hand
// minutes earlier) left only the sleeve's 13-lot buy in the journal.
//
// Which filled option orders get journaled here:
// - Any filled order whose replace chain has no journaled order id, and
// - whose chain root was NOT placed by Velocity's own code (client ids "velocity-…"),
//   which journals its own orders at submission time — except "velocity-ticket-" sells,
//   which the app places but leaves for the worker to journal.
// A replacement (an Alpaca PATCH issues a new id with `replaces`) belongs to its chain:
// if any id in the chain is journaled, the existing repoint logic owns it.
export type ManualFill = { order: AlpacaOrder; action: "buy_to_open" | "sell_to_close"; source: "alpaca_manual" | "paper_ticket" };

const OPTION = /\d{6}[CP]\d{8}$/;

export function chainIds(order: AlpacaOrder, byId: ReadonlyMap<string, AlpacaOrder>): string[] {
  const ids = [order.id];
  let current = order;
  for (let guard = 0; current.replaces && guard < 20; guard++) {
    ids.push(current.replaces);
    const previous = byId.get(current.replaces);
    if (!previous) break;
    current = previous;
  }
  return ids;
}

export function manualFillsToJournal(orders: readonly AlpacaOrder[], journaledIds: ReadonlySet<string>): ManualFill[] {
  const byId = new Map(orders.map(order => [order.id, order]));
  const out: ManualFill[] = [];
  for (const order of orders) {
    if (order.status !== "filled" || !OPTION.test(order.symbol) || !(Number(order.filled_qty) > 0)) continue;
    if (order.side !== "buy" && order.side !== "sell") continue;
    const ids = chainIds(order, byId);
    if (ids.some(id => journaledIds.has(id))) continue;
    const root = byId.get(ids[ids.length - 1]!) ?? order;
    const clientId = String(root.client_order_id ?? "");
    const ticketSell = order.side === "sell" && clientId.startsWith("velocity-ticket-");
    if (clientId.startsWith("velocity-") && !ticketSell) continue;
    out.push({ order, action: order.side === "buy" ? "buy_to_open" : "sell_to_close", source: ticketSell ? "paper_ticket" : "alpaca_manual" });
  }
  return out;
}
