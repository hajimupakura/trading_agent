import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadRiskSettings } from "@/lib/settings/risk-settings";
import { sendText, sendWithButtons, type InlineButton } from "./api";
import { rhUserId } from "./execute";
import { entryControlCommand } from "@/lib/entry-control/server";
import { liveQuote, cardTiming, parseCardReply, matchesPosition, type ReplyContext } from "./policy";
import type { CommandCenter } from "@/lib/options/types";

// Deterministic text-command parser — deliberately NOT an LLM: a money command must
// parse the same way every time, and anything unparseable gets help text instead of a
// guess. Examples it accepts:
//   buy 2 6900p            → 2× SPX 6900 put, nearest expiry, inside the cap
//   buy 1 nvda 135p override → single name, any premium (override = your authorization)
//   buy 6880p @4.50        → explicit limit price
//   sell all / sell 2 6900p / positions / help

const BUY_RE = /^\/?buy\s+(?:(\d{1,2})\s+)?(?:([a-z]{1,5})\s+)?(\d{2,5}(?:\.\d+)?)\s*(c|p|call|put)\b(?:\s*@?\$?(\d+(?:\.\d+)?))?(.*)$/i;
const SELL_RE = /^\/?sell\s+(all|half|\d{1,3})(?:\s+(?:([a-z]{1,5})\s+)?(\d{2,5}(?:\.\d+)?)\s*(c|p))?\s*$/i;

export const HELP_TEXT = [
  "Velocity bot commands:",
  "• buy [qty] [symbol] [strike][c/p] [@limit] [Ndte] [override] — e.g. \"buy 2 6900p\", \"buy 1 spy 700p 2dte\", \"buy 1 nvda 135p override\". Symbol defaults to SPX, qty to 1, expiry to the nearest (add \"1dte\"/\"5dte\" to pick). \"override\" authorizes going past the Robinhood debit cap.",
  "• sell all | sell half | sell 2 [strike][c/p] — sells from your open Robinhood positions.",
  "• start 9:45 | pause | resume | status — controls engine cards and autonomous paper for today; manual buys/taps remain available.",
  "• Reply to a buy card: 2 / 2 195c / 195p / next / 1 next — then tap Confirm.",
  "• positions — every open position with live P&L and sell/hold buttons.",
  "• news [symbol] — latest market headlines, e.g. \"news\" or \"news nvda\".",
  "• goal — today's P&L vs the +20% goal. Advisory by default: \"goal protect\" pauses entries after the goal banks; \"goal override\" unlocks.",
  "Every buy/sell shows a confirm card first; nothing executes without your tap.",
].join("\n");

