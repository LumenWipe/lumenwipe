import { TransactionBuilder, Operation, Asset, Memo, Account, xdr } from "@stellar/stellar-sdk";
import { stroopsToFixedXlm, xlmToStroops } from "@/lib/utils/amounts";
import type { Network } from "@/config/networks";
import { NETWORK_PASSPHRASES } from "@/config/networks";
import { BASE_FEE_STROOPS, TX_TIMEOUT_SECONDS } from "@/config/constants";
import { english, localized, text } from "@/i18n/text";

export class ForwardBelowFeeError extends Error {
  constructor() {
    const message = text("tx.forwardBelowFee");
    super(english(message));
    localized(this, { message });
    this.name = "ForwardBelowFeeError";
  }
}

function applyMemo(
  builder: TransactionBuilder,
  memo: string | null,
  memoType?: "text" | "id" | "hash" | null
): void {
  if (!memo) return;
  if (memoType === "id") {
    builder.addMemo(Memo.id(memo));
  } else {
    builder.addMemo(Memo.text(memo));
  }
}

export function mergeOp(destination: string): xdr.Operation {
  return Operation.accountMerge({ destination });
}

export function buildMergeTx(
  sdkAccount: Account,
  destinationAddress: string,
  memo: string | null,
  network: Network,
  memoType?: "text" | "id" | "hash" | null
): string {
  const passphrase = NETWORK_PASSPHRASES[network];

  const builder = new TransactionBuilder(sdkAccount, {
    fee: String(BASE_FEE_STROOPS),
    networkPassphrase: passphrase,
  }).setTimeout(TX_TIMEOUT_SECONDS);

  applyMemo(builder, memo, memoType);

  builder.addOperation(mergeOp(destinationAddress));

  return builder.build().toEnvelope().toXDR("base64");
}

/**
 * Builds the atomic exchange-merge transaction, routed through the shared
 * mediator account:
 *
 *   op0: accountMerge  source(user)     -> mediator
 *   op1: payment       source(mediator) -> destination (+ tx memo)
 *
 * The payment forwards essentially the entire balance (minus the two-operation
 * network fee), so the user recovers ~100% of their XLM, including the source
 * account's freed base reserve. The mediator's own base reserve is never
 * touched - it is funded once by the operator and reused for everyone.
 *
 * Returns unsigned XDR. The user signs their half (the merge / the envelope)
 * and the backend co-signs the mediator's payment leg.
 */
export function buildMediatorMergePaymentTx(
  sdkAccount: Account,
  mediatorPublicKey: string,
  destinationAddress: string,
  nativeBalanceLumens: string,
  memo: string | null,
  network: Network,
  memoType?: "text" | "id" | "hash" | null
): string {
  const passphrase = NETWORK_PASSPHRASES[network];

  // The only cost beyond the standard network fee: a two-operation fee buffer.
  const forwardStroops = BigInt(xlmToStroops(nativeBalanceLumens)) - BigInt(2 * BASE_FEE_STROOPS);
  if (forwardStroops <= 0n) throw new ForwardBelowFeeError();
  const amount = stroopsToFixedXlm(forwardStroops);

  const builder = new TransactionBuilder(sdkAccount, {
    fee: String(BASE_FEE_STROOPS),
    networkPassphrase: passphrase,
  }).setTimeout(TX_TIMEOUT_SECONDS);

  applyMemo(builder, memo, memoType);

  builder.addOperation(Operation.accountMerge({ destination: mediatorPublicKey }));
  builder.addOperation(
    Operation.payment({
      source: mediatorPublicKey,
      destination: destinationAddress,
      asset: Asset.native(),
      amount,
    })
  );

  return builder.build().toEnvelope().toXDR("base64");
}
