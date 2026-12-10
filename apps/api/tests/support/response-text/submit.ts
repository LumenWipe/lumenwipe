import { spyOn } from "bun:test";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TimeoutInfinite,
  TransactionBuilder,
  xdr,
  type rpc,
} from "@stellar/stellar-sdk";
import { HttpException } from "@nestjs/common";
import { CloseController } from "@/close/close.controller";
import { CloseService } from "@/close/close.service";
import { TransactionsController } from "@/close/transactions.controller";
import {
  defaultClock,
  defaultCloseBuilder,
  defaultCloseReader,
  defaultExchangeRegistry,
  submitterFor,
} from "@/common/ports";
import * as deliveredModule from "@/lib/close-api/delivered-amount";
import { lookupTransaction } from "@/lib/close-api/transaction-lookup";
import * as submitModule from "@/lib/stellar/submit";
import { translateRpcError, TxPendingError, TxUnsettledError } from "@/lib/utils/errors";
import { inertStats } from "../close-controller";
import { failedTransaction, missingTransaction, sendResult } from "../rpc-fixtures";
import { fakeRpcServer } from "../rpc-server";

const HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);
const SOURCE_KEY = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const DEST = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 3));

/** Every code the result-code table names, in its order. */
const RESULT_CODES = [
  "TIMEOUT",
  "ERROR",
  "FAILED",
  "tx_bad_auth",
  "tx_insufficient_fee",
  "tx_bad_seq",
  "tx_no_account",
  "tx_insufficient_balance",
  "tx_missing_operation",
  "tx_too_early",
  "tx_too_late",
  "tx_internal_error",
  "tx_bad_auth_extra",
  "tx_not_supported",
  "op_no_trust",
  "op_low_reserve",
  "op_sell_no_issuer",
  "op_no_issuer",
  "op_underfunded",
  "op_bad_auth",
  "op_no_destination",
  "op_malformed",
  "op_already_exist",
  "op_not_authorized",
  "path_payment_strict_send_too_few_offers",
  "path_payment_strict_send_under_dest_min",
  "path_payment_strict_send_underfunded",
  "path_payment_strict_send_src_no_trust",
  "path_payment_strict_send_src_not_authorized",
  "path_payment_strict_send_no_destination",
  "path_payment_strict_send_no_trust",
  "path_payment_strict_send_not_authorized",
  "path_payment_strict_send_line_full",
  "path_payment_strict_send_no_issuer",
  "path_payment_strict_send_offer_cross_self",
  "path_payment_strict_send_malformed",
  "manage_sell_offer_not_found",
  "manage_sell_offer_cross_self",
  "manage_sell_offer_sell_no_issuer",
  "manage_sell_offer_buy_no_issuer",
  "manage_sell_offer_low_reserve",
  "manage_sell_offer_underfunded",
  "manage_sell_offer_line_full",
  "manage_sell_offer_sell_no_trust",
  "manage_sell_offer_buy_no_trust",
  "manage_sell_offer_malformed",
  "change_trust_cannot_delete",
  "change_trust_low_reserve",
  "change_trust_self_not_allowed",
  "change_trust_trust_line_missing",
  "change_trust_not_auth_maintain_liabilities",
  "change_trust_invalid_limit",
  "account_merge_malformed",
  "account_merge_no_account",
  "account_merge_immutable_set",
  "account_merge_has_sub_entries",
  "account_merge_seqnum_too_far",
  "account_merge_dest_full",
  "account_merge_is_sponsor",
  "set_options_low_reserve",
  "set_options_bad_flags",
  "set_options_cant_change",
  "set_options_bad_signer",
  "set_options_threshold_out_of_range",
  "set_options_auth_revocable_required",
  "manage_data_name_not_found",
  "manage_data_low_reserve",
  "manage_data_invalid_name",
  "claim_claimable_balance_does_not_exist",
  "claim_claimable_balance_cannot_claim",
  "claim_claimable_balance_line_full",
  "claim_claimable_balance_no_trust",
  "claim_claimable_balance_not_authorized",
  "claim_claimable_balance_not_claimant",
  "claim_claimable_balance_low_reserve",
  "liquidity_pool_withdraw_malformed",
  "liquidity_pool_withdraw_no_trust",
  "liquidity_pool_withdraw_underfunded",
  "liquidity_pool_withdraw_line_full",
  "liquidity_pool_withdraw_under_minimum",
  "liquidity_pool_withdraw_trustline_frozen",
  "revoke_sponsorship_does_not_exist",
  "revoke_sponsorship_not_sponsor",
  "revoke_sponsorship_low_reserve",
  "revoke_sponsorship_only_transferable",
  "revoke_sponsorship_malformed",
];

