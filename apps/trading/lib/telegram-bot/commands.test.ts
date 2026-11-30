import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const m = vi.hoisted(() => ({ contracts: [] as any[], rows: [] as any[], inserts: [] as any[], text: vi.fn(), card: vi.fn(), reply: {} as any }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from(table: string) {
  let inserting = false; const q: any = {};
  q.select = q.eq = q.in = q.order = q.limit = q.update = () => q;
  q.insert = (row: any) => { m.inserts.push(row); inserting = true; return q; };
  const result = () => ({ data: table === "options_monitor_snapshots" ? { payload: { contracts: m.contracts } } : table === "tg_tickets" ? inserting ? { id: "ticket" } : { payload: m.reply } : m.rows, error: null });
  q.maybeSingle = q.single = async () => result(); q.then = (resolve: any) => Promise.resolve(result()).then(resolve); return q;
} }) }));
vi.mock("./api", () => ({ sendText: m.text, sendWithButtons: m.card }));
vi.mock("./execute", () => ({ rhUserId: async () => "owner" }));
vi.mock("@/lib/entry-control/server", () => ({ entryControlCommand: async () => null }));
vi.mock("@/lib/settings/risk-settings", () => ({ loadRiskSettings: async () => ({ rhMaxTradeDebit: 500, rhMaxTradeDebitSpx: 2000 }) }));
import { handleCommand } from "./commands";
beforeEach(() => {
  vi.clearAllMocks(); m.inserts = []; m.card.mockResolvedValue(42);
  m.reply = { underlying: "NVDA", strike: 195.5, side: "call", expirationDate: "2026-11-30" };
  m.contracts = [0, 1].map(i => ({ ticker: `O:NVDA2611${30 + i}C00195500`, underlying: "NVDA", side: "call", strike: 195.5, expirationDate: i ? "2026-12-01" : "2026-11-30", dte: i, bid: 1, ask: 1.2, spreadPct: 18, quoteUpdatedAt: Date.now() }));
  m.rows = ["NVDA", "SPY"].map(root => ({ occ_ticker: `O:${root}261130C00195500`, strike: 195.5, option_type: "call", quantity: 2, latest_bid: 1, entry_price: 1.1 }));
});
describe("command confirmations", () => {
  it("stores @limit and shows its actual debit", async () => {
    await handleCommand("buy 2 nvda 195.5c @1.23"); expect(m.inserts[0].payload).toMatchObject({ limitPrice: 1.23, maxDebit: 246, quantity: 2, underlying: "NVDA", strike: 195.5 });
    expect(m.card.mock.calls[0][0]).toContain("LIMIT $1.23"); expect(m.card.mock.calls[0][0]).toContain("Valid until");
  });
  it("checks the typed limit against the cap and requires explicit override", async () => {
    await handleCommand("buy 2 nvda 195.5c @3"); expect(m.inserts).toHaveLength(0); expect(m.text.mock.calls[0][0]).toContain("override");
    await handleCommand("buy 2 nvda 195.5c @3 override"); expect(m.inserts[0].payload).toMatchObject({ limitPrice: 3, override: true });
  });
  it("preserves the sell symbol so equal strikes on another name cannot match", async () => {
    await handleCommand("sell all nvda 195.5c"); expect(m.card.mock.calls[0][0]).toContain("NVDA"); expect(m.card.mock.calls[0][1][0][0].callback_data).toContain("NVDA");
  });
  it("inherits card context for a size-only reply and next expiry", async () => {
    await handleCommand("2", 12); expect(m.inserts[0].payload).toMatchObject({ underlying: "NVDA", strike: 195.5, quantity: 2, expirationDate: "2026-11-30" });
    await handleCommand("1 next", 12); expect(m.inserts[1].payload).toMatchObject({ underlying: "NVDA", quantity: 1, expirationDate: "2026-12-01" });
  });
  it("uses one default context regardless of which sibling the lookup returns", async () => {
    const defaultContext = { ...m.reply }; m.reply = { ...m.reply, strike: 190, expirationDate: "2026-12-01", replyContext: defaultContext };
    await handleCommand("2", 12); expect(m.inserts[0].payload).toMatchObject({ strike: 195.5, expirationDate: "2026-11-30" });
  });
  it("answers ambiguous replies with help, never a ticket", async () => {
    await handleCommand("make it two", 12); expect(m.inserts).toHaveLength(0); expect(m.text.mock.calls[0][0]).toContain("Reply with");
  });
  it("does not guess a nearby fractional strike", async () => {
    await handleCommand("buy 1 nvda 195c"); expect(m.inserts).toHaveLength(0); expect(m.text.mock.calls[0][0]).toContain("No live");
  });
});
