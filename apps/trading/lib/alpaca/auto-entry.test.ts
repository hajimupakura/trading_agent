import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandCenter } from "@/lib/options/types";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/entry-control/server", () => ({ autonomousEntryBlock: (...args: unknown[]) => m.block(...args) }));
const m = vi.hoisted(() => ({ chain: vi.fn(), settings: vi.fn(), control: {} as Record<string, unknown>, paceRows: [] as any[], paceError: null as any, reserve: vi.fn(), block: vi.fn(), deletes: [] as any[], inserts: [] as Record<string, unknown>[], score: vi.fn(), shadow: vi.fn(), submit: vi.fn(), risk: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: (...args: unknown[]) => m.reserve(...args), from(table: string) {
  let paceQuery = false; let deleting = false; const filters: Record<string, unknown> = {};
  const result = () => {
    if (deleting) m.deletes.push({ table, ...filters });
    return paceQuery ? { data: m.paceRows, error: m.paceError } : ({ data: table === "profiles" ? { id: "owner" } : table === "position_manager_control" ? m.control : [], error: null });
  };
  const q: Record<string, unknown> = {};
  for (const method of ["select", "eq", "gt", "gte", "neq", "limit", "order"]) q[method] = () => q;
  q.gt = () => { paceQuery = true; return q; };
  q.eq = (key: string, value: unknown) => { filters[key] = value; return q; };
  q.delete = () => { deleting = true; return q; };
  q.single = q.maybeSingle = async () => table === "paper_trade_orders" ? { data: null, error: null } : result();
  q.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result()).then(resolve);
  q.insert = async (row: Record<string, unknown>) => { m.inserts.push(row); return { error: null }; };
  return q;
} }) }));
vi.mock("@/lib/alerts/server", () => ({ createAlert: vi.fn(async () => undefined) }));
vi.mock("./paper", () => ({ getPaperTradingState: async () => ({ account: { equity: "100000", options_buying_power: "100000" }, positions: [], orders: [] }), submitPaperOptionOrder: m.submit, cancelPaperOrder: vi.fn(async () => undefined), getPaperOrder: async () => ({ status: "canceled", filled_qty: "0" }), findPaperOrderByClientId: vi.fn(async () => null), AlpacaHttpError: class extends Error { constructor(message: string, public status: number) { super(message); } } }));
vi.mock("@/lib/options/provider", () => ({ alpacaChainRows: m.chain }));
vi.mock("./risk", () => ({ PAPER_RULES: { cooldownMinutes: 10 }, computePositionSize: () => 1, entryCooldownActive: () => false, invalidAtEntry: () => false, validatePaperEntry: m.risk }));
vi.mock("@/lib/market/calendar-server", () => ({ getMarketCalendar: async () => ({ tradingDaysBetween: () => 1, nextSession: (date: string) => date === "2026-11-24" ? "2026-11-25" : "2026-11-27" }) }));
vi.mock("@/lib/settings/risk-settings", () => ({ loadRiskSettings: m.settings }));
vi.mock("@/lib/options/earnings-guard", () => ({ activeEarningsGuard: async () => null }));
vi.mock("@/lib/options/shadow-ledger", () => ({ recordShadowSkip: m.shadow }));
vi.mock("@/lib/ml/entry-gate", async orig => ({ ...await orig<object>(), scoreEntry: m.score }));
import { runAutoEntry } from "./auto-entry";
import { AlpacaHttpError, cancelPaperOrder, findPaperOrderByClientId } from "./paper";
import { createAlert } from "@/lib/alerts/server";
const snap = () => ({ signal: { id: "test", generatedAt: Date.now(), action: "enter_call", setup: "opening_range", reasons: [], market: { price: 100 }, contract: { ticker: "O:TSLA261127C00101000", ask: 1, bid: .9, midpoint: .95, dte: 1 } }, market: { bars: [] }, contracts: [] }) as unknown as CommandCenter;
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-24T15:00:00Z")); vi.clearAllMocks(); m.control = {}; m.inserts = []; m.deletes = [];
  m.chain.mockReset().mockResolvedValue([]);
  m.settings.mockReset().mockResolvedValue({ autoEntriesEnabled: true, paperTradingEnabled: true, maxTradesPerDay: 5, maxSpreadPct: 20, minContractVolume: 50, allowedDte: [0, 1, 2] });
  m.paceRows = []; m.paceError = null; m.reserve.mockResolvedValue({ data: { allowed: true, count: 0 }, error: null }); m.block.mockResolvedValue(null);
  m.score.mockReset().mockReturnValue({ prob: .8, threshold: .6, skip: true, legPct: 1 }); m.shadow.mockReset().mockResolvedValue({ recorded: true });
  m.submit.mockResolvedValue({ id: "order", client_order_id: "client", status: "new" }); m.risk.mockReturnValue({ allowed: true, quantity: 1, debit: 95, equity: 100000, dayPnl: 0 });
});
afterEach(() => vi.useRealTimers());
describe("entry gate rollout", () => {
  it.each([undefined, "shadow", "unknown", null])("records and enters with mode %s", async mode => {
    m.control = { entry_gate_mode: mode }; expect((await runAutoEntry(snap(), "TSLA")).entered).toBeTruthy(); expect(m.submit).toHaveBeenCalledOnce();
    expect(m.shadow).not.toHaveBeenCalled(); // the Signal Feed's skip ledger is left for genuine skips
    expect(m.inserts[0].risk_snapshot).toMatchObject({ entryGate: { mode: "shadow", score: .8, threshold: .6, wouldSkip: true } });
  });
  it("enforces explicit enforce and preserves skip trail", async () => {
    m.control = { entry_gate_mode: "enforce" }; expect((await runAutoEntry(snap(), "TSLA")).skipped).toContain("entry scorer:"); expect(m.submit).not.toHaveBeenCalled(); expect(m.shadow).toHaveBeenCalledOnce();
  });
  it("journals passing opinions", async () => {
    m.score.mockReturnValue({ prob: .2, threshold: .6, skip: false, legPct: null }); await runAutoEntry(snap(), "TSLA"); expect(m.shadow).not.toHaveBeenCalled(); expect(m.inserts[0].risk_snapshot).toMatchObject({ entryGate: { score: .2, wouldSkip: false } });
  });
  it("does not let ledger failure veto", async () => {
    m.shadow.mockRejectedValue(new Error("ledger offline")); expect((await runAutoEntry(snap(), "TSLA")).entered).toBeTruthy();
  });
  it("leaves the skip ledger free for a genuine skip after a shadow opinion", async () => {
    m.control = { entry_gate_mode: "shadow" }; await runAutoEntry(snap(), "TSLA");
    expect(m.shadow.mock.calls.every(call => !String(call[0]?.skipReason ?? "").includes("entry scorer"))).toBe(true);
  });
  it("journals shadow score failure and enters", async () => {
    m.score.mockImplementation(() => { throw new Error("score failed"); }); expect((await runAutoEntry(snap(), "TSLA")).entered).toBeTruthy(); expect(m.inserts[0].risk_snapshot).toMatchObject({ entryGate: { mode: "shadow", error: "score failed" } });
  });
  it("respects kill switch", async () => {
    m.control = { kill_switch: true }; expect((await runAutoEntry(snap(), "TSLA")).skipped).toBe("kill switch"); expect(m.score).not.toHaveBeenCalled(); expect(m.submit).not.toHaveBeenCalled();
  });
  it("respects risk gates", async () => {
    m.risk.mockReturnValue({ allowed: false, errors: ["buying power"] }); expect((await runAutoEntry(snap(), "TSLA")).skipped).toBe("buying power"); expect(m.submit).not.toHaveBeenCalled();
  });
  it("does not let scorer module loading failure veto a shadow entry", async () => {
    vi.resetModules();
    vi.doMock("@/lib/ml/entry-gate", () => { throw new Error("model unavailable"); });
    try {
      expect((await runAutoEntry(snap(), "TSLA")).entered).toBeTruthy();
      expect(m.inserts[0].risk_snapshot).toMatchObject({ entryGate: { mode: "shadow", error: expect.stringContaining("mocking a module") } });
    } finally {
      vi.doUnmock("@/lib/ml/entry-gate"); vi.resetModules();
    }
  });

});

