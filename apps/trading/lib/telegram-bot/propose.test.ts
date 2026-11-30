import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandCenter, Signal } from "@/lib/options/types";
vi.mock("server-only", () => ({}));
const m = vi.hoisted(() => ({ upsert: vi.fn(), ticket: null as any, expired: [] as any[], candidates: [] as any[], snapshots: {} as any, rpc: vi.fn(), send: vi.fn(), edit: vi.fn(), block: vi.fn(), news: vi.fn(), calendar: vi.fn(), settings: vi.fn(), reads: [] as string[], updates: [] as any[] }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: (...args: any[]) => m.rpc(...args), from(table: string) {
  let underlying = "NVDA"; let action = "select"; let update: any; const filters: Record<string, any> = {}; const q: any = {};
  const result = () => {
    if (action === "select") m.reads.push(table);
    if (action === "update") {
      m.updates.push(update);
      if (table === "tg_tickets" && filters.tg_message_id != null) {
        for (const row of m.expired.filter(row => row.tg_message_id === filters.tg_message_id)) Object.assign(row, update);
      }
    }
    return { data: table === "profiles" ? { id: "owner" } : table === "options_monitor_snapshots" ? { payload: m.snapshots[underlying] } : table === "tg_tickets" && action === "select" ? m.expired.filter(row => !row.expiry_notified) : table === "tg_card_candidates" && action === "select" ? m.candidates : [], error: null };
  };
  q.select = q.in = q.lte = q.lt = q.not = q.limit = () => q;
  q.eq = (key: string, value: any) => { if (key === "underlying") underlying = value; filters[key] = value; return q; };
  q.upsert = (row: any) => ({ abortSignal: (abortSignal: AbortSignal) => m.upsert(row, abortSignal) });
  q.update = (row: any) => { action = "update"; update = row; return q; };
  q.delete = () => { action = "delete"; return q; };
  q.single = q.maybeSingle = async () => table === "tg_tickets" ? { data: m.ticket, error: null } : result(); q.then = (resolve: any) => Promise.resolve(result()).then(resolve); return q;
} }) }));
vi.mock("@/lib/settings/risk-settings", () => ({ loadRiskSettings: m.settings }));
vi.mock("@/lib/notify/telegram", () => ({ telegramConfigured: () => true }));
vi.mock("@/lib/entry-control/server", () => ({ autonomousEntryBlock: (...args: any[]) => m.block(...args) }));
vi.mock("@/lib/market/calendar-server", () => ({ getMarketCalendar: m.calendar }));
vi.mock("@/lib/market/calendar", () => ({ buyBlockReason: () => null }));
vi.mock("@/lib/news/market-news", () => ({ latestNewsFor: (...args: any[]) => m.news(...args) }));
vi.mock("./api", () => ({ sendWithButtons: m.send, editMessage: m.edit }));
import { dispatchTelegramCandidates, proposeTelegramTrade, refreshTelegramCard, expireTelegramCards } from "./propose";
function signal(underlying: string, confidence: number, generatedAt = Date.now()): Signal {
  const contract = { underlying, ticker: `O:${underlying}261130C00195500`, side: "call", expirationDate: "2026-11-30", strike: 195.5, bid: 1, ask: 1.2, delta: .45, eligible: true, quoteUpdatedAt: Date.now() };
  m.snapshots[underlying] = { contracts: [contract] };
  return { id: underlying, action: "enter_call", contract, generatedAt, confidence, setup: "opening_range", reasons: ["fire"] } as unknown as Signal;
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-30T15:00:00Z")); vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", "test"); vi.clearAllMocks(); m.candidates = []; m.snapshots = {}; m.updates = []; m.ticket = null; m.expired = [];
  m.upsert.mockReset().mockImplementation(async row => { m.candidates.push({ signal: row.signal }); return { error: null }; });
  m.edit.mockResolvedValue(true); m.block.mockResolvedValue(null); m.send.mockResolvedValue(42); m.news.mockResolvedValue(null);
  m.reads = []; m.calendar.mockResolvedValue({}); m.settings.mockResolvedValue({ rhMaxTradeDebit: 500, rhMaxTradeDebitSpx: 2000 });
  m.rpc.mockImplementation(async (name, args) => ({ data: name === "tg_card_pace_open" ? true : name === "tg_reserve_card" ? args.p_options.map((payload: any, i: number) => ({ id: `ticket-${i}`, created_at: new Date().toISOString(), payload })) : [], error: null }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
describe("post-scan card dispatch", () => {
  it("bounds a hung scan-time control read to 1.5 seconds and never resumes the write", async () => {
    let release!: (value: any) => void;
    m.block.mockReturnValue(new Promise(resolve => { release = resolve; }));
    let done = false;
    const proposal = proposeTelegramTrade(signal("NVDA", 90), {} as CommandCenter).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1_499); expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1); await proposal; expect(done).toBe(true);
    release(null); await vi.advanceTimersByTimeAsync(0);
    expect(m.upsert).not.toHaveBeenCalled(); expect(m.candidates).toEqual([]);
  });
  it("shares the 1.5-second scan budget between controls and a hung candidate write", async () => {
    m.block.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(null), 1_000)));
    m.upsert.mockReturnValue(new Promise(() => {}));
    let done = false;
    const proposal = proposeTelegramTrade(signal("NVDA", 90), {} as CommandCenter).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1_499); expect(done).toBe(false);
    expect(m.upsert).toHaveBeenCalledOnce();
    const abortSignal = m.upsert.mock.calls[0][1] as AbortSignal;
    expect(abortSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1); await proposal;
    expect(done).toBe(true); expect(abortSignal.aborted).toBe(true); expect(m.candidates).toEqual([]);
  });
  it.each(["control", "write"])("swallows a scan-time %s failure", async stage => {
    if (stage === "control") m.block.mockRejectedValue(new Error("unavailable"));
    else m.upsert.mockRejectedValue(new Error("unavailable"));
    await expect(proposeTelegramTrade(signal("NVDA", 90), {} as CommandCenter)).resolves.toBeUndefined();
    expect(m.candidates).toEqual([]);
  });
  it("releases reserved cards when the deadline expires during news and starts no late delivery", async () => {
    m.candidates = [{ signal: signal("NVDA", 90) }];
    let release!: (value: any) => void;
    m.news.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const dispatch = expect(dispatchTelegramCandidates(Date.now() + 500)).rejects.toThrow("budget spent");
    await vi.advanceTimersByTimeAsync(500); await dispatch;
    expect(m.rpc.mock.calls.some(call => call[0] === "tg_reserve_card")).toBe(true);
    expect(m.updates).toContainEqual({ status: "failed", result: { reason: "delivery failed" } });
    expect(m.send).not.toHaveBeenCalled();
    release({ headline: "late news" }); await vi.advanceTimersByTimeAsync(0);
    expect(m.send).not.toHaveBeenCalled();
  });
  it("releases reserved cards on an exception after reservation", async () => {
    m.candidates = [{ signal: signal("NVDA", 90) }];
    m.block.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockRejectedValue(new Error("control failed"));
    await expect(dispatchTelegramCandidates()).rejects.toThrow("control failed");
    expect(m.updates).toContainEqual({ status: "failed", result: { reason: "delivery failed" } });
    expect(m.send).not.toHaveBeenCalled();
  });
  it("releases reserved cards after a hung delivery uses up its deadline", async () => {
    m.candidates = [{ signal: signal("NVDA", 90) }]; m.send.mockReturnValue(new Promise(() => {}));
    const dispatch = expect(dispatchTelegramCandidates(Date.now() + 500)).rejects.toThrow("budget spent");
    await vi.advanceTimersByTimeAsync(500); await dispatch;
    expect(m.send).toHaveBeenCalledOnce();
    expect(m.updates).toContainEqual({ status: "failed", result: { reason: "delivery failed" } });
  });
  it("keeps a successfully delivered reservation when later cleanup throws", async () => {
    m.candidates = [{ signal: signal("NVDA", 90) }];
    m.send.mockImplementation(async () => { vi.setSystemTime(Date.now() + 500); return 42; });
    await expect(dispatchTelegramCandidates(Date.now() + 500)).rejects.toThrow("budget spent");
    expect(m.send).toHaveBeenCalledOnce();
    expect(m.updates).not.toContainEqual({ status: "failed", result: { reason: "delivery failed" } });
  });
  it("does not resume preparation after a settings read exceeds its deadline", async () => {
    m.candidates = [{ signal: signal("NVDA", 90) }];
    let release!: (value: any) => void;
    m.settings.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const dispatch = expect(dispatchTelegramCandidates(Date.now() + 500)).rejects.toThrow("budget spent");
    await vi.advanceTimersByTimeAsync(500); await dispatch;
    release({ rhMaxTradeDebit: 500 }); await vi.advanceTimersByTimeAsync(0);
    expect(m.rpc.mock.calls.some(call => call[0] === "tg_reserve_card")).toBe(false);
    expect(m.send).not.toHaveBeenCalled();
  });
  it("records first, selects across names by confidence, and lists other fires", async () => {
    await proposeTelegramTrade(signal("NVDA", 75), {} as CommandCenter); await proposeTelegramTrade(signal("MU", 90), {} as CommandCenter);
    expect(m.send).not.toHaveBeenCalled(); await dispatchTelegramCandidates();
    expect(m.rpc.mock.calls.find(c => c[0] === "tg_reserve_card")![1].p_signal.contract.underlying).toBe("MU"); expect(m.send).toHaveBeenCalledOnce();
    expect(m.send.mock.calls[0][0]).toContain("Also firing: NVDA call (75)"); expect(m.send.mock.calls[0][0]).toContain("quote age");
    expect(m.send.mock.calls[0][1].flat().every((b: any) => Buffer.byteLength(b.callback_data) <= 64)).toBe(true);
  });
  it("dispatches SPX separately and drops stale candidates", async () => {
    m.candidates = [{ signal: signal("NVDA", 75) }, { signal: signal("MU", 100, Date.now() - 120_000) }, { signal: signal("SPX", 90) }];
    await dispatchTelegramCandidates(); expect(m.send).toHaveBeenCalledTimes(2); expect(m.rpc.mock.calls.filter(c => c[0] === "tg_reserve_card").map(c => c[1].p_signal.contract.underlying)).toEqual(["SPX", "NVDA"]);
  });
  it.each([false, null])("skips all non-SPX preparation when the pace preflight returns %s", async paceOpen => {
    m.candidates = ["NVDA", "MU", "TSLA"].map(name => ({ signal: signal(name, 90) }));
    m.rpc.mockResolvedValue({ data: paceOpen, error: null }); await dispatchTelegramCandidates();
    expect(m.rpc).toHaveBeenCalledOnce(); expect(m.rpc).toHaveBeenCalledWith("tg_card_pace_open");
    expect(m.calendar).not.toHaveBeenCalled(); expect(m.settings).not.toHaveBeenCalled();
    expect(m.reads).toEqual(["tg_card_candidates"]); expect(m.send).not.toHaveBeenCalled();
  });
  it("allows SPX through a closed global pace", async () => {
    m.candidates = [{ signal: signal("SPX", 90) }, { signal: signal("NVDA", 90) }];
    const normal = m.rpc.getMockImplementation()!;
    m.rpc.mockImplementation((name, args) => name === "tg_card_pace_open" ? Promise.resolve({ data: false, error: null }) : normal(name, args));
    await dispatchTelegramCandidates(); expect(m.send).toHaveBeenCalledOnce();
    expect(m.rpc.mock.calls.filter(c => c[0] === "tg_reserve_card").map(c => c[1].p_signal.contract.underlying)).toEqual(["SPX"]);
  });
  it.each([false, true])("returns before controls and preparation with no fresh candidates (stale=%s)", async stale => {
    if (stale) m.candidates = [{ signal: signal("NVDA", 90, Date.now() - 120_000) }];
    await dispatchTelegramCandidates(); expect(m.rpc).not.toHaveBeenCalled(); expect(m.block).not.toHaveBeenCalled();
    expect(m.calendar).not.toHaveBeenCalled(); expect(m.settings).not.toHaveBeenCalled();
  });
  it("does not send when paused, paced, or the reservation RPC is missing", async () => {
    m.candidates = [{ signal: signal("NVDA", 90) }]; m.block.mockResolvedValue("paused"); await dispatchTelegramCandidates(); expect(m.send).not.toHaveBeenCalled();
    m.block.mockResolvedValue(null); m.rpc.mockResolvedValue({ data: [], error: null }); await dispatchTelegramCandidates(); expect(m.send).not.toHaveBeenCalled();
    m.rpc.mockResolvedValue({ data: null, error: { message: "missing migration" } }); await dispatchTelegramCandidates(); expect(m.send).not.toHaveBeenCalled();
  });
  it("bounds even a hung news lookup to 800ms", async () => {
    m.candidates = [{ signal: signal("NVDA", 90) }]; m.news.mockReturnValue(new Promise(() => {}));
    const dispatch = dispatchTelegramCandidates(); await vi.advanceTimersByTimeAsync(799); expect(m.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); await dispatch; expect(m.send).toHaveBeenCalledOnce();
  });
  it("drops a fire that ages out while news is pending", async () => {
    m.candidates = [{ signal: signal("NVDA", 90, Date.now() - 119_500) }]; m.news.mockReturnValue(new Promise(() => {}));
    const dispatch = dispatchTelegramCandidates(); await vi.advanceTimersByTimeAsync(800); await dispatch;
    expect(m.send).not.toHaveBeenCalled();
  });
  it("honors a pause issued during card preparation", async () => {
    m.candidates = [{ signal: signal("NVDA", 90) }]; m.block.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue("paused");
    await dispatchTelegramCandidates(); expect(m.send).not.toHaveBeenCalled();
  });
  it("marks undelivered tickets failed so they cannot suppress later cards", async () => {
    m.candidates = [{ signal: signal("NVDA", 90) }]; m.send.mockRejectedValue(new Error("delivery failed")); await dispatchTelegramCandidates();
    expect(m.updates).toContainEqual({ status: "failed", result: { reason: "delivery failed" } });
  });
});

