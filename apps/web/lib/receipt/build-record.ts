import type { Network } from "@/config/networks";
import { DEFAULT_APP_LOCALE } from "@/lib/i18n/locale";
import { receiptAssetSummary, receiptTokenSummary } from "@/lib/api/close-decisions";
import { positionContracts, positionLine } from "@/lib/plan/describe-position";
import { shortAddr } from "@/lib/utils/short-id";
import { buildTxLedger, labelForTx } from "@/lib/utils/txLedger";
import { describeReceiptGroup } from "@/lib/receipt/groups";
import type { useDemolishStore } from "@/store/demolish";
import type { ReceiptGroup, ReceiptGroupKey, ReceiptOutcome, ReceiptRecord } from "@/types/history";
import type { AssetDisposition, PlannedStep } from "@/types/plan";
import { RECORD_VERSION } from "@/types/session";

/** What the receipt is built from: the close the store holds. Never the key, the signer or a
 *  transaction envelope, which the record must not carry. */
export type ReceiptSource = Pick<
  ReturnType<typeof useDemolishStore.getState>,
  | "executionPlan"
  | "sourceAddress"
  | "destinationAddress"
  | "memo"
  | "memoType"
  | "mediatorRequired"
  | "accountState"
  | "assetDispositions"
  | "transferDestinations"
  | "claimableBalanceSelections"
  | "planSignature"
>;

export const CLOSING_STEPS: readonly string[] = ["MERGE", "CLOSE_ACCOUNT"];

export function confirmedStepsOf(plan: readonly PlannedStep[]): PlannedStep[] {
  return plan.filter((s) => s.status === "confirmed" && !!s.txHash);
}

/** Closed only when a merge step confirmed; anything less is incomplete. */
export function outcomeOf(plan: readonly PlannedStep[]): ReceiptOutcome {
  return confirmedStepsOf(plan).some((s) => CLOSING_STEPS.includes(s.type))
    ? "closed"
    : "incomplete";
}

/** The fees of the confirmed transactions, or null when one of them has no fee recorded. */
export function confirmedFeeLumens(plan: readonly PlannedStep[]): string | null {
  const confirmed = confirmedStepsOf(plan);
  if (confirmed.some((s) => s.actualFeeLumens === undefined)) return null;
  return confirmed.reduce((sum, s) => sum + parseFloat(s.actualFeeLumens!), 0).toFixed(7);
}

function assetCode(asset: string): string {
  return asset === "native" ? "XLM" : asset.split(":")[0];
}