export async function handleCommand(text: string, replyMessageId?: number): Promise<void> {
  // Menu-button labels arrive as their visible text — strip the emoji so a tap on
  // "📊 Positions" parses as "positions".
  const trimmed = text.trim().replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]\s*/u, "").trim();
  if (replyMessageId != null && !/^\/?(?:buy|sell|positions|pos|help|start|pause|resume|status|goal|news)\b/i.test(trimmed)) {
    const { data, error } = await createAdminClient().from("tg_tickets").select("payload").eq("tg_message_id", replyMessageId).eq("kind", "buy").order("created_at", { ascending: true }).limit(1).maybeSingle();
    if (error || !data) return sendText("No buy card found for that reply. Use buy [qty] [symbol] [strike]c/p.");
    // 2026-11-30 owner call: a multi-expiry family has ONE reply default.
    // Every sibling stores it, so equal created_at timestamps cannot pick a
    // random button's expiry/strike when the owner replies "2" to the message.
    const context = (data.payload as { replyContext?: ReplyContext }).replyContext ?? data.payload as ReplyContext;
    const reply = parseCardReply(trimmed, context);
    if (!reply) return sendText('Reply with "2", "2 195c", "195p", "next", or "1 next"; then tap Confirm.');
    return proposeCommandBuy({ ...reply, limit: null, override: false, dte: null });
  }
  const controlReply = await entryControlCommand(trimmed);
  if (controlReply != null) return sendText(controlReply);
  if (/^\/?(positions|pos)$/i.test(trimmed)) return listPositions();
  if (/^\/?(help|start)$/i.test(trimmed)) { const { sendTextWithMenu } = await import("./api"); return sendTextWithMenu(HELP_TEXT); }
  if (/^\/?(goal\s+override|override\s+goal)$/i.test(trimmed)) {
    const { setGoalOverride } = await import("@/lib/ops/goal-guard");
    return sendText(await setGoalOverride());
  }
  if (/^\/?(goal\s+protect|protect\s+goal)$/i.test(trimmed)) {
    const { setGoalProtect } = await import("@/lib/ops/goal-guard");
    return sendText(await setGoalProtect());
  }
  if (/^\/?goal$/i.test(trimmed)) {
    const { goalStatus } = await import("@/lib/ops/goal-guard");
    const status = await goalStatus();
    if (status.baseline == null) return sendText("No morning baseline yet today — the worker records it at the first equity read after the open.");
    const pnlLine = status.pnl != null ? `${status.pnl >= 0 ? "+" : ""}$${status.pnl.toFixed(0)} (${((status.pct ?? 0) * 100).toFixed(0)}%)` : "equity read stale — check back in a minute";
    return sendText(`🎯 Daily goal: +20% of $${status.baseline.toFixed(0)} = $${(status.baseline * 0.2).toFixed(0)}\nDay P&L: ${pnlLine}\n${status.hit
      ? status.protect && !status.override ? "Goal HIT — protection ARMED: ordinary entries paused (extraordinary tape passes; 'goal override' unlocks)."
        : "Goal HIT — entries OPEN (advisory mode); further trades carry a goal-day note. 'goal protect' locks the day."
      : `Guard: not triggered — entries open${status.protect ? " (protection pre-armed for when it hits)" : ""}.`}`);
  }
  const newsCmd = /^\/?news(?:\s+([a-z]{1,5}))?$/i.exec(trimmed);
  if (newsCmd) {
    const { recentNews, newsAge } = await import("@/lib/news/market-news");
    const symbol = newsCmd[1]?.toUpperCase() ?? null;
    const items = await recentNews(symbol, 5).catch(() => []);
    if (!items.length) return sendText(`No ${symbol ?? "market"} headlines in the last 24h (feed may still be warming up).`);
    return sendText(`📰 ${symbol ?? "Market"} — last ${items.length} headlines:\n` + items.map(item => `• ${item.headline.slice(0, 150)} (${newsAge(item.publishedAt)})`).join("\n"));
  }
  const buy = BUY_RE.exec(trimmed);
  if (buy) {
    // STRICT TAIL: after strike/side, only "override" and "Ndte" may follow. A money
    // parser must never silently drop a word — "buy 1 6900p spy" once parsed as an
    // SPX order with "spy" ignored, which is a confirm card for the wrong underlying.
    const tail = (buy[6] ?? "").replace(/\boverride\b/i, "").replace(/\b\d{1,2}\s*dte\b/i, "").trim();
    if (tail) return sendText(`I read that as ${(buy[2] ?? "SPX").toUpperCase()} ${buy[3]}${buy[4].toUpperCase()} but didn't understand "${tail}". Word order is: buy [qty] [symbol] [strike][c/p] [@limit] [Ndte] [override] — the symbol comes BEFORE the strike, e.g. "buy 1 nvda 169p".`);
    return proposeCommandBuy({ quantity: Number(buy[1] ?? 1), symbol: (buy[2] ?? "SPX").toUpperCase(), strike: Number(buy[3]), side: /^c/i.test(buy[4]) ? "call" : "put", limit: buy[5] ? Number(buy[5]) : null, override: /\boverride\b/i.test(buy[6] ?? ""), dte: /(\d{1,2})\s*dte\b/i.exec(buy[6] ?? "") ? Number(/(\d{1,2})\s*dte\b/i.exec(buy[6] ?? "")![1]) : null });
  }
  const sell = SELL_RE.exec(trimmed);
  if (sell) return proposeCommandSell({ symbol: sell[2]?.toUpperCase() ?? null, amount: /^(all|half)$/i.test(sell[1]) ? sell[1].toLowerCase() as "all" | "half" : Number(sell[1]), strike: sell[3] ? Number(sell[3]) : null, side: sell[4] ? (/^c/i.test(sell[4]) ? "call" : "put") : null });
  return sendText(`Didn't understand that. ${HELP_TEXT}`);
}

