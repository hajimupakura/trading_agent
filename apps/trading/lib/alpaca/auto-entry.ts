import "server-only";
import { autonomousEntryBlock } from "@/lib/entry-control/server";
import { ENTRY_POLICY, countedEquityEntry, paperPaceReason } from "@/lib/entry-control/policy";
import { createAdminClient } from "@/lib/supabase/admin";
import { createAlert } from "@/lib/alerts/server";
import { AlpacaHttpError, cancelPaperOrder, findPaperOrderByClientId, getPaperOrder, getPaperTradingState, submitPaperOptionOrder } from "./paper";
import { PAPER_RULES, computePositionSize, entryCooldownActive, invalidAtEntry, validatePaperEntry } from "./risk";
import { STOCK_FEED } from "./data-plan";
import { getMarketCalendar } from "@/lib/market/calendar-server";
import { eligibleBySessions } from "@/lib/options/session-dte";
import { loadRiskSettings } from "@/lib/settings/risk-settings";
import { activeEarningsGuard } from "@/lib/options/earnings-guard";
import { costGate, earningsTagCapped, flowSplit, spreadPctOf } from "./entry-context";
import { DELTA_ARM, latestOutsideBudgetTickers, pickDeltaArm, SPXW_TICKER, type DeltaArmPick } from "./delta-arm";
import { alpacaChainRows } from "@/lib/options/provider";
import { recordShadowSkip } from "@/lib/options/shadow-ledger";
import { loadSwarmDayPnl } from "./swarm-day-pnl";
import type { entryGateDecision } from "@/lib/ml/entry-gate";
import type { CommandCenter } from "@/lib/options/types";

// Fully autonomous PAPER entries — SPY plus every watchlist ticker (SPX excluded:
// Alpaca has no index options). Runs from the every-minute cron right after each
// refresh: if a fresh engine signal exists and EVERY deterministic gate passes
// (window, cooldown, sizing, daily loss, trades/day, one position, economic guard,
// kill switch — all GLOBAL across tickers), the order submits itself. Purpose:
// measure the strategies cleanly — a paper record built without waiting on a human
// is the evidence the promotion ladder needs.
// Off by default (settings.autoEntriesEnabled). Every entry telegrams instantly.

async function entriesToday(userId: string) {
  const now = new Date();
  const dateParts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now).map(part => [part.type, part.value]));
  const midnightGuess = Date.UTC(Number(dateParts.year), Number(dateParts.month) - 1, Number(dateParts.day));
  const localAtGuess = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(midnightGuess)).map(part => [part.type, part.value]));
  const representedAsUtc = Date.UTC(Number(localAtGuess.year), Number(localAtGuess.month) - 1, Number(localAtGuess.day), Number(localAtGuess.hour), Number(localAtGuess.minute), Number(localAtGuess.second));
  const since = new Date(midnightGuess - (representedAsUtc - midnightGuess)).toISOString();
  // Sleeve-aware (2026-11-23): index (SPX/SPY) and equity entries count separately.
  // Convexity-swarm rows (2026-11-24) belong to the THIRD sleeve and count toward
  // neither — without this filter one swarm would silently eat an equity slot.
  const { data, error } = await createAdminClient().from("paper_trade_orders").select("underlying,created_at,risk_snapshot").eq("user_id", userId).eq("action", "buy_to_open").gte("created_at", since).neq("status", "rejected");
  if (error) throw new Error(`Trade journal unavailable: ${error.message}`);
  // Explore-mode entries taken OUTSIDE the old budget (2026-11-25) are excluded too, so
  // the budget keeps counting exactly what it would have allowed on its own.
  // SPX kickers are companions of a counted primary, not entries of their own.
  const rows = (data ?? []).filter(row => { const snap = row.risk_snapshot as { strategy?: string; outsideBudget?: boolean } | null; return snap?.strategy !== "convexity-swarm" && snap?.outsideBudget !== true && !String(snap?.strategy ?? "").endsWith("-kicker"); });
  const index = rows.filter(row => ["SPX", "SPY"].includes(String(row.underlying))).length;
  // Morning sub-count for the equity sleeve's budget: entries before 12:30 ET.
  const morningCutoff = new Date(new Date(since).getTime() + 750 * 60_000).toISOString();
  const equityRows = rows.filter(row => !["SPX", "SPY"].includes(String(row.underlying)));
  return { index, equity: equityRows.length, equityMorning: equityRows.filter(row => String(row.created_at) < morningCutoff).length };
}

// Housekeeping skips — the setup is already expressed (holding / duplicate id) or
// the lane deliberately doesn't cover the symbol. EVERY skip of a fresh qualified
// fire is recorded and displayed (user call, 2026-11-19: "I want to see those
// skipped rows"); this list only decides which ones ALSO page Telegram, so a held
// position doesn't ping the phone every hour while the setup keeps re-firing.
const SILENT_SKIPS = ["paper lane is SPX-only", "stale signal", "signal already traded", "already holding this contract", "already traded this name this side today", "opening hold", "scalp lane off", "morning budget"];

// `options.armDeadline`: absolute time by which the optional SPX test arm must be DONE
// (the every-minute tick passes one so the arm can never eat the steps that follow).
export async function runAutoEntry(snapshot: CommandCenter | null, underlying: string, options?: { armDeadline?: number }): Promise<{ entered: string | null; skipped?: string }> {
  // FAIL LOUD (2026-11-23): a throw inside the gate chain used to escape to the cron
  // route's catch — PAST shadow recording — so the 13:24 SPX 7270C fire vanished with
  // no order, no shadow row, no reason. An exception in the entry path is an incident
  // (the rh lane has paged on this since 8/11); now it records like any skip AND pages.
  const result = await evaluateAutoEntry(snapshot, underlying, options).catch(async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const { data: owner } = await createAdminClient().from("profiles").select("id").limit(1).maybeSingle();
    if (owner && snapshot?.signal && ["enter_call", "enter_put"].includes(snapshot.signal.action)) await createAlert({
      userId: owner.id, eventKey: `paper-entry-error-${snapshot.signal.id}`, severity: "critical",
      title: `Paper entry lane hit an unexpected error on a live ${underlying} signal`,
      body: `A qualified ${underlying} fire could not be processed: ${message.slice(0, 250)}. No order was placed; the miss is shadow-tracked. If this repeats, the paper lane needs attention.`,
      metadata: { kind: "paper_entry_error", underlying, signalId: snapshot.signal.id, error: message },
    }).catch(() => undefined);
    return { entered: null, skipped: `error: ${message.slice(0, 160)}` };
  });
  const signal = snapshot?.signal;
  if (result.skipped && signal?.contract && ["enter_call", "enter_put"].includes(signal.action)
    && Date.now() - signal.generatedAt <= 120_000) {
    try {
      // recordShadowSkip dedupes to one row per action+setup per hour; the Telegram
      // alert rides the same gate so a persisting setup pings once, not every minute.
      const { recorded } = await recordShadowSkip({ signal, underlying, skipReason: result.skipped });
      if (recorded && !SILENT_SKIPS.some(prefix => result.skipped!.startsWith(prefix))) {
        const { data: owner } = await createAdminClient().from("profiles").select("id").limit(1).maybeSingle();
        if (owner) {
          const side = signal.action === "enter_call" ? "CALL" : "PUT";
          await createAlert({
            userId: owner.id, signalId: signal.id, eventKey: `signal-skip-${underlying}-${signal.action}-${signal.generatedAt}`, severity: "warning",
            title: `SIGNAL fired, NOT traded: ${underlying} ${side} (${signal.setup.replaceAll("_", " ")})`,
            body: `The engine qualified ${signal.contract.ticker.replace("O:", "")} asking $${signal.contract.ask.toFixed(2)} with ${underlying} at ${signal.market.price.toFixed(2)}, but the paper lane skipped it: ${result.skipped}. ${signal.reasons[0] ?? ""} The miss is now shadow-tracked — the dashboard's Signal Feed shows what it would have done.`,
            metadata: { kind: "signal_skip", underlying, contractTicker: signal.contract.ticker, ask: signal.contract.ask, skipReason: result.skipped },
          });
        }
      }
    } catch (shadowError) { console.error("shadow skip recording failed", shadowError instanceof Error ? shadowError.message : shadowError); }
  }
  return result;
}

