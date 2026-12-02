import { describe, expect, it } from "vitest";
import { isReopenedHolding } from "./reopened.js";

const at = (iso: string) => Date.parse(iso);

describe("isReopenedHolding", () => {
  it("SPCX 12/02: closed 11/30 row, re-bought 12/02 -> fresh holding", () => {
    expect(isReopenedHolding({ status: "closed", opened_at: "2026-11-30T15:56:35Z" }, at("2026-12-02T16:50:36Z"))).toBe(true);
  });
  it("closed row with no newer buy (broker-list blip) keeps its state", () => {
    expect(isReopenedHolding({ status: "closed", opened_at: "2026-12-02T16:50:40Z" }, at("2026-12-02T16:50:36Z"))).toBe(false);
  });
  it("fill-vs-journal slack under a minute is the same holding", () => {
    expect(isReopenedHolding({ status: "closed", opened_at: "2026-12-02T16:50:00Z" }, at("2026-12-02T16:50:45Z"))).toBe(false);
  });
  it("live rows are never reset, whatever the buy time", () => {
    for (const status of ["monitoring", "closing", "error", "manual_hold"]) {
      expect(isReopenedHolding({ status, opened_at: "2026-11-30T15:56:35Z" }, at("2026-12-02T16:50:36Z"))).toBe(false);
    }
  });
  it("no row, or no known buy time -> nothing to reset", () => {
    expect(isReopenedHolding(null, at("2026-12-02T16:50:36Z"))).toBe(false);
    expect(isReopenedHolding({ status: "closed", opened_at: "2026-11-30T15:56:35Z" }, null)).toBe(false);
  });
  it("closed row missing opened_at with a known buy -> fresh", () => {
    expect(isReopenedHolding({ status: "closed", opened_at: null }, at("2026-12-02T16:50:36Z"))).toBe(true);
  });
});
