import {
  Address,
  FeeBumpTransaction,
  TransactionBuilder,
  scValToNative,
  type Transaction,
  type xdr,
} from "@stellar/stellar-sdk";
import type { IntentOperation } from "@/types/close-api";
import { intentFromXdr } from "@/lib/stellar/intent/serialize";
import { toHex } from "@/lib/stellar/hex";
import { memoLine, type MemoLine } from "@/lib/plan/destination-kind";
import type { Locale } from "@/lib/i18n/locale";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";

/** One operation as the SDK decodes it from the envelope. */
type RawOperation = Transaction["operations"][number];

/** One operation of a transaction, as decoded and as the SDK read it, with the account it acts
 *  as. `operationLabel` words it. */
export interface OperationLine {
  op: IntentOperation;
  raw: RawOperation | undefined;
  source: string;
}

/** When a transaction can land, in seconds since the epoch: null for an open end. */
export interface Validity {
  min: string | null;
  max: string | null;
}

/** What a transaction does, read from its own envelope for a person to review. */
export interface TransactionSummary {
  source: string;
  operations: OperationLine[];
  /** Where an account merge in it sends the balance, or null without one. */
  mergeDestination: string | null;
  /** The memo with its type, as the review screen shows one. */
  memo: MemoLine;
  /** The fee the transaction offers, in XLM. */
  feeXlm: string;
  sequence: string;
  /** When it can land. `validityText` words it. */
  validity: Validity;
}

const STROOPS_PER_XLM = BigInt(10_000_000);

function xlm(stroops: string): string {
  const value = BigInt(stroops);
  const whole = value / STROOPS_PER_XLM;
  const fraction = (value % STROOPS_PER_XLM).toString().padStart(7, "0");
  return `${whole}.${fraction}`;
}

function utc(seconds: string): string {
  return new Date(Number(seconds) * 1000).toISOString().replace(".000Z", " UTC").replace("T", " ");
}

function validityOf(timeBounds: { minTime: string; maxTime: string } | undefined): Validity {
  return {
    min: timeBounds && timeBounds.minTime !== "0" ? timeBounds.minTime : null,
    max: timeBounds && timeBounds.maxTime !== "0" ? timeBounds.maxTime : null,
  };
}

/** When a transaction can land: "no time limit", or its window in UTC. */
export function validityText({ min, max }: Validity, locale: Locale): string {
  const T = EXECUTE[locale].operations;
  if (!min && !max) return T.noTimeLimit;
  if (min && max) return T.window(utc(min), utc(max));
  return min ? T.from(utc(min)) : T.until(utc(max!));
}

