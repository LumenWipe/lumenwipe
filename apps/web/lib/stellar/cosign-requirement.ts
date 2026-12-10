import type { AccountSigner, AccountThresholds } from "@/types/account";
import type { ExecutionTxBreakdown } from "@/types/close-api";
import type { ThresholdCategory } from "@/lib/stellar/thresholds";
import type { Locale } from "@/lib/i18n/locale";
import { REVIEW } from "@/lib/i18n/messages/app/review";

export interface CosignInput {
  /** The account being closed, which is also its master key. */
  account: string;
  signers: readonly AccountSigner[];
  thresholds: AccountThresholds;
  /** The plan's transaction breakdown, or null when the plan does not give one. */
  transactions: readonly ExecutionTxBreakdown[] | null;
  viaRelay: boolean;
}

/**
 * `required`: a transaction removes the other signers without merging, so the master key must sign
 * it (`assertMasterSignsSignerRemoval`). `unknown`: the plan gives no breakdown to tell.
 */
export type MasterRule = "required" | "unknown" | "not-required";

/**
 * Whether "Sign on another device" can apply, which it does only on a transaction that just
 * removes the other signers (`cosignExport`). `removal`: the plan's removal transaction covers
 * nothing else. `none`: the plan's breakdown has no such transaction. `unknown`: the plan gives
 * no breakdown to tell.
 */
export type CrossDevice = "removal" | "none" | "unknown";

export interface CosignRequirement {
  /** How many of the account's keys must sign, or null when its keys alone cannot reach the
   *  high threshold. */
  needed: number | null;
  keys: number;
  /** How many of the plan's transactions need more than one key, or null when the plan does not
   *  say. */
  transactions: number | null;
  master: MasterRule;
  crossDevice: CrossDevice;
  masterKey: string;
  hashX: number;
  preAuth: number;
  signedPayload: number;
}

/** The fewest weights, heaviest first, that together reach `target`; null when all fall short. */
function fewestToReach(weights: readonly number[], target: number): number | null {
  if (target <= 0) return 0;
  const sorted = [...weights].sort((a, b) => b - a);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) {
    sum += sorted[i]!;
    if (sum >= target) return i + 1;
  }
  return null;
}

/** The threshold a transaction before the signer removal is signed against: nothing before it
 *  touches signers or merges, so only a claim-only round is below medium. */
function categoryBeforeRemoval(tx: ExecutionTxBreakdown): Exclude<ThresholdCategory, "high"> {
  return tx.covers.length > 0 && tx.covers.every((c) => c === "CLAIM_BALANCES") ? "low" : "med";
}

function masterRule(
  removal: ExecutionTxBreakdown | undefined,
  transactions: readonly ExecutionTxBreakdown[] | null,
  viaRelay: boolean
): MasterRule {
  if (transactions !== null) {
    return removal !== undefined && !removal.covers.includes("MERGE") ? "required" : "not-required";
  }
  return viaRelay ? "required" : "unknown";
}

function crossDevice(
  removal: ExecutionTxBreakdown | undefined,
  transactions: readonly ExecutionTxBreakdown[] | null
): CrossDevice {
  if (transactions === null) return "unknown";
  return removal?.covers.length === 1 ? "removal" : "none";
}

/**
 * Which of the account's keys must sign the close, and where. Null when one key is enough. Reads
 * the transaction order only from the plan's breakdown, never from an assumed one.
 */
