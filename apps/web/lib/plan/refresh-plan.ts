import type { Network } from "@/config/networks";
import { readAccount } from "@/lib/api/analyze-client";
import { waitOutBusy, type BusyRetryOptions, type BusyWaitHooks } from "@/lib/api/busy-retry";
import { fetchClosePlan } from "@/lib/api/close-client";
import { closeDecisions } from "@/lib/api/close-decisions";
import type { Early, EarlyAnswer } from "@/lib/api/early-answer";
import {
  apiStepsToPlannedSteps,
  decisionPointsToClaimableBalances,
  decisionPointsToConversions,
  exitPayoutsOf,
  planFeeStroopsOf,
  planTransactionCountOf,
  planTransactionsOf,
} from "@/lib/api/plan-adapters";
import { expectedReceive } from "@/lib/plan/expected-receive";
import {
  comparePlans,
  heldToStoredFloors,
  isComparable,
  signatureOf,
  type PlanChange,
  type PlanSignature,
} from "@/lib/plan/plan-freshness";
import { goesOn, proceedError } from "@/lib/plan/resolvable-blockers";
import type { Notice } from "@/lib/i18n/notice";
import { appLocale } from "@/lib/i18n/app-locale";
import type { Locale } from "@/lib/i18n/locale";
import {
  PLAN_FEES_UNREADABLE,
  PLAN_FLOOR_MISSING,
  PLAN_HOLDINGS_CHANGED,
  PLAN_NEEDS_ANSWERS,
  PLAN_NOT_COMPARABLE,
  PLAN_REFRESH_UNUSABLE,
  PLAN_REVIEW_LEFT,
  planRefreshFailure,
} from "@/lib/utils/user-error";
import type { ClosePlanRequest, PlanResponse } from "@lumenwipe/sdk";
import type { AccountState } from "@/types/account";
import { routeForPhase } from "@/lib/journey/route-for-phase";
import { useDemolishStore } from "@/store/demolish";

export type RefreshOutcome =
  /** Nothing material changed: the fresh hash, steps and count are installed, the consent holds. */
  | { kind: "unchanged" }
  /** The fresh plan is installed, and the consent must be given again for it. */
  | { kind: "changed"; changes: PlanChange[] }
  /** The plan cannot be consented to here: an answer is missing or no longer fits the account. */
  | { kind: "needs-analyze"; message: Notice }
  /** No usable fresh plan: the reviewed one stays, and nothing moves on. */
  | { kind: "failed"; message: Notice };

const PLAN_HASH = /^[0-9a-f]{64}$/;

/** How long before the confirm the account and the plan it compares may have been asked for. */
export const REVIEW_READ_MAX_AGE_MS = 10_000;

type CloseState = ReturnType<typeof useDemolishStore.getState>;

/** The account and its plan, read at once. */
export interface ReviewRead {
  account: AccountState;
  plan: PlanResponse;
}

/** What a second look at a reviewed plan asks for. */
interface ReviewQuestions {
  network: Network;
  /** The language the fresh plan's text is asked for in. */
  locale: Locale;
  plan: ClosePlanRequest & { destination: string };
  /** Which plan it is a look at: when the one on screen was asked for. */
  reviewed: number | null;
}

/** The answers a plan is requested with, apart from the tokens the account read finds. */
function answersOf(state: CloseState, source: string, destination: string): string {
  return JSON.stringify(closeDecisions(state, source, destination, []));
}

function questionsOf(state: CloseState, network: Network): ReviewQuestions | null {
  const { sourceAddress: source, destinationAddress: destination } = state;
  if (!source || !destination) return null;
  // The plan names the tokens of the account that was reviewed, so both requests run at once. A
  // token set the fresh read disagrees with fails the holdings check of `install` before anything
  // is installed, so a plan asked for with a stale set is never consented to.
  const tokens = (state.accountState?.sorobanTokens?.tokens ?? []).map((t) => t.contract);
  return {
    network,
    locale: appLocale(),
    plan: { source, destination, decisions: closeDecisions(state, source, destination, tokens) },
    reviewed: state.planPreparedAt,
  };
}

