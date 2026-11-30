import "server-only";
import { CardBudget } from "./card-budget";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadRiskSettings } from "@/lib/settings/risk-settings";
import { telegramConfigured } from "@/lib/notify/telegram";
import { sendWithButtons, editMessage, type InlineButton } from "./api";
import type { CommandCenter, Signal } from "@/lib/options/types";
import { buyBlockReason } from "@/lib/market/calendar";
import { getMarketCalendar } from "@/lib/market/calendar-server";
import { autonomousEntryBlock } from "@/lib/entry-control/server";
import { ENTRY_POLICY } from "@/lib/entry-control/policy";
import { buyChoices, cardTiming, choiceLabel, liveQuote, rankCandidates, type BuyPayload } from "./policy";

// 2026-11-30 owner call: scans RECORD fires; the post-scan dispatcher compares
// names before carding. This function never places an order.
export async function proposeTelegramTrade(signal: Signal, _snapshot: CommandCenter): Promise<void> {
  if (!telegramConfigured() || !process.env.TELEGRAM_WEBHOOK_SECRET || !rankCandidates([signal]).length) return;
  const budget = new CardBudget(Date.now() + 1_500);
  const abort = new AbortController();
  try {
    if (await budget.run(() => autonomousEntryBlock(signal.generatedAt))) return;
    await budget.run(() => createAdminClient().from("tg_card_candidates").upsert({
      underlying: signal.contract!.underlying, side: signal.contract!.side, signal,
      generated_at: new Date(signal.generatedAt).toISOString(), confidence: signal.confidence,
    }, { onConflict: "underlying,side" }).abortSignal(abort.signal));
  } catch { /* A missed candidate must never stall or fail a scan. */ }
  finally { abort.abort(); }
}

export async function dispatchTelegramCandidates(deadline = Date.now() + 8_000): Promise<void> {
  const budget = new CardBudget(deadline);
  if (!telegramConfigured() || !process.env.TELEGRAM_WEBHOOK_SECRET) return;
  const admin = createAdminClient();
  await budget.run(() => admin.from("tg_card_candidates").delete().lt("generated_at", new Date(Date.now() - ENTRY_POLICY.candidateFreshMs).toISOString()));
  const { data, error } = await budget.run(() => admin.from("tg_card_candidates").select("signal"));
  if (error) return;
  const ranked = rankCandidates((data ?? []).map(row => row.signal as Signal));
  if (!ranked.length || await budget.run(() => autonomousEntryBlock())) return;
  // SPX is independent of the shared pace. Others compete by confidence, not scan order.
  for (const signal of ranked.filter(s => s.contract!.underlying === "SPX")) await budget.run(() => sendEngineCard(signal, [], undefined, deadline));
  const others = ranked.filter(s => s.contract!.underlying !== "SPX");
  if (!others.length) return;
  const { data: paceOpen, error: paceError } = await budget.run(() => admin.rpc("tg_card_pace_open"));
  if (paceError || paceOpen !== true) return;
  for (const signal of others) {
    if (await budget.run(() => sendEngineCard(signal, others.filter(s => s !== signal), undefined, deadline))) break;
  }
}

