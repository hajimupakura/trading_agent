import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ expire: vi.fn(), dispatch: vi.fn() }));
vi.mock("./propose", () => ({ expireTelegramCards: m.expire, dispatchTelegramCandidates: m.dispatch }));
import { runTelegramCardsStep } from "./cards-step";
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-30T15:00:00Z"));
  m.expire.mockReset().mockResolvedValue(undefined); m.dispatch.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
describe("monitor Telegram card step", () => {
  it("runs expiry then dispatch with the same eight-second deadline", async () => {
    const now = Date.now(); await runTelegramCardsStep(now);
    expect(m.expire).toHaveBeenCalledWith(now + 8_000); expect(m.dispatch).toHaveBeenCalledWith(now + 8_000);
    expect(m.expire.mock.invocationCallOrder[0]).toBeLessThan(m.dispatch.mock.invocationCallOrder[0]);
  });
  it("stops after eight seconds even if expiry hangs, and never starts dispatch later", async () => {
    let release!: () => void; m.expire.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    const work = runTelegramCardsStep(Date.now());
    await vi.advanceTimersByTimeAsync(8_000); await work;
    expect(m.dispatch).not.toHaveBeenCalled(); release(); await vi.advanceTimersByTimeAsync(0);
    expect(m.dispatch).not.toHaveBeenCalled();
  });
  it("gives dispatch only the time left after expiry", async () => {
    m.expire.mockImplementation(() => new Promise(resolve => setTimeout(resolve, 4_000)));
    m.dispatch.mockReturnValue(new Promise(() => {}));
    const now = Date.now(); const work = runTelegramCardsStep(now);
    await vi.advanceTimersByTimeAsync(8_000); await work;
    expect(Date.now() - now).toBe(8_000); expect(m.dispatch).toHaveBeenCalledWith(now + 8_000);
  });
  it("shortens the cap to preserve the paper entry window on a slow tick", async () => {
    const now = Date.now(); m.expire.mockReturnValue(new Promise(() => {}));
    const work = runTelegramCardsStep(now - 35_000);
    await vi.advanceTimersByTimeAsync(1_000); await work;
    expect(m.expire).toHaveBeenCalledWith(now + 1_000); expect(m.dispatch).not.toHaveBeenCalled();
  });
  it("skips all card work once the paper entry window is reached", async () => {
    await runTelegramCardsStep(Date.now() - 36_000);
    expect(m.expire).not.toHaveBeenCalled(); expect(m.dispatch).not.toHaveBeenCalled();
  });
});
