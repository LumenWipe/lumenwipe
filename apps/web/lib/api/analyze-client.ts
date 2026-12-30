import type { PlanResponse } from "@lumenwipe/sdk";
import type { Network } from "@/config/networks";
import type { AccountState } from "@/types/account";
import type { ClaimableBalanceSelection } from "@/types/plan";
import { readApiError, UserFacingError } from "@/lib/utils/user-error";
import { retryOnceWhenBusy, type BusyRetryOptions } from "@/lib/api/busy-retry";
import { appLocaleHeaders } from "@/lib/i18n/app-locale";

/** The claim answers the analysis carries, keyed by claimable-balance id. */
export type ClaimAnswers = Record<string, ClaimableBalanceSelection>;

export interface AnalysisDeps {
  /** Reads the account. Rejects with the error the caller wants the user to see. */
  fetchAccount: () => Promise<AccountState>;
  /** Builds the destination-less plan for a set of claim answers, naming any Soroban token
   *  contracts the plan has to be told about. */
  fetchPlan: (answers: ClaimAnswers, tokens?: readonly string[]) => Promise<PlanResponse>;
  /** Refreshes the served exchange registry. The real loader degrades to its bundled floor
   *  instead of rejecting (lib/exchange-registry). */
  loadRegistry: () => Promise<unknown>;
  /** The claim answers held right now, as the plan should be asked for them. */
  readAnswers: () => ClaimAnswers;
  /** Publishes the account state to the store. */
  applyAccount: (account: AccountState) => void;
}

export interface Analysis {
  account: AccountState;
  plan: PlanResponse;
}

/** The one account read of an analysis. A rejection is shown through `toUserMessage`. With
 *  `busy`, a busy answer is waited out and the read made once more. `ahead` gives the answer to
 *  this same read when it was already asked for, else null. */
export async function readAccount(
  network: Network,
  source: string,
  signal?: AbortSignal,
  busy?: BusyRetryOptions,
  ahead?: () => Promise<Response | null>
): Promise<AccountState> {
  const once = async (): Promise<AccountState> => {
    const ask = (): Promise<Response> =>
      fetch(`/api/${network}/account/${source}`, { signal, headers: appLocaleHeaders() });
    const res = await Promise.resolve(ahead?.())
      .then((answer) => answer ?? ask())
      .catch(() => {
        throw new UserFacingError({ key: "networkConnectFailed" });
      });
    if (!res.ok) throw await readApiError(res);
    return (await res.json()) as AccountState;
  };
  return busy ? retryOnceWhenBusy(once, busy) : once();
}

/**
 * Reads the account and builds its plan, both at once.
 *
 * The plan does not depend on the account response - the API re-reads live state itself - so
 * awaiting one before starting the other cost the user two full server-side account reads back
 * to back, with nothing on screen until both landed.
 *
 * The one thing the old order did buy was sending the plan the claim answers AFTER
 * `applyAccount` had pruned them down to the balances the account still holds. That prune is
 * redundant for this request: the API resolves claim answers against its own live read
 * (`resolveClaimableBalanceSelections`, close.controller.ts) and silently skips every answer
 * whose balance it does not hold - the same set the client prune removes, and no error either
 * way. So the un-pruned answers produce the identical plan, and nothing has to be rebuilt.
 * The store prune still runs; it is what keeps the rest of the close from carrying a dead
 * answer. This function simply no longer has to wait for it.
 */
export async function loadAnalysis(deps: AnalysisDeps): Promise<Analysis> {
  const accountPromise = deps.fetchAccount();
  // A plan rejection must not go unhandled while the account read is still in flight, and must
  // never replace the account's own error: the account is what the page cannot render without.
  const planOutcome = deps.fetchPlan(deps.readAnswers()).then(
    (plan) => ({ ok: true as const, plan }),
    (error: unknown) => ({ ok: false as const, error })
  );
  const registryDone = deps.loadRegistry().catch(() => undefined);

  const account = await accountPromise;
  deps.applyAccount(account);
  // Awaited before handing back, as it was when it sat between the two fetches: verify() reads
  // the registry synchronously at signing time and cannot wait for it then.
  await registryDone;

  const outcome = await planOutcome;
  if (!outcome.ok) throw outcome.error;

  // The two requests run at once, so the first plan was asked for before anyone knew what this
  // account holds - and the close round does not scan for tokens on its own. A token no bundled
  // list knows about (the ones the analysis scans events to find) is therefore missing from that
  // plan, and the page would show a balance with no card to decide on. Ask once more, naming it.
  //
  // Only when something is actually missing: an account whose tokens the plan already covered -
  // anything on a bundled list, or paid out by a detected position - costs nothing extra.
  const tokens = (account.sorobanTokens?.tokens ?? []).map((t) => t.contract);
  const planned = new Set(
    (outcome.plan.decisionPoints ?? [])
      .map((dp) => dp.subject as { kind?: string; contract?: string })
      .filter((s) => s.kind === "soroban_token" && typeof s.contract === "string")
      .map((s) => s.contract as string)
  );
  const missing = tokens.filter((contract) => !planned.has(contract));
  if (missing.length === 0) return { account, plan: outcome.plan };
  return { account, plan: await deps.fetchPlan(deps.readAnswers(), tokens) };
}
