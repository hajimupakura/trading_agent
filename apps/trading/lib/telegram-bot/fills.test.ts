import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const m = vi.hoisted(() => ({
  tickets: [] as any[], journal: [] as any[], monitor: null as any, connected: true, configured: true,
  accounts: vi.fn(), reconcile: vi.fn(), place: vi.fn(), cancel: vi.fn(), send: vi.fn(), buttons: vi.fn(), claimError: false, journalError: false, hangTickets: false,
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from(table: string) {
  let update: any; let single = false;
  const filters: ((row: any) => boolean)[] = [];
  const field = (row: any, key: string) => key.includes("->>") ? row[key.split("->>")[0]]?.[key.split("->>")[1]] : row[key];
  const q: any = {};
  q.select = q.limit = q.order = () => q;
  q.eq = (key: string, value: any) => { filters.push(row => String(field(row, key)) === String(value)); return q; };
  q.in = (key: string, values: any[]) => { filters.push(row => values.includes(field(row, key))); return q; };
  q.is = (key: string) => { filters.push(row => field(row, key) == null); return q; };
  q.not = (key: string) => { filters.push(row => field(row, key) != null); return q; };
  q.lt = (key: string, value: any) => { filters.push(row => field(row, key) < value); return q; };
  q.gte = (key: string, value: any) => { filters.push(row => field(row, key) >= value); return q; };
  q.update = (value: any) => { update = value; return q; };
  const result = () => {
    if (table === "broker_connections") return { data: m.connected ? { user_id: "owner" } : null, error: null };
    if (table === "rh_position_monitors") return { data: m.monitor, error: null };
    if (table === "rh_entry_orders") {
      if (!m.journalError) m.journal.push(update);
      return { error: m.journalError ? { message: "unavailable" } : null };
    }
    if (update && m.claimError) return { data: null, error: { message: "unavailable" } };
    const rows = m.tickets.filter(row => filters.every(filter => filter(row)));
    if (update) for (const row of rows) Object.assign(row, update);
    const data = rows.map(row => ({ ...row, result: { ...row.result } }));
    return { data: single ? data[0] ?? null : data, error: null };
  };
  q.maybeSingle = () => { single = true; return Promise.resolve(result()); };
  q.then = (resolve: any, reject: any) => (m.hangTickets && table === "tg_tickets" ? new Promise(() => undefined) : Promise.resolve(result()).then(resolve, reject));
  return q;
} }) }));
vi.mock("@/lib/notify/telegram", () => ({ telegramConfigured: () => m.configured }));
vi.mock("./api", () => ({ sendText: m.send, sendWithButtons: m.buttons }));
vi.mock("@/lib/alerts/server", () => ({ createAlert: vi.fn() }));
vi.mock("@/lib/market/calendar-server", () => ({ getMarketCalendar: vi.fn() }));
vi.mock("@/lib/brokers/robinhood-trading", () => ({ BrokerOrderError: class BrokerOrderError extends Error { constructor(message: string, readonly stage: "review" | "place", readonly definite: boolean) { super(message); } }, 
  getRobinhoodAccounts: m.accounts, reconcileOptionOrder: m.reconcile, reviewAndPlaceOptionOrder: m.place, resolveOptionInstrument: vi.fn(),
}));
vi.mock("@/lib/brokers/robinhood", () => ({ callRobinhoodTool: m.cancel }));
import { notifyTelegramFills, reconcileTelegramBuys } from "./fills";

function ticket(ageMs = 61_000, extra: any = {}) {
  return { id: "ticket", kind: "buy", status: "executing", payload: { ticker: "O:NVDA261130C00195500" },
    decided_at: new Date(Date.now() - ageMs).toISOString(),
    result: { refId: "reference", reconciliationPending: true, debit: 240, limitPrice: 1.2 }, ...extra };
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-30T15:00:00Z")); vi.resetAllMocks();
  m.tickets = [ticket()]; m.journal = []; m.monitor = null; m.connected = true; m.configured = true; m.claimError = false; m.journalError = false;
  m.accounts.mockResolvedValue([{ account_number: "personal" }, { account_number: "agentic", agentic_allowed: "true" }]);
  m.reconcile.mockResolvedValue(null); m.send.mockResolvedValue(undefined); m.buttons.mockResolvedValue(123);
});
afterEach(() => vi.useRealTimers());

