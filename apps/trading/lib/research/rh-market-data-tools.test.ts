import { describe, expect, it } from "vitest";
import { cleanRhArgs, isRhMarketDataTool, RH_MARKET_DATA_TOOLS } from "./rh-market-data-tools";

describe("Robinhood research allowlist", () => {
  it("allows only market-data reads", () => {
    for (const tool of ["get_index_quotes", "get_option_quotes", "get_option_instruments", "get_option_chains", "get_indexes", "get_option_historicals", "get_index_historicals"]) expect(isRhMarketDataTool(tool)).toBe(true);
    expect(RH_MARKET_DATA_TOOLS).toHaveLength(7);
  });
  it("refuses every order, account and write tool", () => {
    for (const tool of ["place_option_order", "review_option_order", "cancel_option_order", "place_equity_order", "place_crypto_order", "place_advanced_order", "exercise_option",
      "get_accounts", "get_portfolio", "get_option_positions", "get_option_orders", "get_bank_accounts", "get_banking_transactions", "get_pnl_trade_history",
      "add_option_to_watchlist", "create_alert", "decline_trade_approval", "GET_OPTION_QUOTES", "get_option_quotes ", "", null, undefined, 7, ["get_option_quotes"]]) expect(isRhMarketDataTool(tool)).toBe(false);
  });
  it("no allowed name can place, review, cancel or change anything", () => {
    for (const tool of RH_MARKET_DATA_TOOLS) expect(tool).toMatch(/^get_(index|indexes|option)_?(quotes|historicals|chains|instruments)?$/);
  });
});

describe("argument cleaning", () => {
  it("passes scalars and short scalar lists", () => {
    expect(cleanRhArgs({ symbols: ["SPX", "VIX"], chain_symbol: "SPXW", strike_price: "7300.0000", n: 1, flag: true, none: null })).toEqual({ symbols: ["SPX", "VIX"], chain_symbol: "SPXW", strike_price: "7300.0000", n: 1, flag: true, none: null });
    expect(cleanRhArgs(undefined)).toEqual({});
  });
  it("refuses nested objects, long lists and non-objects", () => {
    expect(() => cleanRhArgs({ legs: [{ side: "buy" }] })).toThrow();
    expect(() => cleanRhArgs({ nested: { a: 1 } })).toThrow();
    expect(() => cleanRhArgs({ ids: Array.from({ length: 51 }, (_, i) => String(i)) })).toThrow();
    expect(() => cleanRhArgs(["x"])).toThrow();
    expect(() => cleanRhArgs("x")).toThrow();
  });
});
