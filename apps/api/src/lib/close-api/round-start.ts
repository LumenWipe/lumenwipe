import type { AccountState } from "@lumenwipe/types";
import { rpcProviders, type Network } from "@/config/networks";
import { startIssuanceRead, type IssuanceSummary } from "@/lib/close-api/issuance-preflight";
import { startMergePreflight, type MergePreflightProblem } from "@/lib/close-api/merge-preflight";
import { confirmLedgerState } from "@/lib/close-api/state-drift";
import type { AccountEntries } from "@/lib/stellar/live-ledger";
import { getRpcServer, readLatestLedger, type LatestLedger } from "@/lib/stellar/rpc";
import { ahead } from "@/lib/utils/ahead";

/** What the ledger says about an account that was read from Horizon. */
export interface LedgerLook {
  /** The sequence number to build on. */
  sequence: string;
  latest: LatestLedger;
}

/** Holds the enumerated entries to the ledger, and asks which ledger is the newest. */
export async function lookAtLedger(entries: AccountEntries, network: Network): Promise<LedgerLook> {
  const server = getRpcServer(network);
  const [sequence, latest] = await Promise.all([
    confirmLedgerState(entries, server, rpcProviders(network).length > 1),
    readLatestLedger(server),
  ]);
  return { sequence, latest };
}

/** About the time in which the next ledger closes. A round that takes longer looks again, so that the
 *  owner is not asked to sign what the account has already outrun. */
export const LOOK_COUNTS_FOR_MS = 5_000;

/** The reads of a round that builds, and that need less than the whole account. */
export interface RoundStart {
  /** Hears of the account's own entries, and looks at them on the ledger while the rest is read. */
  onEntries: (entries: AccountEntries) => void;
  /** What would make the merge fail. */
  mergeProblems: (state: AccountState) => Promise<MergePreflightProblem[]>;
  issuance: (state: AccountState) => Promise<IssuanceSummary | null>;
  look: (state: AccountState) => Promise<LedgerLook>;
}

/**
 * Starts what a round needs besides the account, beside it. Each read is judged where it was judged
 * when they were made in line, so a round is refused for the same reason in the same order.
 *
 * The look at the ledger need not be the last read. A transaction the account sends after it moves the
 * sequence number, and what others change since fails with the transaction that is built.
 */
export function startRound(source: string, destination: string, network: Network): RoundStart {
  const issuance = startIssuanceRead(source, network);
  const mergeProblems = startMergePreflight(source, destination, network);
  let early: { at: number; look: Promise<LedgerLook> } | null = null;
  return {
    onEntries: (entries) => {
      early = { at: Date.now(), look: ahead(lookAtLedger(entries, network)) };
    },
    mergeProblems,
    issuance: ({ snapshotLedger }) => issuance(snapshotLedger),
    look: (state) =>
      early && Date.now() - early.at < LOOK_COUNTS_FOR_MS
        ? early.look
        : lookAtLedger(state, network),
  };
}
