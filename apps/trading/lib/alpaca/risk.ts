import { eligibleBySessions, indexDteAllowed } from "@/lib/options/session-dte";
import { MarketCalendar } from "@/lib/market/calendar";
import type { Contract, Signal } from "@/lib/options/types";
import type { AlpacaAccount, AlpacaOrder, AlpacaPosition } from "./paper";
import type { RiskSettings } from "@/lib/settings/config";
import { DEFAULT_RISK_SETTINGS, optionAskCeiling } from "@/lib/settings/config";
import { activeEconomicGuard } from "@/lib/options/economic-calendar";

export const PAPER_RULES = {
  maxPremium: 8, maxDebitPct: .01, dailyLossPct: .01, maxTradesPerDay: 3, maxOpenPositions: 1,
  entryStartMinutes:9 * 60 + 45, entryEndMinutes:14 * 60 + 45,
  stopLossPct: .30, // must match EXIT_RULES.stopLossPct in apps/position-worker/src/exit-engine.ts
  cooldownMinutes: 20, // no same-direction re-entry this long after a stopped-out exit
} as const;

const COOLDOWN_REASONS = ["premium_stop", "no_follow_through"];
const sideFromOccTicker = (ticker: string): "call" | "put" | null => {
  const match = /\d{6}([CP])\d{8}$/.exec(ticker.replace(/^O:/, ""));
  return match ? (match[1] === "C" ? "call" : "put") : null;
};
// After the same direction stopped out, an identical setup usually re-qualifies within
// minutes — without a cooldown one chop can burn the whole trades/day budget.
export function entryCooldownActive(input: { action: Signal["action"]; recentExits: Array<{ contractTicker: string; exitReason?: string | null; at: string }>; now?: Date }) {
  const side = input.action === "enter_call" ? "call" : input.action === "enter_put" ? "put" : null;
  if (!side) return null;
  const cutoff = (input.now ?? new Date()).getTime() - PAPER_RULES.cooldownMinutes * 60_000;
  const blocking = input.recentExits.find(exit =>
    exit.exitReason != null && COOLDOWN_REASONS.includes(exit.exitReason) &&
    Date.parse(exit.at) >= cutoff && sideFromOccTicker(exit.contractTicker) === side);
  return blocking ? { contractTicker: blocking.contractTicker, exitReason: blocking.exitReason!, until: new Date(Date.parse(blocking.at) + PAPER_RULES.cooldownMinutes * 60_000) } : null;
}

// Fixed-fractional sizing: risk (debit x stop distance) targets riskPerTradePct of equity,
// bounded by the per-trade debit cap, the configurable equity-percent cap, buying power, and the contract cap.
export function computePositionSize(input:{ask:number;equity:number;optionsBuyingPower:number;settings:RiskSettings}) {
  const { ask, equity, optionsBuyingPower, settings } = input;
  const perContractDebit = ask * 100;
  if (!(perContractDebit > 0) || !Number.isFinite(equity) || equity <= 0) return 1;
  const riskBudget = equity * settings.riskPerTradePct;
  const perContractRisk = perContractDebit * PAPER_RULES.stopLossPct;
  const byRisk = Math.floor(riskBudget / perContractRisk);
  const byTradeDebit = Math.floor(settings.maxTradeDebit / perContractDebit);
  const byEquityDebit = Math.floor(equity * (settings.maxEquityDebitPct / 100) / perContractDebit);
  const byBuyingPower = Number.isFinite(optionsBuyingPower) ? Math.floor(optionsBuyingPower / perContractDebit) : 0;
  return Math.max(1, Math.min(byRisk, byTradeDebit, byEquityDebit, byBuyingPower, settings.maxContractsPerTrade));
}

function easternMinutes(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone:"America/New_York", hour:"2-digit", minute:"2-digit", hourCycle:"h23", weekday:"short" }).formatToParts(now);
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return { minutes:Number(value.hour) * 60 + Number(value.minute), weekday:value.weekday, dateKey:new Intl.DateTimeFormat("en-CA", { timeZone:"America/New_York" }).format(now) };
}

