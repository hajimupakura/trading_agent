import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const tool = vi.hoisted(() => vi.fn());
vi.mock("./robinhood", () => ({ callRobinhoodTool: tool }));
import { reconcileOptionOrder } from "./robinhood-trading";
beforeEach(() => vi.clearAllMocks());
describe("order reference reconciliation", () => {
  it("matches the exact reference instead of the first/same-contract order", async () => {
    tool.mockResolvedValue({ structuredContent: { data: { orders: [{ id: "other", ref_id: "old" }, { id: "accepted", ref_id: "wanted" }] } } });
    expect(await reconcileOptionOrder("owner", "account", "wanted")).toMatchObject({ id: "accepted" });
    expect(tool).toHaveBeenCalledWith("owner", "get_option_orders", { account_number: "account" });
  });
  it("absence remains unknown, and reconciliation never invokes placement", async () => {
    tool.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ data: { orders: [] } }) }] });
    expect(await reconcileOptionOrder("owner", "account", "wanted")).toBeNull(); expect(tool).toHaveBeenCalledOnce();
  });
});

describe("definite broker refusals (2026-11-30)", async () => {
  const { isDefiniteRefusal } = await import("./robinhood-trading");
  it("a tool-level refusal or an HTTP 4xx from the placement is definite", () => {
    expect(isDefiniteRefusal('Robinhood tool place_option_order failed: [{"type":"text","text":"insufficient buying power"}]')).toBe(true);
    expect(isDefiniteRefusal("Robinhood MCP failed (400)")).toBe(true);
    expect(isDefiniteRefusal("Robinhood MCP failed (422)")).toBe(true);
  });
  it("timeouts, 5xx and unknown errors are not", () => {
    expect(isDefiniteRefusal("Robinhood MCP failed (502)")).toBe(false);
    expect(isDefiniteRefusal("The operation was aborted due to timeout")).toBe(false);
    expect(isDefiniteRefusal("Robinhood tool review_option_order failed: x")).toBe(false);
    // A tool-level error that reports an upstream timeout/outage may follow acceptance.
    expect(isDefiniteRefusal('Robinhood tool place_option_order failed: [{"type":"text","text":"Upstream request timed out"}]')).toBe(false);
    expect(isDefiniteRefusal('Robinhood tool place_option_order failed: [{"type":"text","text":"Service temporarily unavailable, try again"}]')).toBe(false);
    expect(isDefiniteRefusal('Robinhood tool place_option_order failed: [{"type":"text","text":"HTTP status 503"}]')).toBe(false);
    expect(isDefiniteRefusal("Robinhood MCP failed (408)")).toBe(false);
    expect(isDefiniteRefusal('Robinhood tool place_option_order failed: [{"type":"text","text":"HTTP 408"}]')).toBe(false);
    expect(isDefiniteRefusal('Robinhood tool place_option_order failed: [{"type":"text","text":"Service returned 503"}]')).toBe(false);
    expect(isDefiniteRefusal('Robinhood tool place_option_order failed: [{"type":"text","text":"Order of 1,500 exceeds limit"}]')).toBe(true);
    // A refusal that quotes a dollar amount is still definite.
    expect(isDefiniteRefusal('Robinhood tool place_option_order failed: [{"type":"text","text":"Order of $500.00 exceeds buying power"}]')).toBe(true);
    expect(isDefiniteRefusal("Robinhood placement returned no confirmed order id")).toBe(false);
  });
});
