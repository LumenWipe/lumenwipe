import type { PlanBlocker } from "@lumenwipe/types";
import type { IssuanceSummary } from "@/lib/close-api/issuance-preflight";
import { codedMessage, text } from "@/i18n/text";

export const ISSUER_SUPPLY_BLOCKER_CODE = "issuer_supply_not_acknowledged";

export interface IssuanceBlocker extends PlanBlocker {
  code: typeof ISSUER_SUPPLY_BLOCKER_CODE;
}

/**
 * The blocker for a closing account whose own assets are still held. Shared by
 * `buildAccountPlan` and `buildCloseTransactions`, so the plan and the build refuse the same
 * state until the caller has acknowledged it.
 */
export function assessIssuanceBlockers(
  issuance: IssuanceSummary | null,
  acknowledged: boolean
): IssuanceBlocker[] {
  if (!issuance || acknowledged) return [];
  const { assetCount, holderCount } = issuance;
  return [
    codedMessage(
      ISSUER_SUPPLY_BLOCKER_CODE,
      text("blocker.issuerSupply", { assets: assetCount, holders: holderCount })
    ),
  ];
}
