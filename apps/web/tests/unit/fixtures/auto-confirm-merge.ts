import {
  answerMergeConfirmation,
  pendingMergeConfirmation,
  subscribeMergeConfirmation,
} from "@/lib/execution/merge-confirmation";

/** Answers every merge confirmation yes as soon as it is asked, for tests about what happens around
 *  the signature rather than about the confirmation itself. Returns the way to stop. */
export function autoConfirmMerges(): () => void {
  return subscribeMergeConfirmation(() => {
    if (pendingMergeConfirmation()) answerMergeConfirmation(true);
  });
}
