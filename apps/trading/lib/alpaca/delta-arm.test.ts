import { describe, expect, it } from "vitest";
import type { Contract } from "@/lib/options/types";
import { impliedIndex, latestOutsideBudgetTickers, pickDeltaArm } from "./delta-arm";

const NOW = Date.parse("2026-12-01T15:00:00Z"); // Tuesday 10:00 ET
const SPOT = 7300;
const mk = (strike: number, delta: number | null, over: Partial<Contract> = {}): Contract => {
  const side = over.side ?? "call"; const expirationDate = over.expirationDate ?? "2026-12-02";
  const occ = `${expirationDate.slice(2).replaceAll("-", "")}${side === "call" ? "C" : "P"}${String(Math.round(strike * 1000)).padStart(8, "0")}`;
  return { ticker: `O:SPXW${occ}`, underlying: "SPX", expirationDate, dte: 1, side, strike, exerciseStyle: "european", bid: 20, ask: 20.6, midpoint: 20.3, spreadPct: 3,
    quoteUpdatedAt: NOW - 20_000, volume: 500, openInterest: 900, volumeToOpenInterest: 0.5, impliedVolatility: 0.2, delta, gamma: 0.002, theta: -9, underlyingPrice: SPOT,
    liquidityScore: 80, eligible: true, rejectionReasons: [], ...over } as Contract;
};
// A fresh at-the-money pair locates the index: forward = 7300 + 30 - 30 = 7300.
const ATM = [mk(7300, 0.5, { bid: 29.8, ask: 30.2 }), mk(7300, -0.5, { side: "put", bid: 29.8, ask: 30.2 })];
const pick = (rows: Contract[], over: { side?: "call" | "put"; unavailable?: Set<string>; atm?: Contract[] } = {}) =>
  pickDeltaArm({ rows: [...(over.atm ?? ATM), ...rows], side: over.side ?? "call", now: NOW, unavailable: over.unavailable ?? new Set<string>() });

describe("index level from the chain", () => {
  it("uses put-call parity at the closest call/put pair", () => {
    expect(impliedIndex(ATM, NOW)).toBeCloseTo(7300, 6);
    expect(impliedIndex([mk(7310, 0.45, { bid: 24.9, ask: 25.1 }), mk(7310, -0.55, { side: "put", bid: 32.9, ask: 33.1 })], NOW)).toBeCloseTo(7302, 6);
  });
  it("needs a fresh two-sided pair", () => {
    expect(impliedIndex([mk(7300, 0.5)], NOW)).toBeNull();
    expect(impliedIndex([mk(7300, 0.5), mk(7300, -0.5, { side: "put", quoteUpdatedAt: NOW - 200_000 })], NOW)).toBeNull();
  });
});

describe("SPX 0.30-delta arm selection", () => {
  it("picks the strike nearest 0.30 delta", () => {
    const r = pick([mk(7320, 0.42), mk(7340, 0.33), mk(7350, 0.29), mk(7370, 0.21)]);
    expect(r.ok && r.contract.strike).toBe(7350); expect(r.ok && r.absDelta).toBe(0.29); expect(r.ok && r.spot).toBe(7300);
    expect(r.ok && r.pctFromSpot).toBeCloseTo(0.685, 2);
  });
  it("puts: negative deltas, strikes below the index", () => {
    const r = pick([mk(7250, -0.31, { side: "put" }), mk(7270, -0.40, { side: "put" }), mk(7350, -0.30, { side: "put" })], { side: "put" });
    expect(r.ok && r.contract.strike).toBe(7250);
  });
  it("skips, never falls back, when no delta sits in 0.25-0.35", () => {
    expect(pick([mk(7320, 0.42), mk(7400, 0.12)])).toEqual({ ok: false, reason: "no strike with a delta between 0.25 and 0.35 within 3% of the index (nearest 0.42)" });
  });
  it("refuses estimated deltas (no gamma/theta) and wrongly signed ones", () => {
    expect(pick([mk(7350, 0.30, { gamma: null, theta: null })])).toEqual({ ok: false, reason: "the feed has no real greeks right now (deltas are estimates)" });
    expect(pick([mk(7350, -0.30)]).ok).toBe(false);
  });
  it("refuses stale or one-sided quotes, and a chain with no pair to locate the index", () => {
    expect(pick([mk(7350, 0.30, { quoteUpdatedAt: NOW - 121_000 })]).ok).toBe(false);
    expect(pick([mk(7350, 0.30, { bid: 0 })]).ok).toBe(false);
    expect(pick([mk(7350, 0.30, { quoteUpdatedAt: null })]).ok).toBe(false);
    expect(pick([mk(7350, 0.30)], { atm: [] })).toEqual({ ok: false, reason: "no fresh call/put pair to locate the index (quotes older than 2 minutes or one-sided)" });
  });
  it("stays out of the money and inside 3% of the index", () => {
    expect(pick([mk(7290, 0.30)]).ok).toBe(false);                 // in the money for a call
    expect(pick([mk(7530, 0.30)]).ok).toBe(false);                 // 3.15% away
    expect(pick([mk(7515, 0.30)]).ok).toBe(true);                  // 2.9% away
  });
  it("only weekly SPX, and only one expiry at a time", () => {
    expect(pick([mk(7350, 0.30, { ticker: "O:SPX261202C07350000" })]).ok).toBe(false);          // AM-settled monthly root
    expect(pick([mk(7350, 0.30), mk(7355, 0.29, { expirationDate: "2026-12-03" })])).toEqual({ ok: false, reason: "chain mixes expiries" });
  });
  it("skips when the nearest-0.30 contract is already held or is the main trade (no runner-up)", () => {
    const a = mk(7350, 0.30); const b = mk(7345, 0.32);
    expect(pick([a, b], { unavailable: new Set([a.ticker]) })).toEqual({ ok: false, reason: "the 0.30-delta contract is already held or is the main trade's own contract" });
    const r = pick([a, b], { unavailable: new Set([b.ticker]) }); expect(r.ok && r.contract.strike).toBe(7350);
  });
});

describe("outside-budget tickers (latest journal row per ticker decides)", () => {
  it("a ticker whose newest row is a counted trade is not hidden", () => {
    const rows = [
      { contract_ticker: "O:SPXW261202C07350000", risk_snapshot: { strategy: "opening_range" } },                         // today: the main trade
      { contract_ticker: "O:SPXW261202C07350000", risk_snapshot: { outsideBudget: true } },                               // yesterday: the test trade
      { contract_ticker: "O:SPXW261201C07300000", risk_snapshot: { outsideBudget: true } },
      { contract_ticker: "O:NVDA261204C00200000", risk_snapshot: null },
    ];
    expect([...latestOutsideBudgetTickers(rows)]).toEqual(["O:SPXW261201C07300000"]);
  });
  it("a worker adoption row never decides: the app's own row does", () => {
    const rows = [
      { contract_ticker: "O:SPXW261202C07350000", risk_snapshot: { adopted: true } },                                     // landed after the app's row
      { contract_ticker: "O:SPXW261202C07350000", risk_snapshot: { outsideBudget: true } },
      { contract_ticker: "O:SPXW261203P07200000", risk_snapshot: { adopted: true } },                                     // adoption only: counted, not hidden
    ];
    expect([...latestOutsideBudgetTickers(rows)]).toEqual(["O:SPXW261202C07350000"]);
  });
});
