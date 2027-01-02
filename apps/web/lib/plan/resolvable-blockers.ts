import type { PlanResponse } from "@lumenwipe/sdk";
import type { PlanBlocker } from "@/types/plan";

/**
 * Blocker codes the user can clear from the analyze screen itself.
 *
 * The API reports an unresolved claimable balance as a blocker AND offers the decision that
 * resolves it, which is the designed pattern - the plan stays auditable about what it chose not
 * to do. A client that treats every blocker as "this close cannot proceed" therefore hides the
 * very controls that would unblock it.
 *
 * This lived as a private predicate in PlanView while the analyze page used a bare
 * `blockers.length === 0`, and the two disagreeing is what made a real mainnet account
 * unclosable: 23 claimable-balance blockers emptied the asset list, so its 38 balances never
 * rendered a card, while `conversions.every(...)` on the resulting empty array reported every
 * asset resolved. The user could reach the review and then be refused for decisions the
 * UI had never shown them.
 */
const RESOLVABLE_HERE = new Set(["claimable_balance_forfeited", "claimable_balance_unclaimable"]);

/** Must match the API's `DEFI_POSITIONS_UNAVAILABLE_CODE` (positions-gate.ts). Deliberately not
 *  in RESOLVABLE_HERE: unlike a claimable balance, this blocker's own presence is what decides
 *  whether the acknowledgement checkbox even renders (DefiPositionsAcknowledgement.tsx), so it
 *  cannot be pre-emptively filtered out of `hardBlockersOf`'s unconditional set - the caller
 *  (PlanView) applies a local, acknowledgement-conditional exception instead. The one place this
 *  code's presence must NEVER be waved away unconditionally is `handleProceed`'s post-decision
 *  `proceedError` check right before a transaction ever gets built - that call goes through
 *  `hardBlockersOf` untouched. */
export const DEFI_POSITIONS_UNAVAILABLE_CODE = "defi_positions_unavailable";

/** Must match the API's `issuer_supply_not_acknowledged`. Like the DeFi code above, its presence
 *  decides whether the acknowledgement renders, so PlanView resolves it locally. */
export const ISSUER_SUPPLY_BLOCKER_CODE = "issuer_supply_not_acknowledged";

/** Must match the API's `exit_moves_other_funds`: the exit would let a contract take other funds of the
 *  account, in LumenWipe or anywhere else. */
export const EXIT_MOVES_OTHER_FUNDS_CODE = "exit_moves_other_funds";

/** Must match the API's `route_lookup_unavailable`: the route lookup failed, so assets were not
 *  classified. A hard blocker; clearing it means planning again. */
export const ROUTE_LOOKUP_UNAVAILABLE_CODE = "route_lookup_unavailable";

export function hasRouteLookupBlocker(blockers: Array<Pick<PlanBlocker, "code">>): boolean {
  return blockers.some((b) => b.code === ROUTE_LOOKUP_UNAVAILABLE_CODE);
}

/**
 * Non-blocking but with no dedicated UI of its own, unlike RESOLVABLE_HERE's codes. Mirrors
 * positions-gate.ts's NON_TRAPPING_CODES (apps/api) as plain strings - the web never imports the
 * API's detection modules. Both only fire when a direct on-chain sweep actually completed: one
 * when it found nothing on a zero-trustline account (not "we have no idea," just "not from the
 * primary indexer"), the other when it named a real, fully-recognized position, which the plan
 * exits or holds on by itself - a stronger confirmation than finding nothing, not a weaker one.
 * Either way this must still stay visible in the generic panel (displayBlockersOf), or that
 * signal disappears with nothing else showing it.
 */