async function evaluateAutoEntry(snapshot: CommandCenter | null, underlying: string, options?: { armDeadline?: number }): Promise<{ entered: string | null; skipped?: string }> {
  // FULL-WATCHLIST SPEC (user call, 2026-11-23, reversing the 11-19 SPX-only rule for
  // PAPER only): "trade all the stocks in my watchlist — $500 max per ticker, 5
  // tickers a day." Which names may trade is config now (settings.allowedUnderlyings
  // via validatePaperEntry), the $500/ticker rides maxTradeDebit, 5/day rides
  // maxTradesPerDay, 5 concurrent rides maxOpenPositions. The ledger answers "would
  // this make money" with a measured record before any real dollar follows — two hot
  // days (one of them a crash tape) are not evidence, the next month is.
  // SPX keeps its PAIR structure (quality + convex kicker) below.
  const signal = snapshot?.signal;
  let contract = signal?.contract;
  if (!signal || !contract || !["enter_call", "enter_put"].includes(signal.action)) return { entered: null };
  // Freshness: act only on signals generated within the last two minutes.
  if (Date.now() - signal.generatedAt > 120_000) return { entered: null, skipped: "stale signal" };
  // 2026-11-30 owner call: daily Telegram start/pause also controls PAPER.
  // Missing settings fail closed. Human Telegram commands/taps never use this gate.
  const entryBlock = await autonomousEntryBlock(signal.generatedAt);
  if (entryBlock) return { entered: null, skipped: entryBlock };
  const admin = createAdminClient();
  const { data: owner } = await admin.from("profiles").select("id").limit(1).maybeSingle();
  if (!owner) return { entered: null };
  const settings = await loadRiskSettings(owner.id);
  if (!settings.autoEntriesEnabled || !settings.paperTradingEnabled) return { entered: null, skipped: "autonomy off" };
  if (signal.setup === "scalp_reclaim" && !settings.scalpEntriesEnabled) return { entered: null, skipped: "scalp lane off" };
  // One order per signal, ever.
  const { data: existing } = await admin.from("paper_trade_orders").select("id").eq("signal_id", signal.id).limit(1).maybeSingle();
  if (existing) return { entered: null, skipped: "signal already traded" };
  const { data: control, error: controlError } = await admin.from("position_manager_control").select("*").eq("id", true).single();
  if (controlError || !control) return { entered: null, skipped: "entry control unavailable" };
  if (control?.kill_switch) return { entered: null, skipped: "kill switch" };
  // EXPLORE MODE (user call 2026-11-25: "does it make sense to cap the number of trades
  // on the paper account — we are missing some real bangers"). Paper losses are free and
  // missing data is not: with the flag on, the EQUITY sleeve takes every first signal per
  // name per side per day. The count budgets below (cross-name cooldown, morning budget,
  // last-slots gate, trades/day, concurrent cap, daily-loss stop) stop being vetoes and
  // become a TAG — risk_snapshot.outsideBudget + budgetReason — so the capped record
  // (the real-money rehearsal) is still there, alongside the full picture. Their own
  // justification came from the hindsight-entry corpus and is unvalidated. Everything
  // that is not a count budget still applies: opening hold, entry gate, one entry per
  // name per side, earnings guard, $ per-trade cap, buying power, entry window, kill
  // switch. The index sleeve (SPX/SPY) and real money are untouched.
  const exploreAll = Boolean((control as { paper_explore_all?: boolean } | null)?.paper_explore_all) && !["SPX", "SPY"].includes(underlying);
  let budgetReason: string | null = null;
  if (!["SPX", "SPY"].includes(underlying)) {
    const { data: paceRows, error: paceError } = await admin.from("paper_trade_orders").select("underlying,risk_snapshot")
      .eq("user_id", owner.id).eq("action", "buy_to_open").neq("status", "rejected")
      .gt("created_at", new Date(Date.now() - ENTRY_POLICY.paperWindowMinutes * 60_000).toISOString());
    if (paceError) return { entered: null, skipped: "paper pace data unavailable" };
    // 2026-11-30 owner call: the pace is a hard limit, explore mode included — explore
    // entries count toward it and cannot pass it. The skipped fire is shadow-recorded.
    const reason = paperPaceReason((paceRows ?? []).filter(countedEquityEntry).length);
    if (reason) return { entered: null, skipped: reason };
  }
  // Select the control row without naming the optional column: old databases
  // must still return kill_switch and paper_explore_all before migration.
  const gateMode = control?.entry_gate_mode === "enforce" ? "enforce" : "shadow";
  let entryGate: ReturnType<typeof entryGateDecision> | { mode: typeof gateMode; error: string };
  try {
    const { scoreEntry, entryGateDecision } = await import("@/lib/ml/entry-gate");
    const etParts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map(part => [part.type, part.value]));
    const verdict = scoreEntry({
      bars: ((snapshot?.market as { bars?: Array<{ close: number }> })?.bars ?? []),
      etMinutes: Number(etParts.hour) * 60 + Number(etParts.minute),
      dir: signal.action === "enter_call" ? 1 : -1,
      isIndex: ["SPX", "SPY", "QQQ", "GLD", "SLV"].includes(underlying),
      dow: ["Mon", "Tue", "Wed", "Thu", "Fri"].indexOf(String(etParts.weekday)),
      premium: contract.ask,
    });
    entryGate = entryGateDecision(verdict, gateMode);
    if (verdict.skip) {
      const reason = `entry scorer: dying-trade profile (score ${verdict.prob.toFixed(4)} above ${verdict.threshold.toFixed(4)}${verdict.legPct != null ? `, 30-min leg ${verdict.legPct.toFixed(2)}%` : ", leg unknown"})`;
      if (gateMode === "enforce") return { entered: null, skipped: reason };
      // Shadow: the opinion lives ONLY on the entry's risk_snapshot.entryGate. It must
      // not touch signal_shadow_ledger — that table is the Signal Feed's "skipped" list
      // and it keeps one row per underlying+action+setup per hour, so a counterfactual
      // row there would list a traded fire as skipped AND take the hour's slot, silencing
      // a genuine later skip and its "NOT traded" alert (Opus review, 2026-11-28).
    }
  } catch (error) {
    if (gateMode === "enforce") throw error;
    entryGate = { mode: gateMode, error: error instanceof Error ? error.message : String(error) };
    console.error("entry gate shadow scoring failed", entryGate.error);
  }
  const [trading, tradesToday, { data: recentExits, error: recentExitsError }] = await Promise.all([
    getPaperTradingState(), entriesToday(owner.id),
    admin.from("paper_trade_orders").select("contract_ticker,risk_snapshot,updated_at").eq("user_id", owner.id).eq("action", "sell_to_close").gte("updated_at", new Date(Date.now() - PAPER_RULES.cooldownMinutes * 60_000).toISOString()),
  ]);
  // FAIL CLOSED (2026-08-18 doctrine): an unanswerable cooldown question means NO —
  // a transient query error must never read as "no recent exits, clear to enter".
  if (recentExitsError) return { entered: null, skipped: `cooldown data unavailable: ${recentExitsError.message}` };
  const cooldown = entryCooldownActive({ action: signal.action, recentExits: (recentExits ?? []).map(row => ({ contractTicker: String(row.contract_ticker), exitReason: (row.risk_snapshot as { exitReason?: string } | null)?.exitReason ?? null, at: String(row.updated_at) })) });
  // The cooldown is global across names (it exists to protect the trades/day budget);
  // same-name same-side re-entry is already barred below, so in explore mode it only tags.
  if (cooldown) { if (!exploreAll) return { entered: null, skipped: "cooldown" }; budgetReason ??= "cooldown after a same-side stop-out"; }
  const etMin = (() => { const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()); return Number(parts.find(part => part.type === "hour")?.value) * 60 + Number(parts.find(part => part.type === "minute")?.value); })();
  // MORNING-ONLY RULE REMOVED (user call, 2026-11-19): the 2026-08-27 cutoff was
  // measured on 10:00-10:59 CHASES of spent moves; on 11/19 it vetoed a FRESH
  // 11:55 AM opening-range breakdown (SPX 7275P, +~175% unbought). The engine's
  // 0.10-0.65 ATR extension gate is the anti-chase control now — it only qualifies
  // breakouts as they happen, at any hour. The configurable risk-settings window
  // (currently 9:30-14:45 ET in validatePaperEntry) remains the outer bound.
  const earningsBlock = await activeEarningsGuard(underlying, { swingEntry: etMin >= 930 });
  if (earningsBlock) return { entered: null, skipped: earningsBlock };
  // Never re-enter a contract already held: with maxOpenPositions > 1 the global cap
  // permits a second position, but doubling the SAME contract is unintended averaging.
  const pickTicker = contract.ticker;
  if (trading.positions.some(position => `O:${position.symbol}` === pickTicker)) return { entered: null, skipped: "already holding this contract" };
  // NOTE: event-day caution applies to the REAL-MONEY lane only — paper deliberately
  // trades unfiltered (its record measures the raw strategy, event days included).
  // TWO SLEEVES (user call, 2026-11-23: "give SPX and SPY their own budget of 2000 —
  // their own lane, and the rest their own"): the index sleeve runs $1,800 quality +
  // $200 SPX kicker (= the $2,000 budget), ONE position at a time (SPX and SPY are
  // the same market), 3 entries/day. The equity sleeve keeps the watchlist spec:
  // $500/ticker, 5/day, 5 concurrent (= the $2,500 budget). Positions and daily
  // counts are classified by OCC root so the sleeves can never consume each other's
  // slots: five equity entries leave the SPX lane fully armed, and vice versa.
  const isIndex = ["SPX", "SPY"].includes(underlying);
  const sleeveSettings = isIndex ? { ...settings, maxTradeDebit: 1800, maxOpenPositions: 1, maxTradesPerDay: 3 } : settings;
  const isIndexOcc = (symbol: string) => /^(SPXW|SPX|SPY)\d/.test(symbol.replace(/^O:/, ""));
  // Convexity-swarm positions (third sleeve, 3-7 DTE) share OCC roots with the equity
  // sleeve — exclude them so a live swarm never consumes an equity concurrency slot.
  const { data: convexityRows } = await admin.from("paper_trade_orders").select("contract_ticker").eq("action", "buy_to_open").eq("risk_snapshot->>strategy", "convexity-swarm").gte("created_at", new Date(Date.now() - 14 * 86_400_000).toISOString());
  const convexityTickers = new Set((convexityRows ?? []).map(row => String(row.contract_ticker)));
  // Outside-budget explore positions do not occupy the budget's concurrency slots either.
  // The NEWEST journal row per ticker decides (2026-11-29): a contract bought yesterday as an
  // outside-budget test trade can be today's counted main trade, and must not be hidden.
  const { data: recentBuys } = await admin.from("paper_trade_orders").select("contract_ticker,risk_snapshot").eq("action", "buy_to_open").neq("status", "rejected").gte("created_at", new Date(Date.now() - 14 * 86_400_000).toISOString()).order("created_at", { ascending: false }).limit(2000);
  const outsideTickers = latestOutsideBudgetTickers(recentBuys ?? []);
  const sleevePositions = trading.positions.filter(position => isIndexOcc(String(position.symbol)) === isIndex && !convexityTickers.has(`O:${position.symbol}`) && !outsideTickers.has(`O:${position.symbol}`));
  const sleeveTradesToday = isIndex ? tradesToday.index : tradesToday.equity;
  // ONE ENTRY PER NAME PER SIDE PER DAY (2026-11-24, after NVDA fired twice in 5
  // minutes and the lane bought both strikes): the research corpus that validated
  // every rule records exactly ONE event per (day, symbol, direction) — a same-day
  // same-side re-entry is behavior the backtests never measured. Align live with
  // what was validated. Convexity swarms are exempt (their own lane, own budget).
  const sideChar = signal.action === "enter_call" ? "C" : "P";
  const { data: todaysSameName } = await admin.from("paper_trade_orders").select("contract_ticker")
    .eq("action", "buy_to_open").eq("underlying", underlying)
    .gte("created_at", `${new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date())}T00:00:00-05:00`)
    .neq("status", "rejected");
  const sameSideToday = (todaysSameName ?? []).some(row => {
    const ticker = String(row.contract_ticker);
    return !convexityTickers.has(ticker) && new RegExp(`\\d{6}${sideChar}\\d{8}$`).test(ticker);
  });
  if (sameSideToday) return { entered: null, skipped: "already traded this name this side today" };
  // AFTERNOON RESERVE (recalibrated same night, 2026-11-23): the first version capped
  // mornings at 2 of 5 entries, fitted to the 11/23 replay where afternoon fires
  // carried the day (+$46 vs +$966). A 1-year scan of 3,028 real surge events across
  // the watchlist then showed 11/23 was the OUTLIER: 47% of strong surges start
  // 9:30-10:00, morning follow-through 68.7% decaying monotonically to 54.2% after
  // 12:30 (user's instinct, confirmed). The durable lesson from 11/23 is only "never
  // exhaust every slot": mornings may now spend all but TWO of the day's entries;
  // two stay reserved for afternoon continuation re-fires. Skips remain shadow-
  // tracked, so the ledger keeps scoring whatever this reserve costs or saves.
  const afternoonReserve = 2;
  if (!isIndex && etMin < 750 && tradesToday.equityMorning >= Math.max(1, sleeveSettings.maxTradesPerDay - afternoonReserve)) {
    const reason = `morning budget: ${sleeveSettings.maxTradesPerDay - afternoonReserve} equity entries already taken before 12:30 ET — ${afternoonReserve} slots held for afternoon setups`;
    if (!exploreAll) return { entered: null, skipped: reason };
    budgetReason ??= reason;
  }
  // LAST-SLOTS HEALTH GATE (user call 2026-11-23: "can things like vwap be used to
  // choose"): when the equity sleeve is down to its final 2 daily entries, a fire may
  // spend one only if the name's dip today HELD session VWAP (health >= 1) — the
  // 1-year scan's accumulation tell (held: 85.6% second-leg vs 57-65% broken; 97%
  // when morning+held). Early slots trade as normal: fresh surges often have no
  // pullback yet (health 0) and the year says they are the best cohort — only the
  // LAST bullets demand proof. Best-effort (a bars hiccup scores 0, which only
  // matters in the last-2 regime); every veto is shadow-tracked like all skips.
  if (!isIndex && budgetReason == null && sleeveSettings.maxTradesPerDay - sleeveTradesToday <= 2) {
    const { pullbackHealthNow } = await import("@/lib/options/pullback-grade");
    const health = await pullbackHealthNow(underlying, signal.action === "enter_call" ? 1 : -1).catch(() => 0);
    if (health < 1) {
      const reason = `last ${sleeveSettings.maxTradesPerDay - sleeveTradesToday} slots are reserved for proven setups — ${underlying}'s dip has not held VWAP today (health ${health})`;
      if (!exploreAll) return { entered: null, skipped: reason };
      budgetReason ??= reason;
    }
  }
  // CHEAPER-STRIKE FALLBACK (user call 2026-11-23: MU fired 11 times, every pick
  // $1,000+, all skipped on the $500 cap): when the signal's quality pick busts the
  // sleeve's per-trade cap, buy the highest-delta ELIGIBLE strike that fits instead —
  // the same capped-quality-pick rule the Telegram cards already use. Never sit out
  // a live thesis on a technicality (participation-over-perfection doctrine).
  if (contract.ask * 100 > sleeveSettings.maxTradeDebit) {
    const pick = contract;
    const affordable = (snapshot?.contracts ?? [])
      .filter(row => row.side === pick.side && row.expirationDate === pick.expirationDate && row.eligible && row.bid > 0 && row.ask > 0 && row.ask * 100 <= sleeveSettings.maxTradeDebit && row.ticker !== pick.ticker)
      .sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0))[0];
    if (!affordable) return { entered: null, skipped: `pick costs $${(pick.ask * 100).toFixed(0)} (cap $${sleeveSettings.maxTradeDebit}) and no eligible cheaper strike fits` };
    contract = affordable;
    if (trading.positions.some(position => `O:${position.symbol}` === affordable.ticker)) return { entered: null, skipped: "already holding this contract" };
  }
  const quantity = computePositionSize({ ask: contract.ask, equity: Number(trading.account.equity), optionsBuyingPower: Number(trading.account.options_buying_power), settings: sleeveSettings });
  // "An order is already open" is account-wide; in explore mode several names can fire in
  // the same minute, so only a pending order on THIS name blocks.
  // A working 0.30-delta test order never vetoes a main entry (it is outside the budget).
  const mainOrders = trading.orders.filter(order => !String(order.client_order_id ?? "").startsWith(DELTA_ARM_ORDER_PREFIX));
  const gateOrders = exploreAll ? mainOrders.filter(order => order.symbol.startsWith(underlying) && /\d/.test(order.symbol.charAt(underlying.length))) : mainOrders;
  const calendar = await getMarketCalendar();
  // One risk check for any candidate contract (the next-expiry swap below re-runs it).
  const swarmDay = await loadSwarmDayPnl(admin, trading.positions);
  const checkRisk = (candidate: ScanContract, size: number, sessionDte = false) => {
    let result = validatePaperEntry({ signal, contract: candidate, calendar, ...trading, orders: gateOrders, positions: sleevePositions, tradesToday: sleeveTradesToday, settings: sleeveSettings, quantity: size, sessionDte, excludedDayPnl: swarmDay.pnl });
    let budgetError: string | null = null;
    if (!result.allowed && exploreAll) {
      // Count budgets inside the risk gate (entries/day, concurrent positions, daily-loss
      // stop) tag instead of veto; every other risk error still blocks.
      const isBudgetError = (message: string) => /entries per day reached|open option positions reached|Daily loss limit/.test(message);
      const budgetErrors = result.errors.filter(isBudgetError);
      if (budgetErrors.length) {
        budgetError = budgetErrors[0]!;
        result = validatePaperEntry({ signal, contract: candidate, calendar, ...trading, orders: gateOrders, positions: [], tradesToday: 0, settings: { ...sleeveSettings, maxTradesPerDay: 10_000, maxOpenPositions: 10_000, maxDailyLoss: Number.MAX_SAFE_INTEGER }, quantity: size, sessionDte });
      }
    }
    return { result, budgetError };
  };
  const firstCheck = checkRisk(contract, quantity);
  let risk = firstCheck.result;
  if (firstCheck.budgetError) budgetReason ??= firstCheck.budgetError;
  if (!risk.allowed) return { entered: null, skipped: risk.errors[0] ?? "risk gate" };
  // Last check before the order: is this position already one the worker would sell?
  // Only SPY and SPX carry the underlying-invalidation exit (the worker has a live
  // price for those two alone), and scalp entries are exempt from it. A missing or
  // stale price never vetoes. The skip is shadow-tracked and alerted like every other.
  if ((underlying === "SPY" || underlying === "SPX") && signal.setup !== "scalp_reclaim") {
    const livePrice = underlying === "SPY" ? await latestTradePrice("SPY").catch(() => null) : snapshot?.spotPrice ?? null;
    if (invalidAtEntry({ action: signal.action, market: signal.market, price: livePrice })) {
      const call = signal.action === "enter_call";
      const level = call ? signal.market.openingRangeHigh : signal.market.openingRangeLow;
      return { entered: null, skipped: `already invalid at entry: ${underlying} at ${Number(livePrice).toFixed(2)} is back ${call ? "at or below" : "at or above"} ${level.toFixed(2)}, the level the exit rule sells on` };
    }
  }
  // NEXT-EXPIRY DEFAULT (user call 2026-11-28: "put in all the suggestions", after the
  // entry history tests). Same fire, same exits, 3,991 matched pairs over 34 months: the
  // next listed expiry beat the 0DTE by +4.7 pts/trade in 2026 [+2.5, +7.1] and +7.1 in
  // 2024-25 at 1c/side, and stopped out half as often (23% vs 46%). Holm-significant,
  // and the only tested change that was. It is NOT proven profitable on its own
  // (+1.3%/trade, range -1.6 to +4.6), so the 0DTE ran beside it as an outside-budget
  // twin to keep measuring the difference on real paper fills — stopped 2026-12-16
  // (SAME_DAY_TWIN below).
  // Paper only; scalp entries and the real-money lanes are unchanged. For this choice
  // SPY/SPX DTE is counted in SESSIONS (lib/options/session-dte.ts), so Friday's Monday
  // expiry qualifies; the shared screen elsewhere still counts calendar days.
  const sameDayPick = contract;
  let sameDayQuantity = risk.quantity;
  let pairArm: { contract: ScanContract; sessionsOut: number } | null = null;
  let swapSkipped: string | null = null;
  if (contract.dte === 0 && signal.setup !== "scalp_reclaim") {
    sameDayQuantity = risk.quantity;
    const sameDayBudget = Math.max(0.01, Number(contract.midpoint.toFixed(2))) * risk.quantity;
    const next = await nextExpiryCandidates(snapshot, contract, sleeveSettings, sameDayBudget);
    if (!next) swapSkipped = "no next-expiry contract within two sessions that passes the same quality screen and fits the same budget";
    else {
      // Try the closest-delta candidates in order; the first that passes the full risk
      // gate wins. Size = the same premium budget, never above the account's own sizing
      // (contract-count cap, risk %, equity %) for that contract.
      for (const candidate of next.candidates) {
        if (trading.positions.some(position => `O:${position.symbol}` === candidate.ticker)) { swapSkipped = "already holding the next-expiry contract"; continue; }
        const bySameBudget = Math.floor(sameDayBudget / Math.max(0.01, Number(candidate.midpoint.toFixed(2))));
        const nextSize = Math.min(bySameBudget, computePositionSize({ ask: candidate.ask, equity: Number(trading.account.equity), optionsBuyingPower: Number(trading.account.options_buying_power), settings: sleeveSettings }));
        if (nextSize < 1) { swapSkipped = "next expiry costs more than the same-day budget"; continue; }
        const nextCheck = checkRisk(candidate, nextSize, true);
        if (!nextCheck.result.allowed) { swapSkipped = `next expiry failed the risk gate: ${nextCheck.result.errors[0] ?? "risk gate"}`; continue; }
        contract = candidate; risk = nextCheck.result; pairArm = { contract: sameDayPick, sessionsOut: next.sessionsOut }; swapSkipped = null;
        break;
      }
    }
  }
  // Record-only entry context (no veto): the spread paid, a stricter cost screen's
  // verdict, and the unsigned short-dated call/put volume split. These are the ideas the
  // history could not test (no historical quotes or flow); real fills will judge them.
  // Earnings phase from SEC filings (record-only, 2026-11-28): react / drift_1..5 / other,
  // unscheduled 8-Ks since the prior close, Form 144 count. Awaited BEFORE the order (capped
  // at 3 s, normally a fraction of a second) so the journal row follows the order with no
  // gap — the worker adopts any filled position it finds unjournaled (Codex 11/28).
  const entryContext = {
    earnings: await earningsTagCapped(underlying, signal.market.asOf),
    costGate: costGate(contract.spreadPct, sameDayPick.spreadPct),
    flow: flowSplit(snapshot?.contracts ?? [], signal.action === "enter_call" ? "call" : "put"),
  };
  const clientOrderId = `velocity-auto-${signal.id}`.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48);
  const entryLimit = Math.max(0.01, Number(contract.midpoint.toFixed(2)));
  // 1-2 DAY TEST, now inverted (2026-11-28): the next-expiry contract is the primary
  // (dteTest.arm "next-expiry", role "primary" — the worker gives it the SAME-DAY exit
  // rules: 15:10 flat, stops and trails unchanged) and the 0DTE it replaced is bought
  // beside it as the outside-budget twin (arm "same-day", role "twin"), same budget.
  // 2026-11-30: reserve the counted slot atomically immediately before submitting.
  // Include other in-flight reservations so overlapping cron ticks cannot both take
  // the last slot. Unknown submit outcomes keep their reservation for the window.
  // Every primary equity entry reserves a slot, explore entries included (2026-11-30).
  if (!isIndex) {
    const { data: pace, error: paceError } = await admin.rpc("reserve_paper_entry", {
      p_user: String(owner.id), p_client: clientOrderId, p_window: ENTRY_POLICY.paperWindowMinutes, p_max: ENTRY_POLICY.paperMaxEntries,
    });
    if (paceError || !pace) return { entered: null, skipped: "paper pace reservation unavailable" };
    if (pace.duplicate) return { entered: null, skipped: "signal already traded" };
    if (!pace.allowed) return { entered: null, skipped: paperPaceReason(Number(pace.count)) ?? "paper pace unavailable" };
  }
  // Re-read at placement time: slow context lookup must not slip through a pause.
  const finalBlock = await autonomousEntryBlock(signal.generatedAt);
  if (finalBlock) {
    await admin.from("paper_entry_reservations").delete().eq("client_order_id", clientOrderId);
    return { entered: null, skipped: finalBlock };
  }
  const outsideBudget = budgetReason != null;
  let order: Awaited<ReturnType<typeof submitPaperOptionOrder>>;
  try {
    order = await submitPaperOptionOrder({ symbol: contract.ticker, limitPrice: entryLimit, clientOrderId, quantity: risk.quantity });
  } catch (error) {
    if (error instanceof AlpacaHttpError && error.status >= 400 && error.status < 500) {
      await admin.from("paper_entry_reservations").delete().eq("client_order_id", clientOrderId);
    }
    throw error; // Ambiguous outcomes retain the pace reservation.
  }
  // Journal BEFORE the alert: the worker adopts any unjournaled position it sees, and an
  // adopted 3+ day contract would be stored in RIDE mode (Codex review, 2026-11-28).
  const { error: journalError } = await admin.from("paper_trade_orders").insert({
    user_id: owner.id, signal_id: signal.id, alpaca_order_id: order.id, client_order_id: order.client_order_id,
    action: "buy_to_open", underlying, contract_ticker: contract.ticker,
    quantity: risk.quantity, order_type: "limit", limit_price: entryLimit, max_debit: risk.debit, status: order.status,
    risk_snapshot: { autonomous: true, strategy: signal.setup, entryGate, entryContext, equity: risk.equity, dayPnl: risk.dayPnl, rules: settings, systemCaps: PAPER_RULES, outsideBudget, budgetReason,
      ...(pairArm ? { dteTest: { arm: "next-expiry", role: "primary", pairedWith: sameDayPick.ticker, sessionsOut: pairArm.sessionsOut } }
        : sameDayPick.dte === 0 ? { dteTest: { arm: "same-day", role: "primary", pairedWith: null, skipped: swapSkipped } } : {}) },
    broker_response: order,
    decision_bid: contract.bid, decision_ask: contract.ask, decision_quote_at: contract.quoteUpdatedAt ? new Date(contract.quoteUpdatedAt).toISOString() : null,
  });
  if (journalError) console.error("auto entry journal failed", journalError);
  await createAlert({
    userId: owner.id, signalId: signal.id, eventKey: `paper-entry-${order.id}`, severity: "success",
    title: `AUTONOMOUS entry: bought ${risk.quantity} ${signal.action === "enter_call" ? "call" : "put"}${risk.quantity === 1 ? "" : "s"} on ${underlying}`,
    body: `The engine fired a ${signal.setup.replaceAll("_", " ")} signal (confidence ${signal.confidence}) and entered on its own: BUY ${risk.quantity} × ${contract.ticker} at a $${entryLimit.toFixed(2)} limit — about $${risk.debit.toFixed(0)} at risk, sized to the account.${pairArm ? ` Next-expiry contract (${contract.expirationDate}) instead of the same-day ${sameDayPick.ticker.replace("O:", "")} — the history's better choice.` : ""} The worker guards the exit from here (stop, trail, time rules). Emergency stop in the dashboard halts future entries anytime.${outsideBudget ? ` EXPLORE entry — outside the old daily budget (${budgetReason}); taken because paper now trades every first signal per name and tags it.` : ""}`,
    metadata: { kind: "auto_entry", orderId: order.id, contractTicker: contract.ticker, limitPrice: entryLimit, quantity: risk.quantity, maxDebit: risk.debit, outsideBudget, budgetReason },
  }).catch(error => console.error("auto entry alert failed", error));
  // SAME-DAY TWIN STOPPED (user call 2026-12-16): over 11 live sessions (11/30-12/15)
  // the 0DTE twins lost -12.4% of debit (76 trades, -$4,284) vs -7.1% for the
  // next-expiry primaries (71, -$1,897), matching the 34-month history. Primaries keep
  // their dteTest tag; flip this to resume the pair test.
  const SAME_DAY_TWIN = false;
  if (pairArm && SAME_DAY_TWIN) await placeTestTwin({ generatedAt: signal.generatedAt, owner: String(owner.id), signalId: signal.id, setup: signal.setup, underlying, primary: contract, twin: pairArm.contract, twinQuantity: sameDayQuantity, sessionsOut: pairArm.sessionsOut });
  // CONVEX KICKER (user call, 2026-11-19): alongside the quality contract, one cheap
  // away-from-the-money contract under $200 — highest-delta eligible strike at ask
  // <= $2.00, same side and expiry. Its failure never voids the primary entry.
  // SPX-only (2026-11-23): on watch names the kicker would stack past the user's
  // $500-per-ticker spec; the index PAIR keeps its original design.
  let kickerTicker: string | null = null;
  if (underlying === "SPX") try {
    // NOT gated on `eligible`: the quality screens (10% spread cap especially) are
    // built for the primary leg and structurally reject every sub-$2 contract — a
    // $0.10 spread on a $0.60 option is 17%. The kicker's screen is a two-sided
    // market with real volume; the ticket price caps the risk.
    const lottery = (snapshot?.contracts ?? [])
      .filter(candidate => candidate.side === sameDayPick.side && candidate.expirationDate === sameDayPick.expirationDate
        && candidate.ticker !== sameDayPick.ticker && candidate.ticker !== contract.ticker
        && candidate.ask > 0 && candidate.ask <= 2 && candidate.bid > 0 && candidate.volume >= 50)
      .sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0))[0];
    if (lottery) {
      const lotteryLimit = Math.max(0.01, Number(lottery.midpoint.toFixed(2)));
      const companionBlock = await autonomousEntryBlock(signal.generatedAt);
      if (companionBlock) throw new Error(companionBlock);
      const lotteryOrder = await submitPaperOptionOrder({ symbol: lottery.ticker, limitPrice: lotteryLimit, clientOrderId: `velocity-auto-lot-${signal.id}`.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48), quantity: 1 });
      kickerTicker = lottery.ticker;
      // signal_id stays null: buy_to_open is unique per signal_id and the primary owns it
      // (the kicker's journal used to be rejected silently). Context via sourceSignalId.
      await admin.from("paper_trade_orders").insert({
        user_id: owner.id, signal_id: null, alpaca_order_id: lotteryOrder.id, client_order_id: lotteryOrder.client_order_id,
        action: "buy_to_open", underlying, contract_ticker: lottery.ticker,
        quantity: 1, order_type: "limit", limit_price: lotteryLimit, max_debit: lotteryLimit * 100, status: lotteryOrder.status,
        risk_snapshot: { autonomous: true, strategy: `${signal.setup}-kicker`, sourceSignalId: signal.id, pairedWith: contract.ticker }, broker_response: lotteryOrder,
      }).then(({ error }) => { if (error) console.error("kicker journal failed", error.message); });
      await createAlert({
        userId: owner.id, signalId: signal.id, eventKey: `paper-entry-kicker-${lotteryOrder.id}`, severity: "info",
        title: `Convex kicker: 1 × ${lottery.ticker.replace("O:", "")} at $${lotteryLimit.toFixed(2)}`,
        body: `Paired with the ${contract.ticker.replace("O:", "")} entry — about $${(lotteryLimit * 100).toFixed(0)} at risk, the ticket IS the stop. If the drive runs, this is the convexity.`,
        metadata: { kind: "auto_entry_kicker", contractTicker: lottery.ticker, pairedWith: contract.ticker },
      }).catch(() => undefined);
    }
  } catch (kickerError) { console.error("convex kicker failed", kickerError instanceof Error ? kickerError.message : kickerError); }
  // SPX 0.30-DELTA ARM (paper test, 2026-11-29; rules and the fixed judging rule are in
  // delta-arm.ts). LAST: after the main trade, its twin and the kicker are ordered and
  // journaled, so it can never delay, void or collide with them; its data reads are capped
  // at 8 s in total so a slow chain cannot eat the tick. One contract, no dollar cap,
  // outside the budget.
  if (underlying === "SPX" && signal.setup !== "scalp_reclaim") {
    await runDeltaArm({ generatedAt: signal.generatedAt, owner: String(owner.id), signalId: signal.id, setup: signal.setup, underlying, side: signal.action === "enter_call" ? "call" : "put",
      control: contract, buyingPower: Number(trading.account.options_buying_power), entryContext, deadline: options?.armDeadline ?? Date.now() + 20_000,
      unavailable: new Set([contract.ticker, sameDayPick.ticker, ...(kickerTicker ? [kickerTicker] : []), ...trading.positions.map(position => `O:${position.symbol}`), ...trading.orders.map(order => `O:${order.symbol}`)]),
    }).catch(error => { console.error("delta arm failed", error); return null; });
  }
  return { entered: contract.ticker };
}