describe("uncertain Telegram buy recovery", () => {
  it.each(["queued", "unconfirmed", "confirmed", "pending", "pending_new", "pending_cancel", "pending_replace", "new", "accepted", "open", "partially_filled", "filled"])("resolves %s using the connected user's agentic account and preserves result context", async state => {
    m.reconcile.mockResolvedValue({ id: "order", state }); await reconcileTelegramBuys();
    expect(m.reconcile).toHaveBeenCalledOnce(); expect(m.reconcile).toHaveBeenCalledWith("owner", "agentic", "reference");
    expect(m.tickets[0]).toMatchObject({ status: "executed", result: { reconciliationPending: false, reconciled: true, state, debit: 240 } });
    expect(m.journal).toEqual([{ broker_response: { id: "order", state } }]);
  });
  it.each(["rejected", "canceled", "cancelled", "expired", "failed"])("fails %s and rejects the journal entry", async state => {
    m.reconcile.mockResolvedValue({ order: { id: "order", status: state } }); await reconcileTelegramBuys();
    expect(m.tickets[0]).toMatchObject({ status: "failed", result: { reconciliationPending: false, state } });
    expect(m.journal[0]).toMatchObject({ status: "rejected" }); expect(m.send).not.toHaveBeenCalled();
  });
  it("waits more than 60 seconds and ignores nonpending, missing-reference and unrelated tickets", async () => {
    m.tickets = [ticket(60_000), ticket(59_000), ticket(61_000, { kind: "other" }), ticket(61_000, { result: { reconciliationPending: false, refId: "r" } }), ticket(61_000, { result: { reconciliationPending: true } })];
    await reconcileTelegramBuys(); expect(m.reconcile).not.toHaveBeenCalled(); expect(m.accounts).not.toHaveBeenCalled();
  });
  it("polls at most once a minute across overlapping and repeated sweeps", async () => {
    await Promise.all([reconcileTelegramBuys(), reconcileTelegramBuys()]); expect(m.reconcile).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(59_999); await reconcileTelegramBuys(); expect(m.reconcile).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1); await reconcileTelegramBuys(); expect(m.reconcile).toHaveBeenCalledTimes(2);
    expect(m.tickets[0]).toMatchObject({ status: "executing", result: { reconciliationPending: true } });
    expect(m.place).not.toHaveBeenCalled(); expect(m.cancel).not.toHaveBeenCalled();
  });
  it("warns once after 30 minutes while retaining the lock and continuing read-only recovery", async () => {
    m.tickets = [ticket(30 * 60_000 - 1)]; await notifyTelegramFills(); expect(m.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000); await Promise.all([notifyTelegramFills(), notifyTelegramFills()]);
    expect(m.send).toHaveBeenCalledOnce(); expect(m.send.mock.calls[0][0]).toContain("NVDA261130C00195500");
    expect(m.send.mock.calls[0][0]).toContain("Reference reference"); expect(m.send.mock.calls[0][0]).toContain("Check Robinhood");
    await vi.advanceTimersByTimeAsync(60_000); await notifyTelegramFills(); expect(m.send).toHaveBeenCalledOnce();
    expect(m.tickets[0]).toMatchObject({ status: "executing", result: { unknownNotified: true, reconciliationPending: true } });
    expect(m.place).not.toHaveBeenCalled(); expect(m.cancel).not.toHaveBeenCalled();
  });
  it.each([null, { id: "order", state: "unrecognized" }])("keeps an uncertain result locked: %s", async order => {
    m.reconcile.mockResolvedValue(order); await reconcileTelegramBuys(); expect(m.tickets[0].status).toBe("executing"); expect(m.journal).toEqual([]);
  });
  it("keeps lookup failures locked and retries next minute", async () => {
    m.reconcile.mockRejectedValue(new Error("unavailable")); await reconcileTelegramBuys();
    expect(m.tickets[0].status).toBe("executing"); await vi.advanceTimersByTimeAsync(60_000);
    m.reconcile.mockResolvedValue({ id: "order", state: "filled" }); await reconcileTelegramBuys(); expect(m.tickets[0].status).toBe("executed");
  });
  it.each(["disconnected", "no agentic account", "account lookup failure", "claim error"])("does no broker lookup when %s", async failure => {
    if (failure === "disconnected") m.connected = false;
    if (failure === "no agentic account") m.accounts.mockResolvedValue([{ account_number: "personal" }]);
    if (failure === "account lookup failure") m.accounts.mockRejectedValue(new Error("unavailable"));
    if (failure === "claim error") m.claimError = true;
    await reconcileTelegramBuys(); expect(m.reconcile).not.toHaveBeenCalled(); expect(m.tickets[0].status).toBe("executing");
  });
  it("keeps recovery pending if the journal cannot be updated", async () => {
    m.journalError = true; m.reconcile.mockResolvedValue({ id: "order", state: "rejected" }); await reconcileTelegramBuys();
    expect(m.tickets[0]).toMatchObject({ status: "executing", result: { reconciliationPending: true } });
  });
  it("lets existing fill feedback report a recovered order even after 45 minutes", async () => {
    m.tickets = [ticket(50 * 60_000)]; m.reconcile.mockResolvedValue({ id: "order", state: "filled" });
    m.monitor = { quantity: 2, entry_price: 1.2, status: "monitoring" };
    expect(await notifyTelegramFills()).toEqual({ notified: 1 }); expect(m.send.mock.calls[0][0]).toContain("🎯 FILLED: 2×");
    await notifyTelegramFills(); expect(m.send).toHaveBeenCalledOnce();
  });
  it("recovers without Telegram configuration but does not send warnings", async () => {
    m.configured = false; m.reconcile.mockResolvedValue({ id: "order", state: "queued" }); await notifyTelegramFills();
    expect(m.tickets[0].status).toBe("executed"); expect(m.send).not.toHaveBeenCalled();
  });
});

