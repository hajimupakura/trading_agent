import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const m = vi.hoisted(() => ({
  claimResponse: "", monitor: null as any, rpcCalls: [] as any[], accounts: vi.fn(), instrument: vi.fn(), calendar: vi.fn(), throwTable: "", resultFailure: "", tickets: [] as any[], control: { data: { kill_switch: false }, error: null } as any,
  quote: {} as any, rpcError: null as any, place: vi.fn(), reconcile: vi.fn(), goal: vi.fn(), goalStatus: vi.fn(), journalError: null as any, journalUpdates: [] as any[],
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({
  rpc: async (name: string, args: any) => {
    m.rpcCalls.push({ name, args });
    if (m.rpcError) return { data: null, error: m.rpcError };
    if (name === "tg_claim_sell") {
      if (m.tickets.some(t => t.kind === "sell" && t.payload.occTicker === args.p_payload.occTicker && (t.status === "executing" || t.status === "executed"))) return { data: [], error: null };
      const ticket = { id: `sell-${m.tickets.length}`, kind: "sell", status: "executing", payload: args.p_payload, decided_at: new Date().toISOString(), result: { refId: args.p_ref, reconciliationPending: true } };
      m.tickets.push(ticket);
      return { data: [ticket], error: null };
    }
    if (name !== "tg_claim_buy") return { data: null, error: null };
    const ticket = m.tickets.find(t => t.id === args.p_id && t.status === "proposed");
    if (!ticket || m.tickets.some(t => t.status === "executing" && t.payload.ticker === ticket.payload.ticker)) return { data: [], error: null };
    for (const sibling of m.tickets.filter(t => t.family_id === ticket.family_id)) sibling.status = sibling.id === ticket.id ? "executing" : "cancelled";
    ticket.result = { claimToken: m.claimResponse === "other" ? "another-invocation" : args.p_claim_token };
    if (m.claimResponse === "reference") ticket.result.refId = "already-placing";
    if (m.claimResponse === "throw") throw new Error("claim response lost");
    if (m.claimResponse) return { data: null, error: m.claimResponse === "empty" ? null : { message: "claim response lost" } };
    return { data: [ticket], error: null };
  },
  from(table: string) {
    let update: any; const filters: Record<string, any> = {}; const q: any = {};
    const result = () => {
      if (table === m.throwTable) { m.throwTable = ""; throw new Error(`${table} read failed`); }
      if (table === "tg_tickets" && update?.result?.refId && m.resultFailure) {
        const mode = m.resultFailure; m.resultFailure = "";
        if (mode === "throw") throw new Error("reference write threw");
        return { data: null, error: { message: "reference write failed" } };
      }
      if (table === "rh_position_monitors") {
        if (update) Object.assign(m.monitor, update);
        return { data: m.monitor, error: null };
      }
      if (table === "position_manager_control") return m.control;
      if (table === "broker_connections") return { data: { user_id: "owner" }, error: null };
      if (table === "options_monitor_snapshots") return { data: { payload: { contracts: [m.quote] } }, error: null };
      if (table === "rh_entry_orders") { if (update) m.journalUpdates.push(update); return { data: null, error: m.journalError }; }
      const field = (row: any, key: string) => key.includes("->>") ? row[key.split("->>")[0]]?.[key.split("->>")[1]] : row[key];
      const ticket = m.tickets.find(t => Object.entries(filters).every(([key, value]) => field(t, key) === value || (field(t, key) == null && value === null)));
      if (update && ticket) Object.assign(ticket, update);
      return { data: ticket, error: null };
    };
    q.select = q.limit = () => q;
    q.eq = (key: string, value: any) => { filters[key] = value; return q; };
    q.is = (key: string) => { filters[key] = null; return q; };
    q.update = (value: any) => { update = value; return q; };
    q.insert = () => q;
    q.maybeSingle = async () => result();
    q.then = (resolve: any, reject: any) => Promise.resolve(result()).then(resolve, reject);
    return q;
  },
}) }));
vi.mock("@/lib/alerts/server", () => ({ createAlert: async () => undefined }));
vi.mock("@/lib/brokers/robinhood-trading", () => ({ BrokerOrderError: class BrokerOrderError extends Error { constructor(message: string, readonly stage: "review" | "place", readonly definite: boolean) { super(message); } },  getRobinhoodAccounts: m.accounts, resolveOptionInstrument: m.instrument, reviewAndPlaceOptionOrder: m.place, reconcileOptionOrder: m.reconcile }));
vi.mock("@/lib/market/calendar-server", () => ({ getMarketCalendar: m.calendar }));
vi.mock("@/lib/market/calendar", () => ({ buyBlockReason: () => null }));
vi.mock("@/lib/ops/goal-guard", () => ({ goalGuardBlocks: m.goal, goalStatus: m.goalStatus }));
import { executeBuyTicket, executeSell } from "./execute";
beforeEach(() => {
  vi.clearAllMocks();
  m.control = { data: { kill_switch: false }, error: null }; m.rpcError = null; m.journalError = null;
  m.claimResponse = ""; m.monitor = null; m.rpcCalls = []; m.journalUpdates = []; m.throwTable = ""; m.resultFailure = "";
  m.accounts.mockReset().mockResolvedValue([{ account_number: "agent", agentic_allowed: true }]);
  m.instrument.mockReset().mockResolvedValue({ id: "instrument" }); m.calendar.mockReset().mockResolvedValue({});
  m.quote = { ticker: "O:NVDA261130C00195500", bid: 1, ask: 1.2, midpoint: 1.1, quoteUpdatedAt: Date.now() };
  m.tickets = ["a", "b"].map(id => ({ id, kind: "buy", family_id: "family", source: "engine", status: "proposed", created_at: new Date().toISOString(), payload: { underlying: "NVDA", side: "call", ticker: m.quote.ticker, strike: 195.5, expirationDate: "2026-11-30", quantity: 2, cap: 500, askAtProposal: 1.2, maxDebit: 240, override: false } }));
  m.goal.mockResolvedValue(null); m.goalStatus.mockResolvedValue({ hit: false }); m.place.mockResolvedValue({ order: { id: "order" } }); m.reconcile.mockResolvedValue(null);
});
describe("human buy execution", () => {
  it.each(["error", "throw", "empty"])("releases our committed claim after a lost %s response", async mode => {
    m.claimResponse = mode;
    expect(await executeBuyTicket("a")).toContain("Tap Retry");
    const token = m.rpcCalls[0].args.p_claim_token;
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    expect(m.tickets[0]).toMatchObject({ status: "failed", result: { claimToken: token, retryable: true } });
    expect(m.tickets[1].status).toBe("cancelled");
    expect(m.place).not.toHaveBeenCalled();
    m.claimResponse = ""; m.tickets[0].status = "proposed";
    expect(await executeBuyTicket("a")).toContain("BUY submitted");
    expect(m.place).toHaveBeenCalledOnce();
  });
  it.each(["other", "reference"])("does not release an executing claim with %s ownership/reference", async mode => {
    m.claimResponse = mode;
    await executeBuyTicket("a");
    expect(m.tickets[0].status).toBe("executing");
    expect(m.tickets[0].result.retryable).toBeUndefined();
    expect(m.place).not.toHaveBeenCalled();
  });
  it.each(["calendar", "broker connection", "quote", "account", "instrument", "goal settings", "journal throw", "reference error", "reference throw"])("releases a clean %s failure and allows a later buy", async stage => {
    if (stage === "calendar") m.calendar.mockRejectedValueOnce(new Error("calendar unavailable"));
    if (stage === "broker connection") m.throwTable = "broker_connections";
    if (stage === "quote") m.throwTable = "options_monitor_snapshots";
    if (stage === "account") m.accounts.mockRejectedValueOnce(new Error("account unavailable"));
    if (stage === "instrument") m.instrument.mockRejectedValueOnce(new Error("instrument unavailable"));
    if (stage === "goal settings") m.goalStatus.mockRejectedValueOnce(new Error("settings unavailable"));
    if (stage === "journal throw") m.throwTable = "rh_entry_orders";
    if (stage.startsWith("reference")) m.resultFailure = stage.endsWith("throw") ? "throw" : "error";
    expect(await executeBuyTicket("a")).toContain("Retry");
    expect(m.tickets[0]).toMatchObject({ status: "failed", result: { retryable: true } });
    expect(m.tickets[0].result.refId).toBeUndefined();
    expect(m.place).not.toHaveBeenCalled(); expect(m.reconcile).not.toHaveBeenCalled();
    if (stage.startsWith("reference")) expect(m.journalUpdates).toContainEqual(expect.objectContaining({ status: "rejected", broker_response: expect.objectContaining({ noPlacementAttempted: true }) }));
    m.tickets.push({ ...m.tickets[0], id: "new", family_id: "new-family", status: "proposed" });
    expect(await executeBuyTicket("new")).toContain("BUY submitted"); expect(m.place).toHaveBeenCalledOnce();
  });
  it.each([undefined, NaN, Infinity, 0, -1])("expires a legacy/deploy-window ticket with maxDebit %s", async maxDebit => {
    m.tickets[0].payload.maxDebit = maxDebit;
    expect(await executeBuyTicket("a")).toContain("Tap Refresh or re-type");
    expect(m.tickets[0].status).toBe("expired"); expect(m.place).not.toHaveBeenCalled(); expect(m.accounts).not.toHaveBeenCalled();
  });
  it("allows an explicit limit on a legacy ticket", async () => {
    delete m.tickets[0].payload.maxDebit; m.tickets[0].payload.limitPrice = 1.23;
    expect(await executeBuyTicket("a")).toContain("BUY submitted"); expect(m.place.mock.calls[0][1].limitPrice).toBe(1.23);
  });
  it("resolves the instrument before saving a reference and saves it before placement", async () => {
    m.instrument.mockImplementation(async () => { expect(m.tickets[0].result).toEqual({ claimToken: expect.any(String) }); return { id: "instrument" }; });
    m.place.mockImplementation(async () => { expect(m.tickets[0].result).toMatchObject({ refId: expect.any(String), reconciliationPending: true }); return { order: { id: "order" } }; });
    await executeBuyTicket("a"); expect(m.tickets[0].status).toBe("executed");
  });

  it("delegates sibling claims atomically and places once under concurrent taps/redelivery", async () => {
    await Promise.all([executeBuyTicket("a"), executeBuyTicket("b"), executeBuyTicket("a")]);
    expect(m.place).toHaveBeenCalledOnce(); expect(m.tickets[1].status).toBe("cancelled");
  });
  it("fails closed without the claim migration", async () => {
    m.rpcError = { message: "function missing" }; expect(await executeBuyTicket("a")).toContain("claim unavailable"); expect(m.place).not.toHaveBeenCalled();
  });
  it("refuses kill-switch reads and offers Retry before any placement", async () => {
    m.control = { data: null, error: { message: "read failed" } }; expect(await executeBuyTicket("a")).toContain("Retry"); expect(m.place).not.toHaveBeenCalled(); expect(m.tickets[0].result).toMatchObject({ retryable: true });
  });
  it("refuses a goal read error and offers Retry", async () => {
    m.goal.mockRejectedValue(new Error("read failed")); expect(await executeBuyTicket("a")).toContain("Retry"); expect(m.place).not.toHaveBeenCalled();
  });
  it("honors @limit while preserving the cap and blown-ask refusal", async () => {
    m.tickets[0].payload.limitPrice = 1.23; await executeBuyTicket("a"); expect(m.place.mock.calls[0][1].limitPrice).toBe(1.23);
  });
  it.each(["stale", "blown ask", "over cap", "kill switch", "journal"])("refuses %s", async reason => {
    if (reason === "stale") m.quote.quoteUpdatedAt = Date.now() - 600_001;
    if (reason === "blown ask") m.quote.ask = 2.41;
    if (reason === "over cap") m.tickets[0].payload.limitPrice = 3;
    if (reason === "kill switch") m.control.data.kill_switch = true;
    if (reason === "journal") m.journalError = { message: "write failed" };
    await executeBuyTicket("a"); expect(m.place).not.toHaveBeenCalled();
  });
  it("reconciles ambiguous placement by ref_id without placing twice", async () => {
    m.place.mockRejectedValue(new Error("timeout")); m.reconcile.mockImplementation(async (_u, _a, ref) => ({ id: "accepted", ref_id: ref, state: "queued" }));
    expect(await executeBuyTicket("a")).toContain("found by reference");
    expect(m.reconcile.mock.calls[0][2]).toBe(m.place.mock.calls[0][1].refId); expect(m.tickets[0].status).toBe("executed");
    await executeBuyTicket("b"); expect(m.place).toHaveBeenCalledOnce();
  });
  it("a refused REVIEW (e.g. not enough buying power) fails cleanly and does not lock the contract", async () => {
    const { BrokerOrderError } = await import("@/lib/brokers/robinhood-trading");
    m.place.mockRejectedValue(new BrokerOrderError("insufficient buying power", "review", true));
    expect(await executeBuyTicket("a")).toContain("refused the order at review");
    expect(m.tickets[0].status).toBe("failed");
    expect(m.reconcile).not.toHaveBeenCalled();
  });
  it("a definite placement refusal with no order on file fails cleanly", async () => {
    const { BrokerOrderError } = await import("@/lib/brokers/robinhood-trading");
    m.place.mockRejectedValue(new BrokerOrderError('Robinhood tool place_option_order failed: "market closed"', "place", true));
    m.reconcile.mockResolvedValue(null);
    expect(await executeBuyTicket("a")).toContain("rejected the order");
    expect(m.tickets[0].status).toBe("failed");
  });
  it("locks unknown outcomes and blocks a new confirm for the same contract", async () => {
    m.place.mockRejectedValue(new Error("timeout")); expect(await executeBuyTicket("a")).toContain("UNKNOWN"); expect(m.tickets[0].status).toBe("executing");
    m.tickets.push({ ...m.tickets[0], id: "new", family_id: "new-family", status: "proposed" }); await executeBuyTicket("new"); expect(m.place).toHaveBeenCalledOnce();
  });
  it.each(["rejected", "cancelled", "canceled", "failed", "expired"])("fails a reconciled %s order instead of confirming a buy", async state => {
    m.place.mockRejectedValue(new Error("timeout")); m.reconcile.mockResolvedValue({ id: "order", state });
    expect(await executeBuyTicket("a")).toContain(`order ${state}`);
    expect(m.tickets[0]).toMatchObject({ status: "failed", result: { state } });
    expect(m.journalUpdates).toContainEqual({ status: "rejected", broker_response: { id: "order", state } });
    expect(m.place).toHaveBeenCalledOnce();
  });
  it.each(["confirmed", "partially_filled", "filled"])("confirms a reconciled %s order", async state => {
    m.place.mockRejectedValue(new Error("timeout")); m.reconcile.mockResolvedValue({ order: { id: "order", status: state } });
    expect(await executeBuyTicket("a")).toContain("found by reference"); expect(m.tickets[0].status).toBe("executed");
  });
  it.each([undefined, "unrecognized"])("keeps a found order with state %s locked as uncertain", async state => {
    m.place.mockRejectedValue(new Error("timeout")); m.reconcile.mockResolvedValue({ id: "order", state });
    expect(await executeBuyTicket("a")).toContain("UNKNOWN");
    expect(m.tickets[0]).toMatchObject({ status: "executing", result: { reconciliationPending: true, refId: expect.any(String) } });
  });
  it("engine authorizations never exceed their maximum debit", async () => {
    m.tickets[0].payload.maxDebit = 200; await executeBuyTicket("a"); expect(m.place.mock.calls[0][1].limitPrice).toBe(1);
  });
});

