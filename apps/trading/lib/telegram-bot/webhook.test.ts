import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ buy: vi.fn(), sell: vi.fn(), command: vi.fn(), refresh: vi.fn(), edit: vi.fn(), seen: new Set<number>(), guardDown: false, nextId: 1 }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: () => ({ insert: async ({ update_id }: { update_id: number }) => {
  if (m.guardDown) return { error: { code: "XX000", message: "down" } };
  if (m.seen.has(update_id)) return { error: { code: "23505", message: "duplicate" } };
  m.seen.add(update_id); return { error: null };
} }) }) }));
vi.mock("./api", () => ({ answerCallback: async () => undefined, botChatId: () => "123", editMessage: m.edit, sendText: async () => undefined }));
vi.mock("./execute", () => ({ executeBuyTicket: m.buy, executeSell: m.sell, retryBuyTicket: m.buy, buyOutcomeButtons: async () => [], setHold: async () => "", skipTickets: async () => "" }));
vi.mock("./commands", () => ({ handleCommand: m.command }));
vi.mock("./propose", () => ({ refreshTelegramCard: m.refresh }));
import { POST } from "@/app/api/telegram/webhook/route";
const request = (body: any, secret = "secret") => new Request("http://localhost/api/telegram/webhook", { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret, "content-type": "application/json" }, body: JSON.stringify({ update_id: m.nextId++, ...body }) });
const callback = (chat: number, data: string) => ({ callback_query: { id: "callback", data, message: { chat: { id: chat }, message_id: 42, text: "card" } } });
import { afterEach } from "vitest";
beforeEach(() => { vi.clearAllMocks(); m.seen.clear(); m.guardDown = false; vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", "secret"); m.buy.mockResolvedValue("submitted"); m.refresh.mockResolvedValue("fresh card sent"); });
afterEach(() => vi.unstubAllEnvs());
describe("human-only webhook", () => {
  it("refuses absent/wrong secret and ignores non-owner callbacks", async () => {
    expect((await POST(request(callback(123, "cf:ticket"), "wrong"))).status).toBe(401);
    await POST(request(callback(456, "cf:ticket"))); expect(m.buy).not.toHaveBeenCalled();
    vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", ""); expect((await POST(request(callback(123, "cf:ticket")))).status).toBe(503);
  });
  it("executes only the specific owner-tapped ticket", async () => {
    await POST(request(callback(123, "cf:exact-ticket"))); expect(m.buy).toHaveBeenCalledWith("exact-ticket"); expect(m.sell).not.toHaveBeenCalled();
  });
  it("Refresh never calls an executor", async () => {
    await POST(request(callback(123, "rf:ticket"))); expect(m.refresh).toHaveBeenCalledWith("ticket"); expect(m.buy).not.toHaveBeenCalled(); expect(m.sell).not.toHaveBeenCalled();
  });
  it("passes reply message identity to confirmation parsing", async () => {
    await POST(request({ message: { chat: { id: 123 }, text: "2", reply_to_message: { message_id: 42 } } })); expect(m.command).toHaveBeenCalledWith("2", 42); expect(m.buy).not.toHaveBeenCalled();
  });
});

describe("at-most-once updates (final review, 2026-11-30)", () => {
  it("a redelivered sell callback never sells twice", async () => {
    const body = { update_id: 777, ...callback(123, "sn1:O:SPXW261201C07550000") };
    await POST(request(body)); await POST(request(body));
    expect(m.sell).toHaveBeenCalledOnce();
  });
  it("a redelivered typed command runs once", async () => {
    const body = { update_id: 778, message: { chat: { id: 123 }, text: "sell all spx" } };
    await POST(request(body)); await POST(request(body));
    expect(m.command).toHaveBeenCalledOnce();
  });
  it("executes nothing when the dedupe guard is unavailable", async () => {
    m.guardDown = true;
    await POST(request(callback(123, "cf:ticket")));
    expect(m.buy).not.toHaveBeenCalled();
  });
});
