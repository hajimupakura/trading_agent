import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { callRobinhoodTool } from "@/lib/brokers/robinhood";
import { parseToolData } from "@/lib/brokers/robinhood-trading";
import { cleanRhArgs, isRhMarketDataTool, RH_MARKET_DATA_TOOLS } from "./rh-market-data-tools";

// Research kind "rh-market-data" (2026-11-29, user: "does robinhood have data" / "run the
// data check after 8:15pm"). Robinhood's connector exposes real-time index and option
// quotes; this lets a research_requests row read them server-side, where the owner's
// Robinhood session lives, so overnight (Cboe GTH, 8:15 PM - 9:25 AM ET) coverage can be
// measured. READ-ONLY MARKET DATA: the tool name must be on the allowlist in
// rh-market-data-tools.ts. It never touches accounts, positions or orders — the human tap
// on Telegram stays the only real-money executor.
//   params: { tool: "get_option_quotes", args: { instrument_ids: ["..."] } }
export async function fetchRobinhoodMarketData(params: Record<string, unknown>, deadline: number): Promise<{ tool: string; requestedAt: string; ms: number; data: unknown }> {
  const tool = params.tool;
  if (!isRhMarketDataTool(tool)) throw new Error(`rh-market-data: tool must be one of ${RH_MARKET_DATA_TOOLS.join(", ")}`);
  const args = cleanRhArgs(params.args);
  const { data: connection, error } = await createAdminClient().from("broker_connections").select("user_id").eq("broker", "robinhood").limit(1).maybeSingle();
  if (error) throw new Error(`rh-market-data: connection lookup failed: ${error.message}`);
  if (!connection?.user_id) throw new Error("rh-market-data: no Robinhood connection");
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("rh-market-data: time budget exhausted")), Math.max(1_000, deadline - Date.now())); });
  try {
    const payload = await Promise.race([callRobinhoodTool(String(connection.user_id), tool, args), timeout]);
    return { tool, requestedAt: new Date(started).toISOString(), ms: Date.now() - started, data: parseToolData(payload) };
  } finally { clearTimeout(timer); }
}