describe("human sell uncertainty", () => {
  const occ = "O:NVDA261130C00195500";
  beforeEach(() => {
    m.tickets = [];
    m.monitor = { user_id: "owner", status: "monitoring", quantity: 3, latest_bid: 1.1,
      updated_at: new Date().toISOString(), account_number: "agent", option_id: "instrument", chain_symbol: "NVDA" };
  });
  it("saves the claim reference before placement and passes it as the broker reference", async () => {
    m.place.mockImplementation(async (_user, input) => {
      expect(m.tickets[0]).toMatchObject({ status: "executing", result: { refId: input.refId, reconciliationPending: true } });
      expect(m.rpcCalls[0].args.p_ref).toBe(input.refId);
      return { order: { id: "order" } };
    });
    expect(await executeSell(occ, 1)).toContain("SELL submitted");
    expect(m.tickets[0].status).toBe("executed");
    expect(m.monitor.status).toBe("manual_hold");
  });
  it.each(["timeout", "network failure", "Robinhood MCP failed (500)", "unknown"])("keeps %s locked across duplicate sell callbacks", async message => {
    m.place.mockRejectedValue(new Error(message));
    expect(await executeSell(occ, 1)).toContain("UNKNOWN");
    expect(m.tickets[0]).toMatchObject({ status: "executing", result: { refId: expect.any(String), reconciliationPending: true } });
    expect(m.reconcile).toHaveBeenCalledWith("owner", "agent", m.tickets[0].result.refId);
    expect(await executeSell(occ, 1)).toContain("already in flight");
    expect(m.place).toHaveBeenCalledOnce();
  });
  it("keeps a response without an order id locked", async () => {
    m.place.mockResolvedValue({ order: {} });
    expect(await executeSell(occ, 1)).toContain("UNKNOWN");
    expect(m.tickets[0].status).toBe("executing");
  });
  it.each(["rejected", "cancelled", "failed", "expired"])("releases an explicit broker %s response", async state => {
    m.place.mockResolvedValue({ order: { state } });
    await executeSell(occ, 1);
    expect(m.tickets[0]).toMatchObject({ status: "failed", result: { state, reconciliationPending: false } });
    m.place.mockResolvedValue({ order: { id: "retry" } });
    expect(await executeSell(occ, 1)).toContain("SELL submitted");
    expect(m.place).toHaveBeenCalledTimes(2);
  });
  it("releases a definite broker refusal after one read-only check finds no order", async () => {
    const { BrokerOrderError } = await import("@/lib/brokers/robinhood-trading");
    m.place.mockRejectedValue(new BrokerOrderError("Robinhood MCP failed (422)", "place", true));
    m.reconcile.mockResolvedValue(null);
    expect(await executeSell(occ, 1)).toContain("rejected the sell");
    expect(m.tickets[0].status).toBe("failed");
    expect(m.reconcile).toHaveBeenCalledTimes(1);
  });
  it("a failed review never placed anything: clean failure, no reconciliation", async () => {
    const { BrokerOrderError } = await import("@/lib/brokers/robinhood-trading");
    m.place.mockRejectedValue(new BrokerOrderError("insufficient buying power", "review", true));
    expect(await executeSell(occ, 1)).toContain("refused the sell at review");
    expect(m.tickets[0].status).toBe("failed");
    expect(m.reconcile).not.toHaveBeenCalled();
  });
  it("an ambiguous placement error stays locked when nothing is found", async () => {
    const { BrokerOrderError } = await import("@/lib/brokers/robinhood-trading");
    m.place.mockRejectedValue(new BrokerOrderError("Robinhood MCP failed (502)", "place", false));
    m.reconcile.mockResolvedValue(null);
    expect(await executeSell(occ, 1)).toContain("UNKNOWN");
    expect(m.tickets[0].status).toBe("executing");
  });
  it.each(["queued", "filled", "rejected"])("reconciles an ambiguous sell as %s without another placement", async state => {
    m.place.mockRejectedValue(new Error("timeout"));
    m.reconcile.mockResolvedValue({ id: "found", state });
    expect(await executeSell(occ, 1)).toContain("found by reference");
    expect(m.tickets[0]).toMatchObject({ status: state === "rejected" ? "failed" : "executed", result: { state, reconciliationPending: false } });
    expect(m.place).toHaveBeenCalledOnce();
  });
  it("keeps the lock if the immediate reconciliation fails", async () => {
    m.place.mockRejectedValue(new Error("timeout")); m.reconcile.mockRejectedValue(new Error("network"));
    expect(await executeSell(occ, 1)).toContain("UNKNOWN");
    expect(m.tickets[0].status).toBe("executing");
  });
});

describe("stale-claim backstop (final review, 2026-11-30)", () => {
  it("never places when the claim was released before the reference was saved", async () => {
    m.instrument.mockImplementation(async () => { m.tickets[0].status = "failed"; m.tickets[0].result = { reason: "stale claim released", retryable: true }; return { id: "instrument" }; });
    const reply = await executeBuyTicket("a");
    expect(reply).toContain("no order placed");
    expect(m.place).not.toHaveBeenCalled();
    expect(m.tickets[0].status).toBe("failed");
    expect(m.journalUpdates.at(-1)).toMatchObject({ status: "rejected", broker_response: { noPlacementAttempted: true } });
  });
  it("keeps the claim token beside the saved reference", async () => {
    m.place.mockImplementation(async () => { expect(m.tickets[0].result).toMatchObject({ claimToken: expect.any(String), refId: expect.any(String), reconciliationPending: true }); return { order: { id: "order" } }; });
    await executeBuyTicket("a");
    expect(m.place).toHaveBeenCalledOnce();
  });
});
