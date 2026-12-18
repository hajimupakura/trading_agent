import "server-only";

const PAPER_BASE_URL = "https://paper-api.alpaca.markets";

function credentials() {
  const key = process.env.ALPACA_API_KEY_ID;
  const secret = process.env.ALPACA_API_SECRET_KEY;
  if (!key || !secret) throw new Error("Alpaca paper credentials are not configured");
  return { "APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret };
}

async function alpaca<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${PAPER_BASE_URL}${path}`, {
    ...init,
    cache: "no-store",
    headers: { ...credentials(), "Content-Type":"application/json", ...init.headers },
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message = payload && typeof payload.message === "string" ? payload.message : `Alpaca request failed (${response.status})`;
    throw new AlpacaHttpError(message, response.status);
  }
  return payload as T;
}
// The broker ANSWERED and refused. Anything else thrown by a call (network failure,
// timeout) is ambiguous: the request may still have been accepted.
export class AlpacaHttpError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "AlpacaHttpError"; }
}

export interface AlpacaAccount {
  id: string; status: string; currency: string; equity: string; last_equity: string;
  cash: string; buying_power: string; options_buying_power: string; options_approved_level: number;
}
export interface AlpacaPosition { symbol:string; asset_class:string; qty:string; market_value:string; cost_basis:string; unrealized_pl:string; unrealized_plpc:string; unrealized_intraday_pl?:string|null }
export interface AlpacaOrder { id:string; client_order_id:string; symbol:string; status:string; side:string; qty:string; type:string; limit_price:string | null; filled_qty:string; filled_avg_price?:string|null; filled_at?:string|null; created_at:string }

export const optionSymbolForAlpaca = (ticker: string) => ticker.startsWith("O:") ? ticker.slice(2) : ticker;

export async function getPaperTradingState() {
  const [account, positions, orders] = await Promise.all([
    alpaca<AlpacaAccount>("/v2/account"),
    alpaca<AlpacaPosition[]>("/v2/positions"),
    alpaca<AlpacaOrder[]>("/v2/orders?status=open&limit=100&direction=desc"),
  ]);
  return { account, positions:positions.filter(position => position.asset_class === "us_option"), orders };
}

export async function submitPaperOptionOrder(input: { symbol:string; limitPrice:number; clientOrderId:string; quantity:number }) {
  return alpaca<AlpacaOrder>("/v2/orders", { method:"POST", body:JSON.stringify({
    symbol:optionSymbolForAlpaca(input.symbol), qty:String(Math.max(1,Math.floor(input.quantity))), side:"buy", type:"limit", time_in_force:"day",
    limit_price:input.limitPrice.toFixed(2), client_order_id:input.clientOrderId, position_intent:"buy_to_open",
  }) });
}
export async function submitPaperOptionSell(input: { symbol:string; limitPrice:number; clientOrderId:string; quantity:number }) {
  return alpaca<AlpacaOrder>("/v2/orders", { method:"POST", body:JSON.stringify({
    symbol:optionSymbolForAlpaca(input.symbol), qty:String(Math.max(1,Math.floor(input.quantity))), side:"sell", type:"limit", time_in_force:"day",
    limit_price:input.limitPrice.toFixed(2), client_order_id:input.clientOrderId, position_intent:"sell_to_close",
  }) });
}
// Cancel a working paper order (Alpaca answers 204 with no body; a filled order is refused).
export async function cancelPaperOrder(orderId: string): Promise<void> {
  await alpaca<unknown>(`/v2/orders/${encodeURIComponent(orderId)}`, { method:"DELETE" });
}
export async function getPaperOrder(orderId: string): Promise<AlpacaOrder> {
  return alpaca<AlpacaOrder>(`/v2/orders/${encodeURIComponent(orderId)}`);
}
// Find an order by OUR client order id. null = the broker has no such order (404); any
// other failure throws, because "could not check" must never be read as "does not exist".
export async function findPaperOrderByClientId(clientOrderId: string): Promise<AlpacaOrder | null> {
  const response = await fetch(`${PAPER_BASE_URL}/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientOrderId)}`, { cache: "no-store", headers: credentials(), signal: AbortSignal.timeout(5_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Alpaca order lookup failed (${response.status})`);
  return await response.json() as AlpacaOrder;
}
export async function getRecentPaperOrders(){return alpaca<AlpacaOrder[]>("/v2/orders?status=all&limit=100&direction=desc&nested=true");}

export interface AlpacaPortfolioHistory { timestamp:number[]; equity:number[]; profit_loss:number[]; profit_loss_pct:number[] }
export async function getPaperEquityHistory() {
  const [account, history] = await Promise.all([
    alpaca<AlpacaAccount>("/v2/account"),
    alpaca<AlpacaPortfolioHistory>("/v2/account/portfolio/history?period=1M&timeframe=1D"),
  ]);
  return { account, history };
}
