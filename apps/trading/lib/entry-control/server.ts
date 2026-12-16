import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { controlBlock, effectiveControl, etClock, minuteText, parseControlCommand, ENTRY_POLICY } from "./policy";

export async function autonomousEntryBlock(signalAt?: number): Promise<string | null> {
  try {
    const { data, error } = await createAdminClient().from("position_manager_control").select("entry_control").eq("id", true).single();
    if (error || !data || data.entry_control == null) return "entry control unavailable";
    const control = effectiveControl(data.entry_control);
    if (signalAt != null && control.resumeAfter != null && signalAt < control.resumeAfter) return "pre-resume fire discarded; waiting for a fresh fire";
    return controlBlock(control);
  } catch { return "entry control unavailable"; }
}
export async function entryControlCommand(text: string): Promise<string | null> {
  const command = parseControlCommand(text);
  if (!command) return /^\/?start\s/i.test(text) ? "Use start HH:MM between 9:30 and 15:30 ET." : null;
  const admin = createAdminClient();
  if (command.action !== "status") {
    const { error } = await admin.rpc("set_entry_control", { p_action: command.action, p_minute: command.minute ?? null });
    if (error) return "Entry control unavailable — cards and autonomous paper fail closed. Setting was NOT confirmed; try again.";
  }
  // A single RPC uses the database's ET day and includes reservations as pacing state.
  const { data, error } = await admin.rpc("entry_control_status", { p_paper_window: ENTRY_POLICY.paperWindowMinutes, p_card_window: ENTRY_POLICY.cardWindowMinutes });
  if (error || !data || !data.control) return "Entry status unavailable — cards and autonomous paper fail closed until settings can be read.";
  try {
    const control = effectiveControl(data.control);
    return `Today ${etClock().day}: start ${minuteText(control.startMinute)} ET · ${control.paused ? "PAUSED" : "not paused"}\nCards sent today: ${data.cardsToday} · paper entries today: ${data.paperToday}\nEquity paper pace: ${data.paperCount}/${ENTRY_POLICY.paperMaxEntries} counted in ${ENTRY_POLICY.paperWindowMinutes} min. Card pace: ${data.cardNextAt ? `next ${new Date(data.cardNextAt).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" })} ET` : "ready"} (non-SPX: 1 per ${ENTRY_POLICY.cardWindowMinutes} min, ${ENTRY_POLICY.cardDailyMax} a day; SPX exempt).\nManual buys and existing taps stay available. Resume sends no queued trades or cards.`;
  } catch { return "Entry status unavailable — invalid control."; }
}
