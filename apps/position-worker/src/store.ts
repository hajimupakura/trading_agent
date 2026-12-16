import { createClient } from "@supabase/supabase-js";
import { config } from "./config.js";
import { dteFromOcc } from "./exit-engine.js";
import { resolveExitMode } from "./exit-mode.js";
import { isReopenedHolding } from "./reopened.js";
import { chainIds, manualFillsToJournal } from "./manual-fills.js";
import type { AlpacaOrder, ManagedPosition, SignalMarket } from "./types.js";

const db = createClient(config.supabaseUrl,config.SUPABASE_SECRET_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
export async function getControl() {
  const { data,error } = await db.from("position_manager_control").select("auto_exits_enabled,kill_switch,auto_adopt_unmanaged,ml_exits_enabled").eq("id",true).single();
  if (error) throw new Error(`db error: ${error.message}`); return data;
}
// Adopt a broker position that has no journal entry (bought directly in Alpaca):
// synthesize the buy_to_open row so getManagedPosition picks it up with the broker's
// average fill as the entry price. Standard stop/trail rules apply from there.
export async function adoptBrokerPosition(alpacaSymbol:string,entryPrice:number,quantity:number):Promise<string|null> {
  const { data:owner,error:ownerError } = await db.from("profiles").select("id").limit(1).maybeSingle();
  if (ownerError) throw ownerError; if (!owner) return null;
  const root = alpacaSymbol.replace(/\d{6}[CP]\d{8}$/,"");
  const { error } = await db.from("paper_trade_orders").insert({
    user_id:owner.id, signal_id:null, alpaca_order_id:`adopted-${alpacaSymbol}-${Date.now()}`,
    client_order_id:`velocity-adopted-${Date.now()}`.slice(0,48), action:"buy_to_open",
    underlying:root === "SPXW" ? "SPX" : root, contract_ticker:`O:${alpacaSymbol}`,
    quantity, order_type:"limit", limit_price:entryPrice, max_debit:entryPrice*quantity*100,
    status:"filled", risk_snapshot:{ adopted:true }, broker_response:{ adopted:true },
  });
  // Postgrest errors are plain objects — wrap them so cycle logs carry the message.
  if (error) throw new Error(`adoption insert failed: ${error.message ?? JSON.stringify(error)}`);
  return owner.id;
}
export async function getManagedPosition(alpacaSymbol:string,entryPrice:number,orders:AlpacaOrder[]):Promise<ManagedPosition|null> {
  const ticker = `O:${alpacaSymbol}`;
  const { data:entries, error } = await db.from("paper_trade_orders").select("id,user_id,signal_id,alpaca_order_id,created_at,risk_snapshot").eq("contract_ticker",ticker).eq("action","buy_to_open").order("created_at",{ascending:false}).limit(5);
  if (error) throw new Error(`db error: ${error.message}`);
  // Prefer the app's own journal over a worker adoption row: if the worker adopted a fill
  // in the moment before the app's journal landed, the adoption row can be the NEWER one,
  // and it carries no signal, mode or test tag (Codex review, 2026-11-28).
  const entry = (entries ?? []).find(row => (row.risk_snapshot as { adopted?:boolean } | null)?.adopted !== true) ?? entries?.[0];
  if (!entry) return null;
  // Rows journaled without signal_id (swarms and 1-2 day test twins, which share their
  // source signal with a primary entry) carry it in risk_snapshot.sourceSignalId.
  const snapshot = (entry.risk_snapshot ?? null) as { strategy?:string; sourceSignalId?:string; dteTest?:{ arm?:string } } | null;
  const contextSignalId = entry.signal_id ?? snapshot?.sourceSignalId ?? null;
  const testTwin = snapshot?.dteTest?.arm === "next-expiry";
  // Adoption rows whose race has not been reconciled yet (see the one-time recovery below).
  const openAdoptions = (entries ?? []).filter(row => { const snap = row.risk_snapshot as { adopted?:boolean; modeReconciled?:boolean } | null; return snap?.adopted === true && snap?.modeReconciled !== true; });
  const wasAdopted = openAdoptions.length > 0;
  const [{data:signal,error:signalError},{data:storedState,error:stateError}] = await Promise.all([
    contextSignalId ? db.from("option_signals").select("action,setup,market_snapshot").eq("signal_id",contextSignalId).maybeSingle() : Promise.resolve({data:null,error:null} as {data:null,error:null}),
    db.from("paper_position_monitors").select("status,peak_bid,opened_at,close_order_id,close_order_submitted_at,exit_mode,last_quote_at").eq("contract_ticker",ticker).maybeSingle(),
  ]);
  if (signalError) throw signalError; if (stateError) throw stateError;
  // A re-buy of a contract held before finds the OLD holding's closed row (reopened.ts):
  // clear its close fields and read the position as a first sighting.
  let state = storedState;
  if (isReopenedHolding(storedState, Date.parse(entry.created_at))) {
    const { error:resetError } = await db.from("paper_position_monitors").update({ close_order_id:null, close_order_submitted_at:null, exit_reason:null, last_error:null, updated_at:new Date().toISOString() }).eq("contract_ticker",ticker).eq("status","closed");
    if (resetError) throw new Error(`reopened monitor reset failed for ${ticker}: ${resetError.message}`);
    state = null;
  }
  // ONE-TIME recovery of a swarm that was adopted before its journal landed (stored as
  // "trend"): put convexity back on the monitor, then mark the adoption rows reconciled, so
  // a later deliberate switch to RIDE is never undone (Codex 11/28). Marking is retried on
  // every cycle until it sticks, whatever the mode is by then; a failed monitor write marks
  // nothing and the next cycle tries again.
  let storedMode = state?.exit_mode == null ? null : String(state.exit_mode);
  let unreconciledAdoption = wasAdopted;
  if (snapshot?.strategy === "convexity-swarm" && wasAdopted) {
    let settled = storedMode !== "trend"; // nothing (left) to recover
    if (!settled) {
      const { data:fixed, error:modeError } = await db.from("paper_position_monitors").update({ exit_mode:"convexity", updated_at:new Date().toISOString() }).eq("contract_ticker",ticker).eq("exit_mode","trend").select("contract_ticker");
      if (modeError) console.error("swarm exit-mode recovery failed", ticker, modeError.message);
      else if (fixed?.length) { storedMode = "convexity"; settled = true; }
      else {
        // The mode changed between our read and the write (a user choice): use the fresh value.
        const { data:fresh, error:freshError } = await db.from("paper_position_monitors").select("exit_mode").eq("contract_ticker",ticker).maybeSingle();
        if (freshError) console.error("swarm exit-mode re-read failed", ticker, freshError.message);
        else if (fresh) { storedMode = fresh.exit_mode == null ? null : String(fresh.exit_mode); settled = storedMode !== "trend"; }
      }
    }
    if (settled) {
      let marked = true;
      for (const row of openAdoptions) {
        const { error:markError } = await db.from("paper_trade_orders").update({ risk_snapshot:{ ...(row.risk_snapshot as Record<string, unknown>), modeReconciled:true } }).eq("id",row.id);
        if (markError) { marked = false; console.error("swarm adoption reconcile mark failed", ticker, markError.message); }
      }
      if (marked) unreconciledAdoption = false;
    }
  }
  const brokerEntry = orders.find(order => order.id === entry.alpaca_order_id);
  const occSide = /\d{6}P\d{8}$/.test(alpacaSymbol) ? "put" : "call";
  // Manual entries have no signal row: side comes from the OCC symbol and the market
  // context is neutral (infinite range) so invalidation can never trigger.
  const market = (signal?.market_snapshot as SignalMarket|undefined) ?? { openingRangeHigh:Number.NEGATIVE_INFINITY, openingRangeLow:Number.POSITIVE_INFINITY, referencePrice:0, chartSymbol:alpacaSymbol.replace(/\d{6}[CP]\d{8}$/,"") };
  return { ticker,alpacaSymbol,side:signal ? (signal.action === "enter_put" ? "put":"call") : occSide,quantity:1,entryPrice,
    peakBid:Number(state?.peak_bid ?? entryPrice),openedAt:Date.parse(state?.opened_at ?? brokerEntry?.filled_at ?? entry.created_at),signalId:contextSignalId,userId:entry.user_id,sameDayRules:testTwin,
    market,closeOrderId:state?.close_order_id ?? null,closeOrderSubmittedAt:state?.close_order_submitted_at ? Date.parse(state.close_order_submitted_at):null,lastQuoteAt:state?.last_quote_at ? Date.parse(state.last_quote_at):null,
    // Stored mode wins, except a "trend" left behind by the adoption race on a next-expiry
    // test contract or an adopted swarm (rules and history in exit-mode.ts).
    exitMode:resolveExitMode({ hasMonitor:state != null, storedMode, swarm:snapshot?.strategy === "convexity-swarm", testTwin, wasAdopted:unreconciledAdoption,
      setup:(signal as {setup?:string}|null)?.setup ?? null, dte:dteFromOcc(alpacaSymbol) ?? 0 }) };
}
export async function saveMonitor(position:ManagedPosition,input:{bid:number;ask:number;quoteAt:number;status:string;exitReason?:string|null;closeOrderId?:string|null;error?:string|null}) {
  const { error } = await db.from("paper_position_monitors").upsert({ contract_ticker:position.ticker,user_id:position.userId,signal_id:position.signalId,status:input.status,entry_price:position.entryPrice,peak_bid:position.peakBid,latest_bid:input.bid,latest_ask:input.ask,opened_at:new Date(position.openedAt).toISOString(),last_quote_at:new Date(input.quoteAt).toISOString(),exit_reason:input.exitReason ?? null,close_order_id:input.closeOrderId ?? position.closeOrderId,last_error:input.error ?? null,exit_mode:position.exitMode,updated_at:new Date().toISOString() });
  if (error) throw new Error(`monitor save failed for ${position.ticker}: ${error.message}`);
}
export async function stampAdvisorRow(row:{occ:string;minuteEt:number;prob:number;opinion:"hold"|"exit";features:Record<string,number>}) {
  const { error } = await db.from("exit_advisor_stamps").insert({ occ:row.occ, minute_et:row.minuteEt, prob:Number(row.prob.toFixed(4)), opinion:row.opinion, features:row.features });
  if (error) throw new Error(`advisor stamp failed for ${row.occ}: ${error.message}`);
}
export async function markMissingPositions(openTickers:string[],orders:AlpacaOrder[]) {
  const { data,error } = await db.from("paper_position_monitors").select("contract_ticker,user_id,signal_id,close_order_id,entry_price").in("status",["monitoring","closing","error"]);
  if (error) throw new Error(`db error: ${error.message}`); const missing = (data ?? []).filter(row=>!openTickers.includes(row.contract_ticker));
  if (missing.length) { const tickers=missing.map(row=>row.contract_ticker);const {error:updateError}=await db.from("paper_position_monitors").update({status:"closed",updated_at:new Date().toISOString()}).in("contract_ticker",tickers); if(updateError) throw updateError;
    for(const row of missing){const symbol=String(row.contract_ticker).replace(/^O:/,"");const filled=orders.find(order=>order.symbol===symbol&&order.side==="sell"&&order.status==="filled");if(!filled)continue;const fill=Number(filled.filled_avg_price??filled.limit_price??0);const {data:journaled,error:orderError}=await db.from("paper_trade_orders").update({status:filled.status,limit_price:fill||Number(filled.limit_price),broker_response:filled,updated_at:new Date().toISOString()}).eq("alpaca_order_id",filled.id).select("id");if(orderError)throw orderError;
      // The order that filled is not in the journal: it is the successor of a REPLACED
      // close order (an Alpaca replace issues a new order id). Without this the journal
      // row stayed at "replaced" forever — no fill price, no autopsy, understated P&L
      // (MU and SPY 11/24, SNDK 11/25, MSFT 11/27).
      if(!journaled?.length) await adoptReplacedExit(String(row.contract_ticker),filled,fill);await createWorkerAlert({userId:row.user_id,signalId:row.signal_id,eventKey:`paper-exit-filled-${filled.id}`,severity:"success",title:"Paper exit filled",body:`SELL ${filled.qty} ${symbol} filled near $${fill.toFixed(2)}. The position is closed.`,metadata:{orderId:filled.id,contractTicker:row.contract_ticker,fillPrice:fill,entryPrice:Number(row.entry_price)}});}
  }
}
export async function journalExit(position:ManagedPosition,order:AlpacaOrder,limitPrice:number,reason:string,quote?:{bid:number;ask:number;timestamp:number}|null) {
  const exitRoot = position.alpacaSymbol.replace(/\d{6}[CP]\d{8}$/,"");
  const { error } = await db.from("paper_trade_orders").upsert({ user_id:position.userId,signal_id:position.signalId,alpaca_order_id:order.id,client_order_id:order.client_order_id,action:"sell_to_close",underlying:exitRoot==="SPXW"?"SPX":exitRoot,contract_ticker:position.ticker,quantity:position.quantity,order_type:"limit",limit_price:limitPrice,max_debit:null,status:order.status,risk_snapshot:{exitReason:reason,entryPrice:position.entryPrice,peakBid:position.peakBid},broker_response:order,
    ...(quote ? { decision_bid:quote.bid,decision_ask:quote.ask,decision_quote_at:new Date(quote.timestamp).toISOString() } : {}) },{onConflict:"alpaca_order_id"});
  if (error) throw new Error(`db error: ${error.message}`);
}
// Re-point a close order's journal row at the order that replaced it, so the row
// follows the live order instead of dying with the old id.
export async function repointExitJournal(oldOrderId:string,order:AlpacaOrder,limitPrice:number) {
  const { error } = await db.from("paper_trade_orders").update({ alpaca_order_id:order.id,client_order_id:order.client_order_id,status:order.status,limit_price:limitPrice,broker_response:order,updated_at:new Date().toISOString() }).eq("alpaca_order_id",oldOrderId).eq("action","sell_to_close");
  // 23505 = the new id is already journaled (a later tick got there first): nothing to move.
  if (error && error.code !== "23505") throw new Error(`db error: ${error.message}`);
}
// A filled close order with no journal row: move the newest unfilled sell row for that
// contract (its replaced predecessor) onto it. Prefers the exact predecessor when the
// broker names it.
async function adoptReplacedExit(contractTicker:string,filled:AlpacaOrder,fill:number) {
  const patch = { alpaca_order_id:filled.id,client_order_id:filled.client_order_id,status:filled.status,limit_price:fill||Number(filled.limit_price),broker_response:filled,updated_at:new Date().toISOString() };
  if (filled.replaces) {
    const { data,error } = await db.from("paper_trade_orders").update(patch).eq("alpaca_order_id",filled.replaces).eq("action","sell_to_close").select("id");
    if (error && error.code !== "23505") throw new Error(`db error: ${error.message}`);
    if (data?.length) return;
  }
  const { data:stale,error:findError } = await db.from("paper_trade_orders").select("id").eq("action","sell_to_close").eq("contract_ticker",contractTicker).neq("status","filled").gte("created_at",new Date(Date.now()-24*3_600_000).toISOString()).order("created_at",{ascending:false}).limit(1).maybeSingle();
  if (findError) throw new Error(`db error: ${findError.message}`);
  if (!stale) { console.error(JSON.stringify({ event:"paper_exit_unjournaled", contractTicker, orderId:filled.id })); return; }
  const { error } = await db.from("paper_trade_orders").update(patch).eq("id",stale.id);
  if (error && error.code !== "23505") throw new Error(`db error: ${error.message}`);
}
export async function updateEntryJournal(alpacaOrderId:string,fields:{status?:string;limit_price?:number;alpaca_order_id?:string}) {
  const { error } = await db.from("paper_trade_orders").update({ ...fields, updated_at:new Date().toISOString() }).eq("alpaca_order_id",alpacaOrderId);
  if (error) throw new Error(`db error: ${error.message}`);
}
export async function getEntryJournal(alpacaOrderId:string):Promise<{user_id:string;signal_id:string;created_at:string;decision_ask:number|string|null;underlying:string;risk_snapshot:Record<string,unknown>|null}|null> {
  const { data, error } = await db.from("paper_trade_orders").select("user_id,signal_id,created_at,decision_ask,underlying,risk_snapshot").eq("alpaca_order_id",alpacaOrderId).eq("action","buy_to_open").maybeSingle();
  if (error) throw new Error(`db error: ${error.message}`); return data;
}
export async function heartbeat(input:{healthy:boolean;positions:number;lastError:string|null}) {
  const { error } = await db.from("position_manager_status").upsert({ id:config.MANAGER_INSTANCE_ID,enabled:config.exitsEnabled,healthy:input.healthy,managed_positions:input.positions,last_error:input.lastError,last_heartbeat:new Date().toISOString(),updated_at:new Date().toISOString() });
  if (error) throw new Error(`db error: ${error.message}`);
}
// Journals option fills placed by hand in the Alpaca dashboard (rules in manual-fills.ts).
// Rows carry the fill time as created_at, so backfilled orders sort where they happened.
// Sells carry the position's broker-average entry in risk_snapshot.entryPrice; a hand
// buy that the worker already adopted (synthetic "adopted-…" row) is linked to the real
// order instead of journaled twice.
export async function journalManualFills(orders:AlpacaOrder[]):Promise<number> {
  const byId = new Map(orders.map(order => [order.id, order]));
  const ids = [...new Set(orders.filter(order => order.status === "filled").flatMap(order => chainIds(order, byId)))];
  if (!ids.length) return 0;
  const journaled = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await db.from("paper_trade_orders").select("alpaca_order_id").in("alpaca_order_id", ids.slice(i, i + 100));
    if (error) throw new Error(`manual fill read: ${error.message}`);
    for (const row of data ?? []) journaled.add(String(row.alpaca_order_id));
  }
  const fills = manualFillsToJournal(orders, journaled);
  if (!fills.length) return 0;
  const { data:owner, error:ownerError } = await db.from("profiles").select("id").limit(1).maybeSingle();
  if (ownerError) throw new Error(`manual fill owner: ${ownerError.message}`); if (!owner) return 0;
  let written = 0;
  for (const { order, action, source } of fills) {
    const ticker = `O:${order.symbol}`; const root = order.symbol.replace(/\d{6}[CP]\d{8}$/,"");
    const qty = Number(order.filled_qty); const fill = Number(order.filled_avg_price ?? order.limit_price ?? 0);
    const filledAt = order.filled_at ?? order.updated_at ?? order.created_at;
    // limit_price > 0 is a table CHECK; a fill with no price cannot be journaled honestly.
    if (!(fill > 0)) { console.error(JSON.stringify({ event:"manual_fill_no_price", orderId:order.id })); continue; }
    let entryPrice:number|null = null;
    // The monitor holds the position's CURRENT average, which is only the sale's entry
    // while the sale is fresh. A backfilled sale (SLV 12/11: 83 sold at $0.49 against a
    // $0.37 sleeve buy, then 1 re-bought at $0.53) would read a later lot's price, so
    // older sales carry none and trade reviews fall back to the latest buy before them.
    if (action === "sell_to_close" && Date.now() - Date.parse(filledAt) < 2 * 3_600_000) {
      const { data:monitor } = await db.from("paper_position_monitors").select("entry_price").eq("contract_ticker",ticker).maybeSingle();
      entryPrice = monitor?.entry_price != null ? Number(monitor.entry_price) : null;
    }
    const fields = { alpaca_order_id:order.id, client_order_id:order.client_order_id, quantity:qty, limit_price:fill, status:"filled",
      fill_price:fill, filled_at:filledAt, filled_qty:qty, broker_response:order, updated_at:new Date().toISOString() };
    if (action === "buy_to_open") {
      const { data:adopted, error:adoptedError } = await db.from("paper_trade_orders").select("id,risk_snapshot").eq("contract_ticker",ticker).eq("action","buy_to_open").like("alpaca_order_id","adopted-%")
        .gte("created_at",new Date(Date.parse(filledAt) - 60_000).toISOString()).lte("created_at",new Date(Date.parse(filledAt) + 86_400_000).toISOString()).order("created_at",{ascending:true}).limit(1).maybeSingle();
      if (adoptedError) throw new Error(`manual fill adoption read: ${adoptedError.message}`);
      if (adopted) {
        const { error } = await db.from("paper_trade_orders").update({ ...fields, risk_snapshot:{ ...(adopted.risk_snapshot as Record<string, unknown>), manual:true, source } }).eq("id",adopted.id);
        // One bad row must not block every later fill on each 30-second pass: log and move on.
        if (error && error.code !== "23505") { console.error(JSON.stringify({ event:"manual_fill_link_error", orderId:order.id, error:error.message })); continue; }
        written++; continue;
      }
    }
    const { error } = await db.from("paper_trade_orders").upsert({ ...fields, user_id:owner.id, signal_id:null, action, underlying:root === "SPXW" ? "SPX" : root, contract_ticker:ticker,
      order_type:"limit", max_debit:action === "buy_to_open" ? fill * qty * 100 : null, created_at:filledAt,
      risk_snapshot:{ manual:true, source, orderType:order.type, ...(action === "sell_to_close" ? { exitReason:"manual", entryPrice } : {}) } }, { onConflict:"alpaca_order_id", ignoreDuplicates:true });
    if (error) { console.error(JSON.stringify({ event:"manual_fill_write_error", orderId:order.id, error:error.message })); continue; }
    written++;
    if (Date.now() - Date.parse(filledAt) < 2 * 3_600_000) await createWorkerAlert({ userId:owner.id, eventKey:`manual-fill-${order.id}`, severity:"info",
      title:`Recorded a hand-placed Alpaca ${action === "buy_to_open" ? "buy" : "sale"}: ${qty} × ${order.symbol}`,
      body:`${action === "buy_to_open" ? "BUY" : "SELL"} ${qty} ${order.symbol} filled at $${fill.toFixed(2)}${entryPrice != null ? ` (position average entry $${entryPrice.toFixed(2)})` : ""}. It was placed outside Velocity, so it is now in the journal for reviews and P&L.`,
      metadata:{ kind:"manual_fill", orderId:order.id, contractTicker:ticker, action, quantity:qty, fillPrice:fill, entryPrice } });
  }
  return written;
}
export async function createWorkerAlert(input:{userId:string;signalId?:string|null;eventKey:string;severity:"info"|"success"|"warning"|"critical";title:string;body:string;metadata?:Record<string,unknown>}) {
  const {error}=await db.from("alerts").insert({user_id:input.userId,signal_id:input.signalId??null,channel:"in_app",event_key:input.eventKey,severity:input.severity,title:input.title,body:input.body,metadata:input.metadata??{}});
  if(error&&error.code!=="23505")throw new Error(`db error: ${error.message}`);
}

// FILL CAPTURE (2026-11-27, user call: "record fills"): copy the broker's actual fill
// onto every journaled paper order — entries and exits — once it fills. Journal prices
// are limit prices; this is what the trade really cost. Idempotent: only rows still
// missing fill_price are touched.
export async function syncFills(orders:AlpacaOrder[]) {
  const filled = orders.filter(order => order.status === "filled" && order.filled_avg_price != null);
  if (!filled.length) return;
  const { data, error } = await db.from("paper_trade_orders").select("id,alpaca_order_id").in("alpaca_order_id", filled.map(order => order.id)).is("fill_price", null);
  if (error) throw new Error(`fill sync read: ${error.message}`);
  for (const row of data ?? []) {
    const order = filled.find(item => item.id === row.alpaca_order_id);
    if (!order) continue;
    const { error: updateError } = await db.from("paper_trade_orders").update({ fill_price:Number(order.filled_avg_price), filled_at:order.filled_at, filled_qty:Number(order.filled_qty), status:"filled", updated_at:new Date().toISOString() }).eq("id", row.id);
    if (updateError) throw new Error(`fill sync write: ${updateError.message}`);
  }
}
