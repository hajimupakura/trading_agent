import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const m = vi.hoisted(() => ({ data: null as any, error: null as any }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: () => { const q: any = {}; q.select = q.eq = () => q; q.single = async () => ({ data: m.data, error: m.error }); return q; } }) }));
import { autonomousEntryBlock } from "./server";
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-30T15:00:00Z")); m.error = null; m.data = { entry_control: {} }; });
import { afterEach } from "vitest";
afterEach(() => vi.useRealTimers());
describe("autonomous control failures", () => {
  it("defaults yesterday to today's 9:45 unpaused setting", async () => { m.data.entry_control = { day: "2026-11-29", paused: true, startMinute: 930 }; expect(await autonomousEntryBlock()).toBeNull(); });
  it("fails closed on missing migration, row, or malformed today setting", async () => {
    m.error = { message: "column missing" }; expect(await autonomousEntryBlock()).toContain("unavailable");
    m.error = null; m.data = null; expect(await autonomousEntryBlock()).toContain("unavailable");
    m.data = { entry_control: { day: "2026-11-30" } }; expect(await autonomousEntryBlock()).toContain("unavailable");
  });
  it("drops pre-resume fires instead of replaying the queue", async () => {
    m.data.entry_control = { day: "2026-11-30", paused: false, startMinute: 585, resumeAfter: Date.now() };
    expect(await autonomousEntryBlock(Date.now() - 1)).toContain("pre-resume");
    expect(await autonomousEntryBlock(Date.now())).toBeNull();
  });
  it("blocks paused and pre-start autonomous entries", async () => {
    m.data.entry_control = { day: "2026-11-30", paused: true, startMinute: 585 }; expect(await autonomousEntryBlock()).toContain("paused");
    m.data.entry_control = { day: "2026-11-30", paused: false, startMinute: 630 }; expect(await autonomousEntryBlock()).toContain("10:30");
  });
});