describe("owner paper control and pacing", () => {
  const counted = { underlying: "NVDA", risk_snapshot: { strategy: "opening_range" } };
  it.each([400, 403, 422, 429, 499])("releases the exact pace reservation on definite broker refusal %s", async status => {
    m.submit.mockRejectedValue(new AlpacaHttpError("refused", status));
    expect((await runAutoEntry(snap(), "TSLA")).entered).toBeNull();
    expect(m.deletes).toEqual([{ table: "paper_entry_reservations", client_order_id: "velocity-auto-test" }]);
    expect(m.inserts).toEqual([]);
  });
  it.each([new Error("timeout"), new AlpacaHttpError("broker unavailable", 500)])("retains the pace reservation on ambiguous failure %s", async error => {
    m.submit.mockRejectedValue(error); await runAutoEntry(snap(), "TSLA"); expect(m.deletes).toEqual([]);
  });
  it("blocks all autonomous paper while paused or control unavailable", async () => {
    m.block.mockResolvedValue("entries paused by owner");
    expect((await runAutoEntry(snap(), "TSLA")).skipped).toContain("paused"); expect(m.submit).not.toHaveBeenCalled();
  });
  it("explore mode still skips over pace (owner call 2026-11-30) and shadow tracks it", async () => {
    m.paceRows = [counted, counted]; m.control = { paper_explore_all: true };
    expect((await runAutoEntry(snap(), "TSLA")).skipped).toContain("over pace: 2");
    expect(m.submit).not.toHaveBeenCalled(); expect(m.reserve).not.toHaveBeenCalled(); expect(m.shadow).toHaveBeenCalledOnce();
  });
  it("an explore entry counts toward the pace", async () => {
    m.paceRows = [counted, { underlying: "GOOGL", risk_snapshot: { strategy: "opening_drive", outsideBudget: true, budgetReason: "cooldown after a same-side stop-out" } }];
    m.control = { paper_explore_all: true };
    expect((await runAutoEntry(snap(), "TSLA")).skipped).toContain("over pace: 2"); expect(m.submit).not.toHaveBeenCalled();
  });
  it("non-explore skips over pace and shadow tracks it", async () => {
    m.paceRows = [counted, counted];
    expect((await runAutoEntry(snap(), "TSLA")).skipped).toContain("over pace: 2"); expect(m.submit).not.toHaveBeenCalled(); expect(m.shadow).toHaveBeenCalledOnce();
  });
  it("does not count twins, kickers, swarms or indexes", async () => {
    m.paceRows = [counted, ...[{ outsideBudget: true, dteTest: { role: "twin" } }, { strategy: "convexity-swarm" }, { strategy: "opening_range-kicker" }, { dteTest: { role: "twin" } }].map(risk_snapshot => ({ underlying: "NVDA", risk_snapshot })), { underlying: "SPX", risk_snapshot: { outsideBudget: true } }];
    expect((await runAutoEntry(snap(), "TSLA")).entered).toBeTruthy(); expect(m.reserve).toHaveBeenCalledOnce();
  });
  it("a concurrently reserved last slot skips, explore included", async () => {
    m.control = { paper_explore_all: true }; m.reserve.mockResolvedValue({ data: { allowed: false, count: 2 }, error: null });
    expect((await runAutoEntry(snap(), "TSLA")).skipped).toContain("over pace: 2"); expect(m.submit).not.toHaveBeenCalled();
  });
  it("an outside-budget explore entry reserves a pace slot before submitting", async () => {
    m.control = { paper_explore_all: true }; m.settings.mockResolvedValue({ autoEntriesEnabled: true, paperTradingEnabled: true, maxTradesPerDay: 0, maxSpreadPct: 20, minContractVolume: 50, allowedDte: [0, 1, 2] });
    expect((await runAutoEntry(snap(), "TSLA")).entered).toBeTruthy();
    expect(m.reserve).toHaveBeenCalledOnce(); expect(m.inserts[0].risk_snapshot).toMatchObject({ outsideBudget: true });
  });
  it("fails closed on missing pace RPC or journal read error", async () => {
    m.reserve.mockResolvedValue({ data: null, error: { message: "missing migration" } }); expect((await runAutoEntry(snap(), "TSLA")).skipped).toContain("reservation unavailable"); expect(m.submit).not.toHaveBeenCalled();
    m.paceError = { message: "query failed" }; expect((await runAutoEntry(snap(), "TSLA")).skipped).toContain("pace data unavailable");
  });
  it("does not apply equity pacing to SPY's separate index sleeve", async () => {
    m.paceRows = [counted, counted]; expect((await runAutoEntry(snap(), "SPY")).entered).toBeTruthy(); expect(m.reserve).not.toHaveBeenCalled();
  });
  it("checks pause again immediately before placement", async () => {
    m.block.mockResolvedValueOnce(null).mockResolvedValue("entries paused by owner");
    expect((await runAutoEntry(snap(), "TSLA")).skipped).toContain("paused"); expect(m.submit).not.toHaveBeenCalled();
  });
});


