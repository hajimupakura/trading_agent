import { config } from "./config.js";
import { EXIT_RULES, dteFromOcc, evaluateExit, easternClock } from "./exit-engine.js";
import { ENTRY_RULES, capBinding, planEntryOrder } from "./entry-engine.js";
import { adviseExit } from "./advisor.js";
import { cancelOrder, getLatestOptionQuote, getMarketCalendar, getPositions, getSpyPrice, getTodayOrders, replaceCloseOrder, submitCloseOrder } from "./alpaca.js";
import { getSnapshotQuote, getSpxPrice, MassiveQuoteStream } from "./massive.js";
import { adoptBrokerPosition, createWorkerAlert, getControl, getEntryJournal, getManagedPosition, heartbeat, journalExit, journalManualFills, markMissingPositions, repointExitJournal, saveMonitor, syncFills, updateEntryJournal } from "./store.js";
import { RobinhoodExitManager } from "./robinhood.js";
import type { AlpacaOrder, OptionQuote } from "./types.js";
import { currentCalendar, refreshMarketCalendar } from "./market-calendar.js";

const activeOrder = (order:AlpacaOrder) => ["new","accepted","pending_new","partially_filled","accepted_for_bidding"].includes(order.status);
// Real sessions (2026-11-27): a holiday is not "in session" (Thanksgiving used to page
// stale-quote and offline alarms all day) and a half day ends at its early close.
const marketSession = (now:Date) => { const clock = easternClock(now); return currentCalendar().inSession(clock.dateKey, clock.minutes); };
const fresh = (quote:OptionQuote|null,now:number) => quote && now - quote.timestamp <= 15_000 ? quote : null;
const clientOrderId = (symbol:string,reason:string,now:number) => `velocity-exit-${symbol}-${reason}-${now}`.replace(/[^a-zA-Z0-9_-]/g,"").slice(0,48);

