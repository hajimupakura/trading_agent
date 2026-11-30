import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { createAlert } from "@/lib/alerts/server";
import { BrokerOrderError, getRobinhoodAccounts, resolveOptionInstrument, reviewAndPlaceOptionOrder, reconcileOptionOrder } from "@/lib/brokers/robinhood-trading";
import { liveQuote, priceForBuy, recoveryCommand, type BuyPayload } from "./policy";
import type { CommandCenter, Contract } from "@/lib/options/types";
import { buyBlockReason } from "@/lib/market/calendar";
import { getMarketCalendar } from "@/lib/market/calendar-server";
import { reconciledOrderState } from "./order-state";

// Execution layer for the Telegram bot. Buys and sells both run through the SAME
// broker wrappers the autonomous lanes use, with the human's tap standing in for the
// autonomy gates. What stays hard even on a tap: kill switch (buys), fresh quotes,
// journal-first ordering, and atomic ticket claims (a double-tap can never double-buy).
// Alerts here are severity "info" ON PURPOSE: the bot already answers in-chat, and an
// instant-tier alert would mirror every action to Telegram twice.

const admin = () => createAdminClient();

export async function rhUserId(): Promise<string | null> {
  const { data } = await admin().from("broker_connections").select("user_id").eq("broker", "robinhood").eq("status", "connected").limit(1).maybeSingle();
  return data?.user_id ? String(data.user_id) : null;
}

export async function agenticAccountNumber(userId: string): Promise<string | null> {
  const accounts = await getRobinhoodAccounts(userId);
  const agentic = accounts.find((account: any) =>
    [account?.agentic_allowed, account?.is_agentic].some(flag => flag === true || flag === "true" || flag === 1)
    || String(account?.account_type ?? account?.type ?? "").toLowerCase().includes("agentic"));
  return agentic?.account_number ? String(agentic.account_number) : null;
}

async function killSwitchOn(): Promise<boolean> {
  const { data, error } = await admin().from("position_manager_control").select("kill_switch").eq("id", true).maybeSingle();
  if (error || !data || typeof data.kill_switch !== "boolean") throw new Error("Kill-switch read unavailable");
  return data.kill_switch;
}

export async function freshContract(underlying: string, ticker: string): Promise<Contract | null> {
  const { data } = await admin().from("options_monitor_snapshots").select("payload").eq("underlying", underlying).maybeSingle();
  const contract = ((data?.payload as CommandCenter | null)?.contracts ?? []).find(candidate => candidate.ticker === ticker) ?? null;
  if (!contract) return null;
  // A quote that stopped updating must not price an order (frozen-chain doctrine).
  if (!liveQuote(contract)) return null;
  return contract;
}

export type { BuyPayload } from "./policy";

