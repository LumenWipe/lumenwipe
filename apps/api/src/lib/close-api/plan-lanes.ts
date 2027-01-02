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

const PLANS_AT_ONCE = 2;

interface Waiter {
  start: () => void;
  refuse: (error: Error) => void;
}

interface Lane {
  running: number;
  waiter: Waiter | null;
}

/**
 * Runs at most two plans at a time per key, and keeps only the newest request waiting behind them.
 *
 * A page re-plans on every answer the user changes and only keeps the last plan, while each plan
 * prices every asset the account holds against a path provider whose rate limit the whole service
 * shares. Running the requests in between spends that budget on answers nobody reads. Two and not
 * one, because a page also asks for a plan before the press that needs it: when an answer changes,
 * nobody reads that one any more, and it must not hold up the plan somebody waits for.
 */
export class PlanLanes {
  private readonly lanes = new Map<string, Lane>();

  async run<T>(key: string, plan: () => Promise<T>): Promise<T> {
    const lane = this.lanes.get(key) ?? { running: 0, waiter: null };
    if (lane.running < PLANS_AT_ONCE) {
      lane.running++;
      this.lanes.set(key, lane);
    } else {
      await new Promise<void>((start, refuse) => {
        lane.waiter?.refuse(new PlanSupersededError());
        lane.waiter = { start, refuse };
      });
    }
    try {
      return await plan();
    } finally {
      const next = lane.waiter;
      lane.waiter = null;
      // The one that waited takes the place of the one that ended.
      if (next) next.start();
      else if (--lane.running === 0) this.lanes.delete(key);
    }
  }
}

/** Process-wide: the service runs as one instance, so this bounds every caller. */
export const planLanes = new PlanLanes();
