// SPX 0.30-DELTA ARM (paper only, 2026-11-29). Owner's idea: "for spx ... buying 1-2dte
// that within 3% of the stock price when the entry point is right"; the strike rule was
// left to Claude and Codex, who agreed on: the standard PM-settled weekly (SPXW), earliest
// expiry 1-2 sessions out, out of the money in the signal's direction, never more than 3%
// from the index, nearest 0.30 absolute delta. ONE contract, no dollar cap (owner's call),
// same same-day exits as the control (the existing near-the-money next-expiry SPX trade).
//
// Codex's condition: no fallback. If a reliable delta is not available the arm SKIPS and
// says why — a fallback would change the strategy exactly when the data is bad. "Reliable"
// = a real feed greek (the provider's moneyness ESTIMATE leaves gamma/theta null),
// correctly signed, inside 0.25-0.35, on a fresh two-sided quote.
//
// The selection runs on the FULL chain of that expiry, fetched for this purpose (the
// scan snapshot keeps only the 40 most liquid contracts per expiry, so the nearest-0.30
// strike could be missing from it), and the index level comes from that same chain's
// call/put parity, so it is exactly as fresh as the quotes (Codex review 11/29).
//
// Judged only after >= 600 signals over >= 250 entry days: passes only if the lower 95%
// bound (paired whole-week resampling, ask-in/bid-out plus one adverse tick per side) is
// above zero for BOTH net return on premium and improvement over the control. Pure.

export const DELTA_ARM = { target: 0.30, minDelta: 0.25, maxDelta: 0.35, maxPctFromSpot: 3, maxQuoteAgeMs: 120_000 } as const;

export type ArmRow = {
  ticker: string; expirationDate: string; side: "call" | "put"; strike: number; bid: number; ask: number;
  quoteUpdatedAt: number | null; delta: number | null; gamma: number | null; theta: number | null; impliedVolatility: number | null; volume: number;
};
export type DeltaArmPick<Row extends ArmRow = ArmRow> =
  | { ok: true; contract: Row; pctFromSpot: number; absDelta: number; quoteAgeSec: number; spot: number }
  | { ok: false; reason: string };

export const SPXW_TICKER = /^O:SPXW\d{6}[CP]\d{8}$/;

const freshTwoSided = (row: ArmRow, now: number) => row.bid > 0 && row.ask > 0 && row.ask >= row.bid
  && row.quoteUpdatedAt != null && now - row.quoteUpdatedAt <= DELTA_ARM.maxQuoteAgeMs && now - row.quoteUpdatedAt >= -5_000;

// Index level implied by the chain: at the strike where call and put mids are closest,
// forward = strike + call - put (put-call parity). Fresh two-sided quotes on both legs only.
export function impliedIndex(rows: ArmRow[], now: number): number | null {
  const byStrike = new Map<number, { call?: number; put?: number }>();
  for (const row of rows) {
    if (!freshTwoSided(row, now)) continue;
    const entry = byStrike.get(row.strike) ?? {};
    entry[row.side] = (row.bid + row.ask) / 2; byStrike.set(row.strike, entry);
  }
  let best: { strike: number; call: number; put: number } | null = null;
  for (const [strike, pair] of byStrike) {
    if (pair.call == null || pair.put == null) continue;
    if (!best || Math.abs(pair.call - pair.put) < Math.abs(best.call - best.put)) best = { strike, call: pair.call, put: pair.put };
  }
  if (!best) return null;
  const forward = best.strike + best.call - best.put;
  return Number.isFinite(forward) && forward > 0 ? forward : null;
}

