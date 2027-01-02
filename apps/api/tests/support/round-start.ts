import type { AccountState } from "@lumenwipe/types";
import type { Network } from "@/config/networks";
import {
  startMergePreflight,
  type MergePreflightDeps,
  type MergePreflightProblem,
} from "@/lib/close-api/merge-preflight";
import type { RoundStart } from "@/lib/close-api/round-start";

/** The early reads of a round, with nothing against the close. */
export function quietRound(over: Partial<RoundStart> = {}): RoundStart {
  return {
    onEntries: () => undefined,
    mergeProblems: async () => [],
    issuance: async () => null,
    look: async ({ sequence }) => ({
      sequence,
      ledger: 1,
      latest: { sequence: 1, closeTime: "0" },
      askedAt: Date.now(),
    }),
    routes: async () => new Map(),
    ...over,
  };
}

/** The merge preflight of an account that has been read already. */
export function assessMergePreflight(
  state: AccountState,
  destination: string | null,
  network: Network,
  deps?: MergePreflightDeps
): Promise<MergePreflightProblem[]> {
  return startMergePreflight(state.address, destination, network, deps)(state);
}
