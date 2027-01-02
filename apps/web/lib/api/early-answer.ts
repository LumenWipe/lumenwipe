import { isBusy } from "@/lib/api/busy-retry";
import { ApiRequestError, isPlanSuperseded } from "@/lib/utils/user-error";

/** An answer that was asked for before the press that needs it, and when it was asked for. */
export interface Early<T> {
  value: T;
  askedAt: number;
}

interface Asked<T> {
  key: string;
  askedAt: number;
  cancel: AbortController;
  answer: Promise<Early<T>>;
  /** Whether it has been answered, or has failed. */
  hasEnded: boolean;
}

/** The service was busy or not reached, or ran a newer plan of this account instead. */
const askingAgainMayMend = (err: unknown): boolean =>
  !(err instanceof ApiRequestError) || isBusy(err) || isPlanSuperseded(err);

/**
 * Keeps the answer to what a press is about to ask for. It is given once, and only for the very
 * request it was asked for, which `key` tells apart, at most `countsForMs` after it was asked for.
 *
 * One request is on its way at a time, also when its answer is of no use any more: the API goes on
 * with what the browser gives up on, and has few places for the plans of one account. So what is
 * asked ahead takes one of them at most, and never the one that the user waits for.
 */
export class EarlyAnswer<T> {
  private readonly countsForMs: number;
  private asked: Asked<T> | null = null;
  private onItsWay = false;
  /** What is asked for once the request on its way has ended. */
  private next: (() => void) | null = null;

  constructor(countsForMs: number) {
    this.countsForMs = countsForMs;
  }

  /** Asks unless this was asked for already and still counts, also when it failed: now, or once the
   *  request on its way has ended if nothing else is wanted by then. */
  ask(key: string, request: (signal: AbortSignal) => Promise<T>): void {
    this.next = null;
    if (this.asked !== null && this.counts(this.asked, key)) return;
    if (this.onItsWay) {
      this.next = () => this.ask(key, request);
      return;
    }
    const cancel = new AbortController();
    const askedAt = Date.now();
    const answer = request(cancel.signal).then((value) => ({ value, askedAt }));
    const asked: Asked<T> = { key, askedAt, cancel, answer, hasEnded: false };
    this.asked = asked;
    this.onItsWay = true;
    const end = (): void => {
      asked.hasEnded = true;
      this.onItsWay = false;
      const { next } = this;
      this.next = null;
      next?.();
    };
    answer.then(end, end);
  }

  /**
   * The answer to `key`, waited for when it is still on its way; null when the caller has to ask.
   * From here on it is the caller's, and `signal` is what cancels it. What came or failed before is
   * not news: an answer is given only if it `stands`, since what it says may have been put right,
   * and a failure never is. One that fails while the caller waits is the caller's own failure,
   * unless asking again may mend it.
   */
  async take(
    key: string,
    signal?: AbortSignal,
    stands: (value: T) => boolean = () => true
  ): Promise<Early<T> | null> {
    this.next = null;
    const asked = this.asked;
    if (asked === null || !this.counts(asked, key)) return null;
    this.asked = null;
    const cancel = (): void => asked.cancel.abort();
    if (signal?.aborted) {
      cancel();
      return null;
    }
    const wasThere = asked.hasEnded;
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const early = await asked.answer;
      return wasThere && !stands(early.value) ? null : early;
    } catch (err) {
      if (wasThere || askingAgainMayMend(err)) return null;
      throw err;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  /** What was asked for until now is not given any more. */
  drop(): void {
    this.asked = null;
    this.next = null;
  }

  /** The page is gone: what it asked for is dropped, and cancelled when it is still on its way. */
  leave(): void {
    this.asked?.cancel.abort();
    this.drop();
  }

  /** A clock set back to before it was asked for says nothing of its age, so it does not count. */
  private counts(asked: Asked<T>, key: string): boolean {
    const age = Date.now() - asked.askedAt;
    return asked.key === key && age >= 0 && age <= this.countsForMs;
  }
}