describe("uncertain Telegram sell recovery", () => {
  beforeEach(() => {
    m.tickets = [ticket(61_000, { kind: "sell", payload: { occTicker: "O:NVDA261130C00195500" } })];
  });
  it("looks up the sell's saved placement account even when the current agentic account is unavailable", async () => {
    m.tickets[0].result.accountNumber = "sell-account";
    m.accounts.mockRejectedValue(new Error("account unavailable"));
    m.reconcile.mockResolvedValue({ id: "sell-order", state: "filled" });
    await notifyTelegramFills();
    expect(m.reconcile).toHaveBeenCalledWith("owner", "sell-account", "reference");
    expect(m.tickets[0].status).toBe("executed");
  });
  it.each(["queued", "confirmed", "partially_filled", "filled", "rejected", "cancelled", "expired", "failed"])("reconciles sell state %s without a buy journal or broker mutations", async state => {
    m.journalError = true; // Sells do not have rh_entry_orders rows.
    m.reconcile.mockResolvedValue({ id: "sell-order", state });
    await notifyTelegramFills();
    expect(m.tickets[0]).toMatchObject({ status: ["rejected", "cancelled", "expired", "failed"].includes(state) ? "failed" : "executed", result: { state, reconciliationPending: false } });
    expect(m.journal).toEqual([]); expect(m.place).not.toHaveBeenCalled(); expect(m.cancel).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled(); expect(m.buttons).not.toHaveBeenCalled();
  });
  it.each([null, { id: "sell-order", state: "unknown-state" }])("warns once after 30 minutes and keeps the sell lock for %s", async order => {
    m.tickets[0].decided_at = new Date(Date.now() - 30 * 60_000).toISOString();
    m.reconcile.mockResolvedValue(order);
    await Promise.all([notifyTelegramFills(), notifyTelegramFills()]);
    expect(m.send).toHaveBeenCalledOnce();
    expect(m.send.mock.calls[0][0]).toContain("Sell outcome still UNKNOWN: NVDA261130C00195500");
    expect(m.send.mock.calls[0][0]).toContain("Reference reference");
    await vi.advanceTimersByTimeAsync(60_000); await notifyTelegramFills();
    expect(m.send).toHaveBeenCalledOnce();
    expect(m.tickets[0]).toMatchObject({ status: "executing", result: { reconciliationPending: true, unknownNotified: true } });
    expect(m.place).not.toHaveBeenCalled(); expect(m.cancel).not.toHaveBeenCalled();
  });
});

describe("bounded reconciliation (final review, 2026-11-30)", () => {
  it("polls at most three tickets per sweep", async () => {
    m.tickets = [1, 2, 3, 4, 5].map(i => ({ ...ticket(61_000 + i), id: `t${i}`, result: { refId: `ref${i}`, reconciliationPending: true } }));
    m.reconcile.mockResolvedValue(null);
    await notifyTelegramFills();
    expect(m.reconcile).toHaveBeenCalledTimes(3);
  });
  it("a hung broker lookup cannot hold the tick past the deadline and keeps the lock", async () => {
    m.tickets = [ticket()];
    m.reconcile.mockImplementation(() => new Promise(() => undefined));
    const done = notifyTelegramFills(Date.now() + 5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(m.tickets[0].status).toBe("executing");
    expect(m.place).not.toHaveBeenCalled();
  });
  it("does no broker lookup once the deadline has passed", async () => {
    m.tickets = [ticket()];
    await notifyTelegramFills(Date.now() - 1);
    expect(m.reconcile).not.toHaveBeenCalled();
  });
  it("rotates the batch so permanently unknown references cannot starve a later ticket", async () => {
    m.tickets = [1, 2, 3, 4].map(i => ({ ...ticket(61_000 + (10 - i) * 1000), id: `t${i}`, result: { refId: `ref${i}`, reconciliationPending: true } }));
    m.reconcile.mockImplementation(async (_u: string, _a: string, ref: string) => ref === "ref4" ? { id: "order", state: "filled" } : null);
    await notifyTelegramFills();
    await vi.advanceTimersByTimeAsync(61_000);
    await notifyTelegramFills();
    expect(m.tickets.find(t => t.id === "t4").status).toBe("executed");
  });
  it("a hung database read cannot hold the tick past the deadline", async () => {
    m.tickets = [ticket()];
    m.hangTickets = true;
    let finished = false;
    const done = reconcileTelegramBuys(Date.now() + 2_000).then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(2_000);
    await done;
    expect(finished).toBe(true);
    expect(m.reconcile).not.toHaveBeenCalled();
    m.hangTickets = false;
  });
  it("uses the account saved with a buy reference instead of a broker account lookup", async () => {
    m.tickets = [{ ...ticket(), result: { refId: "reference", reconciliationPending: true, accountNumber: "saved-account" } }];
    m.reconcile.mockResolvedValue({ id: "order", state: "filled" });
    await notifyTelegramFills();
    expect(m.accounts).not.toHaveBeenCalled();
    expect(m.reconcile).toHaveBeenCalledWith("owner", "saved-account", "reference");
    expect(m.tickets[0].status).toBe("executed");
  });
});
