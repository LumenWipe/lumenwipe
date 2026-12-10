import type { Network } from "@/config/networks";
import { journeyOf, type JourneyStateName } from "@/lib/journey/journey-state";
import { useDemolishStore } from "@/store/demolish";
import type { AccountState } from "@/types/account";
import type { SavedDecisions } from "@/types/session";
import { isValidGAddress } from "@/lib/utils/validation";
import { memoField } from "@/lib/plan/memo-field";
import { xlmToStroops } from "@/lib/utils/amounts";
import {
  DECISIONS_VERSION,
  assetFingerprint,
  readDecisions,
  writeDecisions,
  type DecisionSnapshot,
} from "./decision-snapshot";

type State = ReturnType<typeof useDemolishStore.getState>;

/** The store holds no answer yet for this account, as after a reload or a resume. */
export function holdsNoDecisions(state: State, source: string): boolean {
  return (
    (state.sourceAddress === null || state.sourceAddress === source) &&
    Object.keys(state.assetDispositions).length === 0 &&
    Object.keys(state.transferDestinations).length === 0 &&
    Object.keys(state.claimableBalanceSelections).length === 0 &&
    state.destinationAcknowledgedFor === null &&
    state.defiPositionsAcknowledgedFor === null &&
    state.issuerSupplyAcknowledgedFor === null &&
    state.positionsLeftBehind.length === 0
  );
}

function withoutDefaults<T>(
  record: Record<string, T>,
  defaults: Record<string, unknown>
): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([asset]) => !(asset in defaults)));
}

/** The transfer destinations that are account addresses, the same rule the read side applies,
 *  so a half-typed or mistaken field value is never written and never makes the rest unreadable. */
function wellFormed(destinations: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(destinations).filter(([, d]) => isValidGAddress(d)));
}

/** The inputs this tab keeps for `source`. The destination and memo are the last ones the user
 *  typed, which the snapshot already holds once there is one, an emptied field included. Before
 *  the account is read, the asset answers and what they were given for are carried over from the
 *  last snapshot rather than emptied. */
export function snapshotOf(
  network: Network,
  source: string,
  state: State,
  previous: DecisionSnapshot | null
): DecisionSnapshot {
  const account = state.accountState?.address === source ? state.accountState : null;
  // A transfer the default rule set is not the user's answer: it is set again, and checked again,
  // from the destination the page shows, so it is never kept as one.
  const answers = withoutDefaults(state.assetDispositions, state.transferDefaults);
  const destinations = withoutDefaults(state.transferDestinations, state.transferDefaults);
  const seen: Record<string, string> = {};
  if (account) {
    for (const asset of Object.keys(answers)) {
      const fingerprint = assetFingerprint(account, asset);
      if (fingerprint !== null) seen[asset] = fingerprint;
    }
  }
  return {
    v: DECISIONS_VERSION,
    network,
    source,
    destination: previous ? previous.destination : state.destinationAddress,
    memo: previous ? previous.memo : state.memo,
    memoType: previous ? previous.memoType : state.memoType,
    destinationAcknowledgedFor: state.destinationAcknowledgedFor,
    claimableBalanceSelections: state.claimableBalanceSelections,
    assetDispositions: account ? answers : (previous?.assetDispositions ?? {}),
    transferDestinations: wellFormed(
      account ? destinations : (previous?.transferDestinations ?? {})
    ),
    seen: account ? seen : (previous?.seen ?? {}),
  };
}

/** A saved close's answers in the shape a restore reads. No destination and no consent: the
 *  resumed close's destination is already in the store, and its check is asked for again. */
export function snapshotOfSaved(
  network: Network,
  source: string,
  decisions: SavedDecisions
): DecisionSnapshot {
  return {
    v: DECISIONS_VERSION,
    network,
    source,
    destination: null,
    memo: null,
    memoType: null,
    destinationAcknowledgedFor: null,
    ...decisions,
  };
}

/** What a saved close keeps of the store's answers for `source`, read against the account as the
 *  review confirm saw it: the four answer maps and nothing else, never a consent. */
export function savedDecisionsOf(network: Network, source: string, state: State): SavedDecisions {
  const { assetDispositions, transferDestinations, claimableBalanceSelections, seen } = snapshotOf(
    network,
    source,
    state,
    null
  );
  return { assetDispositions, transferDestinations, claimableBalanceSelections, seen };
}

const BEFORE_CONSENT: readonly JourneyStateName[] = ["untouched", "planned", "reviewed", "unknown"];

