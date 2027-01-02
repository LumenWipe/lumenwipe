import type { AccountState, ConversionPath, DecisionAnswer, Trustline } from "@lumenwipe/types";
import { isRequestOver } from "@/common/request-context";
import { rpcProviders, type Network } from "@/config/networks";
import {
  assetDecisionId,
  resolveClaimSelections,
  resolveDispositions,
  tokenContractsFromAnswers,
  tokensLeftBehind,
} from "@/lib/close-api/decisions";
import {
  startIssuanceRead,
  type EarlyIssuance,
  type IssuanceSummary,
} from "@/lib/close-api/issuance-preflight";
import { startMergePreflight, type MergePreflightProblem } from "@/lib/close-api/merge-preflight";
import { confirmLedgerState } from "@/lib/close-api/state-drift";
import type { RoundEntries } from "@/lib/stellar/account-state";
import type { AccountEntries } from "@/lib/stellar/live-ledger";
import {
  fetchConversionPath,
  PATH_FINDING_CONCURRENCY,
  routeOrNull,
} from "@/lib/stellar/path-finding";
import {
  getRpcServer,
  newestLedgerShown,
  readLatestLedger,
  type LatestLedger,
} from "@/lib/stellar/rpc";
import { normalizesSignersFirst } from "@/lib/stellar/tx-builder/signers";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { ahead } from "@/lib/utils/ahead";
import { xlmToStroops } from "@/lib/utils/amounts";
import { mapConcurrent } from "@/lib/utils/concurrency";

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

/** How long the swap routes of a round stand, from when the first was asked for. No amount rests on
 *  their age: the balance each is for is held to the ledger, and the network holds the swap to the
 *  least it may pay. */
export const ROUTES_COUNT_FOR_MS = 5_000;

const stillCounts = (askedAt: number, forMs = ANSWER_COUNTS_FOR_MS): boolean =>
  Date.now() - askedAt < forMs;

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

/** The trustlines with something to dispose of. */
export const holding = (trustlines: Trustline[]): Trustline[] =>
  trustlines.filter((tl) => BigInt(xlmToStroops(tl.balance)) > 0n);

/** By asset, what its whole balance converts through; null where nothing does. */
export type ConversionRoutes = ReadonlyMap<string, ConversionPath | null>;

/** Asks what each of `held` converts through. One that nobody can answer fails all of it. */
export async function conversionRoutes(
  held: Trustline[],
  network: Network
): Promise<ConversionRoutes> {
  return new Map(
    await mapConcurrent(held, PATH_FINDING_CONCURRENCY, async ({ asset, balance }) => {
      if (isRequestOver()) throw new UpstreamError("unavailable", "paths");
      return [asset, routeOrNull(await fetchConversionPath(asset, balance, network))] as const;
    })
  );
}

const movesTokens = (decisions: DecisionAnswer[]): boolean => {
  const left = tokensLeftBehind(decisions);
  return tokenContractsFromAnswers(decisions).some((contract) => !left.has(contract));
};

/** What the next transaction converts, as far as the account and the answers tell so far. Signers,
 *  positions, tokens, pool shares and claims have rounds of their own, and those go before. */
function convertsNext(entries: RoundEntries, decisions: DecisionAnswer[]): Trustline[] {
  const claims = resolveClaimSelections(decisions, entries);
  if (
    normalizesSignersFirst(entries) ||
    entries.defiPositions.positions.length > 0 ||
    movesTokens(decisions) ||
    entries.poolShares.length > 0 ||
    entries.claimableBalances.some(({ id }) => claims[id] !== "forfeit")
  ) {
    return [];
  }
  const held = holding(entries.trustlines);
  const answers = resolveDispositions(
    decisions,
    held.map(({ asset }) => ({ id: assetDecisionId(asset), asset }))
  );
  return held.filter(({ asset }) => answers[asset] === "convert");
}

/** The reads of a round that builds, and that need less than the whole account. */
export interface RoundStart {
  /** Hears of the account as the last of its reads leave. Beside those it looks at its entries on the
   *  ledger, and asks what they convert through. */
  onEntries: (entries: RoundEntries) => void;
  /** What would make the merge fail. */
  mergeProblems: (state: AccountState) => Promise<MergePreflightProblem[]>;
  issuance: (state: AccountState) => Promise<IssuanceSummary | null>;
  look: (state: AccountState) => Promise<LedgerLook>;
  routes: (held: Trustline[]) => Promise<ConversionRoutes>;
}

/**
 * Starts what a round needs besides the account, beside it. Each read is judged where the build gets
 * to it, so one that fails early does not come before what the build refuses first.
 *
 * The look at the ledger leaves with the last reads of the account. Nothing in the account shows what
 * it has issued, so only its age and its ledger say whether that answer still counts, and one that is
 * a second old is asked for again beside those last reads. Where it has to be asked for again after
 * them, the build waits for it, so the look is made again beside it.
 *
 * `decisions` say which balances the round converts. Their routes leave with the look that confirms
 * those balances, and the builder takes each for that balance only.
 */
export function startRound(
  source: string,
  destination: string,
  network: Network,
  decisions: DecisionAnswer[] = []
): RoundStart {
  const askIssuance = (): { at: number; read: EarlyIssuance } => ({
    at: Date.now(),
    read: startIssuanceRead(source, network),
  });
  let issued = askIssuance();
  const issuedSince = ({ snapshotLedger = Infinity }: AccountState): number =>
    stillCounts(issued.at) ? snapshotLedger : Infinity;
  const mergeProblems = startMergePreflight(source, destination, network);
  let early: Promise<LedgerLook> | null = null;
  let quoted: {
    at: number;
    balances: ReadonlyMap<string, string>;
    read: Promise<ConversionRoutes>;
  } | null = null;
  return {
    onEntries: (entries) => {
      if (!stillCounts(issued.at)) issued = askIssuance();
      // The build first reads the accounts it sponsors, from the provider this one came from. The look
      // waits to leave beside that, and the routes until after it, so they cannot use up its limit.
      if (entries.numSponsoring > 0) return;
      early = ahead(lookAtLedger(entries, network));
      const held = convertsNext(entries, decisions);
      quoted = {
        at: Date.now(),
        balances: new Map(held.map(({ asset, balance }) => [asset, balance])),
        read: ahead(conversionRoutes(held, network)),
      };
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
    routes: (held) => {
      const asked = quoted;
      return asked &&
        stillCounts(asked.at, ROUTES_COUNT_FOR_MS) &&
        held.every(({ asset, balance }) => asked.balances.get(asset) === balance)
        ? asked.read
        : conversionRoutes(held, network);
    },
  };
}
