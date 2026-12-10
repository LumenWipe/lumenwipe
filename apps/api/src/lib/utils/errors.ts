import { xdr } from "@stellar/stellar-sdk";
import { RESULT_CODE_TEXT } from "@/i18n/messages/submit";
import { english, localized, text, Text } from "@/i18n/text";

/**
 * A human-readable line for anything thrown. `String(e)` is not enough: the Soroban RPC client
 * rejects with plain JSON-RPC objects (`{ code, message }`), not `Error`s, so stringifying one
 * yields the literal text "[object Object]" - which used to reach users inside warnings like
 * "could not be checked on the ledger ([object Object])".
 */
export function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  if (e && typeof e === "object") {
    const o = e as Record<string, unknown>;
    const text = [o.message, o.detail, o.title, o.error].find((v) => typeof v === "string") as
      string | undefined;
    if (text)
      return typeof o.code === "number" && !text.includes(String(o.code))
        ? `[${o.code}] ${text}`
        : text;
    try {
      const json = JSON.stringify(e);
      if (json && json !== "{}") return json.length > 200 ? `${json.slice(0, 200)}…` : json;
    } catch {
      // circular or otherwise unserialisable - nothing readable to salvage
    }
    // An object with nothing to say still must not be shown as "[object Object]".
    return "an unspecified error";
  }
  return String(e);
}

// ─── XDR result code extraction ───────────────────────────────────────────────

function camelToSnake(str: string): string {
  return str.replace(/([A-Z])/g, (c) => `_${c.toLowerCase()}`);
}

/**
 * Parses a base64-encoded TransactionResult XDR and returns the first
 * meaningful failure code in snake_case. Returns null if parsing fails or
 * the result is a success.
 *
 * For txFailed (operation-level failures) it navigates into the first failing
 * OperationResult and surfaces the specific operation result code, e.g.
 * "path_payment_strict_send_too_few_offers". For transaction-level rejections
 * (txBadAuth, txTooLate, etc.) it returns that code directly.
 */
function extractFirstFailedOpCode(resultXdrBase64: string): string | null {
  try {
    const txResult = xdr.TransactionResult.fromXdr(resultXdrBase64, "base64");
    const resultBody = txResult.result;
    const txCode: string = resultBody.type;

    if (txCode !== "txFailed") {
      // Transaction-level failure (txBadAuth, txBadSeq, txTooLate, etc.)
      const code = camelToSnake(txCode);
      // Ignore success-ish variants
      return code === "tx_success" || code === "tx_fee_bump_inner_success" ? null : code;
    }

    // Operation-level failures
    if (resultBody.type !== "txFailed") return null;
    for (const opResult of resultBody.results) {
      if (opResult.type !== "opInner") {
        return camelToSnake(opResult.type);
      }

      const tr = opResult.tr as unknown as Record<string, { type?: string } | undefined>;
      const opType: string = opResult.tr.type;

      try {
        const innerResult = tr[`${opType}Result`];
        const resultCode = innerResult?.type;
        if (resultCode && !resultCode.endsWith("Success") && !resultCode.endsWith("success")) {
          return camelToSnake(resultCode);
        }
      } catch {
        // Accessor failed - skip this op result
      }
    }

    return null;
  } catch {
    return null;
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** What a network status or result code means, as a message kept for the response. */
export function rpcErrorText(code: string, raw?: string): Text {
  // For the ERROR/FAILED envelope statuses, decode the TransactionResult XDR
  // FIRST so the specific tx/op code surfaces - "ERROR"/"FAILED" themselves have
  // generic entries in the table that would otherwise short-circuit and hide
  // the real reason (e.g. tx_bad_seq).
  if ((code === "ERROR" || code === "FAILED") && raw) {
    const specificCode = extractFirstFailedOpCode(raw);
    if (specificCode) {
      if (Object.hasOwn(RESULT_CODE_TEXT, specificCode)) {
        return text("submit.resultCode", { code: specificCode });
      }
      return text("submit.resultCodeUnmapped", { code: specificCode });
    }
  }

  if (Object.hasOwn(RESULT_CODE_TEXT, code)) return text("submit.resultCode", { code });

  return text("submit.resultCodeUnknown", { code });
}

export function translateRpcError(code: string, raw?: string): string {
  return english(rpcErrorText(code, raw));
}

/**
 * The snake_case tx/op result code for a submission failure, or null if it can't
 * be decoded. Lets callers react programmatically (e.g. retry on tx_bad_seq)
 * instead of string-matching translated messages.
 */
export function extractResultCode(raw?: string): string | null {
  return raw ? extractFirstFailedOpCode(raw) : null;
}

/**
 * A transaction the network rejected (RPC status ERROR) or that failed after
 * inclusion (status FAILED). `resultCode` carries the decoded tx/op code so
 * callers can branch on it.
 */
export class TxSubmitError extends Error {
  readonly resultCode: string | null;
  constructor(message: string | Text, resultCode: string | null) {
    super(message instanceof Text ? english(message) : message);
    if (message instanceof Text) localized(this, { message });
    this.name = "TxSubmitError";
    this.resultCode = resultCode;
  }
}

export class AccountNotFoundError extends Error {
  constructor(address: string) {
    const message = text("error.accountNotFound", { address });
    super(english(message));
    localized(this, { message });
    this.name = "AccountNotFoundError";
  }
}

/**
 * The configured account-state provider answered, but with a body no plan can be built from.
 *
 * Typed rather than anonymous so the API boundary can tell it apart from an unexpected fault:
 * it is an actionable misconfiguration, and its message already says which fields are missing
 * and why they matter. Collapsed into a generic 500 it reaches the operator as "Failed to
 * fetch account data", which is the outcome the account controller's own comment argues
 * against for the truncation case.
 */
export class UnusableProviderResponseError extends Error {
  constructor(address: string, missing: string[]) {
    const message = text("error.providerUnusable", { address, missing: missing.join(", ") });
    super(english(message));
    localized(this, { message });
    this.name = "UnusableProviderResponseError";
  }
}

/** The submitted envelope is not a decodable transaction for the target network. */
export class InvalidXdrError extends Error {
  constructor() {
    super("The transaction envelope could not be decoded.");
    this.name = "InvalidXdrError";
  }
}

/** The network accepted the transaction and the budget ended with no verdict on it. */
export class TxPendingError extends Error {
  constructor(readonly txHash: string) {
    super("The transaction was submitted and is not confirmed yet.");
    this.name = "TxPendingError";
  }
}

/** The send failed in a way that leaves open whether the transaction reached the network. */
export class TxUnsettledError extends Error {
  constructor(
    readonly txHash: string,
    message: string
  ) {
    super(message);
    this.name = "TxUnsettledError";
  }
}

export class NoConversionPathError extends Error {
  constructor(asset: string) {
    super(
      `No conversion path found for ${asset}. You may need to send the balance back to the issuer.`
    );
    this.name = "NoConversionPathError";
  }
}

export class AssetRouteLostError extends Error {
  constructor(
    public readonly asset: string,
    public readonly assetCode: string
  ) {
    super(
      `The swap route for ${assetCode} is no longer available. Plan again and choose how to handle it.`
    );
    this.name = "AssetRouteLostError";
  }
}

/** The account read and the live ledger disagree, so whatever was planned from the read is stale.
 *  `reason` is for logs; the message is what the user sees. */
export class AccountStateChangedError extends Error {
  constructor(public readonly reason: string) {
    const message = text("error.stateChanged");
    super(english(message));
    localized(this, { message });
    this.name = "AccountStateChangedError";
  }
}