const NON_BLOCKING_ELSEWHERE = new Set([
  "defi_positions_unconfirmed_no_trustlines",
  "defi_positions_unconfirmed_but_detected",
  // Only ever produced by the API when the caller sent an explicit, address-scoped
  // acknowledgement (defiPositionsAcknowledgementToDecisions) - the account's own hard blocker
  // (`defi_positions_unavailable`) downgrades to this exact code once that answer is included
  // in the next plan/transactions request, so by the time this code appears here the user has
  // already resolved it. See DefiPositionsAcknowledgement.tsx for where that answer is given.
  "defi_positions_unconfirmed_user_verified",
  // The record of a position the user explicitly chose to leave behind
  // (LeavePositionAcknowledgement); the API emits it only once that answer is sent.
  "defi_position_left_behind",
]);

/** The NON_BLOCKING_ELSEWHERE codes that report a completed on-chain sweep: a finding, shown as
 *  verified rather than as something to check. */
const VERIFIED_ON_CHAIN = new Set([
  "defi_positions_unconfirmed_no_trustlines",
  "defi_positions_unconfirmed_but_detected",
]);

export function isVerifiedOnChain(blocker: Pick<PlanBlocker, "code">): boolean {
  return blocker.code !== undefined && VERIFIED_ON_CHAIN.has(blocker.code);
}

export function isResolvableHere(blocker: Pick<PlanBlocker, "code">): boolean {
  return blocker.code !== undefined && RESOLVABLE_HERE.has(blocker.code);
}

function isNonBlocking(blocker: Pick<PlanBlocker, "code">): boolean {
  return (
    blocker.code !== undefined &&
    (RESOLVABLE_HERE.has(blocker.code) || NON_BLOCKING_ELSEWHERE.has(blocker.code))
  );
}

/** Blockers that genuinely stop the close, as opposed to ones the user can answer on this page
 *  or ones that carry no dedicated decision but shouldn't trap the flow either. */
export function hardBlockersOf<T extends Pick<PlanBlocker, "code">>(blockers: T[]): T[] {
  return blockers.filter((b) => !isNonBlocking(b));
}

const ANSWERED_ON_PLAN_PAGE = new Set([
  DEFI_POSITIONS_UNAVAILABLE_CODE,
  ISSUER_SUPPLY_BLOCKER_CODE,
]);

/** Hard blockers that hold the asset cards back. A confirmation the user gives on the plan page
 *  does not: it still stops the close, but the assets belong on screen beside it. */
export function blockersWithholdingAssets<T extends Pick<PlanBlocker, "code">>(blockers: T[]): T[] {
  return hardBlockersOf(blockers).filter(
    (b) => b.code === undefined || !ANSWERED_ON_PLAN_PAGE.has(b.code)
  );
}

/** Blockers worth rendering in the generic panel: everything except codes with their own
 *  dedicated UI elsewhere (a claimable-balance card already shows its own up-to-date state,
 *  so repeating it here would only confuse). Unlike `hardBlockersOf`, this keeps
 *  non-blocking-but-undedicated codes like the DeFi one above, so they are never silently
 *  dropped just because they no longer stop the flow. */
export function displayBlockersOf<T extends Pick<PlanBlocker, "code">>(blockers: T[]): T[] {
  return blockers.filter((b) => !isResolvableHere(b));
}

/**
 * The error that stops "Review the full plan", or null when nothing genuinely blocks.
 *
 * The proceed gate re-fetches the plan with the user's decisions, and that plan can carry two
 * very different kinds of blocker. A hard one (destination has no trustline, exchange deposit
 * address, sponsorship) must stop the flow with its message. An acknowledged forfeit is the
 * opposite: `claimable_balance_forfeited` exists BECAUSE the user answered - it is the audit
 * trail of a choice, already rendered as a warning beside the card - and treating it as
 * trapping walled off the close the moment anyone gave a balance up. Only the hard ones stop
 * the flow, and only their messages surface as the error.
 */
export function proceedError(blockers: PlanBlocker[]): string | null {
  const hard = hardBlockersOf(blockers);
  return hard.length > 0 ? hard.map((b) => b.message).join(" ") : null;
}

/** Nothing in this plan stops the press that asked for it. */
export function goesOn(plan: Pick<PlanResponse, "status" | "blockers">): boolean {
  return plan.status !== "needs_decisions" && proceedError(plan.blockers) === null;
}
