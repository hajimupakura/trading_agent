import { CardBudget } from "./card-budget";

export async function runTelegramCardsStep(tickStartedAt: number): Promise<void> {
  // Leave the paper entry window its turn even when scans have already run long.
  const budget = new CardBudget(Math.min(Date.now() + 8_000, tickStartedAt + 36_000));
  try {
    const { expireTelegramCards, dispatchTelegramCandidates } = await budget.run(() => import("./propose"));
    await budget.run(() => expireTelegramCards(budget.deadline)).catch(error => console.error("tg expiry failed", error));
    if (!budget.left()) return;
    await budget.run(() => dispatchTelegramCandidates(budget.deadline));
  } catch (error) { console.error("tg cards stopped", error); }
}
