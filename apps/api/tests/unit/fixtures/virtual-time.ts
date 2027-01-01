/**
 * Timers, `Date.now` and `AbortSignal.timeout` on virtual time, which is all that decides how long the
 * API waits. A timer fires once all that the one before it set in motion has settled, so the limits of
 * production run in milliseconds. It fires outside of the request that set it.
 */
export function virtualTime(): { elapsed: () => number; restore: () => void } {
  const real = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    now: Date.now,
    timeout: AbortSignal.timeout,
  };
  const startedAt = Date.now();
  const timers = new Map<number, { at: number; fire: () => void }>();
  let elapsed = 0;
  let lastId = 0;
  let isPumping = false;

  const pump = (): void => {
    if (isPumping) return;
    isPumping = true;
    const afterTurns = (turns: number): void => {
      if (turns > 0) return void setImmediate(() => afterTurns(turns - 1));
      isPumping = false;
      const due = [...timers].sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
      if (!due) return;
      const [id, timer] = due;
      timers.delete(id);
      elapsed = Math.max(elapsed, timer.at);
      timer.fire();
      pump();
    };
    afterTurns(8);
  };
  const schedule = (fire: () => void, ms = 0): number => {
    timers.set(++lastId, { at: elapsed + ms, fire });
    pump();
    return lastId;
  };

  globalThis.setTimeout = schedule as unknown as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((id: number) =>
    void timers.delete(id)) as unknown as typeof globalThis.clearTimeout;
  Date.now = () => startedAt + elapsed;
  AbortSignal.timeout = (ms) => {
    const controller = new AbortController();
    schedule(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
    return controller.signal;
  };

  return {
    elapsed: () => elapsed,
    restore: () => {
      globalThis.setTimeout = real.setTimeout;
      globalThis.clearTimeout = real.clearTimeout;
      Date.now = real.now;
      AbortSignal.timeout = real.timeout;
    },
  };
}
