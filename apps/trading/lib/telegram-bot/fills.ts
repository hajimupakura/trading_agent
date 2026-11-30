import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { telegramConfigured } from "@/lib/notify/telegram";
import { sendText } from "./api";
import { reconcileOptionOrder } from "@/lib/brokers/robinhood-trading";
import { agenticAccountNumber, rhUserId } from "./execute";
import { reconciledOrderState } from "./order-state";

// Bounded wait: a slow broker lookup returns null (treated as "unknown", lock kept)
// instead of holding the monitor tick. The fetch itself has its own 15 s timeout.
function within<T>(work: Promise<T>, deadline: number): Promise<T | null> {
  const left = deadline - Date.now();
  if (left <= 0) { work.catch(() => undefined); return Promise.resolve(null); }
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([work.catch(() => null), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), left); })]).finally(() => clearTimeout(timer));
}
const RECONCILE_BATCH = 3;

// Read-only broker recovery: never place or cancel an order from this sweep.
// 2026-11-30 final review: bounded by a deadline and a batch size, so a slow broker
// can never push the monitor tick past its budget; unchecked tickets wait a minute.
export async function reconcileTelegramBuys(deadline = Date.now() + 10_000): Promise<void> {
  const admin = createAdminClient();
  // Every database and broker wait is bounded by the same deadline.
  const query = await within(Promise.resolve(admin.from("tg_tickets").select("id,kind,payload,result,decided_at")
    .in("kind", ["buy", "sell"]).eq("status", "executing").eq("result->>reconciliationPending", "true")
    .not("result->>refId", "is", null).lt("decided_at", new Date(Date.now() - 60_000).toISOString())
    .order("result->>reconciliationCheckedAt", { ascending: true, nullsFirst: true }).limit(50)), deadline);
  if (!query || query.error || !query.data?.length || Date.now() >= deadline) return;
  // Least-recently-checked first (never-checked before all), so a few permanently
  // unknown references can never starve a later ticket out of the batch.
  const lastChecked = (row: { result: unknown }) => Date.parse(String((row.result as Record<string, unknown> | null)?.reconciliationCheckedAt ?? "")) || 0;
  const rows = [...query.data].sort((a, b) => lastChecked(a) - lastChecked(b) || String(a.decided_at).localeCompare(String(b.decided_at)));
  const userId = await within(rhUserId(), deadline);
  if (!userId) return;
  // Looked up lazily, only when a (legacy) ticket without a saved account is reached,
  // so a slow account lookup can never stall tickets that carry their own account.
  let accountNumber: string | null | undefined;
  const fallbackAccount = async () => accountNumber !== undefined ? accountNumber : (accountNumber = await within(agenticAccountNumber(userId), deadline));
  let polled = 0;
  for (const row of rows) {
    if (polled >= RECONCILE_BATCH || Date.now() >= deadline) break;
    const now = Date.now();
    const checkedAt = new Date(now).toISOString();
    const result = (row.result ?? {}) as Record<string, unknown>;
    if (typeof result.refId !== "string" || !result.refId) continue;
    const lastCheckAt = result.reconciliationCheckedAt;
    if (typeof lastCheckAt === "string" && now - Date.parse(lastCheckAt) < 60_000) continue;
    const lookupAccount = typeof result.accountNumber === "string" && result.accountNumber ? result.accountNumber : await fallbackAccount();
    if (!lookupAccount) continue;
    const lastCheck = lastCheckAt;
    const pending = { ...result, reconciliationCheckedAt: checkedAt };
    // Compare-and-set before looking up: overlapping cron ticks cannot both poll
    // this ticket. The timestamp is durable across processes and cron invocations.
    let claim = admin.from("tg_tickets").update({ result: pending }).eq("id", row.id).eq("status", "executing");
    claim = lastCheck == null ? claim.is("result->>reconciliationCheckedAt", null) : claim.eq("result->>reconciliationCheckedAt", String(lastCheck));
    const claimRead = await within(Promise.resolve(claim.select("id").maybeSingle()), deadline);
    if (!claimRead || claimRead.error || !claimRead.data) continue;
    polled++;
    const order = await within(reconcileOptionOrder(userId, lookupAccount, result.refId), deadline);
    const { state, outcome } = reconciledOrderState(order);
    if (order && outcome !== "uncertain") {
      const journal = row.kind === "sell" ? { error: null } : await within(Promise.resolve(admin.from("rh_entry_orders").update({
        broker_response: order, ...(outcome === "failed" ? { status: "rejected" } : {}),
      }).eq("ref_id", result.refId)), deadline);
      if (!journal || journal.error) continue;
      await within(Promise.resolve(admin.from("tg_tickets").update({ status: outcome, decided_at: checkedAt,
        result: { ...pending, reconciliationPending: false, reconciled: true, state },
      }).eq("id", row.id).eq("status", "executing").eq("result->>reconciliationCheckedAt", checkedAt)), deadline);
    } else if (!result.unknownNotified && now - Date.parse(String(row.decided_at)) >= 30 * 60_000 && telegramConfigured()) {
      // Claim the one notice before sending, just as we claim the lookup. Keep the
      // ticket locked, even after warning the owner about prolonged uncertainty.
      const noticeRead = await within(Promise.resolve(admin.from("tg_tickets").update({ result: { ...pending, unknownNotified: true } })
        .eq("id", row.id).eq("status", "executing").eq("result->>reconciliationCheckedAt", checkedAt).select("id").maybeSingle()), deadline);
      if (noticeRead && !noticeRead.error && noticeRead.data) await within(sendText(`⚠️ ${row.kind === "sell" ? "Sell" : "Buy"} outcome still UNKNOWN: ${String(row.payload?.ticker ?? row.payload?.occTicker ?? "unknown contract").replace("O:", "")}. Reference ${result.refId}. Check Robinhood to confirm the outcome. This ticket stays locked; no retry order was sent.`), deadline);
    }
  }
}

