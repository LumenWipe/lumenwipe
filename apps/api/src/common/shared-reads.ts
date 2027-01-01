import type { Deadline } from "./deadline";
import { currentDeadline, isBuildingNothing, shareWork, type SharedWork } from "./request-context";

/** How close together two requests have to begin to share a read, which ends with the budget of the
 *  one that asked first, and how long a read may have been under way: one that hangs is no good to a
 *  request that comes to it late. */
const TOGETHER_MS = 1_000;

interface Underway {
  work: SharedWork<unknown>;
  deadline: Deadline | undefined;
  startedAt: number;
}

/**
 * The reads being made right now, by what they ask, so that requests that began together make each of
 * them once: a page asks for the analysis and the plan of an account at the same moment. Nothing is
 * kept once an answer is in, and a failure is the answer of everyone who waited for it.
 *
 * Only what builds nothing takes part. An answer on its way when a round asks may say what was there
 * before.
 */
export class SharedReads {
  private readonly underway = new Map<string, Underway>();

  /**
   * Runs `read`, or waits for the one that asks the same, in the way `wait` says. Another request may
   * still wait for a read that the one that made it has given up on, so what cuts it short is either
   * part of `key` or the budget of that whole request. Its answer has to be plain data: whoever waits
   * for the read of another request gets a copy.
   */
  async read<T>(
    key: string,
    read: () => Promise<T>,
    wait: (answer: Promise<T>) => Promise<T> = (answer) => answer
  ): Promise<T> {
    if (!isBuildingNothing()) return read();
    const deadline = currentDeadline();
    const other = this.underway.get(key);
    if (other && beganTogether(other, deadline)) {
      // Copied before the request that made the read goes on with it.
      return wait(other.work.join().then((answer) => structuredClone(answer as T)));
    }
    const work = shareWork(read);
    const mine: Underway = { work, deadline, startedAt: Date.now() };
    this.underway.set(key, mine);
    try {
      return await work.join();
    } finally {
      if (this.underway.get(key) === mine) this.underway.delete(key);
    }
  }

  /** Test-only: a read that one test left waiting must not answer another test. */
  clear(): void {
    this.underway.clear();
  }
}

function beganTogether({ deadline, startedAt }: Underway, mine: Deadline | undefined): boolean {
  if (Date.now() - startedAt > TOGETHER_MS) return false;
  if (!deadline || !mine) return deadline === mine;
  return Math.abs(deadline.remainingMs() - mine.remainingMs()) <= TOGETHER_MS;
}