/** A raw amount in the token's smallest unit, grouped by thousands. */
function groupDigits(value: string): string {
  const negative = value.startsWith("-");
  const digits = negative ? value.slice(1) : value;
  return `${negative ? "-" : ""}${digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

/** A contract call's argument with its type, never hidden. */
function argumentOf(value: xdr.ScVal): string {
  const type = value.type.replace(/^scv/, "").toLowerCase();
  try {
    if (value.type === "scvAddress") {
      return `address ${Address.fromScAddress(value.address).toString()}`;
    }
    const native: unknown = scValToNative(value);
    const shown =
      typeof native === "bigint" || typeof native === "number" || typeof native === "string"
        ? native.toString()
        : JSON.stringify(native, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
    return `${type} ${shown}`;
  } catch {
    return `${type} ${value.toXdr("base64")}`;
  }
}

/** A token `transfer(from, to, amount)` or `approve(from, spender, amount, expiration)`, read in
 *  words; null for any other shape. */
function tokenCall(fn: string, args: xdr.ScVal[], locale: Locale): string | null {
  const T = EXECUTE[locale].operations;
  const isAddress = (v: xdr.ScVal | undefined) => v?.type === "scvAddress";
  const isI128 = (v: xdr.ScVal | undefined) => v?.type === "scvI128";
  const address = (v: xdr.ScVal) =>
    v.type === "scvAddress" ? Address.fromScAddress(v.address).toString() : "";
  const amount = (v: xdr.ScVal) => groupDigits(String(scValToNative(v)));
  if (
    fn === "transfer" &&
    args.length === 3 &&
    isAddress(args[0]) &&
    isAddress(args[1]) &&
    isI128(args[2])
  ) {
    return T.transfer(address(args[0]!), address(args[1]!), amount(args[2]!));
  }
  if (
    fn === "approve" &&
    args.length === 4 &&
    isAddress(args[0]) &&
    isAddress(args[1]) &&
    isI128(args[2]) &&
    args[3]?.type === "scvU32"
  ) {
    return T.approve(
      address(args[0]!),
      address(args[1]!),
      amount(args[2]!),
      String(scValToNative(args[3]!))
    );
  }
  return null;
}

function describeCall(
  fn: string,
  contract: string,
  raw: RawOperation | undefined,
  locale: Locale
): string {
  const T = EXECUTE[locale].operations;
  const args =
    raw?.type === "invokeHostFunction" && raw.func.type === "hostFunctionTypeInvokeContract"
      ? raw.func.invokeContract.args
      : [];
  const head = T.call(fn, contract);
  if (args.length === 0) return T.noArguments(head);
  return `${head}: ${tokenCall(fn, args, locale) ?? T.arguments(args.map(argumentOf).join("; "))}`;
}

function assetName(asset: string): string {
  return asset === "native" ? "XLM" : asset;
}

/** One operation in words. Every type the close vocabulary knows is described; anything else is
 *  named by its raw type, never dropped. */
export function describeOperation(
  op: IntentOperation,
  raw: RawOperation | undefined,
  locale: Locale
): string {
  const T = EXECUTE[locale].operations;
  const rawType = raw?.type ?? "";
  switch (op.type) {
    case "path_payment_strict_send":
      return T.convert(
        op.sendAmount,
        assetName(op.sendAsset),
        op.destMin,
        assetName(op.destAsset),
        op.destination
      );
    case "payment":
      return T.pay(op.amount, assetName(op.asset), op.destination);
    case "change_trust": {
      const line = op.pool
        ? T.poolShare(assetName(op.pool.assetA), assetName(op.pool.assetB))
        : op.asset;
      return Number(op.limit) === 0 ? T.removeTrustline(line) : T.trustlineLimit(line, op.limit);
    }
    case "liquidity_pool_withdraw":
      return T.withdraw(op.amount, op.poolId, op.minAmountA, op.minAmountB);
    case "account_merge":
      return T.merge(op.source, op.destination);
    case "manage_sell_offer":
      return Number(op.amount) === 0
        ? T.cancelOffer(op.offerId)
        : T.changeOffer(op.offerId, op.amount);
    case "manage_data":
      return op.value === null ? T.deleteData(op.name) : T.setData(op.name);
    case "set_options":
      return describeSetOptions(op, locale);
    case "claim_claimable_balance":
      return T.claim(op.balanceId);
    case "revoke_sponsorship":
      return op.poolId === undefined
        ? T.revokeSponsorship(T.sponsored[op.entryKind], op.owner)
        : T.revokePoolSponsorship(op.poolId, op.owner);
    case "invoke_host_function":
      return describeCall(op.function, op.contract, raw, locale);
    default: {
      // "unknown", and any type added to the vocabulary before it is described here: named by
      // its raw type, so the list still shows every operation.
      op.type satisfies "unknown";
      return T.unrecognized(rawType);
    }
  }
}

/** An operation of a summary in words. */
export function operationLabel(line: OperationLine, locale: Locale): string {
  return describeOperation(line.op, line.raw, locale);
}

function describeSetOptions(
  op: Extract<IntentOperation, { type: "set_options" }>,
  locale: Locale
): string {
  const T = EXECUTE[locale].operations;
  const parts: string[] = [];
  if (op.signer) {
    parts.push(
      op.signer.weight === 0
        ? T.removeSigner(op.signer.key)
        : T.setSigner(op.signer.key, op.signer.weight)
    );
  }
  if (op.masterWeight !== null) parts.push(T.masterWeight(op.masterWeight));
  const thresholds = (
    [
      [T.threshold.low, op.lowThreshold],
      [T.threshold.medium, op.medThreshold],
      [T.threshold.high, op.highThreshold],
    ] as const
  ).filter(([, value]) => value !== null);
  if (thresholds.length > 0) {
    parts.push(T.thresholds(thresholds.map(([name, value]) => `${name} ${value}`).join(", ")));
  }
  if (op.homeDomain !== null) parts.push(T.homeDomain(op.homeDomain));
  if (op.setFlags !== null) parts.push(T.setFlags(op.setFlags));
  if (op.clearFlags !== null) parts.push(T.clearFlags(op.clearFlags));
  if (op.inflationDest !== null) parts.push(T.inflation(op.inflationDest));
  return parts.length > 0 ? T.setOptions(parts.join("; ")) : T.setNothing;
}

function memoOf(
  memo: { type: string; value: unknown },
  value: string | null,
  type: "text" | "id" | "hash" | null
): MemoLine {
  if (type !== null && value !== null) return memoLine({ memo: value, memoType: type });
  if (memo.type === "return" && memo.value instanceof Uint8Array) {
    return { label: "return", value: toHex(memo.value), bytes: null };
  }
  return memoLine(null);
}

/**
 * What `xdr` does, decoded from the envelope itself: its source, every operation in order, the
 * merge destination and the memo. For a person's review only; it checks nothing. Throws when the
 * envelope cannot be read.
 */
export function summarizeTransaction(xdr: string, passphrase: string): TransactionSummary {
  const tx = TransactionBuilder.fromXdr(xdr, passphrase);
  const inner = tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
  const intent = intentFromXdr(inner.toXDR(), passphrase);
  return {
    source: intent.source,
    operations: intent.operations.map((op, i) => ({
      op,
      raw: inner.operations[i],
      source: op.source,
    })),
    mergeDestination: intent.guarantees.mergeDestination,
    memo: memoOf(inner.memo, intent.memo, intent.memoType),
    feeXlm: xlm(inner.fee),
    sequence: inner.sequence,
    validity: validityOf(inner.timeBounds),
  };
}