describe("companion orders honor a new daily control block", () => {
  const reason = "entries paused by owner";
  function contract(underlying: string, strike: number, expirationDate: string, dte: number) {
    return { ticker: `O:${underlying === "SPX" ? "SPXW" : underlying}${expirationDate.slice(2).replaceAll("-", "")}C${String(strike * 1000).padStart(8, "0")}`,
      underlying, strike, side: "call", expirationDate, dte, bid: .9, ask: 1, midpoint: .95, delta: .45, gamma: .002, theta: -1,
      eligible: true, rejectionReasons: [], spreadPct: 10, volume: 500, liquidityScore: 80, quoteUpdatedAt: Date.now() };
  }
  function snapshot(underlying = "SPX", twin = false, kicker = false): CommandCenter {
    const s = snap(); const primary = contract(underlying, 7300, twin ? "2026-11-24" : "2026-11-25", twin ? 0 : 1);
    s.signal!.contract = primary as any; s.contracts = [primary as any];
    if (twin) s.contracts.push(contract(underlying, 7300, "2026-11-25", 1) as any);
    if (kicker) s.contracts.push({ ...contract(underlying, 7400, primary.expirationDate, primary.dte), bid: .5, ask: .6, midpoint: .55, delta: .1 } as any);
    return s;
  }
  function chain() {
    const base = contract("SPX", 7300, "2026-11-25", 1);
    return [base, { ...base, ticker: base.ticker.replace("C", "P"), side: "put", delta: -.45 },
      { ...contract("SPX", 7350, "2026-11-25", 1), delta: .30 }];
  }
  it.each([reason, "entry control unavailable", "waiting for owner start"])("skips the twin after primary submission: %s", async block => {
    const s = snapshot("TSLA", true);
    m.block.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue(block);
    expect((await runAutoEntry(s, "TSLA")).entered).toBe(s.contracts[1].ticker);
    expect(m.submit).toHaveBeenCalledOnce();
    expect(createAlert).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ kind: "dte_test_failed", error: block }) }));
    expect(m.inserts).toHaveLength(1); expect(m.deletes).toEqual([]); expect(cancelPaperOrder).not.toHaveBeenCalled();
    expect(m.block.mock.calls.every(call => call[0] === s.signal!.generatedAt)).toBe(true);
  });
  it("rechecks after the twin and skips the SPX kicker without undoing the pair", async () => {
    const s = snapshot("SPX", true, true); m.chain.mockResolvedValue(chain());
    m.block.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue(reason);
    expect((await runAutoEntry(s, "SPX")).entered).toBeTruthy();
    expect(m.submit).toHaveBeenCalledTimes(2);
    expect(m.submit.mock.calls.map(call => call[0].symbol)).toEqual([s.contracts[1].ticker, s.contracts[0].ticker]);
    expect(m.inserts).toHaveLength(2); expect(m.deletes).toEqual([]);
  });
  it("checks control after the delta chain read, immediately before its order", async () => {
    const s = snapshot(); m.chain.mockResolvedValue(chain());
    m.block.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue(reason);
    expect((await runAutoEntry(s, "SPX")).entered).toBe(s.signal!.contract!.ticker);
    expect(m.chain).toHaveBeenCalledOnce(); expect(m.submit).toHaveBeenCalledOnce();
    expect(createAlert).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ kind: "delta_arm_skipped", reason }) }));
    expect(m.block.mock.calls[2]).toEqual([s.signal!.generatedAt]);
  });
  it("skips a delta arm with a hung control read without pretending an order was attempted", async () => {
    const s = snapshot(); m.chain.mockResolvedValue(chain());
    m.block.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockReturnValueOnce(new Promise(() => {}));
    const work = runAutoEntry(s, "SPX");
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await work).entered).toBeTruthy(); expect(m.submit).toHaveBeenCalledOnce();
    expect(createAlert).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ kind: "delta_arm_skipped", reason: "entry control unavailable (read timed out)" }) }));
    expect(findPaperOrderByClientId).not.toHaveBeenCalled(); expect(cancelPaperOrder).not.toHaveBeenCalled();
  });
  it("rechecks after the kicker and skips only the delta arm", async () => {
    const s = snapshot("SPX", false, true); m.chain.mockResolvedValue(chain());
    m.block.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue(reason);
    expect((await runAutoEntry(s, "SPX")).entered).toBeTruthy();
    expect(m.submit).toHaveBeenCalledTimes(2);
    expect(m.submit.mock.calls[1][0].clientOrderId).toContain("velocity-auto-lot-");
    expect(createAlert).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ kind: "delta_arm_skipped", reason }) }));
    expect(m.deletes).toEqual([]);
  });
});
