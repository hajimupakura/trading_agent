import { answerCallback, botChatId, editMessage, sendText } from "@/lib/telegram-bot/api";
import { executeBuyTicket, executeSell, setHold, skipTickets, retryBuyTicket, buyOutcomeButtons } from "@/lib/telegram-bot/execute";
import { handleCommand } from "@/lib/telegram-bot/commands";

// Telegram webhook: the bot's inbound half. Security is layered and FAIL CLOSED —
// no TELEGRAM_WEBHOOK_SECRET configured means no processing at all; a request
// without Telegram's secret header is rejected; and updates from any chat other
// than the owner's TELEGRAM_CHAT_ID are acknowledged and dropped (200 so Telegram
// doesn't retry them forever, but nothing executes).
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret) return new Response("bot not configured", { status: 503 });
  if (request.headers.get("x-telegram-bot-api-secret-token") !== secret) return new Response("unauthorized", { status: 401 });
  const update = await request.json().catch(() => null);
  const ownerChat = botChatId();
  if (!ownerChat) return new Response("owner chat not configured", { status: 503 });
  // Always answer 200 from here on: a non-200 makes Telegram redeliver the update,
  // and a redelivered buy callback is a double-execution hazard. Ticket claims are
  // the real idempotency; the 200 is belt-and-suspenders.
  try {
    // At-most-once per update (2026-11-30 final review): Telegram redelivers an update
    // after a timeout or error, and a redelivered "Sell 1" would sell again. A repeat
    // update_id is dropped; if the guard itself is unavailable, nothing executes.
    const updateId = Number(update?.update_id);
    if (!Number.isSafeInteger(updateId)) return Response.json({ ok: true });
    const { createAdminClient } = await import("@/lib/supabase/admin");
    const { error: dedupeError } = await createAdminClient().from("tg_updates").insert({ update_id: updateId });
    if (dedupeError) {
      if (dedupeError.code === "23505") return Response.json({ ok: true });
      if (update?.callback_query?.id) await answerCallback(String(update.callback_query.id), "Bot guard unavailable — nothing done.").catch(() => undefined);
      await sendText("⚠️ Bot guard unavailable — that request was NOT executed. Try again in a minute.").catch(() => undefined);
      return Response.json({ ok: true });
    }
    if (update?.callback_query) {
      const callback = update.callback_query;
      if (String(callback.message?.chat?.id) !== String(ownerChat)) { await answerCallback(String(callback.id)); return Response.json({ ok: true }); }
      await answerCallback(String(callback.id), "Working…");
      const data = String(callback.data ?? "");
      const messageId = Number(callback.message?.message_id ?? 0);
      const originalText = String(callback.message?.text ?? "");
      const [verb, rest] = [data.slice(0, data.indexOf(":")), data.slice(data.indexOf(":") + 1)];
      let outcome: string | null = null;
      if (data === "noop") { await editMessage(messageId, `${originalText}\n\n— cancelled.`); return Response.json({ ok: true }); }
      if (verb === "rf") { const { refreshTelegramCard } = await import("@/lib/telegram-bot/propose"); outcome = await refreshTelegramCard(rest); }
      else if (verb === "rt") outcome = await retryBuyTicket(rest);
      else if (verb === "cf") outcome = await executeBuyTicket(rest);
      else if (verb === "cx") outcome = await skipTickets(rest);
      else if (verb === "sa") outcome = await executeSell(rest, "all");
      else if (verb === "sh") outcome = await executeSell(rest, "half");
      else if (verb.startsWith("sn")) outcome = await executeSell(rest, Math.max(1, Number(verb.slice(2)) || 1));
      else if (verb === "co") { const { cancelRestingBuy } = await import("@/lib/telegram-bot/execute"); outcome = await cancelRestingBuy(rest); }
      else if (verb === "hd") outcome = await setHold(rest, true);
      else if (verb === "hb") outcome = await setHold(rest, false);
      if (outcome != null) {
        // Replace the card's buttons with the outcome so a handled card can't be re-tapped.
        const buttons = ["cf", "rt", "rf"].includes(verb) ? await buyOutcomeButtons(rest) : [];
        await editMessage(messageId, `${originalText}\n\n${outcome || "Done."}`, buttons);
        // ALWAYS also answer as a NEW message (silent only for skips): an edit doesn't
        // notify and lands wherever the card sits in scroll history — on 2026-11-23
        // the user tapped a 17-min-old TSLA card, the stale refusal was appended to
        // the card far above the fold, and all they saw was the vanishing "Working…"
        // toast. Every executing tap must end in an explicit ✅/🛑/⌛ + reason at the
        // bottom of the chat.
        if (outcome && verb !== "cx") await sendText(outcome).catch(() => undefined);
      }
      return Response.json({ ok: true });
    }
    const message = update?.message;
    if (message) {
      if (String(message.chat?.id) !== String(ownerChat)) return Response.json({ ok: true });
      if (message.voice || message.audio) { await sendText("Voice commands are coming in the next phase — for now type it, e.g. \"buy 2 6900p\"."); return Response.json({ ok: true }); }
      if (typeof message.text === "string" && message.text.trim()) await handleCommand(message.text, message.reply_to_message?.message_id);
      return Response.json({ ok: true });
    }
  } catch (error) {
    console.error("telegram webhook failed", error instanceof Error ? error.message : error);
    await sendText(`⚠️ Bot error: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"} — outcome may be unknown if a broker request started. Check Robinhood and /positions before trying another buy.`).catch(() => undefined);
  }
  return Response.json({ ok: true });
}