async function proposeCommandBuy(input: { quantity: number; symbol: string; strike: number; side: "call" | "put"; limit: number | null; override: boolean; dte: number | null; next?: boolean; expirationDate?: string }): Promise<void> {
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || (input.limit != null && (!Number.isFinite(input.limit) || input.limit <= 0 || Math.abs(input.limit * 100 - Math.round(input.limit * 100)) > 1e-6))) return sendText("Quantity must be positive; @limit must be a positive price with at most two decimals.");
  const admin = createAdminClient();
  const { data: snap } = await admin.from("options_monitor_snapshots").select("payload").eq("underlying", input.symbol).maybeSingle();
  const allContracts = (snap?.payload as CommandCenter | null)?.contracts ?? [];
  const expiry = input.next && input.expirationDate
    ? [...new Set(allContracts.filter(c => c.side === input.side && c.expirationDate > input.expirationDate!).map(c => c.expirationDate))].sort()[0]
    : input.expirationDate;
  if (input.next && !expiry) return sendText(`No next listed expiry for ${input.symbol} in the saved scan.`);
  const contracts = allContracts
    .filter(contract => contract.side === input.side && contract.strike === input.strike
      && (!expiry || contract.expirationDate === expiry) && liveQuote(contract))
    // No dte asked → nearest expiry (0DTE first). "Ndte" asked → the closest listed
    // expiry to it (chains don't list every dte, so 5dte may resolve to 4 or 6 —
    // the confirm card names the real one before anything executes).
    .sort((a, b) => (input.dte == null ? a.dte - b.dte : Math.abs(a.dte - input.dte) - Math.abs(b.dte - input.dte))
      || Math.abs(a.strike - input.strike) - Math.abs(b.strike - input.strike));
  const pick = contracts[0];
  if (!pick) return sendText(`No live ${input.symbol} ${input.strike}${input.side === "call" ? "C" : "P"}${input.dte != null ? ` near ${input.dte}dte` : ""} in the current scan — check the strike, or the chain may be stale right now.`);
  if (input.dte != null && Math.abs(pick.dte - input.dte) > 3) return sendText(`Closest listed expiry to ${input.dte}dte at that strike is ${pick.dte}dte (${pick.expirationDate}) — re-send as "buy ${input.quantity} ${input.symbol === "SPX" ? "" : input.symbol.toLowerCase() + " "}${input.strike}${input.side === "call" ? "c" : "p"} ${pick.dte}dte" if that works for you.`);
  const userId = await rhUserId() ?? (await admin.from("profiles").select("id").limit(1).maybeSingle()).data?.id;
  if (!userId) return sendText("No account on file.");
  const settings = await loadRiskSettings(String(userId));
  const cap = input.symbol === "SPX" ? settings.rhMaxTradeDebitSpx : settings.rhMaxTradeDebit;
  const estDebit = input.quantity * (input.limit ?? pick.ask) * 100;
  if (estDebit > cap && !input.override) return sendText(`That's ~$${estDebit.toFixed(0)}, above the $${cap} Robinhood cap. Add "override" to the command if you want it anyway: buy ${input.quantity} ${input.symbol === "SPX" ? "" : input.symbol.toLowerCase() + " "}${input.strike}${input.side === "call" ? "c" : "p"} override`);
  const { data: ticket, error } = await admin.from("tg_tickets").insert({
    user_id: String(userId), kind: "buy", source: "command",
    payload: { underlying: input.symbol, side: input.side, ticker: pick.ticker, strike: pick.strike, expirationDate: pick.expirationDate, quantity: input.quantity, askAtProposal: pick.ask, limitPrice: input.limit, maxDebit: estDebit, override: input.override || estDebit > cap, cap },
  }).select("id").single();
  if (error || !ticket) return sendText(`Could not create the ticket (${error?.message}).`);
  const buttons: InlineButton[][] = [[
    { text: `✅ Confirm ~$${estDebit.toFixed(0)}`, callback_data: `cf:${ticket.id}` },
    { text: "❌ Cancel", callback_data: `cx:${ticket.id}` },
  ]];
  const cardText =
    `Order check — BUY ${input.quantity}× ${pick.ticker.replace("O:", "")} (dte ${pick.dte})\n`
    + `Ask $${pick.ask.toFixed(2)}${input.limit != null ? ` · LIMIT $${input.limit.toFixed(2)}` : ""} · spread ${pick.spreadPct.toFixed(1)}% · ~$${estDebit.toFixed(0)} total${estDebit > cap ? ` — OVER the $${cap} cap (your override)` : ""}.\n`
    + `${cardTiming(pick.quoteUpdatedAt)}\nWorker-guarded exit (30% stop, trail, 3:10 flat); contract expiry ${pick.expirationDate}. "Take over" in /positions anytime for manual control. Confirm?`;
  const messageId = await sendWithButtons(cardText, buttons).catch(() => null);
  if (messageId) {
    await admin.from("tg_tickets").update({ tg_message_id: messageId }).eq("id", ticket.id);
    // Optional display metadata may fail before migration; the atomic tap guard
    // still refuses execution until its migration is installed.
    await admin.from("tg_tickets").update({ card_text: cardText, sent_at: new Date().toISOString() }).eq("id", ticket.id);
  }
  else await admin.from("tg_tickets").update({ status: "failed", result: { reason: "delivery failed" } }).eq("id", ticket.id).eq("status", "proposed");
}