export function cosignRequirement(input: CosignInput): CosignRequirement | null {
  const { account, signers, thresholds } = input;
  const keys = signers.filter((s) => s.type === "ed25519_public_key" && s.weight > 0);
  const weights = keys.map((k) => k.weight);
  // A threshold of 0 still needs one signature, which is still fewer than two keys.
  const keysFor = (threshold: number): number | null => fewestToReach(weights, threshold);

  const ordered =
    input.transactions === null ? null : [...input.transactions].sort((a, b) => a.order - b.order);
  const removalIndex = ordered?.findIndex((tx) => tx.covers.includes("NORMALIZE_SIGNERS")) ?? -1;
  const removal = removalIndex >= 0 ? ordered?.[removalIndex] : undefined;
  const master = masterRule(removal, ordered, input.viaRelay);

  // The N keys sign every transaction up to the removal, so they must reach the highest threshold
  // any of them is signed against, which is above the high one when the medium threshold is. With
  // no breakdown the plan may hold a DeFi exit, a medium round before the removal.
  const before = ordered === null ? null : removalIndex < 0 ? [] : ordered.slice(0, removalIndex);
  const target = Math.max(
    thresholds.high,
    ...(before === null
      ? [thresholds.med]
      : before.map((tx) => thresholds[categoryBeforeRemoval(tx)]))
  );
  let needed = keysFor(target);
  if (master === "required") {
    const masterWeight = keys.find((k) => k.key === account)?.weight ?? 0;
    const others = fewestToReach(
      keys.filter((k) => k.key !== account).map((k) => k.weight),
      Math.max(1, target) - masterWeight
    );
    needed = others === null ? null : 1 + others;
  }
  if (needed !== null && needed < 2) return null;
  const count = (type: AccountSigner["type"]): number =>
    signers.filter((s) => s.type === type && s.weight > 0).length;
  const hashX = count("hash_x");
  const preAuth = count("preauth_tx");
  // Nothing in this flow can reach the threshold: the plan is blocked, and there is nothing true
  // to say about who signs.
  if (needed === null && hashX + preAuth === 0) return null;

  const needsMoreThanOne = (tx: ExecutionTxBreakdown): boolean => {
    if (tx === removal) return true;
    const n = keysFor(thresholds[categoryBeforeRemoval(tx)]);
    return n === null || n >= 2;
  };
  const transactions =
    ordered === null || removalIndex < 0
      ? null
      : ordered.slice(0, removalIndex + 1).filter(needsMoreThanOne).length;

  return {
    needed,
    keys: keys.length,
    transactions,
    master,
    crossDevice: crossDevice(removal, ordered),
    masterKey: account,
    hashX,
    preAuth,
    signedPayload: count("ed25519_signed_payload"),
  };
}

function shortKey(key: string): string {
  return `${key.slice(0, 8)}…${key.slice(-8)}`;
}

/** The statement, as sentences, for the review screen and the signing step's multisig notice. */
export function cosignStatement(r: CosignRequirement, locale: Locale): string[] {
  const T = REVIEW[locale].multisig;
  const sentences: string[] = [];
  if (r.needed === null) {
    sentences.push(T.unreachable, T.keysHereToo);
  } else {
    const who = r.needed === r.keys ? T.all(r.keys) : T.atLeast(r.needed, r.keys);
    const where = r.transactions === null ? T.forClose : T.onTransactions(r.transactions);
    sentences.push(
      T.needs(who, where),
      r.crossDevice === "none" ? T.hereOnly(r.needed) : T.during(r.needed)
    );
  }
  if (r.master === "required") {
    sentences.push(
      r.needed === null
        ? T.masterSigns(shortKey(r.masterKey))
        : T.masterOneOf(shortKey(r.masterKey), r.needed)
    );
  } else if (r.master === "unknown") {
    sentences.push(T.masterIf(shortKey(r.masterKey)));
  }
  sentences.push(...whereOthersSign(r, locale));
  if (r.hashX > 0) sentences.push(T.hashX(r.hashX));
  if (r.preAuth > 0) sentences.push(T.preAuth(r.preAuth));
  if (r.signedPayload > 0) sentences.push(T.signedPayload(r.signedPayload));
  return sentences;
}

/** What "Sign on another device" can do for this close, under the conditions `cosignExport`
 *  offers it on. */
function whereOthersSign(r: CosignRequirement, locale: Locale): string[] {
  const T = REVIEW[locale].multisig;
  if (r.needed === null) return [T.deviceCannotAdd];
  if (r.crossDevice === "none") return [T.deviceNone];
  if (r.crossDevice === "unknown") return [T.deviceUnknown];
  const sentences = [T.deviceRemoval];
  if (r.transactions !== null && r.transactions > 1) sentences.push(T.othersHere);
  return sentences;
}