describe("expired card recovery", () => {
  it("edits at most three distinct messages even with a backlog and siblings", async () => {
    m.expired = Array.from({ length: 20 }, (_, i) => ({ id: `old-${i}`, tg_message_id: Math.floor(i / 2) + 1 }));
    await expireTelegramCards();
    expect(m.edit.mock.calls.map(call => call[0])).toEqual([1, 2, 3]);
    expect(m.expired.filter(row => row.expiry_notified)).toHaveLength(6);
  });
  it("spends at most four seconds on edits and shrinks the per-edit timeout", async () => {
    m.expired = [1, 2, 3, 4].map(id => ({ id: String(id), tg_message_id: id }));
    m.edit.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(false), 1500)));
    const sweep = expireTelegramCards();
    await vi.advanceTimersByTimeAsync(4_000); await sweep;
    expect(m.edit.mock.calls.map(call => call[3])).toEqual([4_000, 2_500, 1_000]);
    expect(m.expired.map(row => row.expiry_edit_attempts ?? 0)).toEqual([1, 1, 1, 0]);
  });
  it("bounds a hung edit by the remaining budget and starts no further edit", async () => {
    m.expired = [1, 2].map(id => ({ id: String(id), tg_message_id: id }));
    m.edit.mockReturnValue(new Promise(() => {}));
    const sweep = expireTelegramCards(Date.now() + 750);
    await vi.advanceTimersByTimeAsync(750); await sweep;
    expect(m.edit).toHaveBeenCalledOnce(); expect(m.edit.mock.calls[0][3]).toBe(750);
  });
  it("persists failures across ticks and gives up after three attempts per message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      m.expired = [{ id: "old", tg_message_id: 12 }, { id: "sibling", tg_message_id: 12 }];
      m.edit.mockResolvedValue(false);
      await expireTelegramCards(); await expireTelegramCards();
      expect(m.expired[0]).toMatchObject({ expiry_edit_attempts: 2 });
      expect(m.expired[0].expiry_notified).not.toBe(true);
      await expireTelegramCards(); await expireTelegramCards();
      expect(m.edit).toHaveBeenCalledTimes(3);
      expect(m.expired.every(row => row.expiry_notified && row.expiry_edit_attempts === 3)).toBe(true);
      expect(log).toHaveBeenCalledWith("tg expiry edit abandoned", 12, 3);
    } finally { log.mockRestore(); }
  });
  it("counts thrown edit failures toward the same persistent limit", async () => {
    m.expired = [{ id: "old", tg_message_id: 12, expiry_edit_attempts: 1 }];
    m.edit.mockRejectedValue(new Error("Telegram unavailable"));
    await expireTelegramCards(); expect(m.expired[0].expiry_edit_attempts).toBe(2);
  });
  it("Refresh reprices the same name and side even without a new engine fire", async () => {
    const s = signal("NVDA", 90); m.snapshots.NVDA = { ...m.snapshots.NVDA, asOf: Date.now(), market: { symbol: "NVDA" }, signal: null };
    m.ticket = { id: "old", status: "expired", kind: "buy", payload: { ...s.contract, signalId: "old-signal", setup: "opening_range" } };
    // Ticket payload uses underlying/side/expiry, never the SPX parser default.
    expect(await refreshTelegramCard("old")).toContain("Fresh card sent");
    expect(m.rpc.mock.calls[0][1]).toMatchObject({ p_refresh: "old", p_signal: { contract: { underlying: "NVDA", side: "call" } } });
  });
  it("Refresh refuses old snapshots without relabeling them as fresh", async () => {
    const s = signal("NVDA", 90); m.snapshots.NVDA = { ...m.snapshots.NVDA, asOf: Date.now() - 120_000, market: {} };
    m.ticket = { id: "old", payload: s.contract }; expect(await refreshTelegramCard("old")).toContain("No fresh NVDA snapshot"); expect(m.send).not.toHaveBeenCalled();
  });
  it("sweeps expired cards and replaces buttons with a non-executing Refresh", async () => {
    m.expired = [{ id: "old", tg_message_id: 12, card_text: "NVDA 195.5C" }];
    await expireTelegramCards(); expect(m.rpc).toHaveBeenCalledWith("tg_expire_cards");
    expect(m.edit.mock.calls[0][1]).toContain("Expired"); expect(m.edit.mock.calls[0][2]).toEqual([[{ text: "↻ Refresh", callback_data: "rf:old" }]]);
  });
});
