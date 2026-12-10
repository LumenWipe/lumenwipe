import type { PlanResponse } from "@lumenwipe/sdk";
import type { AccountState } from "@/types/account";
import type { AssetDisposition, ClaimableBalanceSelection } from "@/types/plan";
import type { ClassicConversionFloor, TokenConversionFloor } from "@/store/demolish";
import {
  apiStepsToPlannedSteps,
  decisionPointsToClaimableBalances,
  formatStroops,
  planTransactionCountOf,
} from "@/lib/api/plan-adapters";
import { isTokenContract } from "@/lib/api/close-decisions";
import { expectedReceive, type ExpectedReceive } from "@/lib/plan/expected-receive";
import { totalFeeStroops } from "@/lib/plan/review-fees";
import { DEFAULT_APP_LOCALE, type Locale } from "@/lib/i18n/locale";
import { REVIEW } from "@/lib/i18n/messages/app/review";

/** The answers a plan's material content depends on, as the store holds them. */
export interface SignatureAnswers {
  assetDispositions: Readonly<Record<string, AssetDisposition>>;
  tokenConversionFloors: Readonly<Record<string, TokenConversionFloor>>;
  classicConversionFloors: Readonly<Record<string, ClassicConversionFloor>>;
  claimableBalanceSelections: Readonly<Record<string, ClaimableBalanceSelection>>;
}

/**
 * What a reviewed plan says, reduced to the parts a user would sign differently for. Not the plan
 * hash: that covers the account's sequence, not its balance, so an incoming payment leaves it as
 * it was. Display only: never sent to the API and never part of verify().
 */
export interface PlanSignature {
  /** One key per step, in order, of what it does. Fees are compared as a total, against
   *  `feeToleranceStroops`. */
  steps: string[];
  /** Each step's title and description, in order, as the API worded them in `locale`. */
  stepWords: string[];
  /** The language the plan's text was asked for in. Words are compared only between plans asked
   *  for in the same one, so a change of language is never a change of plan. */
  locale: Locale;
  /** The steps' fees in stroops; null when one cannot be read. */
  feeStroops: string | null;
  /** How far the fees may rise, and the least delivered fall, before it is a change: 1% of the
   *  simulated Soroban part, the only part priced per ledger. Never more than 1% of the fees. */
  feeToleranceStroops: string;
  transactionCount: number | null;
  /** Every decision point the plan offered, sorted. */
  decisionIds: string[];
  /** The least the close delivers in stroops: the balance less the steps' fees, plus each chosen
   *  swap's stored floor (what the build is held to, so quote drift is not a change) and the
   *  claimed XLM. Null when a step's fee cannot be read. */
  netStroops: string | null;
  /** Converts with no stored floor: the least they deliver is unknown, so no comparison holds. */
  unflooredConverts: string[];
  /** Which assets and balances the account holds: answers are kept per holding. */
  holdings: string;
  /** How much of each holding there is: what a return to issuer or a transfer moves. */
  amounts: string;
  /** Who may sign for the account and what it sponsors. */
  authority: string;
}

/** A signature whose least delivered amount is known: every fee read, every convert floored. */
export type ComparableSignature = PlanSignature & { netStroops: string; feeStroops: string };

export function isComparable(signature: PlanSignature): signature is ComparableSignature {
  return (
    signature.netStroops !== null &&
    signature.feeStroops !== null &&
    signature.unflooredConverts.length === 0
  );
}

/** In basis points of the simulated fee: a Soroban resource fee moves between ledgers with the
 *  network's write and rent rates, by well under 0.1% on a mainnet exit with a restore. */
const SIMULATED_FEE_DRIFT_BPS = BigInt(100);

function feeTolerance(plan: PlanResponse, fee: string | null): bigint {
  const simulated: unknown = plan.estimate?.feeParts?.sorobanSimulatedStroops;
  if (fee === null || typeof simulated !== "string" || !/^\d+$/.test(simulated)) return BigInt(0);
  const base = BigInt(simulated) < BigInt(fee) ? BigInt(simulated) : BigInt(fee);
  return (base * SIMULATED_FEE_DRIFT_BPS) / BigInt(10_000);
}

