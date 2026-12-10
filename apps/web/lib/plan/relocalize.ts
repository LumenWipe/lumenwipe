import type { DemolishPhase } from "@/types/plan";

/** The phases of a close that is planned and not yet signing: the only ones a change of language
 *  asks for the plan again in. */
const PLANNED: ReadonlySet<DemolishPhase> = new Set(["IDLE", "ANALYZING", "PREFLIGHT_COMPLETE"]);

/**
 * Whether a change of language asks the API for the plan again, so its text reads in the new
 * language. Only a close still being planned does: once one is signing or has sent anything, a
 * switch changes the app's own text and makes no request.
 */
export function relocalizesOnSwitch(state: { phase: DemolishPhase; signingRun: boolean }): boolean {
  return PLANNED.has(state.phase) && !state.signingRun;
}
