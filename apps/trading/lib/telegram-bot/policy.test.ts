import { describe, expect, it } from "vitest";
import type { Contract, Signal } from "@/lib/options/types";
import { buyChoices, cardTiming, choiceLabel, liveQuote, matchesPosition, parseCardReply, priceForBuy, rankCandidates, recoveryCommand, type BuyPayload } from "./policy";
const now = Date.parse("2026-11-30T15:00:00Z");
const contract = (strike = 195, extra: Partial<Contract> = {}) => ({ ticker: `O:NVDA261130C${strike}`, underlying: "NVDA", strike, side: "call", expirationDate: "2026-11-30", bid: 1, ask: 1.2, quoteUpdatedAt: now - 2000, eligible: true, delta: .45, liquidityScore: 100, ...extra }) as Contract;
const signal = (c = contract(), confidence = 80, generatedAt = now) => ({ id: "signal", action: "enter_call", generatedAt, contract: c, confidence }) as Signal;
const payload: BuyPayload = { underlying: "NVDA", side: "call", ticker: "O:NVDA261130C00195500", strike: 195.5, expirationDate: "2026-11-30", quantity: 2, askAtProposal: 1.2, cap: 500, override: false };
describe("buy choices and authorization", () => {
  it("offers capped size, buy one, adjacent strikes, next expiry, and over-cap pick", () => {
    const original = contract(190, { ask: 6, bid: 5.9, delta: .7 });
    const choices = buyChoices(signal(original), [contract(), contract(194, { delta: .5 }), contract(196, { delta: .4 }), contract(195, { ticker: "next", expirationDate: "2026-12-01", delta: .44 }), contract(194, { ticker: "next-wrong", expirationDate: "2026-12-01", delta: .7 })], 500, now);
    expect(choices.map(c => [c.label, c.pick.strike, c.quantity])).toEqual([["Capped pick", 195, 4], ["Buy 1", 195, 1], ["Closer", 194, 1], ["Further", 196, 1], ["Next expiry", 195, 1], ["Engine pick", 190, 1]]);
    expect(choices[5].overCap).toBe(true);
  });
  it("does not skip an unquoted adjacent rung or the next listed expiry", () => {
    const choices = buyChoices(signal(), [contract(194, { bid: 0 }), contract(193, { delta: .5 }), contract(195, { ticker: "bad-next", expirationDate: "2026-12-01", bid: 0 }), contract(195, { ticker: "later", expirationDate: "2026-12-02" })], 500, now);
    expect(choices.some(c => c.label === "Closer")).toBe(false);
    expect(choices.some(c => c.label === "Next expiry")).toBe(false);
  });
  it("shows the exact OCC root, fractional strike and maximum debit on a button", () => {
    expect(choiceLabel({ ...payload, underlying: "SPX", ticker: "O:SPXW261130C00195500", maxDebit: 240 }, "Buy 1")).toContain("SPXW 195.5C 2026-11-30 ≤$240.00");
  });
  it("omits stale, one-sided, and crossed books", () => {
    for (const extra of [{ bid: 0 }, { ask: .5 }, { quoteUpdatedAt: now - 600_000 }, { quoteUpdatedAt: null }, { quoteUpdatedAt: NaN }]) {
      const c = contract(195, extra); expect(liveQuote(c, now)).toBe(false); expect(buyChoices(signal(c), [], 500, now)).toEqual([]);
    }
  });
  it("does not freely reprice legacy tickets with no authorization", () => {
    expect(priceForBuy(payload, contract())).toBeNaN();
  });
  it("uses an exact typed limit and bounds engine prices by the card maximum", () => {
    expect(priceForBuy({ ...payload, limitPrice: 1.23 }, contract())).toBe(1.23);
    expect(priceForBuy({ ...payload, maxDebit: 200 }, contract())).toBe(1);
    expect(priceForBuy({ ...payload, maxDebit: 201 }, contract())).toBe(1); // never round the authorization up
    expect(priceForBuy({ ...payload, maxDebit: 400 }, contract())).toBe(1.13);
  });
  it("keeps real symbols and fractional strikes in stale recovery", () => {
    expect(recoveryCommand(payload)).toBe("buy 2 nvda 195.5c");
    expect(cardTiming(now - 20_000, now, now)).toBe("Valid until 10:15 ET · quote age 20s");
  });
  it("ranks across names by confidence and drops candidates at two minutes", () => {
    expect(rankCandidates([signal(contract(), 75), signal(contract(10, { underlying: "MU" }), 90), signal(contract(), 100, now - 120_000)], now).map(s => s.confidence)).toEqual([90, 75]);
  });
});
describe("card replies and sell symbols", () => {
  const context = { underlying: "NVDA", side: "call" as const, strike: 195.5, expirationDate: "2026-11-30" };
  it.each(["2", "2 195c", "195p", "next", "1 next"])("parses %s without defaulting to SPX", text => expect(parseCardReply(text, context)?.symbol).toBe("NVDA"));
  it("inherits precise contract defaults and permits explicit side", () => {
    expect(parseCardReply("2", context)).toMatchObject({ quantity: 2, strike: 195.5, side: "call", expirationDate: context.expirationDate });
    expect(parseCardReply("195p", context)).toMatchObject({ quantity: 1, strike: 195, side: "put" });
  });
  it.each(["2 maybe", "0", "195", "next next", "buy", ""])("never guesses %s", text => expect(parseCardReply(text, context)).toBeNull());
  it("matches a symbol and exact fractional strike", () => {
    const row = { occ_ticker: "O:NVDA261130C00195500", strike: 195.5, option_type: "call" };
    expect(matchesPosition(row, { symbol: "NVDA", strike: 195.5, side: "call" })).toBe(true);
    expect(matchesPosition(row, { symbol: "SPX", strike: 195.5, side: "call" })).toBe(false);
    expect(matchesPosition(row, { symbol: "NVDA", strike: 195, side: "call" })).toBe(false);
  });
});
