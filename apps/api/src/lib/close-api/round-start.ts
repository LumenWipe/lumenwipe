import type { AccountState } from "@lumenwipe/types";
import { rpcProviders, type Network } from "@/config/networks";
import { startIssuanceRead, type IssuanceSummary } from "@/lib/close-api/issuance-preflight";
import { startMergePreflight, type MergePreflightProblem } from "@/lib/close-api/merge-preflight";
import { confirmLedgerState } from "@/lib/close-api/state-drift";
import type { AccountEntries } from "@/lib/stellar/live-ledger";
import {
  getRpcServer,
  newestLedgerShown,
  readLatestLedger,
  type LatestLedger,
} from "@/lib/stellar/rpc";
import { ahead } from "@/lib/utils/ahead";

/** What the ledger says about an account that was read from Horizon. */
export interface LedgerLook {
  /** The sequence number to build on. */
  sequence: string;
  /** The ledger the account's entries were held to. */
  ledger: number;
  latest: LatestLedger;
}

/** Holds the enumerated entries to the ledger, and asks which ledger is the newest. */
export async function lookAtLedger(entries: AccountEntries, network: Network): Promise<LedgerLook> {
  const server = getRpcServer(network);
  const [confirmed, latest] = await Promise.all([
    confirmLedgerState(entries, server, rpcProviders(network).length > 1),
    readLatestLedger(server),
  ]);
  return { ...confirmed, latest };
}

/** How long a look stands for the round that is being read. Most are built before it is over, and a
 *  slower one looks again. */
export const LOOK_COUNTS_FOR_MS = 1_000;

/** The reads of a round that builds, and that need less than the whole account. */
export interface RoundStart {
  /** Hears of the account's own entries as the last of its reads leave, and looks at them on the
   *  ledger beside those. */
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
 * The look at the ledger leaves with the last reads of the account, and stands only while it is the
 * newest thing the round knows. An answer from a later ledger can hold what the account did in
 * between: a transaction that used the sequence number, or a call it signed and somebody else sent,
 * which moves its XLM without one. So the round then looks again.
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
    issuance: ({ snapshotLedger }) => issuance(snapshotLedger ?? Infinity),
    look: async (state) => {
      if (early && Date.now() - early.at < LOOK_COUNTS_FOR_MS) {
        const look = await early.look;
        if (look.ledger >= newestLedgerShown(network)) return look;
      }
      return lookAtLedger(state, network);
    },
  };
}