/** What each "what was done" group of a close says, as the values it shows. */
export function receiptGroupKeys(
  source: ReceiptSource,
  outcome: ReceiptOutcome
): ReceiptGroupKey[] {
  const confirmedSteps = confirmedStepsOf(source.executionPlan);
  const account = source.accountState;
  const keys: ReceiptGroupKey[] = [];

  if (account) {
    // Only positions a confirmed exit step actually left. A position the user exited by hand in
    // between is skipped by the API as already gone and must not be reported as LumenWipe's doing.
    const exitedContracts = new Set(
      confirmedSteps
        .filter((s) => s.type === "EXIT_POSITIONS")
        .map((s) => s.affectedContract)
        .filter((c): c is string => typeof c === "string")
    );
    const positions = account.defiPositions.positions.filter((p) =>
      exitedContracts.has(p.contractAddress)
    );
    if (positions.length > 0) {
      keys.push({
        type: "EXIT_POSITIONS",
        pools: positionContracts(positions).length,
        positions: positions.map((p) => ({
          line: positionLine(p, account.defiPositions.enrichment),
          contract: p.display?.pool ? null : shortAddr(p.contractAddress),
        })),
      });
    }

    const extraSigners = account.signers.filter((s) => s.key !== account.address);
    if (extraSigners.length > 0) {
      keys.push({
        type: "NORMALIZE_SIGNERS",
        signers: extraSigners.map((s) => ({ key: shortAddr(s.key), weight: s.weight })),
      });
    }

    if (account.dataEntries.length > 0) {
      keys.push({ type: "REMOVE_DATA_ENTRIES", names: account.dataEntries.map((d) => d.key) });
    }

    if (account.openOffers.length > 0) {
      keys.push({
        type: "CANCEL_OFFERS",
        offers: account.openOffers.map((o) => ({
          amount: o.amount,
          selling: assetCode(o.selling),
          buying: assetCode(o.buying),
        })),
      });
    }

    // A balance explicitly forfeited was never claimed: it must not read as claimed.
    const claimedBalances = account.claimableBalances.filter(
      (b) => source.claimableBalanceSelections[b.id] !== "forfeit"
    );
    if (claimedBalances.length > 0) {
      keys.push({
        type: "CLAIM_BALANCES",
        balances: claimedBalances.map((b) => ({ amount: b.amount, code: assetCode(b.asset) })),
      });
    }

    // The list comes from receiptAssetSummary, not from load-time trustlines: an asset the close
    // claimed into existence held nothing when the page was analyzed, and building from that
    // state left it out of the record, including a balance returned to its issuer.
    const { handledAssets, removedTrustlines } = receiptAssetSummary(
      account,
      source.claimableBalanceSelections,
      Object.keys(source.assetDispositions)
    );
    // Soroban tokens sit in the same list: the receipt is the one record of a balance left behind.
    const handledBalances = [...handledAssets, ...receiptTokenSummary(account)];
    const assetSteps = confirmedSteps.filter((s) => s.type === "HANDLE_ASSETS");

    // Prefer the recorded dispositions; fall back to the HANDLE_ASSETS steps' fallbackToIssuer
    // flag when there are none, as for a recovered stepwise run.
    const dispositionFor = (asset: string): AssetDisposition | null => {
      const recorded = source.assetDispositions[asset];
      if (recorded) return recorded;
      const step = assetSteps.find((s) => s.affectedAsset === asset);
      if (step) return step.fallbackToIssuer ? "issuer" : "convert";
      return null;
    };

    if (handledBalances.length > 0) {
      keys.push({
        type: "HANDLE_ASSETS",
        assets: handledBalances.map((b) => {
          const disposition = dispositionFor(b.asset);
          // "transfer" is the one disposition that sent the balance to a third party, the outcome
          // a user is most likely to need to look up later, so its destination is kept.
          const destination = source.transferDestinations[b.asset];
          return {
            code: b.code,
            disposition,
            destination: disposition === "transfer" && destination ? shortAddr(destination) : null,
          };
        }),
      });
    }

    if (removedTrustlines.length > 0) {
      keys.push({ type: "REMOVE_TRUSTLINES", codes: removedTrustlines.map((t) => t.code) });
    }
  }

  if (outcome === "closed") {
    const destination = source.destinationAddress;
    keys.push({
      type: "MERGE",
      destination: destination ? shortAddr(destination) : null,
      relay: source.mediatorRequired,
    });
  }

  return keys;
}

/** The "what was done" groups of a close, as plain data: the English text, and the key that
 *  words it again in the reader's language. */
export function buildReceiptGroups(source: ReceiptSource, outcome: ReceiptOutcome): ReceiptGroup[] {
  return receiptGroupKeys(source, outcome).map((key) => ({
    ...describeReceiptGroup(key, "en"),
    key,
  }));
}

interface ReceiptIdentity {
  id: string;
  network: Network;
  completedAt: string;
}

/**
 * The receipt of the close the store holds, from its confirmed steps. Each field is picked by
 * name, so nothing the store holds beyond them, such as a transaction envelope, is ever stored.
 * Null when the store holds no addresses to build one for.
 */
export function buildReceiptRecord(
  source: ReceiptSource,
  { id, network, completedAt }: ReceiptIdentity
): ReceiptRecord | null {
  if (!source.sourceAddress || !source.destinationAddress) return null;
  const outcome = outcomeOf(source.executionPlan);
  return {
    version: RECORD_VERSION,
    id,
    network,
    sourceAddress: source.sourceAddress,
    destinationAddress: source.destinationAddress,
    mediatorRequired: source.mediatorRequired,
    outcome,
    completedAt,
    memo: { text: source.memo, type: source.memoType },
    transactions: buildTxLedger(confirmedStepsOf(source.executionPlan)).map((tx) => ({
      txHash: tx.txHash,
      label: labelForTx(tx, "en"),
      stepTypes: [...tx.stepTypes],
      stepTitles: [...tx.stepTitles],
    })),
    // The steps came with the installed plan, worded in the language its signature records.
    titlesLocale: source.planSignature?.locale ?? DEFAULT_APP_LOCALE,
    groups: buildReceiptGroups(source, outcome),
    feeLumens: confirmedFeeLumens(source.executionPlan),
    receivedLumens: null,
  };
}
