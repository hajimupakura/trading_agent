// Bound each await so a timed-out operation cannot resume the next stage later.
export class CardBudget {
  constructor(readonly deadline: number) {}
  left(): number { return Math.max(0, this.deadline - Date.now()); }
  async run<T>(work: () => PromiseLike<T>): Promise<T> {
    const remaining = this.left();
    if (!remaining) throw new Error("Telegram card time budget spent");
    if (remaining === Infinity) return await work();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Telegram card time budget spent")), remaining); }),
      ]);
    } finally { clearTimeout(timer); }
  }
}
