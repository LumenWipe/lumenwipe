import { english, localized, text } from "@/i18n/text";

/** A plan request that a newer one for the same account replaced before it started. */
export class PlanSupersededError extends Error {
  constructor() {
    const message = text("error.planSuperseded");
    super(english(message));
    localized(this, { message });
    this.name = "PlanSupersededError";
  }
}

interface Waiter {
  start: () => void;
  refuse: (error: Error) => void;
}

/**
 * Runs at most one plan at a time per key, and keeps only the newest request waiting behind it.
 *
 * A page re-plans on every answer the user changes and only keeps the last plan, while each plan
 * prices every asset the account holds against a path provider whose rate limit the whole service
 * shares. Running the requests in between spends that budget on answers nobody reads.
 */
export class PlanLanes {
  private readonly lanes = new Map<string, { waiter: Waiter | null }>();

  async run<T>(key: string, plan: () => Promise<T>): Promise<T> {
    const lane = this.lanes.get(key);
    if (lane) {
      await new Promise<void>((start, refuse) => {
        lane.waiter?.refuse(new PlanSupersededError());
        lane.waiter = { start, refuse };
      });
    } else {
      this.lanes.set(key, { waiter: null });
    }
    try {
      return await plan();
    } finally {
      const current = this.lanes.get(key)!;
      const next = current.waiter;
      current.waiter = null;
      if (next) next.start();
      else this.lanes.delete(key);
    }
  }
}

/** Process-wide: the service runs as one instance, so this bounds every caller. */
export const planLanes = new PlanLanes();
