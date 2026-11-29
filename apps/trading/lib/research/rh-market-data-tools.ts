// The ONLY Robinhood tools the research queue may call (2026-11-29). Market data, nothing
// else: no account, position, portfolio, order, watchlist, alert or banking tool, and never
// anything that reviews, places, replaces or cancels an order. Pure, so the list is tested.
// The queue is driven by database rows, so this allowlist is the whole safety boundary.
export const RH_MARKET_DATA_TOOLS: readonly string[] = [
  "get_indexes", "get_index_quotes", "get_index_historicals",
  "get_option_chains", "get_option_instruments", "get_option_quotes", "get_option_historicals",
];

export function isRhMarketDataTool(name: unknown): name is string {
  return typeof name === "string" && RH_MARKET_DATA_TOOLS.includes(name);
}

// Arguments must be a plain JSON object of scalars and arrays of scalars (what these
// tools take); anything else is refused instead of being forwarded.
export function cleanRhArgs(input: unknown): Record<string, unknown> {
  if (input == null) return {};
  if (typeof input !== "object" || Array.isArray(input)) throw new Error("rh-market-data: params.args must be an object");
  const scalar = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (scalar(value) || (Array.isArray(value) && value.length <= 50 && value.every(scalar))) out[key] = value;
    else throw new Error(`rh-market-data: argument "${key}" must be a scalar or a list of up to 50 scalars`);
  }
  return out;
}