async function proposeCommandSell(input: { amount: number | "all" | "half"; symbol: string | null; strike: number | null; side: "call" | "put" | null }): Promise<void> {
  const admin = createAdminClient();
  const { data: rows } = await admin.from("rh_position_monitors").select("occ_ticker,option_type,strike,quantity,entry_price,latest_bid,status")
    .in("status", ["monitoring", "manual_hold", "error"]);
  const open = (rows ?? []).filter(row => matchesPosition(row, input));
  if (!open.length) return sendText("No matching open position. /positions shows what you hold.");
  if (open.length > 1) return sendText(`That matches ${open.length} positions — name the strike (e.g. "sell ${String(input.amount)} ${Number(open[0].strike)}${String(open[0].option_type)[0]}"), or use the buttons in /positions.`);
  const position = open[0];
  const held = Math.floor(Number(position.quantity));
  const quantity = input.amount === "all" ? held : input.amount === "half" ? Math.max(1, Math.floor(held / 2)) : Math.min(held, input.amount);
  const code = input.amount === "all" ? "sa" : input.amount === "half" ? "sh" : `sn${quantity}`;
  const bid = Number(position.latest_bid ?? 0);
  await sendWithButtons(
    `Sell check — ${quantity} of ${held}× ${String(position.occ_ticker).replace("O:", "")}\n`
    + `Entry $${Number(position.entry_price).toFixed(2)} · bid $${bid.toFixed(2)} (${bid && position.entry_price ? `${(((bid / Number(position.entry_price)) - 1) * 100).toFixed(0)}%` : "?"}). Confirm?`,
    [[{ text: `✅ Sell ${quantity}`, callback_data: `${code}:${position.occ_ticker}` }, { text: "❌ Cancel", callback_data: "noop" }]]);
}

export async function listPositions(): Promise<void> {
  const admin = createAdminClient();
  const { data: rows } = await admin.from("rh_position_monitors").select("occ_ticker,option_type,strike,quantity,entry_price,latest_bid,status,opened_at")
    .in("status", ["monitoring", "manual_hold", "closing", "error"]).order("opened_at", { ascending: true });
  if (!rows?.length) return sendText("No open Robinhood positions.");
  for (const row of rows) {
    const occ = String(row.occ_ticker);
    const entry = Number(row.entry_price); const bid = Number(row.latest_bid ?? 0); const qty = Math.floor(Number(row.quantity));
    const pnl = bid && entry ? (bid - entry) * 100 * qty : null;
    const pnlPct = bid && entry ? ((bid / entry - 1) * 100).toFixed(0) : "?";
    const mode = row.status === "manual_hold" ? "✋ manual hold (worker will NOT exit)" : row.status === "closing" ? "⏳ worker is closing it" : row.status === "error" ? "⚠️ monitor error" : "🤖 worker-guarded";
    const buttons: InlineButton[][] = row.status === "closing" ? [] : [
      [{ text: "💰 Sell all", callback_data: `sa:${occ}` }, { text: "Sell 1", callback_data: `sn1:${occ}` }, { text: "Sell half", callback_data: `sh:${occ}` }],
      [row.status === "manual_hold" ? { text: "🤖 Hand back to worker", callback_data: `hb:${occ}` } : { text: "✋ Take over (no auto-exit)", callback_data: `hd:${occ}` }],
    ];
    const text = `${occ.replace("O:", "")} — ${qty}× ${String(row.option_type)}\nEntry $${entry.toFixed(2)} · bid $${bid ? bid.toFixed(2) : "?"} · P&L ${pnl == null ? "?" : `${pnl >= 0 ? "+" : ""}$${pnl.toFixed(0)} (${pnlPct}%)`}\n${mode}`;
    if (buttons.length) await sendWithButtons(text, buttons); else await sendText(text);
  }
}