export function validatePaperEntry(input: { signal:Signal; contract:Contract; account:AlpacaAccount; positions:AlpacaPosition[]; orders:AlpacaOrder[]; tradesToday:number; settings?:RiskSettings; quantity?:number; now?:Date; calendar?:MarketCalendar; sessionDte?:boolean; excludedDayPnl?:number }) {
  const errors:string[] = [];
  const { signal, contract, account, positions, orders, tradesToday } = input;
  const settings=input.settings??DEFAULT_RISK_SETTINGS;
  const quantity = Math.max(1, Math.floor(input.quantity ?? 1));
  const clock = easternMinutes(input.now ?? new Date());
  const equity = Number(account.equity);
  const lastEquity = Number(account.last_equity);
  const optionsBuyingPower = Number(account.options_buying_power);
  const debit = contract.ask * 100 * quantity;
  if (!signal.action.startsWith("enter_")) errors.push("The current engine decision is not an entry");
  if(!settings.paperTradingEnabled)errors.push("Paper entries are disabled in risk settings");
  if(!(settings.allowedUnderlyings as readonly string[]).includes(contract.underlying))errors.push(`${contract.underlying} is disabled in risk settings`);
  const singleNameDteOk = !["SPY","SPX"].includes(contract.underlying) && contract.dte <= 14; // 14: some Mondays only a ~11-DTE series exists (SPCX/SNDK 8/17)
  // sessionDte (paper next-expiry choice only): DTE counted in sessions, so Friday's
  // Monday SPY/SPX expiry passes; every other screen still applies.
  const eligible = input.sessionDte ? eligibleBySessions(contract, settings.allowedDte) : contract.eligible;
  const dteOk = input.sessionDte ? indexDteAllowed(settings.allowedDte, contract) : settings.allowedDte.includes(contract.dte as 0|1|2);
  if (!eligible || (!dteOk && !singleNameDteOk)) errors.push("Contract DTE is disabled or ineligible");
  const askCeiling = optionAskCeiling(contract.underlying, settings.maxOptionAsk);
  if (contract.ask <= 0 || contract.ask > askCeiling) errors.push(`Contract ask exceeds the $${askCeiling.toFixed(2)} limit`);
  if(debit>settings.maxTradeDebit)errors.push(`Total debit (${quantity} contract${quantity===1?"":"s"}) exceeds the $${settings.maxTradeDebit.toFixed(0)} per-trade limit`);
  if (!Number.isFinite(equity) || debit > equity * (settings.maxEquityDebitPct / 100)) errors.push(`Total debit exceeds ${settings.maxEquityDebitPct}% of account equity`);
  if (!Number.isFinite(optionsBuyingPower) || debit > optionsBuyingPower) errors.push("Insufficient options buying power");
  // excludedDayPnl: today's convexity-swarm P&L, which sits outside the limit (swarm-day-pnl.ts).
  if (Number.isFinite(lastEquity) && equity - lastEquity - (Number.isFinite(input.excludedDayPnl) ? input.excludedDayPnl! : 0) <= -settings.maxDailyLoss) errors.push(`Daily loss limit of $${settings.maxDailyLoss.toFixed(0)} has been reached`);
  if (tradesToday >= settings.maxTradesPerDay) errors.push(`Maximum ${settings.maxTradesPerDay} entries per day reached`);
  if (positions.length >= settings.maxOpenPositions) errors.push(`Maximum ${settings.maxOpenPositions} open option positions reached`);
  if (orders.some(order => ["new","accepted","pending_new","partially_filled"].includes(order.status))) errors.push("An Alpaca order is already open");
  // Real sessions (2026-11-27): a market holiday has no window, and on a half day the
  // entry window keeps the same distance from the close as on a regular day (14:45 ->
  // 11:45), so it always ends before the worker's forced exit (15:10 -> 12:10). Ending
  // it at 12:30 would buy positions the worker sells on the next tick (Codex review).
  const calendar = input.calendar ?? new MarketCalendar();
  const session = calendar.session(clock.dateKey);
  const dayWindowEnd = session ? calendar.beforeClose(clock.dateKey, settings.entryEndMinutes) : -1;
  const inDayWindow = session != null && clock.minutes >= settings.entryStartMinutes && clock.minutes <= dayWindowEnd;
  const inSwingWindow = settings.swingTradingEnabled && session != null && session.closeMin === 960 && clock.minutes >= settings.swingEntryStartMinutes && clock.minutes <= settings.swingEntryEndMinutes;
  if (!session) errors.push("The market is closed today (weekend or market holiday)");
  else if (!inDayWindow && !inSwingWindow) errors.push(session.closeMin < 960 ? `Half day: new entries stop at ${Math.floor(dayWindowEnd / 60) > 12 ? Math.floor(dayWindowEnd / 60) - 12 : Math.floor(dayWindowEnd / 60)}:${String(dayWindowEnd % 60).padStart(2, "0")}, before the early close` : "Current time is outside the configured ET entry window");
  if (inSwingWindow && !inDayWindow && contract.dte < 1) errors.push("0DTE contracts expire at today's close and cannot be held overnight; swing entries require 1-2 DTE");
  if (account.status !== "ACTIVE") errors.push(`Alpaca paper account is ${account.status}`);
  if (settings.economicGuardEnabled) {
    const guard = activeEconomicGuard(input.now ?? new Date());
    if (guard) errors.push(`Economic event guard: ${guard.name} (${guard.releaseLabel}) — entries resume ${guard.resumesAt}`);
  }
  return { allowed:errors.length === 0, errors, equity, dayPnl:equity - lastEquity, debit, quantity };
}

// ALREADY INVALID AT ENTRY (2026-11-27). The worker sells a SPY/SPX position the moment
// the underlying is back inside its opening range (calls: at or below the range high;
// puts: at or above the range low — for an opening drive the stored level is the day's
// open). A signal is built from completed minute bars, so by the time the order goes in
// the live price can already be on the wrong side: the position is bought and sold
// seconds apart for nothing but the spread. The paper record held 7 of these in 23
// trading days (all SPY, all closed within 81 seconds, -$356 combined, none a winner).
// This is the worker's own exit test, asked BEFORE buying instead of after.
export function invalidAtEntry(input: { action: Signal["action"]; market: Pick<Signal["market"], "openingRangeHigh" | "openingRangeLow">; price: number | null | undefined }): boolean {
  const price = Number(input.price);
  if (!(price > 0)) return false; // no live price -> never veto on a guess
  if (input.action === "enter_call") return price <= input.market.openingRangeHigh;
  if (input.action === "enter_put") return price >= input.market.openingRangeLow;
  return false;
}