/** Whether the store's close is still before its review confirm, the only time inputs are kept:
 *  none outlives the consent given on review. */
function keepable(state: State, source: string): boolean {
  return (
    (state.sourceAddress === null || state.sourceAddress === source) &&
    BEFORE_CONSENT.includes(journeyOf(state).state)
  );
}

function previousOf(network: Network, source: string): DecisionSnapshot | null {
  const read = readDecisions(network, source);
  return read.kind === "restored" ? read.snapshot : null;
}

/** Saves the store's inputs for `source` as they are now. */
export function keepDecisions(network: Network, source: string): void {
  const state = useDemolishStore.getState();
  if (!keepable(state, source)) return;
  writeDecisions(snapshotOf(network, source, state, previousOf(network, source)));
}

/** Saves what the destination and memo fields show, which the store learns only on proceeding.
 *  A destination that is not a valid address yet is kept as none, so it never makes the rest
 *  of the snapshot unreadable. */
export function keepDestinationDraft(
  network: Network,
  source: string,
  destination: string,
  memo: string,
  memoType: DecisionSnapshot["memoType"]
): void {
  const state = useDemolishStore.getState();
  if (!keepable(state, source)) return;
  const snapshot = snapshotOf(network, source, state, previousOf(network, source));
  // Only a memo that could be sent is kept: one over the byte limit, of the wrong shape for its
  // type, or holding a key never reaches storage. Whether the type was chosen does not bear on
  // that, and a restored page asks for it again.
  const field = memoField(destination, network, memo, memoType === "id" ? "id" : "text", true);
  const kept = field.error === null ? field.normalized : "";
  writeDecisions({
    ...snapshot,
    destination: isValidGAddress(destination) ? destination : null,
    memo: kept || null,
    memoType: kept ? field.memoType : null,
  });
}

/** Puts back the inputs that do not depend on what the account holds, before it is read. The
 *  destination acknowledgement is restored only for the very address it was given for: the
 *  destination now in the store (a resumed close's) or the restored one. */
export function restoreInputs(snapshot: DecisionSnapshot): void {
  const state = useDemolishStore.getState();
  const { source } = snapshot;
  if (state.destinationAddress === null && snapshot.destination !== null) {
    state.setAddresses(
      source,
      snapshot.destination,
      snapshot.memo ?? undefined,
      snapshot.memoType ?? undefined
    );
  }
  const destination = useDemolishStore.getState().destinationAddress;
  if (destination !== null && snapshot.destinationAcknowledgedFor === destination) {
    state.acknowledgeDestination(destination);
  }
  for (const [balanceId, selection] of Object.entries(snapshot.claimableBalanceSelections)) {
    state.setClaimableBalanceSelection(balanceId, selection);
  }
}

const AMOUNT = /^\d+(?:\.\d{1,7})?$/;

function stroopsOf(amount: string): bigint | null {
  return AMOUNT.test(amount) ? BigInt(xlmToStroops(amount)) : null;
}

/** Whether an asset still looks as it did when it was answered. A holding that only claimable
 *  balances brought, now sitting in a trustline that holds exactly what those balances carried, is
 *  the same holding: the close's claim round moved it there. Any other difference is a change. */
export function sameHolding(seen: string | undefined, now: string): boolean {
  if (seen === now) return true;
  if (!seen?.startsWith("claim:") || !now.startsWith("line:")) return false;
  const line = stroopsOf(now.slice("line:".length));
  if (line === null) return false;
  let claimed = BigInt(0);
  for (const entry of seen.slice("claim:".length).split(",")) {
    const amount = stroopsOf(entry.slice(entry.lastIndexOf("=") + 1));
    if (amount === null) return false;
    claimed += amount;
  }
  return claimed === line;
}

/** Puts back each asset answer the fresh read still shows unchanged, and returns the assets that
 *  changed since they were answered, which are left for the user to answer again. An asset the
 *  account no longer holds is dropped. */
export function restoreAssetDecisions(snapshot: DecisionSnapshot, account: AccountState): string[] {
  const state = useDemolishStore.getState();
  const changed: string[] = [];
  for (const [asset, disposition] of Object.entries(snapshot.assetDispositions)) {
    const now = assetFingerprint(account, asset);
    if (now === null) continue;
    if (!sameHolding(snapshot.seen[asset], now)) {
      changed.push(asset);
      continue;
    }
    state.setAssetDisposition(asset, disposition);
    const destination = snapshot.transferDestinations[asset];
    if (disposition === "transfer" && destination) state.setTransferDestination(asset, destination);
  }
  return changed;
}
