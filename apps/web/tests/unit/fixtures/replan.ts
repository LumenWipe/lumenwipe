import { REPLAN_DELAY_MS } from "@/lib/plan/replan-delay";

/** A `waitFor` that outlasts the pause the analyze page takes before it asks for a plan. */
export const PAST_REPLAN_DELAY = { timeout: REPLAN_DELAY_MS + 1_000 };