async function sendEngineCard(signal: Signal, others: Signal[], refreshId?: string, deadline = Infinity): Promise<boolean> {
  const budget = new CardBudget(deadline);
  const contract = signal.contract;
  if (!contract || !rankCandidates([signal]).length || await budget.run(() => autonomousEntryBlock(signal.generatedAt))) return false;
  const calendar = await budget.run(() => getMarketCalendar());
  if (buyBlockReason(calendar, new Date(), contract.expirationDate) || buyBlockReason(calendar, new Date(Date.now() + ENTRY_POLICY.cardLifetimeMinutes * 60_000), contract.expirationDate)) return false;
  const admin = createAdminClient();
  const { data: owner, error: ownerError } = await budget.run(() => admin.from("profiles").select("id").limit(1).maybeSingle());
  if (ownerError || !owner) return false;
  const { data: saved, error: snapshotError } = await budget.run(() => admin.from("options_monitor_snapshots").select("payload").eq("underlying", contract.underlying).maybeSingle());
  if (snapshotError || !saved) return false;
  const snapshot = saved.payload as CommandCenter;
  const settings = await budget.run(() => loadRiskSettings(String(owner.id)));
  const cap = contract.underlying === "SPX" ? settings.rhMaxTradeDebitSpx : settings.rhMaxTradeDebit;
  const options = buyChoices(signal, snapshot.contracts ?? [], cap);
  if (!options.length) return false;
  const payloads: BuyPayload[] = options.map(({ pick, quantity, overCap }) => ({
    underlying: pick.underlying, side: pick.side, signalId: signal.id, setup: signal.setup,
    ticker: pick.ticker, strike: pick.strike, expirationDate: pick.expirationDate, quantity,
    replyContext: { underlying: options[0].pick.underlying, side: options[0].pick.side, strike: options[0].pick.strike, expirationDate: options[0].pick.expirationDate },
    askAtProposal: pick.ask, maxDebit: Number((quantity * pick.ask * 100).toFixed(2)), override: overCap, cap,
  }));
  const { data: tickets, error } = await budget.run(() => admin.rpc("tg_reserve_card", { p_user: String(owner.id), p_signal: signal, p_options: payloads, p_refresh: refreshId ?? null }));
  if (error || !tickets?.length) return false;
  let delivered = false;
  try {
    const buttons: InlineButton[][] = tickets.map((t: { id: string; payload: BuyPayload }, i: number) => [{
      text: choiceLabel(t.payload, options[i].label),
      callback_data: `cf:${t.id}`,
    }]);
    buttons.push([{ text: "✖ Skip", callback_data: `cx:${tickets[0].id}` }]);
    // Context must never hold a card hostage. Timer includes module loading.
    let newsTimer: ReturnType<typeof setTimeout> | undefined;
    const news = await budget.run(() => Promise.race([
      import("@/lib/news/market-news").then(m => budget.run(() => m.latestNewsFor(contract.underlying))).catch(() => null),
      new Promise<null>(resolve => { newsTimer = setTimeout(() => resolve(null), 800); }),
    ])).finally(() => clearTimeout(newsTimer));
    const created = Date.parse(tickets[0].created_at);
    const also = rankCandidates(others);
    const text = `🔔 ${contract.underlying} ${refreshId ? "owner-requested refresh" : signal.setup.replaceAll("_", " ")} — ${contract.side.toUpperCase()}${refreshId ? "" : ` (confidence ${signal.confidence})`}\n`
      + `${signal.reasons[0] ?? ""}\n${news ? `📰 ${news.headline.slice(0, 140)}\n` : ""}`
      + `${cardTiming(Math.min(...options.map(o => o.pick.quoteUpdatedAt!)), created)}\n`
      + (also.length ? `Also firing: ${also.slice(0, 5).map(s => `${s.contract!.underlying} ${s.contract!.side} (${s.confidence})`).join(", ")}\n` : "")
      + `Every button is an exact contract, size and maximum debit. OVER CAP is your explicit override.\nReply "2", "2 ${contract.strike}${contract.side[0]}", or "1 next" for a confirm card. Only your tap buys on Robinhood.`;
    await budget.run(() => admin.from("tg_tickets").update({ card_text: text }).in("id", tickets.map((t: { id: string }) => t.id)));
    // Re-check after bounded context lookup: do not deliver a now-old fire, a stale
    // choice, or a card prepared before the owner paused/resumed during the lookup.
    if (!rankCandidates([signal]).length || options.some(o => !liveQuote(o.pick)) || await budget.run(() => autonomousEntryBlock(signal.generatedAt))) {
      return false;
    }
    const messageId = await budget.run(() => sendWithButtons(text, buttons, budget.left())).catch(e => { console.error("tg send failed", e instanceof Error ? e.message : e); return null; });
    if (messageId) {
      delivered = true;
      const { error: linkError } = await budget.run(() => admin.from("tg_tickets").update({ tg_message_id: messageId, sent_at: new Date().toISOString() }).in("id", tickets.map((t: { id: string }) => t.id)));
      if (linkError) {
        // Unlinked delivered buttons must not remain executable or suppress future cards.
        await budget.run(() => admin.from("tg_tickets").update({ status: "failed", result: { reason: "delivery link failed" } }).in("id", tickets.map((t: { id: string }) => t.id)).eq("status", "proposed"));
        await budget.run(() => editMessage(messageId, `${text}\nDelivery registration failed — buttons disabled.`, [], budget.left()));
      }
    }
    await budget.run(() => admin.from("tg_card_candidates").delete().eq("underlying", contract.underlying).eq("side", contract.side).lte("generated_at", new Date(signal.generatedAt).toISOString()));
    return messageId != null;
  } finally {
    if (!delivered) {
      // Cleanup must run even when the delivery budget has already expired.
      await new CardBudget(Date.now() + 1_500).run(() => admin.from("tg_tickets")
        .update({ status: "failed", result: { reason: "delivery failed" } })
        .in("id", tickets.map((t: { id: string }) => t.id)).eq("status", "proposed"));
    }
  }
}