/** The operation each op-level prefix names: its result arm and its result union. */
const OPERATIONS: [prefix: string, arm: string, union: string][] = [
  ["path_payment_strict_send", "pathPaymentStrictSend", "PathPaymentStrictSendResult"],
  ["manage_sell_offer", "manageSellOffer", "ManageSellOfferResult"],
  ["change_trust", "changeTrust", "ChangeTrustResult"],
  ["account_merge", "accountMerge", "AccountMergeResult"],
  ["set_options", "setOptions", "SetOptionsResult"],
  ["manage_data", "manageData", "ManageDataResult"],
  ["claim_claimable_balance", "claimClaimableBalance", "ClaimClaimableBalanceResult"],
  ["liquidity_pool_withdraw", "liquidityPoolWithdraw", "LiquidityPoolWithdrawResult"],
  ["revoke_sponsorship", "revokeSponsorship", "RevokeSponsorshipResult"],
];

const camel = (snake: string): string =>
  snake.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

type Factory = Record<string, (() => unknown) | undefined>;

function txResult(result: xdr.TransactionResultResult): xdr.TransactionResult {
  return new xdr.TransactionResult({
    feeCharged: 100n,
    result,
    ext: xdr.TransactionResultExt.v0(),
  });
}

function failedWithOp(op: xdr.OperationResult): xdr.TransactionResult {
  return txResult(xdr.TransactionResultResult.txFailed([op]));
}

/** The network's own result for a transaction that failed with `code`, or null if none says it. */
function resultFor(code: string): xdr.TransactionResult | null {
  if (code.startsWith("tx_")) {
    const make = (xdr.TransactionResultResult as unknown as Factory)[camel(code)];
    return make ? txResult(make() as xdr.TransactionResultResult) : null;
  }
  if (code.startsWith("op_")) {
    const make = (xdr.OperationResult as unknown as Factory)[camel(code)];
    return make ? failedWithOp(make() as xdr.OperationResult) : null;
  }
  const operation = OPERATIONS.find(([prefix]) => code.startsWith(`${prefix}_`));
  if (!operation) return null;
  const [, arm, union] = operation;
  const arms = (xdr as unknown as Record<string, Record<string, (v?: unknown) => unknown>>)[union];
  // XDR spells this one arm "Destmin".
  const make = arms?.[camel(code).replace("DestMin", "Destmin")];
  const tr = (xdr.OperationResultTr as unknown as Record<string, (v: unknown) => unknown>)[arm];
  if (!make || !tr) return null;
  // The no-issuer arms carry the asset; every other failure arm ignores the argument.
  return failedWithOp(
    xdr.OperationResult.opInner(tr(make(xdr.Asset.assetTypeNative())) as xdr.OperationResultTr)
  );
}

async function lookupFailed(result: xdr.TransactionResult | string): Promise<unknown> {
  const server = fakeRpcServer({
    getTransaction: async () =>
      ({ ...failedTransaction(), resultXdr: result }) as unknown as rpc.Api.GetTransactionResponse,
  });
  return lookupTransaction(server, HASH);
}

async function refusal(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (e) {
    if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
    throw e;
  }
  throw new Error("expected a refusal");
}

function closeControllerOver(server: rpc.Server): CloseController {
  return new CloseController(
    new CloseService(
      inertStats(),
      defaultCloseReader,
      defaultCloseBuilder,
      submitterFor(() => server),
      defaultExchangeRegistry,
      defaultClock
    )
  );
}

/** A testnet bump-sequence transaction from SOURCE_KEY that never expires. */
function signedEnvelope(signature: "valid" | "forged" | "none"): string {
  const tx = new TransactionBuilder(new Account(SOURCE_KEY.publicKey(), "100"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "101" }))
    .setTimeout(TimeoutInfinite)
    .build();
  if (signature === "valid") tx.sign(SOURCE_KEY);
  if (signature === "forged") {
    tx.signatures.push(
      new xdr.DecoratedSignature({
        hint: SOURCE_KEY.signatureHint(),
        signature: Buffer.alloc(64, 7),
      })
    );
  }
  return tx.toXDR();
}

function rejectingSend(errorResult: xdr.TransactionResult | undefined): rpc.Server {
  return fakeRpcServer({
    getTransaction: async () => missingTransaction(),
    sendTransaction: async () => ({ ...sendResult("ERROR"), errorResult }),
  });
}

function submitWith(server: rpc.Server, signedXdr: unknown): Promise<unknown> {
  return refusal(() => closeControllerOver(server).submit("testnet", { signedXdr }));
}

