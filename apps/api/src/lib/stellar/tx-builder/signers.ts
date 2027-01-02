import { TransactionBuilder, Operation, Account, StrKey, xdr } from "@stellar/stellar-sdk";
import type { Network } from "@/config/networks";
import { NETWORK_PASSPHRASES } from "@/config/networks";
import { BASE_FEE_STROOPS, TX_TIMEOUT_SECONDS } from "@/config/constants";
import type { AccountSigner, AccountState } from "@lumenwipe/types";

// Builds the setOptions operation that removes a single signer (weight 0). The op is
// constructed per signer type so each literal narrows to the correct SDK signer-option
// member; v16's signer option is a discriminated union that no longer accepts a broadened
// shape. Returns null for unknown types.
function signerRemovalOp(signer: AccountSigner): xdr.Operation | null {
  if (signer.type === "ed25519_public_key") {
    return Operation.setOptions({ signer: { ed25519PublicKey: signer.key, weight: 0 } });
  }
  if (signer.type === "hash_x") {
    return Operation.setOptions({
      signer: { sha256Hash: StrKey.decodeSha256Hash(signer.key), weight: 0 },
    });
  }
  if (signer.type === "preauth_tx") {
    return Operation.setOptions({
      signer: { preAuthTx: StrKey.decodePreAuthTx(signer.key), weight: 0 },
    });
  }
  if (signer.type === "ed25519_signed_payload") {
    // The SDK's setOptions signer accepts the P... strkey directly for signed payload signers.
    // Per TASKS.md §8: if removal cannot be built for any reason, skip it - the signer is
    // automatically deleted at account merge anyway.
    return Operation.setOptions({ signer: { ed25519SignedPayload: signer.key, weight: 0 } });
  }
  return null;
}

const REMOVABLE_SIGNER_TYPES: ReadonlySet<string> = new Set([
  "ed25519_public_key",
  "hash_x",
  "preauth_tx",
  "ed25519_signed_payload",
]);

/** How many operations `signerNormalizationOps` emits, counted without building them. */
export function signerNormalizationOpCount(signers: AccountSigner[], masterKey: string): number {
  return (
    signers.filter((s) => s.key !== masterKey && REMOVABLE_SIGNER_TYPES.has(s.type)).length + 1
  );
}

export function signerNormalizationOps(
  signers: AccountSigner[],
  masterKey: string
): xdr.Operation[] {
  const ops: xdr.Operation[] = [];
  // Remove all non-master signers (ed25519, hash_x, and preauth_tx types)
  for (const signer of signers) {
    if (signer.key === masterKey) continue;
    const op = signerRemovalOp(signer);
    if (!op) continue;
    ops.push(op);
  }
  // Reset thresholds to 0/1/1 (low/med/high) so master key alone is sufficient.
  ops.push(Operation.setOptions({ lowThreshold: 0, medThreshold: 1, highThreshold: 1 }));
  return ops;
}

export function buildNormalizeSignersTx(
  sdkAccount: Account,
  signers: AccountSigner[],
  network: Network
): string {
  const ops = signerNormalizationOps(signers, sdkAccount.accountId());
  // Per-operation fee: TransactionBuilder multiplies this by the operation count itself, so
  // pre-multiplying here would double-count it (BASE_FEE_STROOPS * N passed in, then * N again
  // by the SDK, charging N^2 instead of N).
  const builder = new TransactionBuilder(sdkAccount, {
    fee: String(BASE_FEE_STROOPS),
    networkPassphrase: NETWORK_PASSPHRASES[network],
  }).setTimeout(TX_TIMEOUT_SECONDS);
  for (const op of ops) builder.addOperation(op);
  return builder.build().toEnvelope().toXDR("base64");
}

/** What of an account says who can sign for it. */
type SigningSetup = Pick<AccountState, "address" | "signers" | "thresholds">;

export function computeNeedsSignerNormalization(accountState: SigningSetup): boolean {
  const extraSigners = accountState.signers.filter((s) => s.key !== accountState.address);
  return (
    extraSigners.length > 0 || accountState.thresholds.med > 1 || accountState.thresholds.high > 1
  );
}

/**
 * Whether signer normalization is the close's own first transaction (docs/multisig-cosigning.md
 * Section 3.1): no single key reaches every threshold, so each round before normalization would
 * need several keys. The master key must carry weight, because it signs that transaction
 * (INV-43); a weight-0 master keeps today's layout and its blocker. Shared by `buildPlan()` and
 * `buildCloseTransactions()`, so the plan's order is the order the builder emits.
 */
export function normalizesSignersFirst(accountState: SigningSetup): boolean {
  if (!computeNeedsSignerNormalization(accountState)) return false;
  const { signers, thresholds, address } = accountState;
  if ((signers.find((s) => s.key === address)?.weight ?? 0) < 1) return false;
  const needed = Math.max(thresholds.low, thresholds.med, thresholds.high, 1);
  return !signers.some((s) => s.type === "ed25519_public_key" && s.weight >= needed);
}
