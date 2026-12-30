import type { Locale } from "@/lib/i18n/locale";
import { STEP_LABELS, STEP_PLAIN } from "@/lib/i18n/messages/app/steps";
import type { PlannedStep } from "@/types/plan";

/** How a step reads in the app: a plain title and line, or null where the API's own text names
 *  the asset, amount or account the step moves, and is shown as it is. */
export interface PlainStepText {
  title: string;
  line: string;
  /** Its details start open: the API's text says what stays changed if the close stops. */
  detailsOpen: boolean;
}

// The API names a split step's batch in its title, the only place the batch is carried.
const BATCH = /\((?:batch|lote) (\d+)\/(\d+)\)$/;

export function plainStepText(
  step: PlannedStep,
  steps: readonly PlannedStep[],
  viaRelay: boolean,
  locale: Locale
): PlainStepText | null {
  const text = plainText(step, steps, viaRelay, locale);
  if (!text) return null;
  const plain = { ...text, detailsOpen: step.type === "NORMALIZE_SIGNERS" };
  const batch = typeof step.title === "string" ? step.title.match(BATCH) : null;
  return batch
    ? { ...plain, title: `${plain.title} ${STEP_PLAIN[locale].batch(batch[1]!, batch[2]!)}` }
    : plain;
}

function plainText(
  step: PlannedStep,
  steps: readonly PlannedStep[],
  viaRelay: boolean,
  locale: Locale
): Omit<PlainStepText, "detailsOpen"> | null {
  const T = STEP_PLAIN[locale];
  switch (step.type) {
    case "HANDLE_ASSETS":
    case "EXIT_POSITIONS":
    case "WITHDRAW_POOL_SHARES":
      return null;
    case "CLOSE_ACCOUNT":
      // Followed by a merge, it is the cleanup ahead of the exchange forward, not the whole close.
      return steps.some((s) => s.type === "MERGE")
        ? { title: T.cleanupTitle, line: T.cleanupLine }
        : { title: STEP_LABELS[locale].MERGE, line: T.lines.CLOSE_ACCOUNT };
    case "MERGE":
      return {
        title: STEP_LABELS[locale].MERGE,
        line: viaRelay ? T.mergeRelayLine : T.lines.MERGE,
      };
    default:
      return { title: STEP_LABELS[locale][step.type], line: T.lines[step.type] };
  }
}