export type PlanChange =
  | { kind: "step-count"; before: number; after: number }
  | { kind: "steps" }
  | { kind: "transaction-count"; before: number | null; after: number | null }
  /** `before` is null when the reviewed plan's own fees could not be read. */
  | { kind: "net"; before: string | null; after: string }
  | { kind: "new-decision"; count: number }
  | { kind: "amounts" }
  | { kind: "authority" };

function joined(parts: string[][]): string {
  return parts.map((part) => [...part].sort().join(",")).join("|");
}

function holdingsOf(account: AccountState): string {
  return joined([
    account.trustlines.map((t) => t.asset),
    account.claimableBalances.map((b) => b.id),
    (account.sorobanTokens?.tokens ?? []).map((t) => t.contract),
  ]);
}

function amountsOf(account: AccountState): string {
  return joined([
    account.trustlines.map((t) => `${t.asset}=${t.balance}`),
    account.claimableBalances.map((b) => `${b.id}=${b.amount}`),
    (account.sorobanTokens?.tokens ?? []).map((t) => `${t.contract}=${t.balance}`),
  ]);
}

function authorityOf(account: AccountState): string {
  const { low, med, high } = account.thresholds;
  return joined([
    account.signers.map((s) => `${s.type}:${s.key}=${s.weight}`),
    [`thresholds=${low}/${med}/${high}`],
    [
      `sponsoring=${account.numSponsoring}`,
      `sponsored=${account.numSponsored ?? 0}`,
      `sponsoredBy=${account.sponsoredBy ?? ""}`,
    ],
  ]);
}

/** The swaps' floors the user's convert answers carry, and the converts that carry none. */
function storedFloors(answers: SignatureAnswers): { stroops: bigint; unfloored: string[] } {
  let stroops = BigInt(0);
  const unfloored: string[] = [];
  for (const [asset, disposition] of Object.entries(answers.assetDispositions)) {
    if (disposition !== "convert") continue;
    const floor = isTokenContract(asset)
      ? answers.tokenConversionFloors[asset]
      : answers.classicConversionFloors[asset];
    if (floor === undefined) {
      unfloored.push(asset);
      continue;
    }
    // A null classic floor is an asset only an exit pays in: it adds nothing, as on the hero.
    if (floor.minAmountOut !== null && /^\d+$/.test(floor.minAmountOut)) {
      stroops += BigInt(floor.minAmountOut);
    }
  }
  return { stroops, unfloored: unfloored.sort() };
}

/**
 * The expected receive with its swaps counted at the floors the convert answers carry, which is
 * what the build is held to, instead of at a quote that may have moved since they were chosen.
 * The hero then never shows more than the build guarantees.
 */
export function heldToStoredFloors(
  expected: ExpectedReceive,
  answers: SignatureAnswers
): ExpectedReceive {
  const floors = storedFloors(answers).stroops;
  return {
    ...expected,
    swapStroops: floors.toString(),
    totalStroops: (
      BigInt(expected.balanceStroops) -
      BigInt(expected.feeStroops) +
      floors +
      BigInt(expected.claimStroops) +
      BigInt(expected.exitStroops) +
      BigInt(expected.poolStroops)
    ).toString(),
  };
}

export function signatureOf(
  plan: PlanResponse,
  account: AccountState,
  answers: SignatureAnswers,
  locale: Locale = DEFAULT_APP_LOCALE
): PlanSignature {
  const steps = apiStepsToPlannedSteps(plan);
  const fee = totalFeeStroops(steps);
  // Only its balance, claim and pool lines are read here: the swaps are counted from the stored floors.
  const base = expectedReceive({
    account,
    planFeeStroops: "0",
    relayForwardUncounted: false,
    conversions: [],
    dispositions: answers.assetDispositions,
    claims: decisionPointsToClaimableBalances(plan),
    claimSelections: answers.claimableBalanceSelections,
  });
  const floors = storedFloors(answers);
  return {
    steps: steps.map((s) =>
      [s.type, s.affectedAsset ?? "", s.affectedContract ?? "", s.operationCount].join("|")
    ),
    stepWords: steps.map((s) => JSON.stringify([s.title, s.description])),
    locale,
    feeStroops: fee,
    feeToleranceStroops: feeTolerance(plan, fee).toString(),
    transactionCount: planTransactionCountOf(plan),
    decisionIds: plan.decisionPoints.map((d) => d.id).sort(),
    netStroops:
      fee === null
        ? null
        : (
            BigInt(base.balanceStroops) -
            BigInt(fee) +
            floors.stroops +
            BigInt(base.claimStroops) +
            BigInt(base.poolStroops)
          ).toString(),
    unflooredConverts: floors.unfloored,
    holdings: holdingsOf(account),
    amounts: amountsOf(account),
    authority: authorityOf(account),
  };
}

