import type { ErrorCode } from "@lumenwipe/types";
import { envelopeOps } from "@/lib/stellar/envelope-ops";
import {
  Account,
  Address,
  Contract,
  TransactionBuilder,
  nativeToScVal,
  rpc as stellarRpc,
  scValToNative,
  type Transaction,
} from "@stellar/stellar-sdk";
import { maxSorobanExitFeeStroops, TX_TIMEOUT_SECONDS } from "@/config/constants";
import { NETWORK_PASSPHRASES, type Network } from "@/config/networks";
import { sorobanInclusionFee } from "@/lib/stellar/soroban-fee";
import { CheckFailed, checkReason } from "@/i18n/check-failed";
import { english, localized, text, type Text } from "@/i18n/text";

/**
 * The allowance inspector's revocation side (architecture.md §12, #163): a standalone
 * transaction, entirely outside the account-close flow, that sets a SEP-41 allowance to zero
 * with `approve(owner, spender, 0, expiration_ledger)` - one `InvokeHostFunction` operation.
 * Structurally the same "build, simulate, assemble, assert the shape before offering it for
 * signing" pattern as token-transfer-round.ts's `transfer`, adapted for `approve`'s four
 * arguments and its zero-amount case (no destination to check; the second and third arguments
 * are what a revoke is actually about).
 */

/** A revocation whose shape cannot be built or offered safely; the endpoint turns it into its
 *  own error response rather than ever handing back an unsafe transaction. */
export class RevokeAllowanceBlockedError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: Text
  ) {
    super(english(message));
    localized(this, { message });
    this.name = "RevokeAllowanceBlockedError";
  }
}

export interface RevokeAllowanceDeps {
  rpc: Pick<stellarRpc.Server, "getAccount" | "getFeeStats" | "simulateTransaction">;
}

/**
 * Refuses an assembled revocation whose shape is anything other than the one plain call it must
 * be. Everything here is re-checked by the web anchor before signing; a mismatch is a bug in this
 * builder or a token behaving in a way no revocation should, and either must stop before a
 * signature - never something a caller can talk this endpoint into signing on their behalf.
 */
export function assertPlainRevoke(
  tx: Transaction,
  expected: { token: string; owner: string; spender: string }
): void {
  const ops = envelopeOps(tx);
  if (ops.length !== 1)
    throw new CheckFailed(text("account.revokeCheck.operationCount", { found: ops.length }));
  const op = ops[0]!;
  if (op.body.type !== "invokeHostFunction") {
    throw new CheckFailed(text("account.revokeCheck.notInvocation"));
  }
  const host = op.body.invokeHostFunctionOp;
  const fn = host.hostFunction;
  if (fn.type !== "hostFunctionTypeInvokeContract") {
    throw new CheckFailed(text("account.revokeCheck.notContractCall"));
  }
  const call = fn.invokeContract;
  if (Address.fromScAddress(call.contractAddress).toString() !== expected.token) {
    throw new CheckFailed(text("account.revokeCheck.otherContract"));
  }
  if (call.functionName.toString() !== "approve")
    throw new CheckFailed(text("account.revokeCheck.notApprove"));
  const args = call.args;
  if (args.length !== 4)
    throw new CheckFailed(text("account.revokeCheck.argumentCount", { found: args.length }));
  const [from, spender, amount] = args;
  if (Address.fromScVal(from!).toString() !== expected.owner) {
    throw new CheckFailed(text("account.revokeCheck.fromNotAccount"));
  }
  if (Address.fromScVal(spender!).toString() !== expected.spender) {
    throw new CheckFailed(text("account.revokeCheck.otherSpender"));
  }
  const amountNative: unknown = scValToNative(amount!);
  if (typeof amountNative !== "bigint" || amountNative !== 0n) {
    throw new CheckFailed(text("account.revokeCheck.amountNotZero"));
  }
  if (host.auth.length === 0) {
    throw new CheckFailed(text("account.revokeCheck.noAuthorization"));
  }
  for (const entry of host.auth) {
    if (entry.credentials.type !== "sorobanCredentialsSourceAccount") {
      throw new CheckFailed(text("account.revokeCheck.foreignCredentials"));
    }
    const root = entry.rootInvocation;
    if (root.subInvocations.length > 0) {
      throw new CheckFailed(text("account.revokeCheck.nestedCall"));
    }
    const rootFn = root.function;
    if (rootFn.type !== "sorobanAuthorizedFunctionTypeContractFn") {
      throw new CheckFailed(text("account.revokeCheck.notPlainCall"));
    }
    const authorized = rootFn.contractFn;
    if (
      Address.fromScAddress(authorized.contractAddress).toString() !== expected.token ||
      authorized.functionName.toString() !== "approve"
    ) {
      throw new CheckFailed(text("account.revokeCheck.otherCall"));
    }
    const authorizedArgs = authorized.args;
    if (
      authorizedArgs.length !== 4 ||
      Address.fromScVal(authorizedArgs[0]!).toString() !== expected.owner ||
      Address.fromScVal(authorizedArgs[1]!).toString() !== expected.spender ||
      scValToNative(authorizedArgs[2]!) !== 0n
    ) {
      throw new CheckFailed(text("account.revokeCheck.otherArguments"));
    }
  }
  if (BigInt(tx.fee) > maxSorobanExitFeeStroops(tx.networkPassphrase)) {
    throw new CheckFailed(text("account.revokeCheck.feeTooHigh"));
  }
}

