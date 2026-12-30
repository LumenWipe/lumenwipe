import {
  Account,
  Address,
  Operation,
  TransactionBuilder,
  rpc as stellarRpc,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import type { Network } from "@lumenwipe/types";
import { maxSorobanExitFeeStroops, TX_TIMEOUT_SECONDS } from "@/config/constants";
import { NETWORK_PASSPHRASES } from "@/config/networks";
import { CheckFailed } from "@/i18n/check-failed";
import { text } from "@/i18n/text";
import { envelopeOps } from "@/lib/stellar/envelope-ops";

const SIGNING_BUFFER_SECONDS = 60n;

/**
 * What every swap assembled here must be before its own arguments are read: the account's next
 * transaction, no memo, a fee and an expiry inside the bounds, and one contract call made by the
 * account. Returns that call.
 */
export function readSwapCall(
  tx: Transaction,
  expected: { account: string; sequence: string; nowSeconds: number }
): { host: xdr.InvokeHostFunctionOp; call: xdr.InvokeContractArgs } {
  if (tx.source !== expected.account) throw new CheckFailed(text("check.notThisAccount"));
  if (tx.sequence !== (BigInt(expected.sequence) + 1n).toString()) {
    throw new CheckFailed(text("check.notNextTransaction"));
  }
  if (tx.memo.type !== "none") throw new CheckFailed(text("check.swapMemo"));
  if (BigInt(tx.fee) > maxSorobanExitFeeStroops(tx.networkPassphrase)) {
    throw new CheckFailed(text("check.swapFee"));
  }
  const maxTime = tx.timeBounds ? BigInt(tx.timeBounds.maxTime) : 0n;
  if (maxTime === 0n || maxTime < BigInt(expected.nowSeconds) + SIGNING_BUFFER_SECONDS) {
    throw new CheckFailed(text("check.swapExpiry"));
  }
  if (maxTime > BigInt(expected.nowSeconds) + BigInt(TX_TIMEOUT_SECONDS) + SIGNING_BUFFER_SECONDS) {
    throw new CheckFailed(text("check.swapTooLong"));
  }
  const ops = envelopeOps(tx);
  if (ops.length !== 1) throw new CheckFailed(text("check.operationCount", { found: ops.length }));
  const op = ops[0]!;
  const src = op.sourceAccount;
  if (src) {
    if (
      src.type !== "keyTypeEd25519" ||
      Address.account(src.ed25519.toBytes()).toString() !== expected.account
    ) {
      throw new CheckFailed(text("check.operationSource"));
    }
  }
  if (op.body.type !== "invokeHostFunction") {
    throw new CheckFailed(text("check.notInvocation"));
  }
  const host = op.body.invokeHostFunctionOp;
  const fn = host.hostFunction;
  if (fn.type !== "hostFunctionTypeInvokeContract") {
    throw new CheckFailed(text("check.notContractCall"));
  }
  return { host, call: fn.invokeContract };
}

/**
 * Puts a swap's contract call in the account's next transaction and simulates it on LumenWipe's own
 * RPC, never one a quote provider suggests. Null when the simulation fails.
 */
export async function assembleSwap(
  call: xdr.InvokeContractArgs,
  from: string,
  network: Network,
  sequence: string,
  inclusionFee: bigint,
  deps: { rpc: Pick<stellarRpc.Server, "simulateTransaction">; now: () => number }
): Promise<{ xdr: string; returned: xdr.ScVal | undefined } | null> {
  // `assembleTransaction` adds the simulation's resource fee on top of the inclusion fee, and the
  // fee ceiling in `readSwapCall` caps the total.
  const tx = new TransactionBuilder(new Account(from, sequence), {
    fee: inclusionFee.toString(),
    networkPassphrase: NETWORK_PASSPHRASES[network],
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(call),
      })
    )
    .setTimebounds(0, Math.floor(deps.now() / 1000) + TX_TIMEOUT_SECONDS)
    .build();
  const sim = await deps.rpc.simulateTransaction(tx);
  if (stellarRpc.Api.isSimulationError(sim)) return null;
  return {
    xdr: stellarRpc.assembleTransaction(tx, sim).build().toXDR(),
    returned: sim.result?.retval,
  };
}