export async function executeBuyTicket(ticketId: string): Promise<string> {
  const db = admin();
  // 2026-11-30 owner call: missing migration/claim RPC means NO money.
  // The database consumes every sibling before it hands back the tapped ticket.
  const claimToken = crypto.randomUUID();
  let rows;
  let claimError = false;
  try {
    const response = await db.rpc("tg_claim_buy", { p_id: ticketId, p_claim_token: claimToken });
    rows = response.data;
    claimError = !!response.error;
  } catch { claimError = true; }
  if (claimError) rows = null;
  const claimed = rows?.[0];
  if (!claimed) {
    const { data: previous } = await Promise.resolve(db.from("tg_tickets").select("*").eq("id", ticketId).maybeSingle()).catch(() => ({ data: null }));
    // Only this invocation owns this token. Without a reference it has not
    // reached placement, even when the claim committed but its reply was lost.
    if (previous?.status === "executing" && previous.result?.claimToken === claimToken && !previous.result?.refId) {
      const { data: released, error } = await db.from("tg_tickets").update({ status: "failed", result: { claimToken, reason: "claim response lost", retryable: true } })
        .eq("id", ticketId).eq("status", "executing").eq("result->>claimToken", claimToken).is("result->>refId", null).select("id").maybeSingle();
      if (!error && released) return "🛑 Ticket claim response lost — no order placed. Tap Retry to check again.";
    }
    if (claimError) return "🛑 Ticket claim unavailable — no order placed by this request. Check /positions before retrying.";
    if (previous?.status === "expired") return `⌛ ${recoveryCommand(previous.payload as BuyPayload)} — that card expired. Tap Refresh for a fresh card.`;
    return "Ticket already handled (or an order for this contract is awaiting reconciliation). Check /positions; do not stack another buy.";
  }
  const finish = async (status: "executed" | "failed" | "expired" | "skipped", result: Record<string, unknown>, reply: string) => {
    const { error } = await db.from("tg_tickets").update({ status, result }).eq("id", ticketId);
    if (error) throw new Error(`Ticket finalization failed: ${error.message}`);
    return reply;
  };
  let referenceSaved = false;
  let journalRef: string | undefined;
  try {
    const payload = claimed.payload as BuyPayload;
    if (!(Number.isFinite(payload.maxDebit) && payload.maxDebit! > 0) && payload.limitPrice == null) {
      return await finish("expired", { reason: "missing price authorization" }, `⌛ That card has no saved price bound. Tap Refresh or re-type "${recoveryCommand(payload)}" for a fresh ticket.`);
    }
    const ageMs = Date.now() - Date.parse(String(claimed.created_at));
    if (ageMs >= 15 * 60_000) return await finish("expired", { reason: "stale" }, `⌛ That ${payload.underlying} card is ${Math.round(ageMs / 60_000)} min old. Reply "${recoveryCommand(payload)}" or tap Refresh for a fresh ticket.`);
    if (!Number.isInteger(payload.quantity) || payload.quantity < 1 || !Number.isFinite(payload.cap) || payload.cap <= 0
      || !Number.isFinite(payload.askAtProposal) || payload.askAtProposal <= 0
      || (payload.maxDebit != null && (!Number.isFinite(payload.maxDebit) || payload.maxDebit <= 0))
      || (payload.limitPrice != null && (!Number.isFinite(payload.limitPrice) || payload.limitPrice <= 0))) return await finish("failed", { reason: "invalid payload" }, "🛑 Invalid ticket — no order placed.");
    try {
      if (await killSwitchOn()) return await finish("failed", { reason: "kill switch", retryable: true }, "🛑 Kill switch is ON — no buys until it is cleared in the dashboard.");
    } catch {
      return await finish("failed", { reason: "kill-switch read unavailable", retryable: true }, "🛑 Kill-switch check unavailable — no buy placed. Tap Retry to check again.");
    }
    // Market calendar (2026-11-27): no real-money buy when the market is shut, and no
    // same-day contract after the forced-exit minute (12:10 on a half day).
    const calendarBlock = buyBlockReason(await getMarketCalendar(), new Date(), payload.expirationDate);
    if (calendarBlock) return await finish("expired", { reason: "market calendar" }, `🕐 ${calendarBlock}`);
    // Goal guard — advisory by default: blocks only when the user armed "goal protect"
    // for the day; otherwise a banked goal just annotates the trade confirmation.
    let goalState: Awaited<ReturnType<typeof import("@/lib/ops/goal-guard").goalStatus>>;
    try {
      const goalModule = await import("@/lib/ops/goal-guard");
      const goalBlock = await goalModule.goalGuardBlocks({ underlying: payload.underlying, explicitOverride: payload.override });
      if (goalBlock) return await finish("failed", { reason: "goal guard", retryable: true }, goalBlock);
      goalState = await goalModule.goalStatus();
    } catch {
      return await finish("failed", { reason: "goal-guard read unavailable", retryable: true }, "🛑 Goal-guard check unavailable — no buy placed. Tap Retry to check again.");
    }
    const goalNote = goalState.hit && !goalState.protect && !goalState.override ? `\n🏁 Goal-day note: +$${(goalState.pnl ?? 0).toFixed(0)} already banked today. "goal protect" locks the day.` : "";
    const userId = await rhUserId();
    if (!userId) return await finish("failed", { reason: "rh disconnected", retryable: true }, "🛑 Robinhood is not connected — reconnect in the dashboard first.");
    const live = await freshContract(payload.underlying, payload.ticker);
    if (!live) return await finish("expired", { reason: "no fresh quote" }, `⌛ No fresh quote for ${payload.ticker.replace("O:", "")} right now — the chain may have rotated or gone stale. Re-issue the buy when the scan refreshes.`);
    if (live.ask > payload.askAtProposal * 2) return await finish("expired", { reason: "quote doubled" }, `⚠️ ${payload.ticker.replace("O:", "")} now asks $${live.ask.toFixed(2)} — more than double the card's $${payload.askAtProposal.toFixed(2)}. Not buying on a blown-out quote; re-issue if you still want it.`);
    const limitPrice = priceForBuy(payload, live);
    if (!Number.isFinite(limitPrice) || limitPrice <= 0) return await finish("failed", { reason: "invalid price" }, "🛑 Invalid price — no buy placed.");
    const debit = payload.quantity * limitPrice * 100;
    if (!payload.override && debit > payload.cap * 1.05) return await finish("expired", { reason: "moved past cap" }, `⚠️ Price moved: ${payload.quantity}× now costs ~$${debit.toFixed(0)}, above the $${payload.cap} cap this card was sized to. Reply with "override" if you want it anyway.`);
    const accountNumber = await agenticAccountNumber(userId);
    if (!accountNumber) return await finish("failed", { reason: "no agentic account", retryable: true }, "🛑 No agentic Robinhood account found on the connection.");
    const chainSymbol = /^O:([A-Z]+?)\d{6}[CP]/.exec(payload.ticker)?.[1] ?? payload.underlying;
    // Instrument lookup cannot create an order. A failure here releases the claim.
    const instrument = await resolveOptionInstrument(userId, { chainSymbol, expirationDate: payload.expirationDate, strike: payload.strike, type: payload.side });
    const refId = crypto.randomUUID();
    journalRef = refId;
    // Journal FIRST. An uncertain placement stays submitted/executing until reconciled.
    const { error: journalError } = await db.from("rh_entry_orders").insert({
      user_id: userId, signal_id: `tg-${ticketId}`, ref_id: refId, underlying: payload.underlying,
      contract_ticker: payload.ticker, quantity: payload.quantity, limit_price: limitPrice,
      max_debit: debit, status: "submitted", strategy: "telegram", broker_response: { reconciliationPending: true },
    });
    if (journalError) return await finish("failed", { reason: journalError.message, retryable: true }, `🛑 Journal failed (${journalError.message}) — order NOT placed.`);
    // Save the reference ONLY while this invocation still owns the claim: if the stale-
    // claim backstop (tg_expire_cards) released it, nothing may be placed from here.
    const { data: owned, error: resultError } = await db.from("tg_tickets").update({ result: { claimToken, refId, accountNumber, reconciliationPending: true, limitPrice, debit } })
      .eq("id", ticketId).eq("status", "executing").eq("result->>claimToken", claimToken).select("id").maybeSingle();
    if (resultError) throw new Error(`Could not save the order reference: ${resultError.message}`);
    if (!owned) {
      await db.from("rh_entry_orders").update({ status: "rejected", broker_response: { error: "claim no longer owned", noPlacementAttempted: true } }).eq("ref_id", refId);
      return "🛑 This ticket's claim was released before placement — no order placed. Tap Retry or Refresh.";
    }
    referenceSaved = true;
    try {
      const { order } = await reviewAndPlaceOptionOrder(userId, {
        accountNumber, optionId: instrument.id, side: "buy", positionEffect: "open",
        quantity: payload.quantity, limitPrice, chainSymbol,
        underlyingType: chainSymbol === "SPXW" || chainSymbol === "SPX" ? "index" : "equity", refId,
      });
      if (!order || typeof order !== "object" || !(order.id ?? order.order?.id)) throw new Error("Robinhood placement returned no confirmed order id");
      await db.from("rh_entry_orders").update({ broker_response: order }).eq("ref_id", refId);
      await createAlert({
        userId, eventKey: `tg-buy-${refId}`, severity: "info",
        title: `Telegram buy: ${payload.quantity}× ${payload.ticker.replace("O:", "")}`,
        body: `You approved ${payload.quantity}× ${payload.ticker.replace("O:", "")} at a $${limitPrice.toFixed(2)} limit (~$${debit.toFixed(0)}${payload.override ? ", over-cap override" : ""}) from the Telegram bot. The worker guards the exit (stop/trail/time rules); 'Take over' in /positions flips it to manual.`,
        metadata: { kind: "tg_buy", refId, ticketId, contractTicker: payload.ticker, limitPrice, quantity: payload.quantity, override: payload.override },
      }).catch(() => undefined);
      await finish("executed", { refId, limitPrice, debit }, "");
      return `✅ BUY submitted: ${payload.quantity}× ${payload.ticker.replace("O:", "")} @ $${limitPrice.toFixed(2)} limit (~$${debit.toFixed(0)}${payload.override ? " — over-cap, your call" : ""}). The worker guards the exit (30% stop, profit trail, 3:10 PM flat). Want to manage it yourself? "Take over" in /positions — the dip companion will keep you company.${goalNote}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 2026-11-30 owner call: a timeout may be an accepted order. Search by the
      // SAME ref_id; absence or a lookup error is uncertainty, never permission to retry.
      // A failed REVIEW never placed anything: a clean failure, no lock (2026-11-30: e.g.
      // not enough buying power must not lock the contract as "unknown").
      if (error instanceof BrokerOrderError && error.stage === "review") {
        await db.from("rh_entry_orders").update({ status: "rejected", broker_response: { error: message, stage: "review", noPlacementAttempted: true } }).eq("ref_id", refId);
        return await finish("failed", { refId, limitPrice, debit, reason: message, stage: "review" }, `🛑 Robinhood refused the order at review: ${message.slice(0, 220)}. Nothing was placed.`);
      }
      const reconciled = await reconcileOptionOrder(userId, accountNumber, refId).catch(() => null);
      // The broker ANSWERED no to the placement and shows no order by this reference:
      // a clean refusal, so the contract unlocks. Anything else stays locked as unknown.
      if (!reconciled && error instanceof BrokerOrderError && error.definite) {
        await db.from("rh_entry_orders").update({ status: "rejected", broker_response: { error: message, stage: "place", definiteRefusal: true } }).eq("ref_id", refId);
        return await finish("failed", { refId, limitPrice, debit, reason: message, definiteRefusal: true }, `🛑 Robinhood rejected the order: ${message.slice(0, 220)}. Nothing was placed.`);
      }
      if (reconciled) {
        const { state, outcome } = reconciledOrderState(reconciled);
        await db.from("rh_entry_orders").update({ broker_response: reconciled, ...(outcome === "failed" ? { status: "rejected" } : {}) }).eq("ref_id", refId);
        if (outcome === "failed") return await finish("failed", { refId, limitPrice, debit, reconciled: true, state }, `🛑 Robinhood order ${state}: ${payload.ticker.replace("O:", "")}. Reference ${refId}. No second order sent.`);
        if (outcome === "executed") return await finish("executed", { refId, limitPrice, debit, reconciled: true }, `✅ Robinhood order found by reference ${refId}: ${payload.quantity}× ${payload.ticker.replace("O:", "")}. Broker state: ${state}. Check /positions for fills; no second order sent.`);
      }
      await db.from("rh_entry_orders").update({ broker_response: { error: message, reconciliationPending: true } }).eq("ref_id", refId);
      // Do not finish/mark failed: executing also blocks newly typed tickets for this contract.
      return `⚠️ Placement outcome UNKNOWN (${message.slice(0, 160)}). Reference ${refId}. Reconciliation found no confirmed order yet; this ticket stays locked. Check Robinhood and /positions before another buy. No retry order was sent.`;
    }
  } catch (error) {
    if (referenceSaved) throw error; // Only a saved reference may retain the executing lock.
    const message = error instanceof Error ? error.message : String(error);
    // No placement call has started. Do not leave a submitted journal for a clean failure.
    try {
      if (journalRef) await db.from("rh_entry_orders").update({ status: "rejected", broker_response: { error: message, noPlacementAttempted: true } }).eq("ref_id", journalRef);
    } catch (journalError) { console.error("tg clean-failure journal update failed", journalError); }
    return await finish("failed", { reason: message, retryable: true }, `🛑 Buy preparation failed (${message.slice(0, 160)}) — no order placed. Tap Retry to check again.`);
  }
}

// Cancel a resting entry order from the ⏳ no-fill message. Honest about the race:
// if the order filled between the message and the tap, nothing is cancelled and the
// reply points at the position instead.
export async function cancelRestingBuy(ticketId: string): Promise<string> {
  const db = admin();
  const { data: ticket } = await db.from("tg_tickets").select("payload,result").eq("id", ticketId).eq("kind", "buy").maybeSingle();
  if (!ticket) return "Ticket not found.";
  const occ = String((ticket.payload as { ticker?: string }).ticker ?? "");
  const refId = String((ticket.result as { refId?: string } | null)?.refId ?? "");
  if (!refId) return "No broker order on file for that ticket.";
  // Filled already? The monitor knows within seconds of a fill.
  const { data: monitor } = await db.from("rh_position_monitors").select("quantity,status").eq("occ_ticker", occ).maybeSingle();
  if (monitor && Number(monitor.quantity) > 0 && ["monitoring", "manual_hold"].includes(String(monitor.status))) return `Too late in the right way — it FILLED. ${occ.replace("O:", "")} is open; /positions to manage it.`;
  const { data: entry } = await db.from("rh_entry_orders").select("broker_response,status").eq("ref_id", refId).maybeSingle();
  const brokerOrder = entry?.broker_response as { id?: string; order?: { id?: string } } | null;
  const orderId = String(brokerOrder?.id ?? brokerOrder?.order?.id ?? "");
  if (!orderId) return "No broker order id on file — the order may not have reached Robinhood; check /positions or the app.";
  const userId = await rhUserId();
  if (!userId) return "🛑 Robinhood is not connected.";
  const accountNumber = await agenticAccountNumber(userId);
  if (!accountNumber) return "🛑 No agentic account found.";
  try {
    const { callRobinhoodTool } = await import("@/lib/brokers/robinhood");
    await callRobinhoodTool(userId, "cancel_option_order", { account_number: accountNumber, order_id: orderId });
    await db.from("rh_entry_orders").update({ status: "cancelled" }).eq("ref_id", refId);
    await db.from("tg_tickets").update({ result: { ...(ticket.result as object ?? {}), cancelled: true } }).eq("id", ticketId);
    return `🚫 Cancel sent for the resting ${occ.replace("O:", "")} order. If it filled in the race, the 🎯 message and /positions will say so within a minute.`;
  } catch (error) {
    return `🛑 Robinhood rejected the cancel: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}. It may have just filled — check /positions.`;
  }
}

export async function skipTickets(id: string): Promise<string> {
  const db = admin();
  const { error } = await db.rpc("tg_skip_family", { p_id: id });
  if (error) return "Skip guard unavailable — nothing changed. Try again.";
  return "Skipped.";
}

export async function executeSell(occTicker: string, quantityWanted: number | "all" | "half"): Promise<string> {
  const db = admin();
  const { data: monitor } = await db.from("rh_position_monitors").select("*").eq("occ_ticker", occTicker).maybeSingle();
  if (!monitor) return `No position found for ${occTicker.replace("O:", "")}.`;
  if (monitor.status === "closing") return `The worker is already selling ${occTicker.replace("O:", "")} — not stacking a second close order.`;
  if (!["monitoring", "manual_hold", "error"].includes(String(monitor.status))) return `${occTicker.replace("O:", "")} is ${monitor.status} — nothing to sell.`;
  const held = Math.floor(Number(monitor.quantity));
  const quantity = quantityWanted === "all" ? held : quantityWanted === "half" ? Math.max(1, Math.floor(held / 2)) : Math.min(held, Math.floor(quantityWanted));
  if (quantity < 1) return "Nothing to sell at that quantity.";
  // 2026-11-30 owner call: serialize dedupe + insert at the database, never
  // read-then-insert. Missing migration fails closed, including old sell buttons.
  const refId = crypto.randomUUID();
  const { data: sellRows, error: ticketError } = await db.rpc("tg_claim_sell", {
    p_user: String(monitor.user_id ?? (await rhUserId())), p_payload: { occTicker, quantity, requested: String(quantityWanted) },
    p_ref: refId,
  });
  const ticket = sellRows?.[0];
  if (ticketError) return `Sell guard unavailable (${ticketError.message}) — not placed.`;
  if (!ticket) return "A sell for this contract is already in flight — check /positions.";
  const finish = async (status: "executed" | "failed", result: Record<string, unknown>, reply: string) => {
    const { error } = await db.from("tg_tickets").update({ status, result, decided_at: new Date().toISOString() }).eq("id", ticket.id);
    if (error) throw new Error(`Ticket finalization failed: ${error.message}`);
    return reply;
  };
  const userId = await rhUserId();
  if (!userId) return finish("failed", { reason: "rh disconnected" }, "🛑 Robinhood is not connected.");
  // Price freshness ladder: the worker's bid only while its row is a live pulse
  // (<3 min); when the worker is silent, fall back to the scan's own quote. A sell
  // priced off a frozen bid can sit unfilled above a falling market while the user
  // believes they're out — never price a close blind.
  const workerAgeMs = Date.now() - Date.parse(String(monitor.updated_at));
  let bid = workerAgeMs < 3 * 60_000 ? Number(monitor.latest_bid ?? 0) : 0;
  let priceSource = "worker";
  if (!(bid > 0)) {
    const chain = String(monitor.chain_symbol);
    const snapUnderlying = ["SPXW", "SPX"].includes(chain) ? "SPX" : chain;
    const live = await freshContract(snapUnderlying, occTicker);
    if (live && live.bid > 0) { bid = live.bid; priceSource = "scan"; }
  }
  if (!(bid > 0)) return finish("failed", { reason: "no fresh quote" }, `🛑 No fresh quote on ${occTicker.replace("O:", "")} — worker quotes are ${Math.round(workerAgeMs / 60_000)} min old and the scan has nothing live. Refusing to price a sell blind; if the worker is down, check Railway, or sell directly in Robinhood.`);
  // Hand the position to the manual lane BEFORE selling so the worker never races
  // this close with its own stop/trail order on the same contract.
  if (monitor.status === "monitoring") {
    await db.from("rh_position_monitors").update({ status: "manual_hold", updated_at: new Date().toISOString() }).eq("occ_ticker", occTicker).eq("status", "monitoring");
  }
  const pending = { refId, accountNumber: String(monitor.account_number), quantity, limitPrice: bid, priceSource, reconciliationPending: true };
  const { error: referenceError } = await db.from("tg_tickets").update({ result: pending }).eq("id", ticket.id);
  if (referenceError) return finish("failed", { reason: "reference save failed" }, "🛑 Sell reference unavailable — no order placed.");
  try {
    const { order } = await reviewAndPlaceOptionOrder(userId, {
      accountNumber: String(monitor.account_number), optionId: String(monitor.option_id), side: "sell", positionEffect: "close",
      quantity, limitPrice: Math.max(0.01, Number(bid.toFixed(2))), chainSymbol: String(monitor.chain_symbol),
      underlyingType: ["SPXW", "SPX"].includes(String(monitor.chain_symbol)) ? "index" : "equity", refId,
    });
    const { state, outcome } = reconciledOrderState(order);
    if (outcome === "failed") return await finish("failed", { ...pending, reconciliationPending: false, state }, `🛑 Robinhood sell ${state}. Position is on manual hold — /positions to retry or hand back.`);
    if (!order || typeof order !== "object" || !(order.id ?? order.order?.id)) throw new Error("Robinhood placement returned no confirmed order id");
    await createAlert({
      userId, eventKey: `tg-sell-${refId}`, severity: "info",
      title: `Telegram sell: ${quantity}× ${occTicker.replace("O:", "")}`,
      body: `You sold ${quantity} of ${held} ${occTicker.replace("O:", "")} at a $${bid.toFixed(2)} limit from the Telegram bot.`,
      metadata: { kind: "tg_sell", refId, occTicker, quantity, limitPrice: bid, order },
    }).catch(() => undefined);
    const remainder = held - quantity;
    await finish("executed", { refId, quantity, limitPrice: bid, priceSource }, "");
    return `✅ SELL submitted: ${quantity}× ${occTicker.replace("O:", "")} @ $${bid.toFixed(2)} limit${priceSource === "scan" ? " (priced from the live scan — worker quotes were stale)" : ""}.${remainder > 0 ? ` ${remainder} remaining — position is now on manual hold (the worker watches but won't exit); tap "Hand back" in /positions to re-arm its stops.` : ""}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A failed REVIEW never placed anything; a definite broker refusal of the placement
    // with no order on file by this reference is clean too. Timeouts, 5xx, malformed
    // replies and other unknown errors may hide an accepted placement and stay locked.
    if (error instanceof BrokerOrderError && error.stage === "review") {
      return finish("failed", { ...pending, reconciliationPending: false, reason: message, stage: "review" }, `🛑 Robinhood refused the sell at review: ${message.slice(0, 250)}. Nothing was placed. Position is on manual hold — /positions to retry or hand back.`);
    }
    const reconciled = await reconcileOptionOrder(userId, String(monitor.account_number), refId).catch(() => null);
    if (!reconciled && error instanceof BrokerOrderError && error.definite) {
      return finish("failed", { ...pending, reconciliationPending: false, reason: message, definiteRefusal: true }, `🛑 Robinhood rejected the sell: ${message.slice(0, 250)}. Nothing was placed. Position is on manual hold — /positions to retry or hand back.`);
    }
    const { state, outcome } = reconciledOrderState(reconciled);
    if (reconciled && outcome !== "uncertain") return finish(outcome, { ...pending, reconciliationPending: false, reconciled: true, state }, `${outcome === "executed" ? "✅" : "🛑"} Robinhood sell found by reference ${refId}: ${state}. No second order sent. Check /positions.`);
    return `⚠️ Sell outcome UNKNOWN (${message.slice(0, 160)}). Reference ${refId}. This ticket stays locked pending reconciliation. Check Robinhood and /positions; no retry order was sent.`;
  }
}