export interface RevokeAllowanceTransaction {
  xdr: string;
  networkPassphrase: string;
  sourceSequence: string;
  summary: string;
}

/**
 * Builds the one-operation `approve(owner, spender, 0, 0)` transaction that revokes a live
 * allowance. The expiration ledger is 0: it has no meaning once the amount is zero, and the
 * contract does not validate it against the current ledger in that case, unlike a genuine grant.
 * Throws `SorobanFeeSurgeError` when the network prices inclusion above the cap.
 */
export async function buildRevokeAllowanceTransaction(
  owner: string,
  token: string,
  spender: string,
  network: Network,
  deps: RevokeAllowanceDeps
): Promise<RevokeAllowanceTransaction> {
  const passphrase = NETWORK_PASSPHRASES[network];
  const liveAccount = await deps.rpc.getAccount(owner);
  const inclusionFee = await sorobanInclusionFee(deps.rpc);
  const raw = new TransactionBuilder(new Account(owner, liveAccount.sequenceNumber()), {
    fee: inclusionFee.toString(),
    networkPassphrase: passphrase,
  })
    .addOperation(
      new Contract(token).call(
        "approve",
        new Address(owner).toScVal(),
        new Address(spender).toScVal(),
        nativeToScVal(0n, { type: "i128" }),
        nativeToScVal(0, { type: "u32" })
      )
    )
    .setTimeout(TX_TIMEOUT_SECONDS)
    .build();

  const simulation = await deps.rpc.simulateTransaction(raw);
  if (stellarRpc.Api.isSimulationRestore(simulation)) {
    throw new RevokeAllowanceBlockedError(
      "revoke_needs_restore",
      text("account.revoke.needsRestore")
    );
  }
  if (!stellarRpc.Api.isSimulationSuccess(simulation)) {
    throw new RevokeAllowanceBlockedError(
      "revoke_simulation_failed",
      text("account.revoke.simulationFailed")
    );
  }

  let signable: Transaction;
  try {
    signable = stellarRpc.assembleTransaction(raw, simulation).build();
    assertPlainRevoke(signable, { token, owner, spender });
  } catch (err) {
    throw new RevokeAllowanceBlockedError(
      "revoke_unsafe",
      text("account.revoke.unsafe", { reason: checkReason(err) })
    );
  }

  const xdrBase64 = signable.toXDR();
  return {
    xdr: xdrBase64,
    networkPassphrase: passphrase,
    sourceSequence: liveAccount.sequenceNumber(),
    summary: `Revoke the allowance for ${spender.slice(0, 4)}…${spender.slice(-4)} on ${token.slice(0, 4)}…${token.slice(-4)}`,
  };
}
