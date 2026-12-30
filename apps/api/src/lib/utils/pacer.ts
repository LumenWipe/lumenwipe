/** What a provider accepts: at most `calls` received in any `windowMs`. */
export interface RateLimit {
  calls: number;
  windowMs: number;
}

interface Waiting {
  places: number;
  enter: () => void;
}

/** Longer than a normal answer takes. By then the far end has counted the call, answered or not. */
const UNANSWERED_MS = 2_000;

/**
 * Lets calls leave without the far end ever receiving more than the limit. A call gives its place
 * back a whole window after its answer, not after it left: the far end counts it somewhere between
 * the two, and opening a connection delays some calls more than others. One that gets no answer
 * keeps its place only a little longer, so a provider that stalls does not stop the calls after it.
 *
 * Callers take turns, each with its own calls in order, so one that asks for hundreds does not hold
 * up one that asks for a few.
 */
export class Pacer {
  /** The calls each caller has waiting. The first caller is the next to go. */
  private readonly lines = new Map<AbortSignal | undefined, Waiting[]>();
  private taken = 0;

  constructor(
    private readonly limit: RateLimit,
    private readonly unansweredMs = UNANSWERED_MS
  ) {}

  /** Whether a call would leave at once. */
  get hasRoom(): boolean {
    return this.lines.size === 0 && this.taken < this.limit.calls;
  }

  /**
   * Runs `send`, which makes `calls` requests, once there is room for all of them. `caller` names
   * whose turn it uses. When it aborted during the wait nothing is sent, and the next in line takes
   * its place at once.
   */
  async run<T>(calls: number, send: () => Promise<T>, caller?: AbortSignal): Promise<T> {
    const places = Math.min(calls, this.limit.calls);
    await new Promise<void>((enter) => {
      const line = this.lines.get(caller);
      if (line) line.push({ places, enter });
      else this.lines.set(caller, [{ places, enter }]);
      this.admit();
    });
    if (caller?.aborted) {
      this.free(places);
      throw caller.reason;
    }
    let held = true;
    const leave = (): void => {
      if (!held) return;
      held = false;
      this.free(places);
    };
    const unanswered = setTimeout(leave, this.unansweredMs + this.limit.windowMs);
    try {
      return await send();
    } finally {
      clearTimeout(unanswered);
      setTimeout(leave, this.limit.windowMs);
    }
  }

  private free(places: number): void {
    this.taken -= places;
    this.admit();
  }

  private admit(): void {
    for (const [caller, line] of this.lines) {
      const next = line[0]!;
      if (this.taken + next.places > this.limit.calls) return;
      line.shift();
      // Out and in again, which puts the caller behind the others.
      this.lines.delete(caller);
      if (line.length > 0) this.lines.set(caller, line);
      this.taken += next.places;
      next.enter();
    }
  }
}
