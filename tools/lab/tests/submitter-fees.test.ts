import { describe, expect, test } from "bun:test";
import { xdr } from "@stellar/stellar-sdk";
import { feeSplit, resultCode } from "../src/submitter/fees";

const result = (
  feeCharged: bigint,
  outcome: xdr.TransactionResultResult = xdr.TransactionResultResult.txSuccess([])
) => new xdr.TransactionResult({ feeCharged, result: outcome, ext: xdr.TransactionResultExt.v0() });

function metaV4(
  fees: { nonRefundable: bigint; refundable: bigint; rent: bigint } | null
): xdr.TransactionMeta {
  const ext = fees
    ? xdr.SorobanTransactionMetaExt.v1(
        new xdr.SorobanTransactionMetaExtV1({
          ext: xdr.ExtensionPoint.v0(),
          totalNonRefundableResourceFeeCharged: fees.nonRefundable,
          totalRefundableResourceFeeCharged: fees.refundable,
          rentFeeCharged: fees.rent,
        })
      )
    : xdr.SorobanTransactionMetaExt.v0();
  return xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [],
      operations: [],
      txChangesAfter: [],
      sorobanMeta: new xdr.SorobanTransactionMetaV2({ ext, returnValue: null }),
      events: [],
      diagnosticEvents: [],
    })
  );
}

describe("feeSplit", () => {
  test("splits the charged fee into inclusion, resource and rent", () => {
    const split = feeSplit(
      result(10_500n),
      metaV4({ nonRefundable: 6_000n, refundable: 4_000n, rent: 3_000n })
    );
    expect(split).toEqual({ total: 10_500n, inclusion: 500n, resource: 7_000n, rent: 3_000n });
  });

  test("a failed call charges the non-refundable part and inclusion only", () => {
    const outcome = xdr.TransactionResultResult.txFailed([]);
    const split = feeSplit(
      result(6_100n, outcome),
      metaV4({ nonRefundable: 6_000n, refundable: 0n, rent: 0n })
    );
    expect(split).toEqual({ total: 6_100n, inclusion: 100n, resource: 6_000n, rent: 0n });
  });

  test("meta without the fee fields is inclusion only", () => {
    expect(feeSplit(result(100n), metaV4(null))).toEqual({
      total: 100n,
      inclusion: 100n,
      resource: 0n,
      rent: 0n,
    });
    expect(feeSplit(result(200n), xdr.TransactionMeta.operations([]))).toEqual({
      total: 200n,
      inclusion: 200n,
      resource: 0n,
      rent: 0n,
    });
  });
});

describe("resultCode", () => {
  test("names the transaction code, and the operation's when it failed on one", () => {
    expect(resultCode(result(1n))).toBe("txSuccess");
    expect(resultCode(result(1n, xdr.TransactionResultResult.txBadSeq()))).toBe("txBadSeq");
    const trapped = xdr.OperationResult.opInner(
      xdr.OperationResultTr.invokeHostFunction(
        xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped()
      )
    );
    expect(resultCode(result(1n, xdr.TransactionResultResult.txFailed([trapped])))).toBe(
      "txFailed/invokeHostFunctionTrapped"
    );
  });
});
