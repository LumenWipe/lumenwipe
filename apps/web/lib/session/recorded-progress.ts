import type { SessionRecord } from "@/types/session";
import type { Locale } from "@/lib/i18n/locale";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";

/** How far a saved close got, as this browser recorded it: never the account's own state, which
 *  another tab or device may have moved further. */
export function recordedProgress(
  record: Pick<SessionRecord, "stepCount" | "currentStepIndex" | "completedSteps">,
  locale: Locale
): { confirmed: number; text: string } {
  const T = EXECUTE[locale].recorded;
  if (record.stepCount !== null) {
    const confirmed = record.currentStepIndex;
    return { confirmed, text: T.steps(confirmed, record.stepCount) };
  }
  const confirmed = record.completedSteps.length;
  return { confirmed, text: T.transactions(confirmed) };
}

/** The one-time notice for a close whose execute page lost its plan to a reload. It never says
 *  nothing was sent: the record is written before anything is signed, so it cannot show that. */
export function interruptedCloseNotice(record: SessionRecord, locale: Locale): string {
  const T = EXECUTE[locale].recorded;
  const progress = recordedProgress(record, locale);
  return progress.confirmed > 0 ? T.interrupted(progress.text) : T.interruptedNothing;
}
