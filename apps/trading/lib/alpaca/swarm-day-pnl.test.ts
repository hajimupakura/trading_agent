import { describe, expect, it } from "vitest";
import { swarmDayPnl } from "./swarm-day-pnl";

const swarm = new Set(["O:SNDK261224C00097500", "O:MU261224P00717500"]);
const today = "2026-12-18";

describe("convexity-swarm day P&L (excluded from the daily loss limit)", () => {
  it("counts open swarm positions' intraday P&L and ignores other lanes", () => {
    const r = swarmDayPnl({ swarmTickers: swarm, today, fills: [], priorClose: new Map(), positions: [
      { symbol: "SNDK261224C00097500", unrealized_intraday_pl: "-900" },
      { symbol: "SPY261218C00714000", unrealized_intraday_pl: "-400" },
    ] });
    expect(r).toEqual({ pnl: -900, unresolved: [] });
  });
  it("measures a swarm sold today against today's entry, else against the last close", () => {
    const r = swarmDayPnl({ swarmTickers: swarm, today, positions: [], priorClose: new Map([["O:SNDK261224C00097500", 2.5]]), fills: [
      { ticker: "O:SNDK261224C00097500", action: "buy_to_open", quantity: 10, price: 3.4, etDate: "2026-12-16" },
      { ticker: "O:SNDK261224C00097500", action: "sell_to_close", quantity: 10, price: 1.9, etDate: today },
      { ticker: "O:MU261224P00717500", action: "buy_to_open", quantity: 4, price: 6.5, etDate: today },
      { ticker: "O:MU261224P00717500", action: "sell_to_close", quantity: 4, price: 7, etDate: today },
    ] });
    expect(r.pnl).toBeCloseTo((1.9 - 2.5) * 1000 + (7 - 6.5) * 400);
    expect(r.unresolved).toEqual([]);
  });
  it("leaves anything it cannot measure inside the limit and says so", () => {
    const r = swarmDayPnl({ swarmTickers: swarm, today, priorClose: new Map(), positions: [{ symbol: "MU261224P00717500" }], fills: [
      { ticker: "O:SNDK261224C00097500", action: "sell_to_close", quantity: 10, price: 1.9, etDate: today },
    ] });
    expect(r.pnl).toBe(0);
    expect(r.unresolved).toHaveLength(2);
  });
});
