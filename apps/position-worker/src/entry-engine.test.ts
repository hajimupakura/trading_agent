import { describe, expect, it } from "vitest";
import { capBinding, planEntryOrder } from "./entry-engine.js";

describe("entry-order escalation", () => {
  const quote = { ask:2.10, midpoint:2.00 };
  it("holds at the midpoint while fresh", () => expect(planEntryOrder({ ageMs:5_000, ...quote, currentLimit:2.00 })).toEqual({ action:"hold" }));
  it("escalates halfway to the ask after 15s", () => expect(planEntryOrder({ ageMs:16_000, ...quote, currentLimit:2.00 })).toEqual({ action:"reprice", price:2.05 }));
  it("goes to the ask after 30s", () => expect(planEntryOrder({ ageMs:31_000, ...quote, currentLimit:2.05 })).toEqual({ action:"reprice", price:2.10 }));
  it("never lowers a buy limit when the market drops", () => expect(planEntryOrder({ ageMs:31_000, ask:1.80, midpoint:1.70, currentLimit:2.05 })).toEqual({ action:"hold" }));
  it("cancels a stale unfilled entry", () => expect(planEntryOrder({ ageMs:76_000, ...quote, currentLimit:2.10 })).toEqual({ action:"cancel" }));
});

describe("entry cap at the decision ask (2026-12-16)", () => {
  // MU 12/15: decision ask $4.80, the ask ran and the old ladder filled at $5.05.
  it("stops at the decision ask when the live ask runs past it", () =>
    expect(planEntryOrder({ ageMs:31_000, ask:5.05, midpoint:4.95, currentLimit:4.85, maxPrice:4.80 })).toEqual({ action:"hold" }));
  it("caps the halfway step too", () =>
    expect(planEntryOrder({ ageMs:16_000, ask:5.20, midpoint:4.70, currentLimit:4.70, maxPrice:4.80 })).toEqual({ action:"reprice", price:4.80 }));
  it("is not binding when the ask is at or under the decision ask", () => {
    expect(planEntryOrder({ ageMs:31_000, ask:2.10, midpoint:2.00, currentLimit:2.05, maxPrice:2.15 })).toEqual({ action:"reprice", price:2.10 });
    expect(capBinding(2.10, 2.15)).toBe(false); expect(capBinding(2.15, 2.15)).toBe(false);
  });
  it("binding only when the ask sits a cent or more above the cap", () => { expect(capBinding(2.17, 2.15)).toBe(true); expect(capBinding(2.20, null)).toBe(false); });
  it("orders with no recorded decision ask escalate as before", () =>
    expect(planEntryOrder({ ageMs:31_000, ask:2.10, midpoint:2.00, currentLimit:2.05, maxPrice:null })).toEqual({ action:"reprice", price:2.10 }));
  it("still cancels a stale capped order", () =>
    expect(planEntryOrder({ ageMs:76_000, ask:5.05, midpoint:4.95, currentLimit:4.80, maxPrice:4.80 })).toEqual({ action:"cancel" }));
});
