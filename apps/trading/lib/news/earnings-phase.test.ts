import { describe, expect, it } from "vitest";
import { MarketCalendar } from "@/lib/market/calendar";
import { dueSymbols, earningsPhase, inRefreshWindow, reactionSession, refreshHealth, secCategory, type SecEventRow } from "./earnings-phase";

const cal = new MarketCalendar(); // built-in NYSE table
const at = (iso: string) => new Date(iso);
const ev = (category: string, acceptedAt: string, items = "", accession = acceptedAt): SecEventRow => ({ category, form: "8-K", items, acceptedAt, accession });

describe("reaction session", () => {
  it("after the close -> next session (NVDA 2026-11-17 16:20 ET)", () => expect(reactionSession(cal, at("2026-11-17T21:20:51Z"))).toBe("2026-11-18"));
  it("pre-open -> same day (TSLA 09:04 ET)", () => expect(reactionSession(cal, at("2026-10-02T13:04:00Z"))).toBe("2026-10-02"));
  it("Friday after the close -> Monday", () => expect(reactionSession(cal, at("2026-12-04T21:30:00Z"))).toBe("2026-12-07"));
  it("Wednesday before Thanksgiving after close -> Friday", () => expect(reactionSession(cal, at("2026-11-25T21:30:00Z"))).toBe("2026-11-27"));
  it("half day: 13:30 ET is after the 13:00 close -> next session", () => expect(reactionSession(cal, at("2026-11-27T18:30:00Z"))).toBe("2026-11-30"));
});

describe("earnings phase", () => {
  const release = ev("E", "2026-11-17T21:20:51Z", "2.02,9.01");
  it("reaction day after the open", () => expect(earningsPhase([release], at("2026-11-18T15:00:00Z"), cal).phase).toBe("react"));
  it("drift counts sessions, skipping the holiday", () => {
    const r = earningsPhase([release], at("2026-11-27T15:00:00Z"), cal); // 18 react, 19,20,23,24,25 = 5 sessions, 27 = 6
    expect(r.sessionsSinceRelease).toBe(6); expect(r.phase).toBe("other");
    expect(earningsPhase([release], at("2026-11-20T15:00:00Z"), cal).phase).toBe("drift_2");
  });
  it("ignores a filing accepted after now", () => {
    const r = earningsPhase([release], at("2026-11-17T20:00:00Z"), cal);
    expect(r.phase).toBe("other"); expect(r.lastRelease).toBeNull();
  });
  it("counts unscheduled 8-Ks only since the prior close and before now", () => {
    const events = [ev("K", "2026-11-23T20:30:00Z", "5.02", "a"), ev("K", "2026-11-23T21:30:00Z", "8.01", "b"), ev("K", "2026-11-24T14:00:00Z", "1.01", "c"), ev("K", "2026-11-24T16:00:00Z", "7.01", "d")];
    const r = earningsPhase(events, at("2026-11-24T15:00:00Z"), cal);
    expect(r.news8k).toEqual({ count: 2, items: ["1.01", "8.01"] });
  });
  it("Form 144 over the prior 5 sessions, not today", () => {
    const events = [ev("S", "2026-11-16T15:00:00Z", "", "a"), ev("S", "2026-11-17T15:00:00Z", "", "b"), ev("S", "2026-11-23T15:00:00Z", "", "c"), ev("S", "2026-11-24T14:00:00Z", "", "d")];
    expect(earningsPhase(events, at("2026-11-24T15:00:00Z"), cal).form144Prior5).toBe(2); // 17,18,19,20,23 window
  });
});

describe("sec category", () => {
  it("buckets forms like the history export", () => {
    expect(secCategory("8-K", "2.02,9.01")).toBe("E");
    expect(secCategory("8-K", "5.02")).toBe("K");
    expect(secCategory("10-Q", "")).toBe("Q");
    expect(secCategory("144", "")).toBe("S");
    expect(secCategory("424B2", "")).toBe("O");
    expect(secCategory("SCHEDULE 13G/A", "")).toBe("H");
    expect(secCategory("DEF 14A", "")).toBeNull();
  });
});

describe("overlapping releases (study precedence)", () => {
  it("the oldest release still in its drift window labels the day", () => {
    const a = ev("E", "2026-11-17T21:20:00Z", "2.02", "a"); // reacts 11-18
    const b = ev("E", "2026-11-18T21:20:00Z", "2.02", "b"); // reacts 11-19
    const r = earningsPhase([a, b], at("2026-11-20T15:00:00Z"), cal);
    expect(r.phase).toBe("drift_2"); expect(r.lastRelease?.accession).toBe("a");
  });
  it("a release reacting today wins over an older drift", () => {
    const a = ev("E", "2026-11-17T21:20:00Z", "2.02", "a");
    const b = ev("E", "2026-11-19T21:20:00Z", "2.02", "b"); // reacts 11-20
    expect(earningsPhase([a, b], at("2026-11-20T15:00:00Z"), cal).phase).toBe("react");
  });
});

describe("filings refresh schedule", () => {
  it("runs on weekdays 06:20-17:35 ET only", () => {
    expect(inRefreshWindow(at("2026-11-30T11:20:00Z"))).toBe(true);   // Mon 06:20 ET
    expect(inRefreshWindow(at("2026-11-30T11:19:00Z"))).toBe(false);  // Mon 06:19 ET
    expect(inRefreshWindow(at("2026-11-30T22:35:00Z"))).toBe(true);   // Mon 17:35 ET
    expect(inRefreshWindow(at("2026-11-30T22:36:00Z"))).toBe(false);
    expect(inRefreshWindow(at("2026-11-28T15:00:00Z"))).toBe(false);  // Saturday
    expect(inRefreshWindow(at("2026-07-06T10:30:00Z"))).toBe(true);   // summer time: 06:30 EDT
  });
  it("a symbol is due when never tried or last tried over 50 minutes ago", () => {
    const now = Date.parse("2026-11-30T15:00:00Z");
    const last = new Map([["NVDA", now - 49 * 60_000], ["TSLA", now - 51 * 60_000], ["MU", NaN]]);
    expect(dueSymbols(["NVDA", "TSLA", "MU", "AAPL"], last, now)).toEqual(["TSLA", "MU", "AAPL"]);
  });
});

describe("filings refresh health", () => {
  it("healthy before any attempt and while any symbol succeeds", () => {
    expect(refreshHealth([])).toEqual([]);
    expect(refreshHealth([{ symbol: "NVDA", ok: true, error: null }, { symbol: "TSLA", ok: false, error: "sec: 503" }])).toEqual([]);
  });
  it("failing when every attempted symbol failed", () => {
    expect(refreshHealth([{ symbol: "NVDA", ok: false, error: "SEC_USER_AGENT is not set" }])).toEqual(["all 1 attempted symbols failed: SEC_USER_AGENT is not set"]);
  });
});
