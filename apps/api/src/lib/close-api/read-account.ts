import type { Network } from "@/config/networks";
import type { AccountState, SorobanTokensResult } from "@lumenwipe/types";
import { getAccountState, type AccountReadOptions } from "@/lib/stellar/account-state";
import { defaultSorobanTokensDeps, discoverSorobanTokens } from "@/lib/stellar/soroban-tokens";

// Reads account state for the close API from the single Horizon-compatible provider.
//
// This used to be a two-step dance: an indexer-backed read first, then a re-read through a
// zero-lag path whenever the first one came up short. That existed because the indexer lagged
// for freshly created accounts and never returned manage-data entries at all. With one
// zero-lag provider there is nothing to re-check against, so a sub-entry mismatch is now the
// answer rather than a prompt to look again - and it reaches the plan builder as a blocker.
//
// Soroban token discovery runs in its quick form here, same as the initial /analyze call
// (account.controller.ts): the bundled lists, detected positions' payout tokens, and any
// contract the caller named by hand, never the slow recent-events scan. A
// close re-reads state on every round, so the rounds only need to re-confirm balances within a
// budget that keeps a multi-round close moving. StellarIndex is left out too: every token the
// user decided about is named by hand, and its outage would read as a short read and block the
// round.
export const CLOSE_ROUND_TOKENS_BUDGET_MS = 8_000;

/** `buildsNothing` is for a plan. A round that builds leaves it out, so what gets signed rests on the
 *  account, its positions and its token balances read in that order. */
export async function readAccountState(
  address: string,
  network: Network,
  manualTokenCandidates: string[] = [],
  { buildsNothing = false, onEntries }: Pick<AccountReadOptions, "buildsNothing" | "onEntries"> = {}
): Promise<AccountState> {
  return getAccountState(address, network, {
    manualTokenCandidates,
    sorobanTokensBudgetMs: CLOSE_ROUND_TOKENS_BUDGET_MS,
    scanTokenEvents: false,
    useTokenIndexer: false,
    buildsNothing,
    onEntries,
  });
}

/** The token balances of an account a round has read, read again the way it read them, without those
 *  the close leaves behind. One that nobody answers for is `unreadable`, whoever named it. */
export function readTokensAgain(
  { address, network, defiPositions }: AccountState,
  manualTokenCandidates: string[],
  stays: ReadonlySet<string>
): Promise<SorobanTokensResult> {
  const matters = (contract: string): boolean => !stays.has(contract);
  const deps = defaultSorobanTokensDeps(
    network,
    defiPositions.positions,
    manualTokenCandidates.filter(matters),
    { budgetMs: CLOSE_ROUND_TOKENS_BUDGET_MS, useIndexer: false }
  );
  const listCandidates = deps.listCandidates.filter(matters);
  return discoverSorobanTokens(address, network, { ...deps, listCandidates });
}
