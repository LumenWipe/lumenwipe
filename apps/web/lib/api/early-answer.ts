/** An answer that was asked for before the press that needs it, and when it was asked for. */
export interface Early<T> {
  value: T;
  askedAt: number;
}

interface Asked<T> {
  key: string;
  askedAt: number;
  cancel: AbortController;
  /** Null when it failed. */
  answer: Promise<Early<T> | null>;
}

/**
 * Keeps the answer to what a press is about to ask for. It is given once, and only for the very
 * request it was asked for, which `key` tells apart, at most `countsForMs` after it was asked for.
 * One that failed is never given: the press then asks by itself, and shows what that says.
 */
export class EarlyAnswer<T> {
  private readonly countsForMs: number;
  private asked: Asked<T> | null = null;

  constructor(countsForMs: number) {
    this.countsForMs = countsForMs;
  }

  /** Asks now, unless this was asked for already and still counts. */
  ask(key: string, request: (signal: AbortSignal) => Promise<T>): void {
    if (this.asked !== null && this.counts(this.asked, key)) return;
    this.drop();
    const cancel = new AbortController();
    const askedAt = Date.now();
    const answer = request(cancel.signal).then(
      (value) => ({ value, askedAt }),
      () => {
        if (this.asked === asked) this.asked = null;
        return null;
      }
    );
    const asked: Asked<T> = { key, askedAt, cancel, answer };
    this.asked = asked;
  }

  /** The answer to `key`, waited for when it is still on its way; null when the caller has to ask.
   *  From here on it is the caller's, and `signal` is what cancels it. */
  async take(key: string, signal?: AbortSignal): Promise<Early<T> | null> {
    const asked = this.asked;
    this.asked = null;
    if (asked === null) return null;
    const cancel = (): void => asked.cancel.abort();
    if (signal?.aborted || !this.counts(asked, key)) {
      cancel();
      return null;
    }
    signal?.addEventListener("abort", cancel, { once: true });
    const answer = await asked.answer;
    signal?.removeEventListener("abort", cancel);
    return answer;
  }

  /** Forgets what was asked for, and cancels it when it is still on its way. */
  drop(): void {
    this.asked?.cancel.abort();
    this.asked = null;
  }

  /** A clock that was set back says nothing of its age, so it does not count. */
  private counts(asked: Asked<T>, key: string): boolean {
    const age = Date.now() - asked.askedAt;
    return asked.key === key && age >= 0 && age <= this.countsForMs;
  }
}
