import "server-only";
import { earningsTag, type EarningsTag } from "@/lib/news/sec-events";

// Record-only entry context (risk_snapshot.entryContext), shared by every paper lane
// (2026-11-28 audit: only the autonomous lane carried it — swarms, hand-placed entries
// and queued tickets had none, and swarms are the single names where earnings matter
// most). Nothing here may veto or size an entry. Every lane reads the tag BEFORE its
// order (it can hold the order back by at most the 3 s cap, normally a fraction of a
// second) so the journal row follows the order immediately — never the other way round.

export const EARNINGS_TAG_CAP_MS = 3_000;

// The SEC earnings tag, capped: a slow database never holds an order back.
export function earningsTagCapped(underlying: string, signalBarStart?: number): Promise<EarningsTag> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<EarningsTag>(resolve => { timer = setTimeout(() => resolve({ status: "error", error: `earnings tag timed out (${EARNINGS_TAG_CAP_MS / 1000}s)` }), EARNINGS_TAG_CAP_MS); });
  return Promise.race([earningsTag(underlying, signalBarStart), cap]).finally(() => clearTimeout(timer));
}

// Same definition as the chain provider: spread as a percentage of the midpoint.
export function spreadPctOf(bid: number, ask: number): number | null {
  if (!(bid > 0) || !(ask > 0) || ask < bid) return null;
  return Number(((ask - bid) / ((ask + bid) / 2) * 100).toFixed(2));
}

export type CostGate = { spreadPct: number | null; sameDaySpreadPct?: number; wouldSkipAt3pct: boolean | null; wouldSkipAt5pct: boolean | null };
export function costGate(spreadPct: number | null, sameDaySpreadPct?: number): CostGate {
  return {
    spreadPct, ...(sameDaySpreadPct != null ? { sameDaySpreadPct } : {}),
    wouldSkipAt3pct: spreadPct == null ? null : spreadPct > 3, wouldSkipAt5pct: spreadPct == null ? null : spreadPct > 5,
  };
}

// Unsigned short-dated (<= 7 DTE) call/put volume split and the share on the entry's side.
export function flowSplit(contracts: Array<{ dte: number; side: string; volume: number }>, side: "call" | "put") {
  const shortDated = contracts.filter(row => row.dte <= 7);
  const callVolume = shortDated.filter(row => row.side === "call").reduce((sum, row) => sum + row.volume, 0);
  const putVolume = shortDated.filter(row => row.side === "put").reduce((sum, row) => sum + row.volume, 0);
  const total = callVolume + putVolume;
  return { callVolume, putVolume, sameSideShare: total > 0 ? Number(((side === "call" ? callVolume : putVolume) / total).toFixed(3)) : null, signed: false };
}
