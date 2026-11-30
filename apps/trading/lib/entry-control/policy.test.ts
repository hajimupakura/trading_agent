import { describe, expect, it } from "vitest";
import { effectiveControl, controlBlock, etClock, parseControlCommand, countedEquityEntry, paperPaceReason } from "./policy";
describe("owner entry control", () => {
  it("resets a stale date every ET morning, including across DST", () => {
    for (const now of [new Date("2026-07-02T13:44:00Z"), new Date("2026-11-30T14:44:00Z")]) {
      const c = effectiveControl({ day: "2026-01-01", startMinute: 930, paused: true }, now);
      expect(c).toEqual({ day: etClock(now).day, startMinute: 585, paused: false });
      expect(controlBlock(c, now)).toContain("9:45");
      expect(controlBlock(c, new Date(now.getTime() + 60_000))).toBeNull();
    }
  });
  it("uses ET midnight rather than UTC midnight", () => {
    expect(etClock(new Date("2026-11-30T04:59:00Z")).day).toBe("2026-11-29");
    expect(etClock(new Date("2026-11-30T05:00:00Z")).day).toBe("2026-11-30");
  });
  it("honors pause and validates controls", () => {
    const now = new Date("2026-11-30T18:00:00Z");
    expect(controlBlock(effectiveControl({ day: "2026-11-30", startMinute: 570, paused: true }, now), now)).toContain("paused");
    expect(() => effectiveControl({ day: "2026-11-30", startMinute: 999, paused: false }, now)).toThrow();
  });
  it.each(["start 9:30", "start 09:45", "start 15:30", "pause", "/resume", "STATUS"])("parses %s", text => expect(parseControlCommand(text)).not.toBeNull());
  it.each(["start 9:29", "start 15:31", "start 10:60", "start 09:45 nope"])("refuses %s", text => expect(parseControlCommand(text)).toBeNull());
});
describe("paper pace classification", () => {
  it("counts only budget equity primaries", () => {
    expect(countedEquityEntry({ underlying: "NVDA", risk_snapshot: { strategy: "trend_continuation" } })).toBe(true);
    // Explore (outside-budget) primaries count since 2026-11-30.
    expect(countedEquityEntry({ underlying: "NVDA", risk_snapshot: { outsideBudget: true, budgetReason: "cooldown after a same-side stop-out" } })).toBe(true);
    for (const risk of [{ strategy: "convexity-swarm" }, { strategy: "opening_range-kicker" }, { dteTest: { role: "twin" } }]) expect(countedEquityEntry({ underlying: "NVDA", risk_snapshot: risk })).toBe(false);
    for (const underlying of ["SPX", "SPY"]) expect(countedEquityEntry({ underlying })).toBe(false);
  });
  it("permits two and tags the next with the exact observed count", () => {
    expect(paperPaceReason(1)).toBeNull();
    expect(paperPaceReason(2)).toBe("over pace: 2 entries in the last 20 minutes");
    expect(paperPaceReason(3)).toBe("over pace: 3 entries in the last 20 minutes");
  });
});
