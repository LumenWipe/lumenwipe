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

const holdToLedger = (
  entries: AccountEntries,
  network: Network
): ReturnType<typeof confirmLedgerState> =>
  confirmLedgerState(entries, getRpcServer(network), rpcProviders(network).length > 1);

/** Holds the enumerated entries to the ledger, and asks which ledger is the newest. */
export async function lookAtLedger(entries: AccountEntries, network: Network): Promise<LedgerLook> {
  const [confirmed, latest] = await Promise.all([
    holdToLedger(entries, network),
    readLatestLedger(getRpcServer(network)),
  ]);
  return { ...confirmed, latest };
}

/** Whether `look` is the newest thing the request knows, the account's own lists included. An answer
 *  from a later ledger, or from nobody knows which, can hold what the account did in between: a
 *  transaction that used its sequence number, or a call it signed and somebody else sent, which moves
 *  its XLM without one. */
const isNewest = (
  look: Pick<LedgerLook, "ledger">,
  { snapshotLedger = Infinity }: AccountEntries,
  network: Network
): boolean => look.ledger >= Math.max(newestLedgerShown(network), snapshotLedger);

/**
 * Holds the entries to the ledger once more when something read since `look` came from a later one.
 * For the moment before a merge is built, with nothing left to read: the merge goes through whatever
 * arrived in between, and what is forwarded after it is the balance the round knows.
 */
export async function confirmIfLater(
  entries: AccountEntries,
  look: Pick<LedgerLook, "ledger">,
  network: Network
): Promise<void> {
  if (!isNewest(look, entries, network)) await holdToLedger(entries, network);
}

/** How long an answer asked for early stands for the round that is being read. Most are built before
 *  it is over, and a slower one asks again. */
export const EARLY_ANSWER_COUNTS_FOR_MS = 1_000;

const stillCounts = (askedAt: number): boolean => Date.now() - askedAt < EARLY_ANSWER_COUNTS_FOR_MS;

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
 * newest thing the round knows. After that the round looks again. Nothing in the account shows what
 * it has issued, so only its age says whether that answer still counts, and one that no longer does
 * is asked for again beside those last reads.
 */
export function startRound(source: string, destination: string, network: Network): RoundStart {
  const askIssuance = (): { at: number; since: ReturnType<typeof startIssuanceRead> } => ({
    at: Date.now(),
    since: startIssuanceRead(source, network),
  });
  let issued = askIssuance();
  const mergeProblems = startMergePreflight(source, destination, network);
  let early: { at: number; look: Promise<LedgerLook> } | null = null;
  return {
    onEntries: (entries) => {
      if (!stillCounts(issued.at)) issued = askIssuance();
      // Building reads the accounts it sponsors, so its look waits to leave beside that.
      if (entries.numSponsoring > 0) return;
      early = { at: Date.now(), look: ahead(lookAtLedger(entries, network)) };
    },
    mergeProblems,
    issuance: ({ snapshotLedger = Infinity }) =>
      issued.since(stillCounts(issued.at) ? snapshotLedger : Infinity),
    look: async (state) => {
      if (early && stillCounts(early.at)) {
        const look = await early.look;
        if (isNewest(look, state, network)) return look;
      }
      return lookAtLedger(state, network);
    },
  };
}
