import type { AccountState } from "@lumenwipe/types";
import { getMediatorPublicKey, type Network } from "@/config/networks";
import { OP_BATCH_LIMIT } from "@/config/constants";
import { lookupExchange } from "@/lib/exchange-registry";
import { readTrustlinesOnly } from "@/lib/stellar/account-state";
import { getFeeAccountKeypair } from "@/lib/stellar/fee-account";
import { requestLedger } from "@/lib/stellar/rpc";
import { ahead } from "@/lib/utils/ahead";
import { codedMessage, english, localized, text } from "@/i18n/text";

export type MergePreflightProblemCode =
  | "destination_is_source"
  | "destination_is_relay"
  | "destination_is_fee_account"
  | "destination_missing"
  | "source_sequence_too_far";

/** The API error code a problem is reported under. */
export function preflightErrorCode(
  problem: MergePreflightProblem
): "source_sequence_too_far" | "merge_destination_unusable" {
  return problem.code === "source_sequence_too_far"
    ? "source_sequence_too_far"
    : "merge_destination_unusable";
}

export interface MergePreflightProblem {
  code: MergePreflightProblemCode;
  message: string;
}

export class DestinationReadError extends Error {
  constructor(address: string) {
    const message = text("error.destinationRead", { address });
    super(english(message));
    localized(this, { message });
    this.name = "DestinationReadError";
  }
}

export class LedgerReadError extends Error {
  constructor() {
    const message = text("error.ledgerRead");
    super(english(message));
    localized(this, { message });
    this.name = "LedgerReadError";
  }
}

export interface MergePreflightDeps {
  /** Resolves false only for a confirmed absence; throws when the read itself fails. */
  accountExists: (address: string, network: Network) => Promise<boolean>;
  latestLedger: (network: Network) => Promise<number>;
  mediator: (network: Network) => string;
  feeAccount: (network: Network) => string | null;
}

export const defaultMergePreflightDeps = (): MergePreflightDeps => ({
  accountExists: async (address, network) => (await readTrustlinesOnly(address, network)) !== null,
  latestLedger: async (network) => (await requestLedger(network)).sequence,
  mediator: getMediatorPublicKey,
  feeAccount: (network) => getFeeAccountKeypair(network)?.publicKey() ?? null,
});

/**
 * An upper bound on the transactions the close still has to submit, the merge included.
 *
 * Every one of them raises the source's sequence number by one before the merge is judged, so
 * the headroom check must reserve this many. It is deliberately a bound, not a replay of the
 * planner: each held thing is counted at its worst case (a trustline may need a conversion and
 * a removal, a claimable balance a trustline and a claim) and each DeFi position or Soroban
 * token is counted as a transaction of its own, which over-reserves by at most a few numbers.
 */
export function remainingTransactionBound(state: AccountState, viaMediator: boolean): number {
  const classicOps =
    state.signers.length +
    state.dataEntries.length +
    state.openOffers.length +
    2 * state.trustlines.length +
    2 * state.claimableBalances.length +
    state.sponsoredEntries.length +
    1;
  const soloRounds =
    state.defiPositions.positions.length + (state.sorobanTokens?.tokens.length ?? 0);
  return Math.ceil(classicOps / OP_BATCH_LIMIT) + soloRounds + (viaMediator ? 1 : 0);
}

/**
 * The lowest merge sequence the network refuses, given the newest closed ledger.
 *
 * stellar-core v30.0.0 `MergeOpFrame::isSeqnumTooFar` (src/transactions/MergeOpFrame.cpp) refuses
 * once the source's sequence reaches `getStartingSequenceNumber(header)`
 * (src/transactions/TransactionUtils.cpp), which is `header.ledgerSeq << 32`. The header is that
 * of the ledger being applied: `LedgerManagerImpl::applyLedger` increments `ledgerSeq` before it
 * applies the transactions, and `TransactionFrame::processSeqNum` has already set the source's
 * sequence to the merge transaction's own. A transaction submitted now applies in the ledger after
 * the newest closed one at the earliest, so that ledger's starting sequence is the bound.
 */