export class PositionManager {
  readonly quotes = new MassiveQuoteStream(); readonly robinhood = new RobinhoodExitManager(); lastCycleAt:number|null = null; lastError:string|null = null; managedCount = 0; private rhSymbols:string[] = []; private lastRhSyncAt = 0; private lastFillSyncAt = 0; private mlExits = true;
  // Consecutive stale-quote cycles per ticker: a single miss (worker restart, stream
  // resubscribe) retries quietly; the critical alert fires only after the threshold.
  private quoteMisses = new Map<string, number>();
  start() { this.quotes.start(); void this.loop(); }
  stop() { this.quotes.stop(); }
  private async loop() {
    try { await this.cycle(); this.lastError = null; }
    catch (error) { this.lastError = error instanceof Error ? error.message : String(error); console.error(JSON.stringify({event:"manager_cycle_error",error:this.lastError})); }
    this.lastCycleAt = Date.now();
    try { await heartbeat({healthy:!this.lastError,positions:this.managedCount,lastError:this.lastError}); } catch (error) { console.error(JSON.stringify({event:"heartbeat_error",error:String(error)})); }
    setTimeout(() => void this.loop(),config.POSITION_POLL_INTERVAL_MS);
  }
  private async cycle() {
    await refreshMarketCalendar(getMarketCalendar);
    const [positions,orders,control] = await Promise.all([getPositions(),getTodayOrders(),getControl()]);
    const optionPositions = positions.filter(position => position.asset_class === "us_option" && Number(position.qty) > 0);
    const entryOrders = orders.filter(order => order.side === "buy" && activeOrder(order));
    this.quotes.setSymbols([...optionPositions.map(position => `O:${position.symbol}`), ...entryOrders.map(order => `O:${order.symbol}`), ...this.rhSymbols]); this.managedCount = 0;
    await markMissingPositions(optionPositions.map(position => `O:${position.symbol}`),orders);
    // Fill capture: at most every 30 seconds, never fatal to the exit cycle.
    if (Date.now() - this.lastFillSyncAt >= 30_000) { this.lastFillSyncAt = Date.now(); await syncFills(orders).catch(error => console.error(JSON.stringify({ event:"fill_sync_error", error:String(error) })));
      await journalManualFills(orders).catch(error => console.error(JSON.stringify({ event:"manual_fill_journal_error", error:String(error) }))); }
    const inSession = marketSession(new Date());
    const cycleErrors:string[] = [];
    const enabled = config.exitsEnabled && control.auto_exits_enabled;
    // ML override (user call 2026-11-24): ml_exits_enabled=false reverts EVERY position
    // (paper and real) to the V0 trail/ratchet envelope on the next tick. Floor unaffected.
    this.mlExits = (control as { ml_exits_enabled?: boolean }).ml_exits_enabled !== false;
    // Robinhood: full cadence in-session; off-hours a 5-minute discovery heartbeat —
    // never completely blind (setup problems must surface BEFORE the open, and evening
    // manual buys should register), but no wasteful weekend polling either.
    if (inSession || Date.now() - this.lastRhSyncAt >= 5 * 60_000) {
      try {
        const rh = await this.robinhood.cycle(this.quotes, inSession && enabled, this.mlExits);
        this.rhSymbols = rh.symbols; this.managedCount += this.robinhood.managedCount;
        cycleErrors.push(...rh.errors);
        this.lastRhSyncAt = Date.now();
      } catch (error) {
        cycleErrors.push(`robinhood: ${error instanceof Error ? error.message : String(error)}`);
        this.lastRhSyncAt = Date.now();
      }
    }
    if (!inSession) { if (cycleErrors.length) throw new Error(cycleErrors.join(" | ")); return; }
    // Working BUY orders are managed regardless of the exit toggle or kill switch —
    // an already-submitted entry must still be escalated toward the ask or canceled.
    for (const order of entryOrders) {
      try { await this.manageEntryOrder(order); }
      catch (error) { cycleErrors.push(`entry ${order.symbol}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    // kill_switch halts NEW ENTRIES (enforced in the app's paper-trading route);
    // protective exits keep running regardless so an emergency stop never strands a position.
    if (!enabled) { if (cycleErrors.length) throw new Error(cycleErrors.join(" | ")); return; }
    const needsSpx = optionPositions.some(position => position.symbol.startsWith("SPX"));
    const [spyPrice,spxPrice] = await Promise.all([getSpyPrice().catch(() => null), needsSpx ? getSpxPrice().catch(() => null) : Promise.resolve(null)]);
    for (const brokerPosition of optionPositions) {
      try {
        await this.managePosition(brokerPosition,orders,spyPrice,spxPrice,control.auto_adopt_unmanaged !== false);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        cycleErrors.push(`${brokerPosition.symbol}: ${message}`);
        console.error(JSON.stringify({event:"position_cycle_error",symbol:brokerPosition.symbol,error:message}));
      }
    }
    if (cycleErrors.length) throw new Error(cycleErrors.join(" | "));
  }
  private async manageEntryOrder(order:AlpacaOrder) {
    const ticker = `O:${order.symbol}`; const now = Date.now();
    const root = order.symbol.replace(/\d{6}[CP]\d{8}$/,"");
    // Ladder (2026-11-19, Massive retired): dead WS -> Alpaca REST (fresh, SPXW included) -> minute-stale snapshot.
    const quote = fresh(this.quotes.get(ticker),now) ?? await getLatestOptionQuote(ticker) ?? await getSnapshotQuote(root === "SPXW" ? "SPX" : root, ticker);
    if (!quote || now - quote.timestamp > 30_000) return; // no fresh quote — try again next cycle
    // Age from the journal's original submission time: an Alpaca replace creates a new
    // broker order with a reset created_at, which would otherwise restart the clock.
    const journal = await getEntryJournal(order.id);
    const ageMs = now - Date.parse(journal?.created_at ?? order.created_at);
    const cap = journal?.decision_ask != null && Number(journal.decision_ask) > 0 ? Number(journal.decision_ask) : null;
    const plan = planEntryOrder({ ageMs, ask:quote.ask, midpoint:(quote.bid + quote.ask) / 2, currentLimit:Number(order.limit_price), maxPrice:cap });
    if (plan.action === "cancel") {
      await cancelOrder(order.id);
      await updateEntryJournal(order.id,{ status:"canceled" });
      // Shadow ledger for the entry cap: every order the cap kept from filling, with the
      // price it would have paid. Judged later against the contract's own tape.
      if (journal && capBinding(quote.ask, cap)) {
        const risk = journal.risk_snapshot ?? {};
        const lane = risk.strategy === "convexity-swarm" ? "convexity" : (risk.dteTest as { role?: string } | undefined)?.role === "twin" ? "twin" : ["SPX","SPY"].includes(journal.underlying) ? "index" : risk.outsideBudget === true ? "explore" : "equity";
        await createWorkerAlert({ userId:journal.user_id, signalId:journal.signal_id, eventKey:`entry-cap-skip-${order.id}`, severity:"info", title:`Entry not chased: ${order.symbol}`,
          body:`The ask ran to $${quote.ask.toFixed(2)}, above the $${cap!.toFixed(2)} the entry decision saw. The order stayed at $${cap!.toFixed(2)} and was canceled unfilled. Logged to measure what the cap costs.`,
          metadata:{ kind:"entry_cap_skip", orderId:order.id, contractTicker:ticker, cap, askAtCancel:quote.ask, bidAtCancel:quote.bid, lane, quantity:Number(order.qty) } });
      }
      if (journal) await createWorkerAlert({ userId:journal.user_id, signalId:journal.signal_id, eventKey:`paper-entry-canceled-${order.id}`, severity:"warning", title:"Entry canceled — not filled", body:`BUY ${order.symbol} did not fill within ${Math.round(ENTRY_RULES.cancelMs/1000)}s and was canceled; the signal that justified it is stale. No position was opened.`, metadata:{ orderId:order.id, contractTicker:ticker } });
      console.log(JSON.stringify({ event:"paper_entry_canceled", symbol:order.symbol, orderId:order.id, ageMs }));
    } else if (plan.action === "reprice") {
      const replaced = await replaceCloseOrder(order.id, plan.price);
      await updateEntryJournal(order.id,{ alpaca_order_id:replaced.id, limit_price:plan.price });
      console.log(JSON.stringify({ event:"paper_entry_repriced", symbol:order.symbol, orderId:order.id, newOrderId:replaced.id, price:plan.price, ageMs }));
    }
  }
  private async managePosition(brokerPosition:{symbol:string;qty:string;avg_entry_price:string},orders:AlpacaOrder[],spyPrice:number|null,spxPrice:number|null,autoAdopt:boolean) {
    const entryPrice = Number(brokerPosition.avg_entry_price); if (!(entryPrice > 0)) return;
    let position = await getManagedPosition(brokerPosition.symbol,entryPrice,orders);
    if (!position) {
      // No journal entry — this position was opened outside the app. Adopt it (when
      // enabled) so the standard stop/trail/time exits protect it from the broker's
      // average fill; otherwise leave it for the dashboard's unprotected banner.
      if (!autoAdopt) return;
      const ownerId = await adoptBrokerPosition(brokerPosition.symbol,entryPrice,Number(brokerPosition.qty));
      if (!ownerId) return;
      await createWorkerAlert({ userId:ownerId, signalId:null, eventKey:`position-adopted-${brokerPosition.symbol}-${new Date().toISOString().slice(0,10)}`, severity:"success", title:"Unmanaged position adopted — exits now active", body:`${brokerPosition.qty} × ${brokerPosition.symbol} was opened outside the app (likely directly in Alpaca). The worker adopted it at the $${entryPrice.toFixed(2)} average fill: 30% stop, trailing exits, and the standard time rules now apply. Close it manually anytime; disable auto-adoption from the dashboard if you want outside positions left alone.`, metadata:{ contractTicker:`O:${brokerPosition.symbol}`, entryPrice, quantity:Number(brokerPosition.qty) } });
      position = await getManagedPosition(brokerPosition.symbol,entryPrice,orders);
      if (!position) return;
    }
    position.quantity = Number(brokerPosition.qty); this.managedCount++;
    const now = Date.now();
    // Resolve the underlying from the OCC root so watch-ticker contracts (NVDA, SPCX, …)
    // quote correctly instead of being mistaken for SPY.
    const root = position.alpacaSymbol.replace(/\d{6}[CP]\d{8}$/,"");
    const underlying = root === "SPXW" ? "SPX" : root;
    const underlyingPrice = underlying === "SPX" ? spxPrice : underlying === "SPY" ? spyPrice : null;
    // Ladder (2026-11-19, Massive retired): the WS yields nothing now, and snapshot quotes
    // are ~60-90s old — older than the 30s gate below, which would have flagged EVERY
    // paper position "quote stale". Alpaca's REST quote (works for SPXW index contracts
    // since this year) is the live source.
    const quote = fresh(this.quotes.get(position.ticker),now) ?? await getLatestOptionQuote(position.ticker) ?? await getSnapshotQuote(underlying,position.ticker);
    if (!quote || now - quote.timestamp > 30_000) {
      const misses = (this.quoteMisses.get(position.ticker) ?? 0) + 1;
      this.quoteMisses.set(position.ticker, misses);
      await saveMonitor(position,{bid:0,ask:0,quoteAt:now,status:"error",error:`No fresh option quote (${misses} consecutive)`});
      if (misses < 3) return; // transient (restart/resubscribe) — retry next cycle quietly
      await createWorkerAlert({userId:position.userId,signalId:position.signalId,eventKey:`quote-stale-${position.userId}-${position.ticker}-${position.openedAt}`,severity:"critical",title:"Option quote is stale",body:`Automatic exits cannot price ${position.ticker} (${misses} cycles without a fresh quote). Check Alpaca and manage the position manually until data recovers.`,metadata:{contractTicker:position.ticker,openedAt:position.openedAt}});
      throw new Error(`No fresh option quote for ${position.ticker}`);
    }
    this.quoteMisses.delete(position.ticker);
    const quoteState = {bid:quote.bid,ask:quote.ask,quoteAt:quote.timestamp};
    // New-session peak reset for overnight holds: yesterday's peak would trip the trail
    // on the first evaluation after the bell — the 9:45 morning-grace decision judges
    // TODAY's tape, so the peak restarts from the day's first quote.
    const sessionKey = (ts:number) => easternClock(new Date(ts)).dateKey;
    if (position.lastQuoteAt != null && sessionKey(position.lastQuoteAt) < sessionKey(now) && sessionKey(position.openedAt) < sessionKey(now)) {
      position.peakBid = Math.max(position.entryPrice, quote.bid);
    }
    position.peakBid = Math.max(position.peakBid,quote.bid);
    // ML HYBRID on paper (user call 2026-11-24 "paper trading needs to be automatic"):
    // the advisor scores same-day burst positions (journaling each opinion), and its
    // probability rides into evaluateExit where it replaces the trail/ratchet under the
    // V0 floor. Null (out-of-distribution or advisor failure) = pure V0, unchanged.
    const mlAdvice = this.mlExits ? adviseExit(position, quote.bid, now) : null;
    const dte = dteFromOcc(position.alpacaSymbol);
    // TREND (ride) mode: MAX CONVEXITY — only the 50% disaster floor sells; the trail
    // and time rules are off so multi-day swings can survive option-price wobbles.
    // A one-time nudge fires at 10x suggesting cost recovery; selling stays manual.
    const trendMode = position.exitMode === "trend";
    if (trendMode) {
      // One-time notice per position so RIDE mode is never a silent surprise.
      await createWorkerAlert({ userId:position.userId, signalId:position.signalId, eventKey:`ride-mode-${position.ticker}-${position.openedAt}`, severity:"info",
        title:`${position.alpacaSymbol} is in RIDE mode`,
        body:`This position has ${dteFromOcc(position.alpacaSymbol) ?? "?"} days of runway, so it is managed as a swing: only the 50% disaster floor sells automatically — no trailing stop, no time exits. You will get a nudge at 10x to recover your cost. Prefer full automatic exits? Tap "${position.alpacaSymbol.slice(0,6)}…: RIDE" in the dashboard manager strip to switch it to AUTO.`,
        metadata:{ contractTicker:position.ticker, exitMode:"trend" } }).catch(()=>undefined);
    }
    if (trendMode && quote.bid >= position.entryPrice * 10) {
      await createWorkerAlert({ userId:position.userId, signalId:position.signalId, eventKey:`trend-10x-${position.ticker}-${position.openedAt}`, severity:"success",
        title:`RIDE MODE: ${position.alpacaSymbol} hit 10x — consider recovering your cost`,
        body:`${position.alpacaSymbol} is bidding $${quote.bid.toFixed(2)} vs your $${position.entryPrice.toFixed(2)} entry (${(quote.bid/position.entryPrice).toFixed(1)}x). Selling ${Math.max(1,Math.ceil(position.quantity/10))} of ${position.quantity} contracts here pays back the original debit — the rest rides free. The worker will NOT sell automatically in ride mode unless the bid falls below 50% of entry.`,
        metadata:{ contractTicker:position.ticker, bid:quote.bid, entryPrice:position.entryPrice } }).catch(()=>undefined);
    }
    // RIDE mode still must never hold through expiration: on the contract's last day
    // the 15:10 flat applies — an unsold expiring option settles worthless, which is
    // strictly worse than any close price.
    const clock = easternClock(new Date(now));
    const expiryFlat = dte != null && dte <= 0 && currentCalendar().isTradingDay(clock.dateKey) && clock.minutes >= currentCalendar().beforeClose(clock.dateKey, EXIT_RULES.mandatoryExitMinutes);
    const reason = trendMode
      ? (quote.bid <= position.entryPrice * 0.5 ? "premium_stop" as const : expiryFlat ? "mandatory_time_exit" as const : null)
      : evaluateExit({position,bid:quote.bid,underlyingPrice,longDated:!position.sameDayRules && dte != null && dte > 2,ml:mlAdvice});
    // Telegram-visible WHY for every model-driven sell (user call 2026-11-24: "send me
    // a message so I understand what's going on and why").
    if (reason === "ml_advisor_exit" && mlAdvice) {
      void createWorkerAlert({ userId:position.userId, signalId:position.signalId, eventKey:`ml-exit-${position.alpacaSymbol}-${position.openedAt}`, severity:"info",
        title:`🤖 ML exit: ${position.alpacaSymbol} (hold odds ${(100*mlAdvice.prob).toFixed(0)}%)`,
        body:`The exit model puts the odds of another +15% leg at ${(100*mlAdvice.prob).toFixed(0)}% — below its ${(100*mlAdvice.threshold).toFixed(0)}% hold bar — with the bid at $${quote.bid.toFixed(2)} vs $${position.entryPrice.toFixed(2)} entry (peak $${position.peakBid.toFixed(2)}). On six unseen months this hybrid banked 30-35% of peak value vs 19.3% for the old trail rules. The V0 floor (hard stop, 15:10 flat, no-follow-through) was not what fired here — the model simply judges the upside spent.`,
        metadata:{ kind:"ml_advisor_exit", contractTicker:position.ticker, prob:mlAdvice.prob, bid:quote.bid, peakBid:position.peakBid } }).catch(()=>undefined);
    }
    const symbolOrders = orders.filter(order => order.symbol === position.alpacaSymbol && order.side === "sell");
    const openClose = symbolOrders.find(activeOrder); const recentlyFilled = symbolOrders.find(order => order.status === "filled" && order.filled_at && now-Date.parse(order.filled_at)<30_000);
    if (!reason) { await saveMonitor(position,{...quoteState,status:"monitoring"}); return; }
    // Urgent exits (hard stop / mandatory flat) price through the bid so they actually fill.
    const urgent = reason === "premium_stop" || reason === "mandatory_time_exit";
    const exitLimit = (aggressive:boolean) => Math.max(.01, Number((aggressive ? quote.bid * .95 : quote.bid).toFixed(2)));
    if (recentlyFilled) { const fill=Number(recentlyFilled.filled_avg_price ?? quote.bid);await journalExit(position,recentlyFilled,fill,reason,quote);await createWorkerAlert({userId:position.userId,signalId:position.signalId,eventKey:`paper-exit-filled-${recentlyFilled.id}`,severity:"success",title:"Paper exit filled",body:`SELL ${position.quantity} ${position.alpacaSymbol} filled near $${fill.toFixed(2)} · ${reason.replaceAll("_"," ")}`,metadata:{orderId:recentlyFilled.id,contractTicker:position.ticker,fillPrice:fill,exitReason:reason}}); await saveMonitor(position,{...quoteState,status:"closing",exitReason:reason,closeOrderId:recentlyFilled.id}); return; }
    if (openClose) {
      const age = now-Date.parse(openClose.updated_at ?? openClose.created_at); const currentLimit = Number(openClose.limit_price);
      // Escalate after 30s working (or immediately for urgent reasons): cross 5% below the bid.
      const target = exitLimit(urgent || age >= 30_000);
      await journalExit(position,openClose,currentLimit || quote.bid,reason,quote);
      // A replace issues a NEW order id; move the journal row onto it right away.
      if (age >= 10_000 && Math.abs(currentLimit-target)>=.01) { const replaced = await replaceCloseOrder(openClose.id,target); if (replaced?.id && replaced.id !== openClose.id) await repointExitJournal(openClose.id,replaced,target); }
      await createWorkerAlert({userId:position.userId,signalId:position.signalId,eventKey:`paper-exit-working-${openClose.id}`,severity:"warning",title:"Paper exit working",body:`SELL ${position.quantity} ${position.alpacaSymbol} is ${openClose.status} near $${(currentLimit||quote.bid).toFixed(2)} · ${reason.replaceAll("_"," ")}`,metadata:{orderId:openClose.id,contractTicker:position.ticker,limitPrice:currentLimit||quote.bid,exitReason:reason,status:openClose.status}});
      await saveMonitor(position,{...quoteState,status:"closing",exitReason:reason,closeOrderId:openClose.id}); return;
    }
    const submitLimit = exitLimit(urgent);
    let order:AlpacaOrder;try{order=await submitCloseOrder({symbol:position.alpacaSymbol,quantity:position.quantity,limitPrice:submitLimit,clientOrderId:clientOrderId(position.alpacaSymbol,reason,now)});}catch(error){await createWorkerAlert({userId:position.userId,signalId:position.signalId,eventKey:`paper-exit-failed-${position.userId}-${position.ticker}-${reason}-${Math.floor(now/300000)}`,severity:"critical",title:"Paper exit submission failed",body:`Could not submit SELL for ${position.alpacaSymbol}: ${error instanceof Error?error.message:String(error)}. Check Alpaca immediately.`,metadata:{contractTicker:position.ticker,exitReason:reason,bid:quote.bid}});throw error;}
    await journalExit(position,order,submitLimit,reason,quote);
    await createWorkerAlert({userId:position.userId,signalId:position.signalId,eventKey:`paper-exit-submitted-${order.id}`,severity:"warning",title:"Paper exit submitted",body:`SELL ${position.quantity} ${position.alpacaSymbol} at a $${submitLimit.toFixed(2)} limit · ${reason.replaceAll("_"," ")}`,metadata:{orderId:order.id,contractTicker:position.ticker,limitPrice:submitLimit,exitReason:reason,status:order.status}});
    await saveMonitor(position,{...quoteState,status:"closing",exitReason:reason,closeOrderId:order.id});
    console.log(JSON.stringify({event:"paper_exit_submitted",symbol:position.alpacaSymbol,reason,limitPrice:submitLimit,orderId:order.id}));
  }
}
