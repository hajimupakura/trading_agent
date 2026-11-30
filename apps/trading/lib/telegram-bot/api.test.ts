import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { editMessage, sendWithButtons } from "./api";
beforeEach(() => {
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "test"); vi.stubEnv("TELEGRAM_CHAT_ID", "123");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ result: { message_id: 42 } }) }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe("Telegram request budgets", () => {
  it("passes the sweep's remaining budget to the edit request's abort signal", async () => {
    const signal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
    expect(await editMessage(42, "expired", [], 713)).toBe(true);
    expect(timeout).toHaveBeenCalledWith(713);
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal }));
  });
  it("passes the dispatch's remaining budget to delivery and keeps the default ceiling", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    expect(await sendWithButtons("card", [], 500)).toBe(42);
    await editMessage(42, "expired", [], 20_000);
    expect(timeout.mock.calls.map(call => call[0])).toEqual([500, 8_000]);
  });
});