/** Without `busy`, a busy answer is a failure at once. With it, each read waits one out on its own;
 *  once either fails, the other's wait and request end with it, since neither is of use alone. */
async function readReview(
  { network, locale, plan: body }: ReviewQuestions,
  signal?: AbortSignal,
  busy?: BusyWaitHooks
): Promise<ReviewRead> {
  const both = new AbortController();
  const leave = (): void => both.abort();
  signal?.addEventListener("abort", leave, { once: true });
  if (signal?.aborted) both.abort();
  const waits = (): BusyRetryOptions | undefined =>
    busy && { signal: both.signal, stop: busy.stop, onWait: busy.reporter?.() };
  try {
    // The account is read again too: its balances, signers and sponsorships can change without
    // the sequence the plan hash covers, and the plan response carries none of them.
    const [account, plan] = await Promise.all([
      readAccount(network, body.source, both.signal, waits()),
      fetchClosePlan(body, network, both.signal, waits(), locale),
    ]);
    return { account, plan };
  } catch (err) {
    both.abort();
    throw err;
  } finally {
    signal?.removeEventListener("abort", leave);
  }
}

/** Asks for what the confirm of the plan on screen will compare, once the user has consented to it. */
export function readReviewAhead(network: Network, early: EarlyAnswer<ReviewRead>): void {
  const asked = questionsOf(useDemolishStore.getState(), network);
  if (asked) early.ask(JSON.stringify(asked), (signal) => readReview(asked, signal));
}

/** What `early` holds for these questions, or both reads made now. What was asked for ahead is the
 *  first try of both: a busy answer to it is the one that is waited out. */
async function readForConfirm(
  asked: ReviewQuestions,
  signal?: AbortSignal,
  busy: BusyWaitHooks = {},
  early?: EarlyAnswer<ReviewRead>
): Promise<Early<ReviewRead>> {
  const readNow = async (waits?: BusyWaitHooks): Promise<Early<ReviewRead>> => ({
    askedAt: Date.now(),
    value: await readReview(asked, signal, waits),
  });
  let ahead: Early<ReviewRead> | null | undefined;
  try {
    ahead = await early?.take(JSON.stringify(asked), signal, ({ plan }) => goesOn(plan));
  } catch (err) {
    await waitOutBusy(err, { signal, stop: busy.stop, onWait: busy.reporter?.() });
    return readNow();
  }
  return ahead ?? readNow(busy);
}

/**
 * Plans the reviewed close again with the same answers, through the one path a plan is made by,
 * and compares it with the plan the user reviewed. Nothing is persisted: only the in-memory plan
 * is replaced, and only when the review it was fetched for is still the one on screen. What
 * `early` holds is used when it is for this review as it is now.
 */
export async function refreshReviewedPlan(
  network: Network,
  signal?: AbortSignal,
  busy?: BusyWaitHooks,
  early?: EarlyAnswer<ReviewRead>
): Promise<RefreshOutcome> {
  const start = useDemolishStore.getState();
  const asked = questionsOf(start, network);
  if (!asked) return { kind: "failed", message: PLAN_REFRESH_UNUSABLE };
  const { planSignature } = start;
  const { source, destination } = asked.plan;
  // What the review was of: the answers it was consented to with, in the close it belongs to.
  const answers = answersOf(start, source, destination);
  const epoch = start.closeEpoch;

  let read: Early<ReviewRead>;
  try {
    read = await readForConfirm(asked, signal, busy, early);
  } catch (err) {
    return { kind: "failed", message: planRefreshFailure(err) };
  }

  const now = useDemolishStore.getState();
  // Another plan was installed, an answer changed, or the review was left, while this one was
  // being fetched: it answers a review that is no longer the one on screen.
  if (
    now.planSignature !== planSignature ||
    now.closeEpoch !== epoch ||
    routeForPhase(now.phase) !== "review" ||
    now.sourceAddress !== source ||
    now.destinationAddress !== destination ||
    answersOf(now, source, destination) !== answers
  ) {
    return { kind: "failed", message: PLAN_REVIEW_LEFT };
  }

  // A response of an unexpected shape is a failed refresh, never a half-installed plan: every
  // read of it happens before anything is installed.
  try {
    return install(now, read, planSignature, asked.locale);
  } catch {
    return { kind: "failed", message: PLAN_REFRESH_UNUSABLE };
  }
}

