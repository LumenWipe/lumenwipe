import type { Network } from "@/config/networks";
import { getMemoRequirement } from "@/lib/exchange-registry";
import { readDecisions } from "@/lib/session/decision-snapshot";
import { isExpired, listSessions } from "@/lib/session/store";
import { useDemolishStore } from "@/store/demolish";
import type { SessionRecord } from "@/types/session";

/** Whether a saved close can be continued from analysis: still in progress, not expired, and not
 *  waiting on a transaction whose outcome is unknown. That one is settled by its own check, never
 *  by a fresh plan. */
export function isResumable(record: SessionRecord, network: Network): boolean {
  return (
    record.network === network &&
    record.status === "in_progress" &&
    !record.unconfirmed &&
    !isExpired(record)
  );
}

/** The newest saved close that can be continued and whose account `matches`, or null. A failed
 *  read is taken as none: the account is analyzed from the network either way. */
async function newestResumable(
  network: Network,
  matches: (source: string) => boolean
): Promise<SessionRecord | null> {
  try {
    const sessions = await listSessions();
    return (
      sessions
        .filter((s) => matches(s.sourceAddress) && isResumable(s, network))
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())[0] ??
      null
    );
  } catch {
    return null;
  }
}

/** This account's saved close that can be continued, if any. */
export function findResumableFor(network: Network, source: string): Promise<SessionRecord | null> {
  return newestResumable(network, (s) => s === source);
}

/** Another account's saved close that can be continued, to offer while this one is analyzed. */
export function findResumableElsewhere(
  network: Network,
  source: string
): Promise<SessionRecord | null> {
  return newestResumable(network, (s) => s !== source);
}

/** Adopts this account's saved close when the store holds no close of its own yet, as when the
 *  analyze page is opened by its address or reloaded: the next review confirm then updates that
 *  record instead of starting a second one. This tab's own destination and memo, when it kept
 *  any, win over the record's. True when one was adopted. */
export async function adoptSavedClose(network: Network, source: string): Promise<boolean> {
  if (useDemolishStore.getState().sessionId !== null) return false;
  const saved = await findResumableFor(network, source);
  // Read again after the wait: a close the store started meanwhile is never replaced.
  if (!saved || useDemolishStore.getState().sessionId !== null) return false;
  resumeSavedClose(saved, network);
  // A destination this tab was given after that confirm is the latest one: a reload keeps it, and
  // its memo, rather than going back to the record's. Review shows it before anything is signed.
  const tab = readDecisions(network, source);
  if (tab.kind === "restored" && tab.snapshot.destination !== null) {
    useDemolishStore
      .getState()
      .setAddresses(
        source,
        tab.snapshot.destination,
        tab.snapshot.memo ?? undefined,
        tab.snapshot.memoType ?? undefined
      );
  }
  return true;
}

/** Loads a saved close into the store to be continued: its destination, memo and answers, and its
 *  own id, so the next review confirm updates this record rather than starting a second one. No
 *  phase and no plan: the close goes through a fresh analysis and its review again. */
export function resumeSavedClose(record: SessionRecord, network: Network): void {
  // Another account's answers must not meet this close: the store starts empty for it.
  if (![null, record.sourceAddress].includes(useDemolishStore.getState().sourceAddress)) {
    useDemolishStore.getState().reset();
  }
  const store = useDemolishStore.getState();
  // A record from before the memo type was kept: the registry says what the memo is.
  let memoType = record.memoType ?? undefined;
  if (!memoType && record.memo) {
    const req = getMemoRequirement(record.destinationAddress, network);
    if (req.requiresMemo) memoType = req.memoType ?? undefined;
  }
  store.setAddresses(
    record.sourceAddress,
    record.destinationAddress,
    record.memo ?? undefined,
    memoType
  );
  store.setMediatorRequired(record.mediatorRequired);
  store.restoreSession(record.id);
  store.setResumedClose({
    source: record.sourceAddress,
    startedAt: record.createdAt,
    completedSteps: record.completedSteps,
    stepCount: record.stepCount,
    currentStepIndex: record.currentStepIndex,
    ...(record.decisions ? { decisions: record.decisions } : {}),
  });
}