export const refreshButtons = (id: string): InlineButton[][] => [[{ text: "↻ Refresh", callback_data: `rf:${id}` }]];
export async function expireTelegramCards(deadline = Date.now() + 4_000): Promise<void> {
  const budget = new CardBudget(Math.min(deadline, Date.now() + 4_000));
  const admin = createAdminClient();
  const { error } = await budget.run(() => admin.rpc("tg_expire_cards"));
  if (error) return;
  const { data } = await budget.run(() => admin.from("tg_tickets").select("*").eq("kind", "buy").eq("status", "expired").eq("expiry_notified", false).not("tg_message_id", "is", null).limit(30));
  const seen = new Set<number>();
  for (const row of data ?? []) {
    if (seen.size >= 3 || !budget.left()) break;
    if (seen.has(row.tg_message_id)) continue;
    seen.add(row.tg_message_id);
    const attempts = Number(row.expiry_edit_attempts ?? 0);
    if (attempts >= 3) {
      console.error("tg expiry edit abandoned", row.tg_message_id, attempts);
      await budget.run(() => admin.from("tg_tickets").update({ expiry_notified: true }).eq("tg_message_id", row.tg_message_id).eq("status", "expired"));
      continue;
    }
    // Persist BEFORE attempting the edit: a timeout or killed tick counts too. All
    // siblings share the message and its attempt count. The third try is the last.
    const { error: attemptError } = await budget.run(() => admin.from("tg_tickets").update({ expiry_edit_attempts: attempts + 1, ...(attempts + 1 >= 3 ? { expiry_notified: true } : {}) }).eq("tg_message_id", row.tg_message_id).eq("status", "expired"));
    if (attemptError || !budget.left()) continue;
    const edited = await budget.run(() => editMessage(row.tg_message_id, `${row.card_text ?? row.payload?.ticker ?? "Buy card"}\n⌛ Expired — Refresh requests a fresh card; it never buys.`, refreshButtons(row.id), budget.left())).catch(() => false);
    if (!edited) {
      if (attempts + 1 >= 3) console.error("tg expiry edit abandoned", row.tg_message_id, attempts + 1);
      continue;
    }
    if (budget.left()) await budget.run(() => admin.from("tg_tickets").update({ expiry_notified: true }).eq("tg_message_id", row.tg_message_id).eq("status", "expired"));
  }
}
export async function refreshTelegramCard(id: string): Promise<string> {
  const admin = createAdminClient();
  const { data: ticket, error } = await admin.from("tg_tickets").select("*").eq("id", id).eq("kind", "buy").maybeSingle();
  if (error || !ticket) return "Card unavailable. Refresh never places an order.";
  const p = ticket.payload as BuyPayload;
  const { data } = await admin.from("options_monitor_snapshots").select("payload").eq("underlying", p.underlying).maybeSingle();
  const snapshot = data?.payload as CommandCenter | null;
  // 2026-11-30 owner call: Refresh reprices the same thesis from the latest
  // saved snapshot. It needs a fresh snapshot/quote, not a newly firing signal.
  if (!snapshot?.market || !Number.isFinite(snapshot.asOf) || Date.now() - snapshot.asOf >= ENTRY_POLICY.candidateFreshMs) return `No fresh ${p.underlying} snapshot yet. Refresh never buys.`;
  const pool = (snapshot.contracts ?? []).filter(c => c.side === p.side && liveQuote(c));
  const pick = pool.find(c => c.ticker === p.ticker)
    ?? [...pool].sort((a, b) => a.expirationDate.localeCompare(b.expirationDate) || Math.abs(a.strike - p.strike) - Math.abs(b.strike - p.strike))[0];
  if (!pick) return `No fresh ${p.underlying} ${p.side} quote in the saved snapshot. Refresh never buys.`;
  const sameFire = snapshot.signal?.contract?.side === p.side ? snapshot.signal : null;
  const signal: Signal = { id: sameFire?.id ?? p.signalId ?? `refresh-${id}`, generatedAt: snapshot.asOf,
    action: p.side === "call" ? "enter_call" : "enter_put", setup: (p.setup ?? "none") as Signal["setup"],
    confidence: sameFire?.confidence ?? 0, reasons: ["Owner requested a fresh price on this name and side."],
    invalidation: sameFire?.invalidation ?? null, contract: pick, market: snapshot.market };
  return await sendEngineCard(signal, [], id) ? "Fresh card sent. Tap a specific choice to buy." : "No card sent — paused/start hold, an existing card, name cooldown, pacing, or quotes unavailable. Refresh never buys.";
}