function install(
  now: CloseState,
  { value: { account, plan }, askedAt }: Early<ReviewRead>,
  planSignature: PlanSignature | null,
  locale: Locale
): RefreshOutcome {
  // Never installed as missing: the build would then be sent without the hash it is held to.
  if (typeof plan.planHash !== "string" || !PLAN_HASH.test(plan.planHash)) {
    return { kind: "failed", message: PLAN_REFRESH_UNUSABLE };
  }
  // The same two gates the analyze page's proceed applies to the plan it fetches.
  const blocked = proceedError(plan.blockers);
  if (blocked !== null) return { kind: "needs-analyze", message: { text: blocked } };
  if (plan.status === "needs_decisions") {
    return { kind: "needs-analyze", message: PLAN_NEEDS_ANSWERS };
  }

  // Each of these holds on every refresh until something changes on /analyze, so none of them is
  // a change to consent to again here: that would ask for the same consent forever.
  const fresh = signatureOf(plan, account, now, locale);
  if (planSignature === null) return { kind: "needs-analyze", message: PLAN_NOT_COMPARABLE };
  // Answers are kept per holding: installing an account that lost or gained one would drop or
  // miss some, and the plan just fetched was built with them.
  if (fresh.holdings !== planSignature.holdings) {
    return { kind: "needs-analyze", message: PLAN_HOLDINGS_CHANGED };
  }
  // The least a swap delivers is the floor its answer carries; without one it is unknown.
  if (fresh.unflooredConverts.length > 0) {
    return { kind: "needs-analyze", message: PLAN_FLOOR_MISSING };
  }
  if (!isComparable(fresh)) return { kind: "failed", message: PLAN_FEES_UNREADABLE };
  const changes = comparePlans(planSignature, fresh);

  const steps = apiStepsToPlannedSteps(plan);
  const count = planTransactionCountOf(plan);
  const fee = planFeeStroopsOf(plan);
  // Counted at the stored floors, as the build is: the fresh quotes may promise more.
  const expected =
    fee === null
      ? null
      : heldToStoredFloors(
          expectedReceive({
            account,
            planFeeStroops: fee,
            relayForwardUncounted: false,
            conversions: decisionPointsToConversions(plan),
            dispositions: now.assetDispositions,
            claims: decisionPointsToClaimableBalances(plan),
            claimSelections: now.claimableBalanceSelections,
            exitPayouts: exitPayoutsOf(plan),
          }),
          now
        );

  // The holdings are the same ones, so installing this account keeps every answer, and the
  // screen describes the account the build will read.
  now.setAccountState(account);
  // The build is checked against the hash of the plan it was answered from: the fresh one.
  // Unchanged, the consented signature stays the baseline: drift within the tolerance on every
  // refresh never adds up to a change no one consented to. Its words become the fresh plan's,
  // in the language they were asked for in, since those are the steps now installed.
  const baseline =
    changes.length === 0
      ? { ...planSignature, stepWords: fresh.stepWords, locale: fresh.locale }
      : fresh;
  now.setPlan(steps, plan.planHash, count, baseline, planTransactionsOf(plan), askedAt);
  if (changes.length === 0) {
    // The figure the user consented to stays as shown.
    return { kind: "unchanged" };
  }
  now.setExpectedReceive(expected);
  return { kind: "changed", changes };
}
