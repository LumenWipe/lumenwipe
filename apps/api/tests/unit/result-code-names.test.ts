/**
 * The result-code table (i18n/messages/submit.ts) is keyed by the snake_case name the network's
 * result XDR carries. A key spelled differently never matches and the failure falls back to the
 * generic message, so each path payment key is checked against the real enum and the slippage
 * failure is decoded from a real TransactionResult.
 */
import { describe, expect, test } from "bun:test";
import { xdr } from "@stellar/stellar-sdk";
import { RESULT_CODE_TEXT } from "@/i18n/messages/submit";
import { extractResultCode, translateRpcError } from "@/lib/utils/errors";

const PREFIX = "path_payment_strict_send_";

function snake(name: string): string {
  return name.replace(/([A-Z])/g, (c) => `_${c.toLowerCase()}`);
}

function networkNames(): string[] {
  return Object.getOwnPropertyNames(xdr.PathPaymentStrictSendResultCode)
    .filter(
      (name) => name.startsWith("pathPaymentStrictSend") && name !== "pathPaymentStrictSendSuccess"
    )
    .map(snake);
}

function underDestminResult(): string {
  const op = xdr.OperationResult.opInner(
    xdr.OperationResultTr.pathPaymentStrictSend(
      xdr.PathPaymentStrictSendResult.pathPaymentStrictSendUnderDestmin()
    )
  );
  return new xdr.TransactionResult({
    feeCharged: 100n,
    result: xdr.TransactionResultResult.txFailed([op]),
    ext: xdr.TransactionResultExt.v0(),
  }).toXDR("base64");
}

describe("result-code table keys match the network's result codes", () => {
  test("the slippage failure decodes to the network's own code string", () => {
    expect(extractResultCode(underDestminResult())).toBe("path_payment_strict_send_under_destmin");
  });

  test("the slippage failure gets its own message, not the generic fallback", () => {
    expect(translateRpcError("FAILED", underDestminResult())).toBe(
      "Slippage too high - received less XLM than the minimum. Please retry."
    );
  });

  test("every path payment strict send key is a code the network can report", () => {
    const names = new Set(networkNames());
    const keys = Object.keys(RESULT_CODE_TEXT).filter((key) => key.startsWith(PREFIX));
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(names.has(key)).toBe(true);
  });

  test("every path payment strict send failure the network can report has an entry", () => {
    for (const name of networkNames()) expect(Object.hasOwn(RESULT_CODE_TEXT, name)).toBe(true);
  });
});
