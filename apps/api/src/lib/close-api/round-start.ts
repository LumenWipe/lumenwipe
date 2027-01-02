import type { AccountState } from "@lumenwipe/types";
import { rpcProviders, type Network } from "@/config/networks";
import {
  startIssuanceRead,
  type EarlyIssuance,
  type IssuanceSummary,
} from "@/lib/close-api/issuance-preflight";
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
  askedAt: number;
}

const holdToLedger = (
  entries: AccountEntries,
  network: Network
): ReturnType<typeof confirmLedgerState> =>
  confirmLedgerState(entries, getRpcServer(network), rpcProviders(network).length > 1);

/** Holds the enumerated entries to the ledger, and asks which ledger is the newest. */
export async function lookAtLedger(entries: AccountEntries, network: Network): Promise<LedgerLook> {
  const askedAt = Date.now();
  const [confirmed, latest] = await Promise.all([
    holdToLedger(entries, network),
    readLatestLedger(getRpcServer(network)),
  ]);
  return { ...confirmed, latest, askedAt };
}

/** How long an answer stands for the round that is being read. Most are built before it is over, and a
 *  slower one asks again. */
export const ANSWER_COUNTS_FOR_MS = 1_000;

const stillCounts = (askedAt: number): boolean => Date.now() - askedAt < ANSWER_COUNTS_FOR_MS;

/** Whether a round can go by `look`: it is recent, and the newest thing the request knows, the
 *  account's own lists included. An answer from a later ledger, or from nobody knows which, can hold
 *  what the account did in between: a transaction that used its sequence number, or a call it signed
 *  and somebody else sent, which moves its XLM without one. */
const stands = (
  look: Pick<LedgerLook, "ledger" | "askedAt">,
  { snapshotLedger = Infinity }: AccountEntries,
  network: Network
): boolean =>
  stillCounts(look.askedAt) && look.ledger >= Math.max(newestLedgerShown(network), snapshotLedger);

/**
 * Holds the entries to the ledger once more when `look` no longer stands. For the moment before a
 * merge is built, with nothing left to read: the merge goes through whatever arrived in between, and
 * what is forwarded after it is the balance the round knows.
 */
export async function confirmIfStale(
  entries: AccountEntries,
  look: Pick<LedgerLook, "ledger" | "askedAt">,
  network: Network
): Promise<void> {
  if (stands(look, entries, network)) return;
  await holdToLedger(entries, network);
}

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
 * The look at the ledger leaves with the last reads of the account. Nothing in the account shows what
 * it has issued, so only its age and its ledger say whether that answer still counts, and one that is
 * a second old is asked for again beside those last reads. Where it has to be asked for again after
 * them, the build waits for it, so the look is made again beside it.
 */
export function startRound(source: string, destination: string, network: Network): RoundStart {
  const askIssuance = (): { at: number; read: EarlyIssuance } => ({
    at: Date.now(),
    read: startIssuanceRead(source, network),
  });
  let issued = askIssuance();
  const issuedSince = ({ snapshotLedger = Infinity }: AccountState): number =>
    stillCounts(issued.at) ? snapshotLedger : Infinity;
  const mergeProblems = startMergePreflight(source, destination, network);
  let early: Promise<LedgerLook> | null = null;
  return {
    onEntries: (entries) => {
      if (!stillCounts(issued.at)) issued = askIssuance();
      // Building reads the accounts it sponsors, so its look waits to leave beside that.
      if (entries.numSponsoring > 0) return;
      early = ahead(lookAtLedger(entries, network));
    },
    mergeProblems,
    issuance: (state) => issued.read.answerFor(issuedSince(state), state.snapshotLedger),
    look: async (state) => {
      if (early && (await issued.read.standsFor(issuedSince(state)))) {
        const look = await early;
        if (stands(look, state, network)) return look;
      }
      return lookAtLedger(state, network);
    },
  };
}