export function sequenceLimit(latestLedger: number): bigint {
  return BigInt(latestLedger + 1) << 32n;
}

function sequenceProblem(
  sequence: string,
  latestLedger: number,
  transactionCount: number
): MergePreflightProblem | null {
  const mergeSequence = BigInt(sequence) + BigInt(transactionCount);
  if (mergeSequence < sequenceLimit(latestLedger)) return null;
  if (mergeSequence < sequenceLimit(latestLedger + 1)) {
    return codedMessage("source_sequence_too_far", text("blocker.sequenceNext"));
  }
  return codedMessage("source_sequence_too_far", text("blocker.sequenceFar"));
}

/**
 * The ledger the sequence headroom is judged against: the lower of the RPC's latest ledger and the
 * account snapshot's, so neither source can loosen the bound. The snapshot's ledger had already
 * closed when the account was read, so with the RPC unreadable it still bounds from below.
 */
async function boundingLedger(
  state: AccountState,
  network: Network,
  deps: MergePreflightDeps
): Promise<number> {
  const { snapshotLedger } = state;
  let latest: number;
  try {
    latest = await deps.latestLedger(network);
  } catch {
    if (snapshotLedger === undefined) throw new LedgerReadError();
    return snapshotLedger;
  }
  return snapshotLedger === undefined ? latest : Math.min(latest, snapshotLedger);
}

/**
 * A registry exchange is never read: it is paid through the mediator, so its own account is not
 * what the merge lands on. A failed read throws rather than reporting "missing", so a
 * provider outage is never taken for an unfunded destination.
 */
async function destinationProblem(
  source: string,
  destination: string | null,
  network: Network,
  deps: MergePreflightDeps
): Promise<MergePreflightProblem | null> {
  if (destination === null) return null;
  if (destination === source) {
    return codedMessage("destination_is_source", text("blocker.destinationIsSource"));
  }
  if (destination === deps.mediator(network)) {
    return codedMessage("destination_is_relay", text("blocker.destinationIsRelay"));
  }
  if (destination === deps.feeAccount(network)) {
    return codedMessage("destination_is_fee_account", text("blocker.destinationIsFeeAccount"));
  }
  if (lookupExchange(destination, network) !== null) return null;
  let exists: boolean;
  try {
    exists = await deps.accountExists(destination, network);
  } catch {
    throw new DestinationReadError(destination);
  }
  return exists
    ? null
    : codedMessage("destination_missing", text("blocker.destinationMissing", { network }));
}

/**
 * What would make the final merge fail, checked before any transaction is built. Without it a
 * multi-round close strips the account and only the last transaction is refused, leaving an
 * emptied account still open.
 *
 * The destination does not depend on what the closing account holds, so its read starts here; the
 * returned function judges it with the account once that has been read too.
 */
export function startMergePreflight(
  source: string,
  destination: string | null,
  network: Network,
  deps: MergePreflightDeps = defaultMergePreflightDeps()
): (state: AccountState) => Promise<MergePreflightProblem[]> {
  const landing = ahead(destinationProblem(source, destination, network, deps));
  const viaMediator =
    destination !== null && lookupExchange(destination, network)?.requiresMediator === true;
  return async (state) => {
    const sequence = sequenceProblem(
      state.sequence,
      await boundingLedger(state, network, deps),
      remainingTransactionBound(state, viaMediator)
    );
    return [sequence, await landing].filter((problem) => problem !== null);
  };
}

export async function assessMergePreflight(
  state: AccountState,
  destination: string | null,
  network: Network,
  deps: MergePreflightDeps = defaultMergePreflightDeps()
): Promise<MergePreflightProblem[]> {
  return startMergePreflight(state.address, destination, network, deps)(state);
}
