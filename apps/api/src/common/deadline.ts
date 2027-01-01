import { AsyncResource } from "async_hooks";

export interface Deadline {
  signal: AbortSignal;
  remainingMs(): number;
}

/**
 * Waits for `work` until the deadline is over, and then for what `expired` gives or throws. The work
 * itself goes on: it may be another request's too.
 */
export function untilOver<T>(work: Promise<T>, { signal }: Deadline, expired: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // An abort listener runs outside of the request that waits, and what `expired` logs would not
    // carry its id.
    const expire = AsyncResource.bind((): void => {
      try {
        resolve(expired());
      } catch (error) {
        reject(error);
      }
    });
    // Before the aborted check: a rejection nothing handles would end the process.
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", expire));
    if (signal.aborted) return expire();
    signal.addEventListener("abort", expire, { once: true });
  });
}

export function createDeadline(ms: number, now: () => number = Date.now): Deadline {
  const expiresAt = now() + ms;
  return {
    signal: AbortSignal.timeout(ms),
    remainingMs: () => Math.max(0, expiresAt - now()),
  };
}
