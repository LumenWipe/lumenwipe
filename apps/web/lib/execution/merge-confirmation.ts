import type { MemoLine } from "@/lib/plan/destination-kind";

/** What the person confirms before the transaction that merges the account is signed: the account,
 *  where its balance goes, and the memo, each as the request and verify() hold them. */
export interface MergeConfirmation {
  account: string;
  destination: string;
  memo: MemoLine;
  /** "sign" when this device signs it next; "send" when it goes to the network already signed. */
  action: "sign" | "send";
}

/** The person cancelled the merge confirmation: nothing was signed or sent for that transaction. */
export class MergeConfirmationCancelled extends Error {
  constructor() {
    super("The merge confirmation was cancelled.");
    this.name = "MergeConfirmationCancelled";
  }
}

interface Pending {
  ask: MergeConfirmation;
  answer: (confirmed: boolean) => void;
}

/** The one confirmation a close loop is waiting on, outside React, so the run that asks and the
 *  dialog that answers need not render in step. A new ask cancels one still open. */
let pending: Pending | null = null;
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of listeners) listener();
}

export function askMergeConfirmation(ask: MergeConfirmation): Promise<boolean> {
  pending?.answer(false);
  return new Promise((answer) => {
    pending = { ask, answer };
    changed();
  });
}

export function answerMergeConfirmation(confirmed: boolean): void {
  const open = pending;
  if (!open) return;
  pending = null;
  changed();
  open.answer(confirmed);
}

export function pendingMergeConfirmation(): MergeConfirmation | null {
  return pending?.ask ?? null;
}

export function subscribeMergeConfirmation(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
