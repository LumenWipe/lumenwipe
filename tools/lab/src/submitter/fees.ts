import type { xdr } from "@stellar/stellar-sdk";

/** What the ledger charged, in stroops, read from the transaction's result and meta. */
export interface FeeSplit {
  total: bigint;
  inclusion: bigint;
  /** Resource fee other than rent: the non-refundable part, plus events and the return value. */
  resource: bigint;
  rent: bigint;
}

function sorobanFees(meta: xdr.TransactionMeta): xdr.SorobanTransactionMetaExtV1 | null {
  const soroban =
    meta.type === "v4" ? meta.v4.sorobanMeta : meta.type === "v3" ? meta.v3.sorobanMeta : null;
  return soroban?.ext.type === "v1" ? soroban.ext.v1 : null;
}

/**
 * `result.feeCharged` is the resource fee plus the inclusion fee; the resource fee is the
 * non-refundable plus the refundable part, and rent is part of the refundable one
 * (`SorobanTransactionMetaExtV1`). Meta without those fields charged inclusion only.
 */
export function feeSplit(result: xdr.TransactionResult, meta: xdr.TransactionMeta): FeeSplit {
  const total = result.feeCharged;
  const fees = sorobanFees(meta);
  if (!fees) return { total, inclusion: total, resource: 0n, rent: 0n };
  const charged =
    fees.totalNonRefundableResourceFeeCharged + fees.totalRefundableResourceFeeCharged;
  return {
    total,
    inclusion: total - charged,
    resource: charged - fees.rentFeeCharged,
    rent: fees.rentFeeCharged,
  };
}

/** The transaction's result code, and the operation's when the transaction failed on it. */
export function resultCode(result: xdr.TransactionResult): string {
  const outcome = result.result;
  if (outcome.type !== "txFailed") return outcome.type;
  const op = outcome.results[0];
  if (op?.type !== "opInner") return outcome.type;
  const tr = op.tr;
  return tr.type === "invokeHostFunction"
    ? `${outcome.type}/${tr.invokeHostFunctionResult.type}`
    : `${outcome.type}/${tr.type}`;
}