// Fill feedback for Telegram buys (user ask, 2026-11-23: "how do I know the buy was
// successful without going to Robinhood"). "✅ BUY submitted" means the limit order
// was PLACED, not filled. The worker sights every fill within seconds and registers
// it in rh_position_monitors — this cron hook closes the loop: 🎯 FILLED (quantity +
// average price) the minute the position appears, or ⏳ after 10 minutes with no
// position (the worker attempts cancellation after ten minutes). Each
// notice fires once, flagged on the ticket's result payload.
export async function notifyTelegramFills(deadline = Date.now() + 10_000): Promise<{ notified: number }> {
  await reconcileTelegramBuys(deadline);
  if (!telegramConfigured()) return { notified: 0 };
  const admin = createAdminClient();
  const { data: rows } = await admin.from("tg_tickets").select("id,payload,result,decided_at")
    .eq("kind", "buy").eq("status", "executed")
    .gte("decided_at", new Date(Date.now() - 45 * 60_000).toISOString());
  let notified = 0;
  for (const row of rows ?? []) {
    const result = (row.result ?? {}) as Record<string, unknown>;
    if (result.fillNotified) continue; // keep watching after a no-fill notice — a late fill still gets its 🎯
    const occ = String((row.payload as { ticker?: string }).ticker ?? "");
    if (!occ) continue;
    const { data: monitor } = await admin.from("rh_position_monitors").select("quantity,entry_price,status").eq("occ_ticker", occ).maybeSingle();
    const ageMs = Date.now() - Date.parse(String(row.decided_at));
    if (monitor && ["monitoring", "manual_hold", "closing"].includes(String(monitor.status)) && Number(monitor.quantity) > 0) {
      await sendText(`🎯 FILLED: ${Math.floor(Number(monitor.quantity))}× ${occ.replace("O:", "")} at $${Number(monitor.entry_price).toFixed(2)} average. ${monitor.status === "manual_hold" ? "Manual exit — /positions to manage it." : "Worker guards the exit from here; /positions to watch or take over."}`).catch(() => undefined);
      await admin.from("tg_tickets").update({ result: { ...result, fillNotified: true } }).eq("id", row.id);
      notified++;
    } else if (!result.noFillNotified && ageMs > 10 * 60_000) {
      const { sendWithButtons } = await import("./api");
      await sendWithButtons(`⏳ No fill yet on ${occ.replace("O:", "")} (submitted ${Math.round(ageMs / 60_000)} min ago) — the worker attempts to cancel resting buys after 10 minutes. Cancellation is not confirmed here; it may still be working or fill in the race. Check Robinhood or tap Cancel; I'll report 🎯 when the position appears.`, [[{ text: "❌ Cancel the order", callback_data: `co:${row.id}` }]]).catch(() => undefined);
      await admin.from("tg_tickets").update({ result: { ...result, noFillNotified: true } }).eq("id", row.id);
      notified++;
    }
  }
  return { notified };
}
