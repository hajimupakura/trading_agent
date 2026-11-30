import type { Contract, Signal } from "@/lib/options/types";
import { ENTRY_POLICY } from "@/lib/entry-control/policy";
export type BuyPayload = { underlying: string; side: "call" | "put"; signalId?: string; setup?: string; ticker: string; strike: number; expirationDate: string; quantity: number; askAtProposal: number; override: boolean; cap: number; limitPrice?: number | null; maxDebit?: number; replyContext?: ReplyContext };
export function liveQuote(c: Contract, now = Date.now()): boolean {
  return Number.isFinite(c.bid) && c.bid > 0 && Number.isFinite(c.ask) && c.ask >= c.bid && c.quoteUpdatedAt != null
    && Number.isFinite(c.quoteUpdatedAt) && now - c.quoteUpdatedAt >= -5_000 && now - c.quoteUpdatedAt < ENTRY_POLICY.quoteFreshMs;
}
export function priceForBuy(p: BuyPayload, live: Contract): number {
  const market = Math.max(.01, Number(((live.bid + live.ask) / 2 + (live.ask - live.bid) / 6).toFixed(2)));
  // 2026-11-30 owner call: typed @limit is exact; engine choices authorize a
  // maximum debit at card time, never an uncapped repricing at the tap.
  return p.limitPrice != null ? p.limitPrice : p.maxDebit != null ? Math.min(market, Math.floor(p.maxDebit / p.quantity + 1e-9) / 100) : NaN;
}
export const recoveryCommand = (p: BuyPayload) => `buy ${p.quantity} ${p.underlying.toLowerCase()} ${p.strike}${p.side === "put" ? "p" : "c"}`;
export function cardTiming(quoteAt: number | null, createdAt = Date.now(), now = Date.now()): string {
  const expiry = new Date(createdAt + ENTRY_POLICY.cardLifetimeMinutes * 60_000).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", hour12: false });
  return `Valid until ${expiry} ET · quote age ${quoteAt == null ? "unknown" : `${Math.max(0, Math.round((now - quoteAt) / 1000))}s`}`;
}
export type BuyChoice = { pick: Contract; quantity: number; overCap: boolean; label: string };
export function buyChoices(signal: Signal, contracts: Contract[], cap: number, now = Date.now()): BuyChoice[] {
  const original = signal.contract;
  if (!original || !Number.isFinite(cap) || cap <= 0) return [];
  const all = [...new Map([original, ...contracts].map(c => [c.ticker, c])).values()].filter(c => c.underlying === original.underlying && c.side === original.side);
  const pool = all.filter(c => liveQuote(c, now));
  const same = pool.filter(c => c.expirationDate === original.expirationDate);
  const eligible = same.filter(c => c.eligible && c.ask * 100 <= cap && c.delta != null);
  const base = [...eligible].filter(c => Math.abs(c.delta!) >= .3).sort((a, b) => Math.abs(Math.abs(a.delta!) - .45) - Math.abs(Math.abs(b.delta!) - .45) || b.liquidityScore - a.liquidityScore)[0]
    ?? [...eligible].sort((a, b) => Math.abs(b.delta!) - Math.abs(a.delta!))[0]
    ?? pool.find(c => c.ticker === original.ticker);
  if (!base) return [];
  const result: BuyChoice[] = [];
  const add = (pick: Contract | undefined, quantity: number, label: string) => {
    if (!pick || !liveQuote(pick, now) || result.some(c => c.pick.ticker === pick.ticker && c.quantity === quantity)) return;
    result.push({ pick, quantity, overCap: quantity * pick.ask * 100 > cap, label });
  };
  const size = Math.max(1, Math.floor(cap / (base.ask * 100)));
  add(base, size, "Capped pick");
  if (size !== 1) add(base, 1, "Buy 1");
  // Adjacent listed strikes, ordered toward/away from the money for the side.
  const allSame = all.filter(c => c.expirationDate === base.expirationDate);
  const toward = original.side === "call" ? -1 : 1;
  add([...allSame].filter(c => (c.strike - base.strike) * toward > 0).sort((a, b) => Math.abs(a.strike - base.strike) - Math.abs(b.strike - base.strike))[0], 1, "Closer");
  add([...allSame].filter(c => (c.strike - base.strike) * toward < 0).sort((a, b) => Math.abs(a.strike - base.strike) - Math.abs(b.strike - base.strike))[0], 1, "Further");
  const nextExpiry = [...new Set(all.filter(c => c.expirationDate > base.expirationDate).map(c => c.expirationDate))].sort()[0];
  add(pool.filter(c => c.expirationDate === nextExpiry && c.delta != null && base.delta != null).sort((a, b) => Math.abs(a.delta! - base.delta!) - Math.abs(b.delta! - base.delta!))[0], 1, "Next expiry");
  if (original.ask * 100 > cap) add(pool.find(c => c.ticker === original.ticker), 1, "Engine pick");
  return result.slice(0, 6);
}
export function rankCandidates(signals: Signal[], now = Date.now()): Signal[] {
  return signals.filter(s => s.contract && ["enter_call", "enter_put"].includes(s.action) && now - s.generatedAt >= -5_000 && now - s.generatedAt < ENTRY_POLICY.candidateFreshMs)
    .sort((a, b) => b.confidence - a.confidence || b.generatedAt - a.generatedAt || a.contract!.underlying.localeCompare(b.contract!.underlying));
}
export type ReplyContext = { underlying: string; side: "call" | "put"; strike: number; expirationDate: string };
export function parseCardReply(text: string, context: ReplyContext): { quantity: number; symbol: string; strike: number; side: "call" | "put"; next: boolean; expirationDate: string } | null {
  const match = /^(?:(\d{1,2})(?:\s+|$))?(?:(\d{2,5}(?:\.\d+)?)\s*(c|p))?(?:\s*(next))?$/i.exec(text.trim());
  if (!match || !match.slice(1).some(Boolean)) return null;
  const quantity = Number(match[1] ?? 1);
  if (quantity < 1) return null;
  return { quantity, symbol: context.underlying, strike: match[2] ? Number(match[2]) : context.strike,
    side: match[3] ? (match[3].toLowerCase() === "c" ? "call" : "put") : context.side,
    next: Boolean(match[4]), expirationDate: context.expirationDate };
}
export function matchesPosition(row: { occ_ticker: unknown; strike: unknown; option_type: unknown }, input: { symbol: string | null; strike: number | null; side: string | null }): boolean {
  const root = /^O:([A-Z]+?)\d{6}[CP]/.exec(String(row.occ_ticker))?.[1];
  return (!input.symbol || (input.symbol === "SPX" ? root === "SPXW" || root === "SPX" : root === input.symbol))
    && (input.strike == null || Number(row.strike) === input.strike) && (input.side == null || row.option_type === input.side);
}

export function choiceLabel(p: BuyPayload, label: string): string {
  // SPX vs SPXW can share strike/expiry: show the actual OCC root too.
  const root = /^O:([A-Z]+?)\d{6}[CP]/.exec(p.ticker)?.[1] ?? p.underlying;
  return `${label}: ${p.quantity}× ${root} ${p.strike}${p.side === "call" ? "C" : "P"} ${p.expirationDate} ≤$${p.maxDebit!.toFixed(2)}${p.override ? ` OVER $${p.cap} CAP` : ""}`;
}