export async function setHold(occTicker: string, hold: boolean): Promise<string> {
  const from = hold ? "monitoring" : "manual_hold";
  const to = hold ? "manual_hold" : "monitoring";
  const { data } = await admin().from("rh_position_monitors").update({ status: to, updated_at: new Date().toISOString() })
    .eq("occ_ticker", occTicker).eq("status", from).select("occ_ticker");
  if (!data?.length) return `${occTicker.replace("O:", "")} is not in '${from}' — nothing changed.`;
  return hold
    ? `✋ ${occTicker.replace("O:", "")} is yours now: the worker watches but will NOT exit. Sell from /positions, or hand it back anytime.`
    : `🤖 ${occTicker.replace("O:", "")} handed back: the worker's stop/trail/time rules are live again.`;
}

export async function retryBuyTicket(id: string): Promise<string> {
  const { error } = await admin().rpc("tg_retry_buy", { p_id: id });
  return error ? "🛑 Retry guard unavailable — no order placed." : executeBuyTicket(id);
}

export async function buyOutcomeButtons(id: string) {
  const { data } = await admin().from("tg_tickets").select("status,result").eq("id", id).maybeSingle();
  if (data?.status === "expired") return [[{ text: "↻ Refresh", callback_data: `rf:${id}` }]];
  if (data?.status === "failed" && data.result?.retryable && !data.result?.refId) return [[{ text: "Retry", callback_data: `rt:${id}` }]];
  return [];
}
