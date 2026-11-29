import { describe, expect, it } from "vitest";
import { resolveExitMode } from "./exit-mode.js";

const base = { hasMonitor: false, storedMode: null, swarm: false, testTwin: false, wasAdopted: false, setup: null, dte: 0 };

describe("first sighting (no monitor row)", () => {
  it("swarm -> convexity", () => expect(resolveExitMode({ ...base, swarm: true, dte: 5 })).toBe("convexity"));
  it("next-expiry test contract -> same-day mode, never RIDE", () => {
    expect(resolveExitMode({ ...base, testTwin: true, dte: 3 })).toBe("burst");
    expect(resolveExitMode({ ...base, testTwin: true, setup: "opening_drive", dte: 3 })).toBe("drive");
  });
  it("signals and swings", () => {
    expect(resolveExitMode({ ...base, setup: "scalp_reclaim" })).toBe("scalp");
    expect(resolveExitMode({ ...base, setup: "opening_drive" })).toBe("drive");
    expect(resolveExitMode({ ...base, dte: 3 })).toBe("trend");
    expect(resolveExitMode({ ...base, dte: 2 })).toBe("burst");
  });
});

describe("stored mode", () => {
  it("wins for ordinary positions, unknown values fall back to burst", () => {
    expect(resolveExitMode({ ...base, hasMonitor: true, storedMode: "thesis", dte: 5 })).toBe("thesis");
    expect(resolveExitMode({ ...base, hasMonitor: true, storedMode: "trend", dte: 0 })).toBe("trend");
    expect(resolveExitMode({ ...base, hasMonitor: true, storedMode: "weird" })).toBe("burst");
    expect(resolveExitMode({ ...base, hasMonitor: true, storedMode: null })).toBe("burst");
  });
  it("a swarm keeps its stored convexity", () => expect(resolveExitMode({ ...base, hasMonitor: true, storedMode: "convexity", swarm: true, dte: 5 })).toBe("convexity"));
});

describe("adoption race", () => {
  it("a swarm adopted before its journal landed gets convexity back", () =>
    expect(resolveExitMode({ ...base, hasMonitor: true, storedMode: "trend", swarm: true, wasAdopted: true, dte: 5 })).toBe("convexity"));
  it("a swarm that was never adopted keeps a stored trend (a deliberate choice)", () =>
    expect(resolveExitMode({ ...base, hasMonitor: true, storedMode: "trend", swarm: true, wasAdopted: false, dte: 5 })).toBe("trend"));
  it("a next-expiry test contract is never left in trend", () =>
    expect(resolveExitMode({ ...base, hasMonitor: true, storedMode: "trend", testTwin: true, dte: 3 })).toBe("burst"));
  it("an adopted ordinary position keeps its stored mode", () =>
    expect(resolveExitMode({ ...base, hasMonitor: true, storedMode: "trend", wasAdopted: true, dte: 5 })).toBe("trend"));
});
