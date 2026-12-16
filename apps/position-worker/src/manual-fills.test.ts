import { describe, expect, it } from "vitest";
import { manualFillsToJournal } from "./manual-fills.js";
import type { AlpacaOrder } from "./types.js";

const NVDA = "NVDA261211P00138000";
function order(over: Partial<AlpacaOrder>): AlpacaOrder {
  return { id: "o1", client_order_id: "f0c1e2d3-manual", symbol: NVDA, status: "filled", side: "sell", qty: "104", type: "limit",
    limit_price: "6.00", filled_qty: "104", filled_avg_price: "6.05", filled_at: "2026-12-04T15:22:30Z", created_at: "2026-12-04T15:22:10Z", replaces: null, ...over };
}

describe("manualFillsToJournal", () => {
  it("NVDA 12/04: hand-placed buy and sale are both journaled", () => {
    const fills = manualFillsToJournal([order({ id: "sell" }), order({ id: "buy", side: "buy", qty: "91", filled_qty: "91", filled_avg_price: "5.97" })], new Set());
    expect(fills.map(fill => [fill.order.id, fill.action, fill.source])).toEqual([["sell", "sell_to_close", "alpaca_manual"], ["buy", "buy_to_open", "alpaca_manual"]]);
  });
  it("already journaled orders are skipped", () => {
    expect(manualFillsToJournal([order({ id: "sell" })], new Set(["sell"]))).toEqual([]);
  });
  it("Velocity's own orders are skipped: the app and worker journal them", () => {
    for (const client of ["velocity-exit-NVDA-premium_stop-1", "velocity-auto-x", "velocity-conv-x", "velocity-d30-x", "velocity-adopted-1"]) {
      expect(manualFillsToJournal([order({ client_order_id: client }), order({ id: "b", side: "buy", client_order_id: client })], new Set())).toEqual([]);
    }
  });
  it("a paper-ticket sell is journaled (the app never journals those itself)", () => {
    expect(manualFillsToJournal([order({ client_order_id: "velocity-ticket-ab12cd34-123" })], new Set())[0]?.source).toBe("paper_ticket");
  });
  it("a replacement whose chain holds a journaled id belongs to the repoint logic", () => {
    const old = order({ id: "old", status: "replaced", client_order_id: "velocity-exit-a" });
    const successor = order({ id: "new", client_order_id: "random-uuid", replaces: "old" });
    expect(manualFillsToJournal([old, successor], new Set(["old"]))).toEqual([]);
  });
  it("a replaced worker order is skipped by its root client id even when no id is journaled", () => {
    const old = order({ id: "old", status: "replaced", client_order_id: "velocity-exit-a" });
    expect(manualFillsToJournal([old, order({ id: "new", client_order_id: "random-uuid", replaces: "old" })], new Set())).toEqual([]);
  });
  it("a hand-replaced hand order is journaled once, as the filled successor", () => {
    const old = order({ id: "old", status: "replaced" });
    expect(manualFillsToJournal([old, order({ id: "new", client_order_id: "uuid-2", replaces: "old" })], new Set()).map(fill => fill.order.id)).toEqual(["new"]);
  });
  it("unfilled, zero-quantity and stock orders are ignored", () => {
    expect(manualFillsToJournal([order({ status: "canceled" }), order({ filled_qty: "0" }), order({ symbol: "NVDA" })], new Set())).toEqual([]);
  });
});