async function submitThrowing(error: Error): Promise<unknown> {
  const spy = spyOn(submitModule, "submitAndWait").mockRejectedValue(error);
  try {
    return await refusal(() =>
      closeControllerOver(fakeRpcServer()).submit("testnet", { signedXdr: signedEnvelope("none") })
    );
  } finally {
    spy.mockRestore();
  }
}

/** A controller whose provider fails every read. */
function unreadable(): TransactionsController {
  const down = async (): Promise<never> => {
    throw new Error("provider down");
  };
  return new TransactionsController(() =>
    fakeRpcServer({ getTransaction: down, getLedgerEntries: down })
  );
}

/**
 * Every text the submit, lookup, status and delivered routes write, each under a stable name. The
 * result-code table is read both directly, every entry and both fallbacks, and through the lookup
 * route for every code the network's result format can carry.
 */
export const SUBMIT_TEXT_SCENARIOS: Record<string, () => unknown> = {
  "submit.resultCodes.table": () => [
    ...RESULT_CODES.map((code) => ({ code, message: translateRpcError(code) })),
    { code: "unknown", message: translateRpcError("not_a_code") },
    { code: "undecoded", message: translateRpcError("FAILED", "not xdr") },
    {
      code: "unmapped",
      message: translateRpcError(
        "FAILED",
        txResult(xdr.TransactionResultResult.txBadSponsorship()).toXDR("base64")
      ),
    },
  ],
  "submit.resultCodes.lookup": async () => {
    const out: unknown[] = [];
    for (const code of RESULT_CODES) {
      const result = resultFor(code);
      if (result) out.push(await lookupFailed(result));
    }
    return out;
  },
  "submit.lookup.fallbacks": async () => [
    await lookupFailed(""),
    await lookupFailed(txResult(xdr.TransactionResultResult.txBadSponsorship())),
    await lookupFailed(
      failedWithOp(
        xdr.OperationResult.opInner(
          xdr.OperationResultTr.payment(xdr.PaymentResult.paymentUnderfunded())
        )
      )
    ),
  ],
  "submit.lookup.refusals": async () => [
    await refusal(() => unreadable().transaction("testnet", "nope")),
    await refusal(() => unreadable().transaction("testnet", HASH)),
  ],
  "submit.status.refusals": async () => [
    await refusal(() => unreadable().status("testnet", "nope")),
    await refusal(() => unreadable().status("testnet", CONTRACT)),
    await refusal(() => unreadable().status("testnet", SOURCE_KEY.publicKey())),
  ],
  "submit.delivered.refusals": async () => {
    const out = [
      await refusal(() => unreadable().delivered("testnet", "nope", HASH)),
      await refusal(() => unreadable().delivered("testnet", CONTRACT, HASH)),
      await refusal(() => unreadable().delivered("testnet", DEST, "nope")),
      await refusal(() => unreadable().delivered("testnet", DEST, `${HASH},${HASH}`)),
    ];
    const spy = spyOn(deliveredModule, "readDelivered").mockRejectedValue(
      new deliveredModule.DeliveredReadError("No provider could be read.")
    );
    try {
      out.push(
        await refusal(() => unreadable().delivered("testnet", DEST, `${HASH},${OTHER_HASH}`))
      );
    } finally {
      spy.mockRestore();
    }
    return out;
  },
  "submit.refusals.request": async () => [
    await submitWith(fakeRpcServer(), undefined),
    await submitWith(fakeRpcServer(), "not-an-envelope"),
    await submitWith(fakeRpcServer(), signedEnvelope("forged")),
  ],
  "submit.refusals.rejected": async () => [
    await submitWith(rejectingSend(undefined), signedEnvelope("valid")),
    await submitWith(
      rejectingSend(
        failedWithOp(
          xdr.OperationResult.opInner(
            xdr.OperationResultTr.changeTrust(xdr.ChangeTrustResult.changeTrustLowReserve())
          )
        )
      ),
      signedEnvelope("valid")
    ),
    await submitWith(
      rejectingSend(txResult(xdr.TransactionResultResult.txBadAuth())),
      signedEnvelope("valid")
    ),
    await submitWith(
      fakeRpcServer({
        getTransaction: async () =>
          ({
            ...failedTransaction(),
            resultXdr: txResult(xdr.TransactionResultResult.txInsufficientFee()),
          }) as unknown as rpc.Api.GetTransactionResponse,
      }),
      signedEnvelope("valid")
    ),
  ],
  "submit.refusals.unsettled": async () => [
    await submitThrowing(new TxPendingError(HASH)),
    await submitThrowing(new TxUnsettledError(HASH, "socket hang up")),
    await submitThrowing(new Error("unexpected")),
  ],
};