// `rows` = the full chain (both sides) of ONE expiry, already known to be 1-2 sessions out.
export function pickDeltaArm<Row extends ArmRow>(input: { rows: Row[]; side: "call" | "put"; now: number; unavailable: ReadonlySet<string> }): DeltaArmPick<Row> {
  const { now } = input;
  const weekly = input.rows.filter(row => SPXW_TICKER.test(row.ticker));
  if (!weekly.length) return { ok: false, reason: "no weekly SPX contracts in the chain" };
  if (new Set(weekly.map(row => row.expirationDate)).size !== 1) return { ok: false, reason: "chain mixes expiries" };
  const spot = impliedIndex(weekly, now);
  if (spot == null) return { ok: false, reason: "no fresh call/put pair to locate the index (quotes older than 2 minutes or one-sided)" };
  const pct = (row: ArmRow) => Math.abs(row.strike / spot - 1) * 100;
  const band = weekly.filter(row => row.side === input.side && (input.side === "call" ? row.strike > spot : row.strike < spot) && pct(row) <= DELTA_ARM.maxPctFromSpot);
  if (!band.length) return { ok: false, reason: `no out-of-the-money strike within ${DELTA_ARM.maxPctFromSpot}% of the index` };
  const quoted = band.filter(row => freshTwoSided(row, now));
  if (!quoted.length) return { ok: false, reason: "no fresh two-sided quote in the band (quotes older than 2 minutes or one-sided)" };
  // Real greeks only: the provider's delta ESTIMATE (no greeks on the feed) leaves gamma and theta null.
  const real = quoted.filter(row => row.delta != null && Number.isFinite(row.delta) && (row.gamma != null || row.theta != null));
  if (!real.length) return { ok: false, reason: "the feed has no real greeks right now (deltas are estimates)" };
  const signed = real.filter(row => input.side === "call" ? row.delta! > 0 : row.delta! < 0);
  const inWindow = signed.filter(row => Math.abs(row.delta!) >= DELTA_ARM.minDelta && Math.abs(row.delta!) <= DELTA_ARM.maxDelta);
  if (!inWindow.length) {
    const nearest = signed.map(row => Math.abs(row.delta!)).sort((a, b) => Math.abs(a - DELTA_ARM.target) - Math.abs(b - DELTA_ARM.target))[0];
    return { ok: false, reason: `no strike with a delta between ${DELTA_ARM.minDelta} and ${DELTA_ARM.maxDelta} within ${DELTA_ARM.maxPctFromSpot}% of the index${nearest != null ? ` (nearest ${nearest.toFixed(2)})` : ""}` };
  }
  // The nearest-0.30 strike is THE pick; if it is unavailable the arm skips rather than take the runner-up.
  const best = [...inWindow].sort((a, b) => Math.abs(Math.abs(a.delta!) - DELTA_ARM.target) - Math.abs(Math.abs(b.delta!) - DELTA_ARM.target) || b.volume - a.volume || a.ticker.localeCompare(b.ticker))[0]!;
  if (input.unavailable.has(best.ticker)) return { ok: false, reason: "the 0.30-delta contract is already held or is the main trade's own contract" };
  return { ok: true, contract: best, pctFromSpot: Number(pct(best).toFixed(3)), absDelta: Number(Math.abs(best.delta!).toFixed(3)),
    quoteAgeSec: Math.max(0, Math.round((now - best.quoteUpdatedAt!) / 1000)), spot: Number(spot.toFixed(2)) };
}

// Which buy_to_open tickers are outside-budget RIGHT NOW: the most recent journal row the
// APP wrote for that ticker decides. (A ticker bought yesterday as an outside-budget test
// trade can be today's counted main trade; a plain "was ever outside budget" list would
// hide that position from the one-position rule — Codex review 11/29.) A worker ADOPTION
// row ({ adopted: true }) carries no budget class and can land after the app's own row,
// so it never decides. `rows` must be newest first.
export function latestOutsideBudgetTickers(rows: Array<{ contract_ticker: unknown; risk_snapshot: unknown }>): Set<string> {
  const seen = new Set<string>(); const outside = new Set<string>();
  for (const row of rows) {
    const snapshot = row.risk_snapshot as { outsideBudget?: unknown; adopted?: unknown } | null;
    if (snapshot?.adopted === true) continue;
    const ticker = String(row.contract_ticker);
    if (seen.has(ticker)) continue;
    seen.add(ticker);
    if (snapshot?.outsideBudget === true) outside.add(ticker);
  }
  return outside;
}