/** Whether `after` rose past `before` by more than the tolerance; an unreadable `before` has. */
function rosePast(before: string | null, after: string, tolerance: bigint): boolean {
  return before === null || BigInt(after) > BigInt(before) + tolerance;
}

/** What changed between the reviewed plan and a fresh one of the same holdings; empty when
 *  nothing material did. Holdings, floors and fees are checked before: none of them is something
 *  a new consent on /review could settle. Fees and the least delivered are compared one way only,
 *  within the reviewed plan's tolerance: a fee that fell or an amount that rose is no change. */
export function comparePlans(reviewed: PlanSignature, fresh: ComparableSignature): PlanChange[] {
  const changes: PlanChange[] = [];
  const tolerance = BigInt(reviewed.feeToleranceStroops);
  if (reviewed.steps.length !== fresh.steps.length) {
    changes.push({ kind: "step-count", before: reviewed.steps.length, after: fresh.steps.length });
  } else if (
    reviewed.steps.some((key, i) => key !== fresh.steps[i]) ||
    (reviewed.locale === fresh.locale &&
      reviewed.stepWords.some((words, i) => words !== fresh.stepWords[i])) ||
    rosePast(reviewed.feeStroops, fresh.feeStroops, tolerance)
  ) {
    changes.push({ kind: "steps" });
  }
  if (reviewed.transactionCount !== fresh.transactionCount) {
    changes.push({
      kind: "transaction-count",
      before: reviewed.transactionCount,
      after: fresh.transactionCount,
    });
  }
  if (
    reviewed.netStroops === null ||
    BigInt(fresh.netStroops) < BigInt(reviewed.netStroops) - tolerance
  ) {
    changes.push({ kind: "net", before: reviewed.netStroops, after: fresh.netStroops });
  }
  const known = new Set(reviewed.decisionIds);
  const added = fresh.decisionIds.filter((id) => !known.has(id)).length;
  if (added > 0) changes.push({ kind: "new-decision", count: added });
  if (reviewed.amounts !== fresh.amounts) changes.push({ kind: "amounts" });
  if (reviewed.authority !== fresh.authority) changes.push({ kind: "authority" });
  return changes;
}

/** How a change is said to the user. */
export function describeChange(change: PlanChange, locale: Locale): string {
  const T = REVIEW[locale].changes;
  const xlm = (stroops: string): string =>
    T.xlm(stroops.startsWith("-") ? "0" : formatStroops(stroops));
  switch (change.kind) {
    case "step-count":
      return T.stepCount(change.after, change.before);
    case "steps":
      return T.steps;
    case "transaction-count":
      return change.after === null || change.before === null
        ? T.transactionsUnknown
        : T.transactions(change.after, change.before);
    case "net":
      return T.net(xlm(change.after), change.before === null ? T.unestimated : xlm(change.before));
    case "amounts":
      return T.amounts;
    case "authority":
      return T.authority;
    case "new-decision":
      return T.newDecision(change.count);
  }
}

/** "Plan prepared ..." for an age in milliseconds. */
export function preparedAgo(ageMs: number, locale: Locale): string {
  const T = REVIEW[locale].prepared;
  const minutes = Math.floor(Math.max(0, ageMs) / 60_000);
  if (minutes < 1) return T.now;
  if (minutes < 60) return T.minutes(minutes);
  return T.hour;
}
