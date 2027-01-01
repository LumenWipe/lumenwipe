import type { Deadline } from "./deadline";
import { currentDeadline, isBuildingNothing, shareWork, type SharedWork } from "./request-context";

/** How far apart the budgets of two requests may end for them to share a read, which ends with the
 *  budget of the one that asked first. */
const BUDGETS_WITHIN_MS = 1_000;

interface Underway {
  work: SharedWork<unknown>;
  deadline: Deadline | undefined;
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
   * still wait for a read that the one that made it has given up on, so only the budget of that whole
   * request may cut it short. Its answer has to be plain data: whoever waits for the read of another
   * request gets a copy.
   */
  async read<T>(
    key: string,
    read: () => Promise<T>,
    wait: (answer: Promise<T>) => Promise<T> = (answer) => answer
  ): Promise<T> {
    if (!isBuildingNothing()) return read();
    const deadline = currentDeadline();
    const other = this.underway.get(key);
    if (other && endTogether(other.deadline, deadline)) {
      return structuredClone(await wait(other.work.join() as Promise<T>));
    }
    const work = shareWork(read);
    const mine: Underway = { work, deadline };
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

function endTogether(a: Deadline | undefined, b: Deadline | undefined): boolean {
  if (!a || !b) return a === b;
  return Math.abs(a.remainingMs() - b.remainingMs()) <= BUDGETS_WITHIN_MS;
}
