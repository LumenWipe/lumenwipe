import { MAX_MEDIATOR_LEFTOVER_STROOPS } from "@/config/constants";
import { xlmToStroops } from "@/lib/utils/amounts";

/** What the merge (op0) delivers into the mediator: the whole native balance, since the reserves
 *  are freed as the account is deleted, minus the transaction's fee. */
function deliveredStroops(mergedNativeBalanceLumens: string, txFeeStroops: number): bigint {
  return BigInt(xlmToStroops(mergedNativeBalanceLumens)) - BigInt(txFeeStroops);
}

/**
 * True when the mediator forward payment (op1) would send out more than the account
 * merge (op0) delivers into the mediator: the merged account's native balance minus the
 * transaction fee the merge consumes. An `accountMerge` transfers the source's entire XLM
 * balance (reserves are freed as the account is deleted), so the delivered amount is the
 * full native balance, not just the spendable portion. Stroop (BigInt) arithmetic, exact.
 *
 * DEFENSE-IN-DEPTH, NOT A COMPLETE GUARANTEE. The caller of `mediator/sign` passes the
 * balance-bearing transaction, but the bound is checked against a balance read at co-sign
 * time while the merge's actual delivery is decided at submit time, which the caller
 * controls: they can drain the merged account after the co-sign (an operation sourced from
 * that account does not consume the co-signed transaction's sequence number), then submit,
 * so op0 delivers ~0 while op1 forwards the co-signed amount out of the mediator's own
 * balance. An active adversary who controls the merged account can therefore still forward
 * up to the mediator's spendable surplus. The primary protection remains the operational
 * invariant that the shared mediator holds no spendable surplus (funded to its base reserve
 * only) plus balance monitoring; this bound stops the passive cases - a client bug, dust,
 * or a naive over-forward - and raises the bar otherwise.
 */
export function forwardExceedsMergedBalance(
  forwardAmountLumens: string,
  mergedNativeBalanceLumens: string,
  txFeeStroops: number
): boolean {
  return (
    BigInt(xlmToStroops(forwardAmountLumens)) >
    deliveredStroops(mergedNativeBalanceLumens, txFeeStroops)
  );
}

/**
 * True when the merge (op0) would deliver more than the forward payment (op1) sends on, by more
 * than `MAX_MEDIATOR_LEFTOVER_STROOPS`. The forward's amount is fixed when the transaction is
 * built, so XLM that reaches the account while the user signs would stay in the mediator. Like the
 * bound above, it is checked against the balance at co-sign time: what arrives between the co-sign
 * and the ledger is not seen.
 */
export function forwardLeavesBalanceBehind(
  forwardAmountLumens: string,
  mergedNativeBalanceLumens: string,
  txFeeStroops: number
): boolean {
  const left =
    deliveredStroops(mergedNativeBalanceLumens, txFeeStroops) -
    BigInt(xlmToStroops(forwardAmountLumens));
  return left > MAX_MEDIATOR_LEFTOVER_STROOPS;
}
