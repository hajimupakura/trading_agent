import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
import { planSpxBackfill, sessionLevels } from "./spx-bars";

// 2026-12-17 (EST, UTC-5): 09:30 ET = 14:30Z.
const at = (hh: number, mm: number) => Date.parse(`2026-12-17T${String(hh + 5).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00Z`);
const minutes = (fromH: number, fromM: number, count: number) => Array.from({ length: count }, (_, i) => at(fromH, fromM) + i * 60_000);

describe("SPX series gap repair", () => {
  it("fills the missing open from SPY x the measured ratio and never touches real samples", () => {
    const spy = minutes(9, 30, 60).map((t, i) => ({ t, close: 710 + i * 0.1 }));
    const spx = minutes(10, 10, 20).map(t => ({ t, price: spy.find(bar => bar.t === t)!.close * 10.04 }));
    const plan = planSpxBackfill({ spx, spy, untilMinute: 10 * 60 + 30 });
    expect(plan.ratio).toBeCloseTo(10.04, 6);
    expect(plan.rows).toHaveLength(40); // 09:30-10:09
    expect(plan.rows[0]).toEqual({ bar_time: new Date(at(9, 30)).toISOString(), price: Math.round(710 * 10.04 * 100) / 100 });
    expect(plan.rows.some(row => Date.parse(row.bar_time) >= at(10, 10))).toBe(false);
  });
  it("uses the fallback ratio for a session with no SPX samples at all, and does nothing without one", () => {
    const spy = minutes(9, 30, 10).map(t => ({ t, close: 700 }));
    expect(planSpxBackfill({ spx: [], spy, untilMinute: 960, fallbackRatio: 10 }).rows).toHaveLength(10);
    expect(planSpxBackfill({ spx: [], spy, untilMinute: 960 }).rows).toEqual([]);
  });
  it("calls a session complete only when it runs open to close", () => {
    const full = minutes(9, 30, 390).map((t, i) => ({ t, price: 7000 + i }));
    expect(sessionLevels(full)).toEqual({ high: 7389, low: 7000, close: 7389, complete: true });
    const truncated = minutes(9, 30, 113).map((t, i) => ({ t, price: 6900 + i })); // 12/16: samples stopped 11:22
    expect(sessionLevels(truncated)?.complete).toBe(false);
    expect(sessionLevels(truncated.slice(0, 20))).toBeNull();
  });
});