// Latest trade for a stock, or null when it cannot be had FRESH (a delayed or failed
// feed must not veto an entry — see the 2026-11-25 delayed-feed incident).
async function latestTradePrice(symbol: string): Promise<number | null> {
  const key = process.env.ALPACA_API_KEY_ID; const secret = process.env.ALPACA_API_SECRET_KEY;
  if (!key || !secret) return null;
  const url = new URL(`https://data.alpaca.markets/v2/stocks/${encodeURIComponent(symbol)}/trades/latest`);
  url.searchParams.set("feed", STOCK_FEED);
  const response = await fetch(url, { headers: { "APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret }, cache: "no-store", signal: AbortSignal.timeout(4_000) });
  if (!response.ok) return null;
  const payload = await response.json() as { trade?: { p?: number; t?: string } };
  const price = Number(payload.trade?.p); const at = payload.trade?.t ? Date.parse(payload.trade.t) : NaN;
  return price > 0 && Number.isFinite(at) && Date.now() - at < 60_000 ? price : null;
}

// The 1-2 day test's next-expiry contract (the paper primary since 11/28): the next listed expiry after today, within two trading
// sessions, same side, nearest the primary's |delta| (0.45 when unknown), with a real
// two-sided book and a fresh quote. Null when no such contract is in the scan.
type ScanContract = CommandCenter["contracts"][number];
// Codex audit (2026-11-28): the twin must pass the SAME quality screen as the primary
// (spread and volume limits from the lane's settings) and fit the SAME budget — a
// minimum of one contract used to let a $400 twin pair with a $300 primary. A twin
// that cannot be bought inside the primary's budget is skipped and the skip recorded.
async function nextExpiryCandidates(snapshot: CommandCenter | null, primary: ScanContract, settings: { maxSpreadPct: number; minContractVolume: number; allowedDte: number[] }, budget: number): Promise<{ candidates: ScanContract[]; sessionsOut: number } | null> {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const later = (snapshot?.contracts ?? []).filter(candidate => candidate.side === primary.side && candidate.expirationDate > today
    && eligibleBySessions(candidate, settings.allowedDte) && candidate.bid > 0 && candidate.ask > 0 && candidate.spreadPct <= settings.maxSpreadPct && candidate.volume >= settings.minContractVolume
    && candidate.midpoint > 0 && candidate.midpoint <= budget
    && candidate.quoteUpdatedAt != null && Date.now() - candidate.quoteUpdatedAt < 10 * 60_000);
  if (!later.length) return null;
  const nextExpiry = later.map(candidate => candidate.expirationDate).sort()[0]!;
  const sessionsOut = (await getMarketCalendar()).tradingDaysBetween(today, nextExpiry);
  if (sessionsOut < 1 || sessionsOut > 2) return null;
  const targetDelta = Math.abs(primary.delta ?? 0.45);
  const candidates = later.filter(candidate => candidate.expirationDate === nextExpiry)
    .sort((a, b) => Math.abs(Math.abs(a.delta ?? 0.45) - targetDelta) - Math.abs(Math.abs(b.delta ?? 0.45) - targetDelta) || b.liquidityScore - a.liquidityScore);
  return candidates.length ? { candidates, sessionsOut } : null;
}

// Places and journals the same-day twin. Never blocks or undoes the primary; a failure pages.
const DELTA_ARM_ORDER_PREFIX = "velocity-d30-";
const DELTA_ARM_READ_BUDGET_MS = 8_000;
const DELTA_ARM_ORDER_RESERVE_MS = 7_000;
const DELTA_ARM_OVERRUN_MS = 6_000;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// SPX 0.30-delta arm: pick on the FULL chain of the earliest weekly expiry 1-2 sessions
// out (delta-arm.ts), then buy one contract. Returns the ticker bought, or null. Tagged
// dteTest.arm "next-expiry" so the worker gives it the same same-day exits as the main
// trade (stops, trails, flat by 15:10), and outsideBudget so it never takes the index
// sleeve's slot or daily count.
async function runDeltaArm(input: { generatedAt: number; owner: string; signalId: string; setup: string; underlying: string; side: "call" | "put"; control: ScanContract; buyingPower: number;
  unavailable: ReadonlySet<string>; entryContext: { earnings: unknown; flow: unknown }; deadline: number }): Promise<string | null> {
  const short = (ticker: string) => ticker.replace("O:", "");
  // HARD STOP: every network step below is raced against a clock, so the arm returns by
  // the deadline plus this margin whatever a slow broker or database does (Codex 11/29).
  const hardStop = input.deadline + DELTA_ARM_OVERRUN_MS;
  const left = () => hardStop - Date.now();
  const within = <T>(work: PromiseLike<T>, capMs: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), Math.max(0, Math.min(capMs, left()))); });
    return Promise.race([Promise.resolve(work), timeout]).finally(() => clearTimeout(timer));
  };
  const say = (alert: Parameters<typeof createAlert>[0]) => within(createAlert(alert), 1_500).catch(() => undefined);
  const skip = async (reason: string) => {
    console.log("delta arm skipped", reason);
    // A skip is said out loud and kept (alerts, kind delta_arm_skipped), so an arm that
    // never trades cannot pass for a quiet day.
    await say({ userId: input.owner, signalId: input.signalId, eventKey: ("delta-arm-skip-" + input.signalId).slice(0, 120), severity: "info",
      title: "SPX 0.30-delta test: no trade on this signal",
      body: "The test trade beside the main SPX buy (" + short(input.control.ticker) + ") was skipped: " + reason + ". The main trade is unaffected. Paper only.",
      metadata: { kind: "delta_arm_skipped", reason, controlTicker: input.control.ticker, sourceSignalId: input.signalId } });
    return null;
  };
  // TIME: everything here must finish by input.deadline. The order and its record need a
  // reserve (submit, journal, and in the worst case cancel + confirm), so the chain reads
  // only get what is left above that reserve, and the arm does not start without it.
  if (input.deadline - Date.now() < DELTA_ARM_ORDER_RESERVE_MS + 2_000) return skip("not enough time left in this minute's run");
  // Earliest weekly expiry 1-2 sessions out: the next session's chain, else the one after.
  const calendar = await getMarketCalendar();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const first = calendar.nextSession(today); const second = first ? calendar.nextSession(first) : null;
  let plan: DeltaArmPick<Awaited<ReturnType<typeof alpacaChainRows>>[number]> | null = null; let sessionsOut = 0;
  const readDeadline = Math.min(Date.now() + DELTA_ARM_READ_BUDGET_MS, input.deadline - DELTA_ARM_ORDER_RESERVE_MS);
  for (const [index, date] of [first, second].entries()) {
    if (!date) continue;
    const calendarDte = Math.round((Date.parse(`${date}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000);
    let rows: Awaited<ReturnType<typeof alpacaChainRows>>;
    try {
      // COMPLETE chain or nothing (strict), inside what is left of the read budget.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("chain read ran out of time")), Math.max(0, readDeadline - Date.now())); });
      try { rows = await Promise.race([alpacaChainRows("SPX", date, calendarDte, { strict: true }), timeout]); } finally { clearTimeout(timer); }
    } catch (error) {
      // A failed read proves nothing about whether this expiry lists a weekly, so the arm
      // skips — it never moves on to a later expiry on uncertainty (Codex review 11/29).
      return skip("the SPX chain for " + date + " could not be read completely (" + (error instanceof Error ? error.message : String(error)).slice(0, 120) + ")");
    }
    const weekly = rows.filter(row => SPXW_TICKER.test(row.ticker));
    if (!weekly.length) continue; // read fine, and no weekly is listed for that session
    plan = pickDeltaArm({ rows: weekly, side: input.side, now: Date.now(), unavailable: input.unavailable }); sessionsOut = index + 1;
    break; // the EARLIEST listed expiry decides; never hunt a later one for a better delta
  }
  if (!plan) return skip("no weekly SPX chain 1-2 sessions out");
  if (!plan.ok) return skip(plan.reason);
  const { contract: arm, absDelta, pctFromSpot, quoteAgeSec, spot } = plan;
  if (input.deadline - Date.now() < DELTA_ARM_ORDER_RESERVE_MS) return skip("the chain read left too little time to place and record the order safely");
  if (arm.ask * 100 > input.buyingPower) return skip("not enough options buying power for one contract (about $" + (arm.ask * 100).toFixed(0) + ")");
  const admin = createAdminClient();
  const limit = Math.max(0.01, Number(((arm.bid + arm.ask) / 2).toFixed(2)));
  const clientOrderId = (DELTA_ARM_ORDER_PREFIX + input.signalId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48);
  const terminalUnfilled = (state: { status: string; filled_qty?: string | null }) => ["canceled", "expired", "rejected"].includes(state.status) && !(Number(state.filled_qty) > 0);
  const notPlaced = async (why: string) => {
    await say({ userId: input.owner, eventKey: ("delta-arm-failed-" + input.signalId).slice(0, 120), severity: "warning",
      title: "SPX 0.30-delta test trade not placed",
      body: "The test trade beside the main SPX buy was not placed: " + why.slice(0, 200) + ". The main trade is unaffected. Paper only.",
      metadata: { kind: "delta_arm_failed", contractTicker: arm.ticker, clientOrderId, error: why.slice(0, 300), sourceSignalId: input.signalId } });
    return null;
  };
  // Nothing is known to be open, but it cannot be ruled out: page, and report the ticker as possibly held.
  const uncertain = async (kind: string, what: string) => {
    await say({ userId: input.owner, eventKey: ("delta-arm-" + kind + "-" + input.signalId).slice(0, 120), severity: "critical",
      title: "SPX 0.30-delta test trade needs a look: " + short(arm.ticker),
      body: what + " If it is open, it is open WITHOUT its same-day exit rules: check the paper account for " + short(arm.ticker) + " and close it by hand if it is there. The main trade is unaffected. Paper only.",
      metadata: { kind: "delta_arm_" + kind, contractTicker: arm.ticker, clientOrderId, sourceSignalId: input.signalId } });
    return arm.ticker;
  };
  const companionBlock = await within(autonomousEntryBlock(input.generatedAt), 1_500)
    .catch(() => "entry control unavailable (read timed out)");
  if (companionBlock) return skip(companionBlock);
  let order: Awaited<ReturnType<typeof submitPaperOptionOrder>>;
  try {
    order = await within(submitPaperOptionOrder({ symbol: arm.ticker, limitPrice: limit, quantity: 1, clientOrderId }), 4_000);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The broker answered with a refusal (4xx): nothing was created.
    if (error instanceof AlpacaHttpError && error.status >= 400 && error.status < 500) return notPlaced("the broker refused it: " + message);
    // Anything else (network failure, our own time limit, a 5xx) is AMBIGUOUS: the order
    // may have been accepted, or may still be on its way. Ask by our own order id; only a
    // found order settles it — "not found" after an ambiguous failure proves nothing.
    const found = await within(findPaperOrderByClientId(clientOrderId), 3_000).catch(() => null);
    if (!found) return uncertain("unknown", "Sending the test order failed (" + message.slice(0, 120) + ") and the broker does not show it yet, so it may or may not have gone in.");
    order = found;
  }
  // An order that is already dead (rejected, cancelled, expired, nothing filled) is not a trade.
  if (terminalUnfilled(order)) return notPlaced("the broker shows the order as " + order.status);
  // signal_id stays null (one buy_to_open per signal_id; the main trade owns it); the
  // worker reads sourceSignalId for the market context.
  const journalRow = {
    user_id: input.owner, signal_id: null, alpaca_order_id: order.id, client_order_id: order.client_order_id,
    action: "buy_to_open", underlying: input.underlying, contract_ticker: arm.ticker,
    quantity: 1, order_type: "limit", limit_price: limit, max_debit: limit * 100, status: order.status,
    risk_snapshot: { autonomous: true, strategy: input.setup, sourceSignalId: input.signalId, outsideBudget: true, budgetReason: "SPX 0.30-delta test arm",
      entryContext: { earnings: input.entryContext.earnings, costGate: costGate(spreadPctOf(arm.bid, arm.ask)), flow: input.entryContext.flow },
      dteTest: { arm: "next-expiry", role: "delta-arm", pairedWith: input.control.ticker, sessionsOut },
      deltaArm: { rule: "nearest-delta", targetDelta: DELTA_ARM.target, absDelta, impliedVolatility: arm.impliedVolatility, pctFromSpot, spot, strike: arm.strike,
        sessionsOut, quoteAgeSec, controlTicker: input.control.ticker, controlAbsDelta: input.control.delta == null ? null : Number(Math.abs(input.control.delta).toFixed(3)) } },
    broker_response: order,
    decision_bid: arm.bid, decision_ask: arm.ask, decision_quote_at: arm.quoteUpdatedAt ? new Date(arm.quoteUpdatedAt).toISOString() : null,
  };
  // The journal row is what gives this position its same-day exits: without it the worker
  // adopts the fill untagged (a Friday->Monday contract would be left to RIDE). So the
  // write is retried; "saved" needs proof (a clean insert, or the row found after a
  // duplicate-key refusal — an earlier attempt can land with only its reply lost).
  let record: "saved" | "failed" | "unknown" = "failed"; let recordError = "";
  for (let attempt = 0; attempt < 3 && left() > 4_000; attempt++) {
    if (attempt) await wait(300);
    const outcome = await within(admin.from("paper_trade_orders").insert(journalRow), 1_500).then(result => result.error, (error: unknown) => ({ code: "timeout", message: error instanceof Error ? error.message : String(error) }));
    if (!outcome) { record = "saved"; break; }
    recordError = outcome.message; record = outcome.code === "timeout" ? "unknown" : "failed";
    if (outcome.code === "23505" || outcome.code === "timeout") {
      const check = await within(admin.from("paper_trade_orders").select("id").eq("alpaca_order_id", order.id).limit(1).maybeSingle(), 1_500).catch(() => null);
      if (check && !check.error && check.data) { record = "saved"; break; }
      if (!check || check.error) record = "unknown"; // could not look: not proven either way
    }
  }
  if (record !== "saved") {
    // No proven record: cancel to be safe. A cancel request being ACCEPTED is not the order
    // being cancelled (it can sit in pending_cancel and still fill); only a terminal,
    // unfilled state counts.
    let cancelled = false;
    if (left() > 1_500 && await within(cancelPaperOrder(order.id), 2_000).then(() => true, () => false)) {
      while (!cancelled && left() > 1_800) {
        await wait(500);
        const state = await within(getPaperOrder(order.id), 1_000).catch(() => null);
        if (state && terminalUnfilled(state)) cancelled = true;
        else if (state && (state.status === "filled" || Number(state.filled_qty) > 0)) break;
      }
    }
    console.error("delta arm journal not proven", { record, recordError, cancelled });
    const why = record === "unknown" ? "its record could not be confirmed (" + recordError.slice(0, 120) + ")" : "its record would not save (" + recordError.slice(0, 120) + ")";
    if (cancelled) {
      await say({ userId: input.owner, eventKey: ("delta-arm-unjournaled-" + input.signalId).slice(0, 120), severity: "warning",
        title: "SPX 0.30-delta test trade cancelled",
        body: "The test order for " + short(arm.ticker) + " was sent but " + why + ", so it was cancelled to be safe and the cancel is confirmed: nothing is open. The main trade is unaffected. Paper only.",
        metadata: { kind: "delta_arm_unjournaled", contractTicker: arm.ticker, orderId: order.id, cancelled: true, record, error: recordError.slice(0, 300) } });
      return null;
    }
    return uncertain("unjournaled", "The test order for " + short(arm.ticker) + " was sent but " + why + ", and its cancel could not be confirmed — it may have filled.");
  }
  await say({
    userId: input.owner, signalId: input.signalId, eventKey: "paper-entry-" + order.id, severity: "success",
    title: "SPX 0.30-DELTA TEST: also bought 1 x " + short(arm.ticker),
    body: "Same signal as the main SPX buy (" + short(input.control.ticker) + "): one contract expiring " + arm.expirationDate + " (" + sessionsOut + " trading session" + (sessionsOut === 1 ? "" : "s") + " out), strike " + arm.strike + ", " + pctFromSpot.toFixed(2) + "% from the index, delta " + absDelta.toFixed(2) + ", at a $" + limit.toFixed(2) + " limit (about $" + (limit * 100).toFixed(0) + "). Same exit rules as the main trade. Outside the budget. Paper only.",
    metadata: { kind: "delta_arm", orderId: order.id, contractTicker: arm.ticker, pairedWith: input.control.ticker, quantity: 1, limitPrice: limit, absDelta, pctFromSpot },
  });
  return arm.ticker;
}

async function placeTestTwin(input: { generatedAt: number; owner: string; signalId: string; setup: string; underlying: string; primary: ScanContract; twin: ScanContract; twinQuantity: number; sessionsOut: number }): Promise<void> {
  const admin = createAdminClient();
  const { twin, primary } = input;
  const short = (ticker: string) => ticker.replace("O:", "");
  try {
    // The twin is the 0DTE the primary replaced, bought at the quantity the risk gate had
    // already approved for it: the original same-day budget, not the primary's rounded spend.
    const twinLimit = Math.max(0.01, Number(twin.midpoint.toFixed(2)));
    const twinQuantity = Math.max(1, Math.floor(input.twinQuantity));
    const budget = twinLimit * twinQuantity;
    const companionBlock = await autonomousEntryBlock(input.generatedAt);
    if (companionBlock) throw new Error(companionBlock);
    const twinOrder = await submitPaperOptionOrder({ symbol: twin.ticker, limitPrice: twinLimit, quantity: twinQuantity,
      clientOrderId: ("velocity-dte2-" + input.signalId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) });
    // signal_id stays null: one buy_to_open per signal_id is a unique index (the primary
    // owns it); the worker reads sourceSignalId for the market context.
    const { error } = await admin.from("paper_trade_orders").insert({
      user_id: input.owner, signal_id: null, alpaca_order_id: twinOrder.id, client_order_id: twinOrder.client_order_id,
      action: "buy_to_open", underlying: input.underlying, contract_ticker: twin.ticker,
      quantity: twinQuantity, order_type: "limit", limit_price: twinLimit, max_debit: twinLimit * twinQuantity * 100, status: twinOrder.status,
      risk_snapshot: { autonomous: true, strategy: input.setup, sourceSignalId: input.signalId, outsideBudget: true, budgetReason: "1-2 day test twin (same-day side)",
        dteTest: { arm: "same-day", role: "twin", pairedWith: primary.ticker, sessionsOut: input.sessionsOut, primaryDebit: Number((budget * 100).toFixed(2)) } },
      broker_response: twinOrder,
      decision_bid: twin.bid, decision_ask: twin.ask, decision_quote_at: twin.quoteUpdatedAt ? new Date(twin.quoteUpdatedAt).toISOString() : null,
    });
    if (error) throw new Error("journal: " + error.message);
    await createAlert({
      userId: input.owner, signalId: input.signalId, eventKey: "paper-entry-" + twinOrder.id, severity: "success",
      title: "1-2 DAY TEST: also bought the same-day " + twinQuantity + " x " + short(twin.ticker),
      body: "Same signal, side and ~$" + (budget * 100).toFixed(0) + " budget as the main buy (" + short(primary.ticker) + ", expiring " + primary.expirationDate + ", " + input.sessionsOut + " trading session" + (input.sessionsOut === 1 ? "" : "s") + " out), but expiring today. Both follow the same exit rules, so the record shows what the extra time does. Outside the budget. Paper only.",
      metadata: { kind: "dte_test_twin", orderId: twinOrder.id, contractTicker: twin.ticker, pairedWith: primary.ticker, quantity: twinQuantity, limitPrice: twinLimit },
    }).catch(alertError => console.error("dte test alert failed", alertError));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("dte test twin failed", message);
    await createAlert({ userId: input.owner, eventKey: ("dte-test-failed-" + input.signalId).slice(0, 120), severity: "warning",
      title: "1-2 day test twin not placed: " + input.underlying,
      body: "The next-expiry entry went in, but its same-day twin (" + short(twin.ticker) + ") failed: " + message.slice(0, 200) + ". That pair is missing from the test.",
      metadata: { kind: "dte_test_failed", signalId: input.signalId, error: message } }).catch(() => undefined);
  }
}
