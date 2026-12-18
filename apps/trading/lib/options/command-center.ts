import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getHorizonChains, getMarketState, getOptionChain } from "./provider";
import { recordSpxSample, repairSpxSamples } from "./spx-bars";
import { scanUnusualFlow } from "./flow-scan";
import { generateSignal } from "./signal";
import { generateScalpSignal } from "./scalp";
import type { CommandCenter, Underlying } from "./types";
import type { RiskSettings } from "@/lib/settings/config";
import { DEFAULT_RISK_SETTINGS } from "@/lib/settings/config";

export async function refreshCommandCenter(underlying: Underlying,settings:RiskSettings=DEFAULT_RISK_SETTINGS,options?:{includeLongHorizons?:boolean}): Promise<CommandCenter> {
  // Chains ride Alpaca now (2026-11-19); the Massive key is no longer load-bearing.
  if (!process.env.ALPACA_API_KEY_ID || !process.env.ALPACA_API_SECRET_KEY) return { configured:false, asOf:Date.now(), market:null, spotPrice:null, contracts:[], signal:null, errors:["Alpaca market-data keys are not configured"] };
  if((settings.allowedUnderlyings as readonly string[]).includes(underlying)===false&&(["SPY","SPX"] as readonly string[]).includes(underlying))return {configured:true,asOf:Date.now(),market:null,spotPrice:null,contracts:[],signal:null,errors:[`${underlying} is disabled in risk settings`]};
  // SPX: fetch the chain first and record a spot sample so the market state
  // (which may be built from chain-sampled bars) includes the current minute.
  let marketResult:PromiseSettledResult<Awaited<ReturnType<typeof getMarketState>>>, chainResult:PromiseSettledResult<Awaited<ReturnType<typeof getOptionChain>>>;
  if (underlying === "SPX") {
    [chainResult] = await Promise.allSettled([getOptionChain(underlying,settings)]);
    if (chainResult.status === "fulfilled") await recordSpxSample(chainResult.value).catch(error => console.error("SPX sample failed", error));
    // Fill any hole in the sampled series (refresh outage, cold start) before the market state reads it.
    await repairSpxSamples().catch(error => console.error("SPX series repair failed", error));
    [marketResult] = await Promise.allSettled([getMarketState(underlying)]);
  } else {
    [marketResult, chainResult] = await Promise.allSettled([getMarketState(underlying), getOptionChain(underlying,settings)]);
  }
  const market = marketResult.status === "fulfilled" ? marketResult.value : null;
  const contracts = chainResult.status === "fulfilled" ? chainResult.value : [];
  const spotPrice=market?.displayPrice??contracts.find(contract=>contract.underlyingPrice!=null)?.underlyingPrice??null;
  // "No session bars yet" is a fact, not a fault, outside regular hours: the SPX read
  // assembles from chain samples in-session only, so a weekend/pre-open DATA NOTICE
  // saying so is noise that teaches the eye to skip the one banner that must stay
  // meaningful. In-session (from 9:35) the same condition IS a fault and still shows.
  const etNow=(()=>{const parts=new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",weekday:"short",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(new Date());const get=(type:string)=>parts.find(part=>part.type===type)?.value;return {weekday:String(get("weekday")),minutes:Number(get("hour"))*60+Number(get("minute"))};})();
  const inSession=!["Sat","Sun"].includes(etNow.weekday)&&etNow.minutes>=575&&etNow.minutes<960;
  const errors = [marketResult, chainResult].flatMap(result => result.status === "rejected" ? [String(result.reason)] : [])
    .filter(message => inSession || !(message.includes("have not accumulated yet") || message.includes("Market is closed")));
  // Inside the late-day swing window, only 1-2 DTE contracts are candidates (0DTE dies at the close).
  const etParts = new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(new Date());
  const etMinutes = Number(etParts.find(part=>part.type==="hour")?.value)*60 + Number(etParts.find(part=>part.type==="minute")?.value);
  const inSwingWindow = settings.swingTradingEnabled && etMinutes >= settings.swingEntryStartMinutes && etMinutes <= settings.swingEntryEndMinutes;
  let signal = market ? generateSignal(market, contracts, { deltaTarget:settings.deltaTarget, minDte:inSwingWindow ? 1 : 0, trendDayEnabled:settings.trendDayEntriesEnabled }) : null;
  // Scalp lane: when the main engine is only watching, look for a VWAP dip-and-reclaim
  // scalp. SPY scalps trade autonomously on paper; SPX scalps alert instantly (manual
  // Robinhood play) and execute on the agentic account only when rhAutoEntriesEnabled.
  if ((underlying === "SPY" || underlying === "SPX") && settings.scalpEntriesEnabled && market && signal && !signal.action.startsWith("enter")) {
    const scalp = generateScalpSignal(market, contracts, { deltaTarget:settings.deltaTarget });
    if (scalp) signal = scalp;
  }
  // Cap per expiration session actually present — on Fridays the short chain carries
  // Fri/Mon/Tue as dte 0/3/4, not 0/1/2 (weekends have no expirations).
  const shortDtes = [...new Set(contracts.map(contract => contract.dte))].sort((a, b) => a - b).slice(0, 3);
  const contractsByDte = shortDtes.flatMap(dte => {
    const bucket = contracts.filter(contract => contract.dte === dte);
    const ranked = bucket.slice(0, 40);
    // CONVEX-KICKER QUOTA (2026-11-19): ranking favors near-the-money liquidity, so
    // the <= $2 wings never survived the top-40 cut and the kicker pool (dashboard
    // box + the paper pair's second leg) was EMPTY. Keep the best cheap wings —
    // two-sided market and real volume, highest delta first — alongside the ranked set.
    const kept = new Set(ranked.map(contract => contract.ticker));
    // PER SIDE: on a trending day one side's wings carry all the delta and would
    // monopolize a single quota (seen live 2026-11-19: 12 call wings, 0 put wings —
    // the kicker box went blank the moment the primary pick was a put).
    const cheapWings = (["call", "put"] as const).flatMap(side => bucket
      .filter(contract => contract.side === side && !kept.has(contract.ticker) && contract.ask > 0 && contract.ask <= 2 && contract.bid > 0 && contract.volume >= 50)
      .sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0)).slice(0, 8));
    return [...ranked, ...cheapWings];
  });
  const admin = createAdminClient();
  // Long-dated (3M/6M/9M/1Y) monitoring contracts: fetched only when the cron asks
  // (every ~15 minutes); otherwise carried over from the previous snapshot. They are
  // NEVER passed to generateSignal — the 0-2 DTE strategy stays untouched.
  let longContracts:typeof contracts = [];
  // longRefreshedAt/longError: same staleness stamp the watch names carry (2026-11-27),
  // so a long-chain fetch that keeps failing ages visibly instead of serving old quotes.
  let longRefreshedAt:number|null = null; let longError:string|null = null;
  const previousPayload = async () => { const { data:previous } = await admin.from("options_monitor_snapshots").select("payload").eq("underlying",underlying).maybeSingle(); return previous?.payload as CommandCenter|undefined; };
  if (options?.includeLongHorizons) {
    const [longResult] = await Promise.allSettled([getHorizonChains(underlying,["1M","3M","6M","9M","1Y"],settings,spotPrice)]);
    if (longResult.status === "fulfilled" && longResult.value.length) { longContracts = longResult.value; longRefreshedAt = Date.now(); }
    else {
      if (longResult.status === "rejected") { longError = String(longResult.reason).slice(0,200); errors.push(`Long-horizon chain: ${String(longResult.reason)}`); }
      const previous = await previousPayload();
      longContracts = (previous?.contracts ?? []).filter(contract => contract.dte > 7);
      longRefreshedAt = previous?.longRefreshedAt ?? null; longError = longError ?? previous?.longError ?? null;
    }
  } else {
    const previous = await previousPayload();
    longContracts = (previous?.contracts ?? []).filter(contract => contract.dte > 7);
    longRefreshedAt = previous?.longRefreshedAt ?? null; longError = previous?.longError ?? null;
  }
  await scanUnusualFlow(underlying, contracts).catch(error => console.error("flow scan failed", error));
  const snapshot = { configured:true, asOf:Date.now(), market, spotPrice, contracts:[...contractsByDte, ...longContracts.slice(0,900)], signal, errors, longRefreshedAt, longError };
  const { error } = await admin.from("options_monitor_snapshots").upsert({ underlying, payload:snapshot, updated_at:new Date(snapshot.asOf).toISOString() });
  if (error) errors.push(`Snapshot persistence: ${error.message}`);
  if (signal && ["enter_call", "enter_put"].includes(signal.action)) {
    // Phase 3 stamp: the news state known at fire time rides the signal record.
    const newsContext = await import("@/lib/news/market-news").then(module => module.newsContextFor(underlying)).catch(() => null);
    // 30-min directional leg at fire time (research-scan definition, also the convexity
    // gate's): stamped so the 11:00 lottery-day detector reads real legs, not proxies.
    const legBars = (market as { bars?: Array<{ close: number }> }).bars ?? [];
    const legDir = signal.action === "enter_call" ? 1 : -1;
    const legPct30 = legBars.length >= 31 ? Number(((legBars[legBars.length - 1].close / legBars[legBars.length - 31].close - 1) * 100 * legDir).toFixed(2)) : null;
    const { error: signalError } = await admin.from("option_signals").upsert({ signal_id:signal.id, underlying, action:signal.action, setup:signal.setup, confidence:signal.confidence, contract_ticker:signal.contract?.ticker, fingerprint:`${signal.action}:${signal.contract?.ticker}:${signal.market.regime}`, market_snapshot:signal.market, contract_snapshot:signal.contract, reasons:signal.reasons, invalidation:signal.invalidation, generated_at:new Date(signal.generatedAt).toISOString(), news_context:newsContext, leg_pct30:legPct30 });
    if (signalError) errors.push(`Signal persistence: ${signalError.message}`);
    // Telegram bot (2026-11-21, user call): EVERY feed fire — all watch names, not
    // just SPX — becomes a one-tap Robinhood buy card. The module dedupes per
    // setup/side and no-ops until the bot env is configured.
    {
      const { proposeTelegramTrade } = await import("@/lib/telegram-bot/propose");
      await proposeTelegramTrade(signal, snapshot).catch(error => console.error("tg proposal failed", error instanceof Error ? error.message : error));
    }
    // SPX scalps ping Telegram instantly — they are manual Robinhood plays unless the
    // real-money autonomy toggle is on. One alert per side per hour keeps chop quiet.
    if (underlying === "SPX" && signal.setup === "scalp_reclaim" && signal.contract) {
      const { data: owner } = await admin.from("profiles").select("id").limit(1).maybeSingle();
      const hourKey = new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",hourCycle:"h23"}).format(new Date()).replaceAll(", ","-");
      if (owner) {
        const { createAlert } = await import("@/lib/alerts/server");
        // One-tap ticket link: opens the Robinhood desk with every field prefilled —
        // the only remaining human action is the buy button.
        const chain = /^O:([A-Z]+?)\d{6}[CP]/.exec(signal.contract.ticker)?.[1] ?? "SPXW";
        const domain = process.env.VERCEL_PROJECT_PRODUCTION_URL ?? process.env.VERCEL_URL;
        const ticketUrl = domain ? `https://${domain}/dashboard/robinhood?chain=${chain}&type=index&exp=${signal.contract.expirationDate}&strike=${signal.contract.strike}&side=${signal.contract.side}&qty=1&limit=${signal.contract.ask.toFixed(2)}` : null;
        await createAlert({
          userId: owner.id, signalId: signal.id, eventKey: `scalp-spx-${signal.action}-${hourKey}`, severity: "warning",
          title: `SPX SCALP setup: ${signal.action === "enter_call" ? "dip reclaimed — call" : "pop failed — put"}`,
          body: `${signal.reasons[0]}. Candidate: ${signal.contract.ticker.replace("O:","")} asking $${signal.contract.ask.toFixed(2)}. The plan (backtested over 41 reclaim days): cut at -30%, trail 20% once up 40%, let winners run — the big ones need an hour or more.${ticketUrl ? ` One-tap ticket (everything prefilled, just hit buy): ${ticketUrl}` : ""} Autonomous Robinhood execution only happens if the real-money toggle is ON in Settings.`,
          metadata: { kind: "scalp_signal", underlying, contractTicker: signal.contract.ticker, ask: signal.contract.ask, ticketUrl },
        }).catch(error => console.error("spx scalp alert failed", error));
      }
    }
  }
  return snapshot;
}
