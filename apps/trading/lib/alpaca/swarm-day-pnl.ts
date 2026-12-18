import type { SupabaseClient } from "@supabase/supabase-js";
import type { AlpacaPosition } from "./paper";

// CONVEXITY-SWARM P&L IS OUTSIDE THE DAILY LOSS LIMIT (user call, 2026-12-18).
// The limit compares account equity with last night's close, so on 12/18 an
// overnight SNDK swarm's marks tripped the $750 stop at 9:45 and blocked every other
// lane all day (it also blocked 4 SPX fires on 12/14). The swarm is its own sleeve
// with its own budget and no stop; its day P&L — gains AND losses, so a swarm win
// can't hide another lane's loss either — is taken out of the equity change before
// the limit is checked.
//
// Today's swarm P&L = intraday unrealized P&L of swarm positions still open (Alpaca's
// unrealized_intraday_pl: since last close for overnight holds, since entry for today's)
// + realized P&L of swarm sales today, measured against today's entry fill if the
// contract was bought today, else against the contract's last close before today.
// Anything that can't be measured is NOT excluded (the limit stays tighter, never
// looser) and is reported in `unresolved`.

export interface SwarmFill { ticker: string; action: "buy_to_open" | "sell_to_close"; quantity: number; price: number; etDate: string }

export function swarmDayPnl(input: {
  positions: Array<Pick<AlpacaPosition, "symbol"> & { unrealized_intraday_pl?: string | null }>;
  swarmTickers: Set<string>;
  fills: SwarmFill[];
  today: string;
  priorClose: Map<string, number>;
}): { pnl: number; unresolved: string[] } {
  let pnl = 0;
  const unresolved: string[] = [];
  for (const position of input.positions) {
    const ticker = `O:${position.symbol.replace(/^O:/, "")}`;
    if (!input.swarmTickers.has(ticker)) continue;
    const intraday = Number(position.unrealized_intraday_pl);
    if (position.unrealized_intraday_pl == null || !Number.isFinite(intraday)) { unresolved.push(`${ticker} (open, no intraday P&L)`); continue; }
    pnl += intraday;
  }
  const todays = input.fills.filter(fill => fill.etDate === input.today && input.swarmTickers.has(fill.ticker));
  for (const sale of todays.filter(fill => fill.action === "sell_to_close")) {
    const boughtToday = todays.find(fill => fill.action === "buy_to_open" && fill.ticker === sale.ticker);
    const basis = boughtToday ? boughtToday.price : input.priorClose.get(sale.ticker);
    if (basis == null || !Number.isFinite(basis) || !Number.isFinite(sale.price)) { unresolved.push(`${sale.ticker} (sold today, no basis)`); continue; }
    pnl += (sale.price - basis) * sale.quantity * 100;
  }
  return { pnl: Math.round(pnl * 100) / 100, unresolved };
}

const etDate = (iso: string | number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(iso));

async function lastCloseBefore(ticker: string, today: string): Promise<number | null> {
  const key = process.env.ALPACA_API_KEY_ID; const secret = process.env.ALPACA_API_SECRET_KEY;
  if (!key || !secret) return null;
  const url = new URL("https://data.alpaca.markets/v1beta1/options/bars");
  url.searchParams.set("symbols", ticker.replace(/^O:/, "")); url.searchParams.set("timeframe", "1Day");
  url.searchParams.set("start", new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10)); url.searchParams.set("limit", "50");
  const response = await fetch(url, { headers: { "APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret }, cache: "no-store", signal: AbortSignal.timeout(5_000) });
  if (!response.ok) return null;
  const payload = await response.json() as { bars?: Record<string, Array<{ t: string; c: number }>> };
  const before = (payload.bars?.[ticker.replace(/^O:/, "")] ?? []).filter(bar => etDate(bar.t) < today);
  return before.length ? before[before.length - 1]!.c : null;
}

/** Today's convexity-swarm P&L, to take out of the daily-loss equity change. Never throws: on any failure it returns 0 (limit unchanged). */
export async function loadSwarmDayPnl(admin: SupabaseClient, positions: AlpacaPosition[]): Promise<{ pnl: number; unresolved: string[] }> {
  try {
    const { data, error } = await admin.from("paper_trade_orders").select("contract_ticker,action,quantity,fill_price,created_at,risk_snapshot,status")
      .in("action", ["buy_to_open", "sell_to_close"]).eq("status", "filled").gte("created_at", new Date(Date.now() - 14 * 86_400_000).toISOString()).limit(5000);
    if (error) throw new Error(error.message);
    const rows = data ?? [];
    const swarmTickers = new Set(rows.filter(row => row.action === "buy_to_open" && (row.risk_snapshot as { strategy?: string } | null)?.strategy === "convexity-swarm").map(row => String(row.contract_ticker)));
    if (!swarmTickers.size) return { pnl: 0, unresolved: [] };
    const today = etDate(Date.now());
    const fills: SwarmFill[] = rows.filter(row => swarmTickers.has(String(row.contract_ticker)) && row.fill_price != null).map(row => ({
      ticker: String(row.contract_ticker), action: row.action as SwarmFill["action"], quantity: Number(row.quantity ?? 1), price: Number(row.fill_price), etDate: etDate(String(row.created_at)),
    }));
    const needClose = [...new Set(fills.filter(fill => fill.etDate === today && fill.action === "sell_to_close" && !fills.some(other => other.ticker === fill.ticker && other.action === "buy_to_open" && other.etDate === today)).map(fill => fill.ticker))];
    const priorClose = new Map<string, number>();
    await Promise.all(needClose.map(async ticker => { const close = await lastCloseBefore(ticker, today).catch(() => null); if (close != null) priorClose.set(ticker, close); }));
    const result = swarmDayPnl({ positions, swarmTickers, fills, today, priorClose });
    if (result.unresolved.length) console.warn("swarm day P&L: left inside the daily loss limit:", result.unresolved.join(", "));
    return result;
  } catch (error) {
    console.error("swarm day P&L unavailable; daily loss limit counts the whole account", error instanceof Error ? error.message : error);
    return { pnl: 0, unresolved: ["load failed"] };
  }
}
