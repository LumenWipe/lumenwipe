import { AsyncLocalStorage } from "node:async_hooks";

/** Counted across clocks, so that a read left over from one cannot clear a timer of the next. */
let lastId = 0;

/**
 * Timers, both clocks and `AbortSignal.timeout` on virtual time, which is all that decides how long the
 * API waits and how long it says it waited. A timer fires once all that the one before it set in motion
 * has settled, so the limits of production run in milliseconds.
 */
export function virtualTime(): { elapsed: () => number; restore: () => void } {
  const real = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    now: Date.now,
    sinceStart: performance.now.bind(performance),
    timeout: AbortSignal.timeout,
  };
  const startedAt = Date.now();
  // Whole milliseconds, so that differences come out exact.
  const runningFor = Math.round(performance.now());
  const timers = new Map<number, { at: number; fire: () => void }>();
  let elapsed = 0;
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
    // As a real one does, a timer fires in the request that set it.
    timers.set(++lastId, { at: elapsed + ms, fire: AsyncLocalStorage.bind(fire) });
    pump();
    return lastId;
  };

  globalThis.setTimeout = schedule as unknown as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((id: number) =>
    void timers.delete(id)) as unknown as typeof globalThis.clearTimeout;
  Date.now = () => startedAt + elapsed;
  performance.now = () => runningFor + elapsed;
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
      performance.now = real.sinceStart;
      AbortSignal.timeout = real.timeout;
    },
  };
}
