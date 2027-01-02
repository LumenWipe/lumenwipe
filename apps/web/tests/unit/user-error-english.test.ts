import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  CloseDidNotConvergeError,
  CloseOutcomeUnknownError,
  CloseTransactionFailedError,
  LumenWipeApiError,
  LumenWipeTimeoutError,
} from "@lumenwipe/sdk";
import { Networks } from "@stellar/stellar-sdk";
import { VARIAL_ID } from "@creit-tech/stellar-wallets-kit/modules/varial";
import { VerificationError } from "@/lib/stellar/verify";
import {
  LEDGER_WALLET_ID,
  SignerReleasedError,
  WalletNotUsableError,
  WalletSignerMismatchError,
  WalletSigningError,
  WalletSigningTimeoutError,
  WalletWrongNetworkError,
} from "@/lib/stellar/signer";
import { verifyHashXPreimage } from "@/lib/stellar/hash-x";
import { verifyPreAuthTxHash } from "@/lib/stellar/pre-auth-tx";
import {
  OTHER_ACCOUNT,
  OTHER_VERSION,
  NOTHING_SAVED,
  UNREADABLE,
} from "@/lib/session/decision-snapshot";
import * as userError from "@/lib/utils/user-error";
import { noticeText, type Notice } from "@/lib/i18n/notice";
import { readFileSync } from "node:fs";
import { verifyRevokeAllowanceTransaction } from "@/lib/stellar/verify-revoke-allowance";
import { COSIGN_REFUSED, COSIGN_UNAVAILABLE } from "@/lib/cosign/merge";
import { REFUSED } from "@/lib/cosign/station-checks";
import { CosignArtifactError, type CosignArtifactErrorCode } from "@/lib/cosign/artifact";
import type { PlannedStep, StepStatus, StepType } from "@/types/plan";

const {
  ApiRequestError,
  busyRetryNotice,
  changedAssetsNotice,
  choicesResetNotice,
  closeFailureMessage,
  planRefreshFailure,
  retryWhen,
  reviewResetNotice,
  toUserMessage,
  UserFacingError,
  walletAccountMismatch,
} = userError;

// What every plain-language error reads in English, written out as it read before the copy moved
// to the locale dictionary. Any change to an English sentence fails here.
function english(value: unknown): string {
  return noticeText(value as Notice, "en");
}

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

function step(index: number, type: StepType, status: StepStatus): PlannedStep {
  return {
    index,
    type,
    title: type,
    description: "",
    operationCount: 1,
    estimatedFeeLumens: "0.0000100",
    txXdr: null,
    status,
    txHash: status === "confirmed" ? `hash${index}` : null,
    error: null,
  };
}

const PLANS: Record<string, PlannedStep[]> = {
  none: [step(0, "REMOVE_TRUSTLINES", "failed"), step(1, "MERGE", "pending")],
  partly: [step(0, "REMOVE_TRUSTLINES", "confirmed"), step(1, "MERGE", "failed")],
  merged: [step(0, "REMOVE_TRUSTLINES", "confirmed"), step(1, "MERGE", "confirmed")],
};

const MASTER = "GAXDVZ7DQRDPDHDKNKAUE3EN26KMMGHIPYZEQGJ5UZAN5O4PIPSBVMXR";
const OTHER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const wallet = (code: number, message = "x") => new WalletSigningError(code, VARIAL_ID, message);
const ledger = (status: number | null, name: string | null = null, message = "x", next = false) =>
  new WalletSigningError(-1, LEDGER_WALLET_ID, message, { status, name }, next);

const ERRORS: Record<string, unknown> = {
  signerReleased: new SignerReleasedError(),
  walletTimeout: new WalletSigningTimeoutError(VARIAL_ID, 1000),
  walletDeclined: wallet(-4),
  walletDeclinedCatchAll: wallet(-1, "User declined"),
  walletProblem: wallet(-1),
  walletIncomplete: wallet(-2),
  walletUnsupported: wallet(-3),
  walletUnknownCode: wallet(-9),
  walletLocked: wallet(-2, "Wallet is locked"),
  walletMissing: wallet(-2, "Extension not installed"),
  walletSlow: wallet(-2, "Request timed out"),
  walletOtherNetwork: wallet(-1, "Missing or invalid. request() chainId: stellar:pubnet"),
  ledgerHashOff: ledger(0x6c66),
  ledgerOpenApp: ledger(0x6e00),
  ledgerLocked: ledger(0x5515),
  ledgerBusy: ledger(null, "TransportRaceCondition"),
  ledgerInUse: ledger(null, "TransportInterfaceNotAvailable"),
  ledgerDisconnected: ledger(null, "DisconnectedDevice"),
  ledgerNotChosen: ledger(null, "TransportOpenUserCancelled"),
  ledgerNoWebUsb: ledger(null, null, "Ledger wallets can not be used"),
  ledgerNotLoaded: ledger(null, null, "This address has not been loaded from this ledger"),
  ledgerWrongKey: ledger(null, null, "Invalid signature"),
  ledgerHashNext: ledger(0xb004, null, "x", true),
  ledgerCannotShow: ledger(0xb004),
  ledgerUnknown: ledger(0x1234),
  accountMismatch: new WalletSignerMismatchError(VARIAL_ID, MASTER, OTHER),
  wrongNetwork: new WalletWrongNetworkError(VARIAL_ID, Networks.TESTNET, Networks.PUBLIC),
  wrongNetworkUnknown: new WalletWrongNetworkError(VARIAL_ID, "Other network", Networks.PUBLIC),
  notUsableNetwork: new WalletNotUsableError("network", "testnet"),
  notUsableUnconfirmed: new WalletNotUsableError("network-unconfirmed", "mainnet"),
  notUsableSession: new WalletNotUsableError("session", "testnet"),
  notConverged: new CloseDidNotConvergeError(12, 10, "round_limit"),
  notConvergedEmpty: new CloseDidNotConvergeError(1, 10, "empty_batch"),
  outcomeUnknown: new CloseOutcomeUnknownError({ hash: "a", covers: [], validUntil: null }),
  preAuthInvalid: caught(() => verifyPreAuthTxHash("nope", Networks.TESTNET, MASTER)),
  preimageNotHex: caught(() => verifyHashXPreimage("xyz", MASTER)),
  preimageTooLong: caught(() => verifyHashXPreimage("ab".repeat(65), MASTER)),
  preimageMismatch: caught(() => verifyHashXPreimage("abcd", MASTER)),
  verification: new VerificationError("trustline_not_removal", "raw"),
  failedPlain: new CloseTransactionFailedError(
    { hash: "a", covers: [], validUntil: null },
    "Not enough XLM."
  ),
  failedRaw: new CloseTransactionFailedError(
    { hash: "a", covers: [], validUntil: null },
    "tx_bad_auth"
  ),
  busy: new ApiRequestError(503, "busy"),
  busy1: new ApiRequestError(503, "busy", undefined, undefined, 1),
  busy30: new ApiRequestError(503, "busy", undefined, undefined, 30),
  busy61: new ApiRequestError(503, "busy", undefined, undefined, 61),
  busy3600: new ApiRequestError(503, "busy", undefined, undefined, 3600),
  busySdk: new LumenWipeApiError(503, {}, new Headers({ "Retry-After": "90" })),
  unauthorized: new ApiRequestError(401, "x"),
  forbidden: new ApiRequestError(403, "x"),
  notFound: new ApiRequestError(404, "x"),
  tooMany: new ApiRequestError(429, "x"),
  tooMany30: new ApiRequestError(429, "x", undefined, "rate_limited", 30),
  tooManyToday: new ApiRequestError(429, "x", undefined, "rate_limited", 23_400),
  badPlain: new ApiRequestError(400, "Choose a destination first."),
  badRaw: new ApiRequestError(422, "TypeError: x"),
  teapot: new ApiRequestError(418, "x"),
  server: new ApiRequestError(500, "x"),
  sdkNotFound: new LumenWipeApiError(404, {}),
  sdkServer: new LumenWipeApiError(500, {}),
  timeout: new LumenWipeTimeoutError(1000),
  offline: new TypeError("Failed to fetch"),
  unknown: new Error("something raw"),
};

interface RevokeVector {
  name: string;
  verdict: "accept" | "reject";
  nowSeconds: number;
  input: {
    unsignedXdr: string;
    networkPassphrase: string;
    expected: { owner: string; token: string; spender: string };
  };
}

const REVOKE_VECTORS: RevokeVector[] = JSON.parse(
  readFileSync(
    new URL("../../../../packages/verify/vectors/revoke-allowance-v1.json", import.meta.url),
    "utf8"
  )
).vectors;

const ARTIFACT_CODES: CosignArtifactErrorCode[] = [
  "too_large",
  "not_json",
  "unknown_field",
  "missing_field",
  "duplicate_field",
  "wrong_type",
  "unknown_format",
  "unknown_version",
  "unknown_direction",
  "wrong_direction",
  "unknown_network",
  "invalid_account",
  "invalid_envelope",
  "fee_bump",
  "request_signed",
  "response_unsigned",
];

const CONTEXTS = ["analyze", "review", "execute", "wallet", "generic"] as const;

let errorSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => errorSpy.mockRestore());

function produced(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, err] of Object.entries(ERRORS)) {
    out[`toUserMessage.${name}`] = english(toUserMessage(err, "execute"));
  }
  for (const context of CONTEXTS) {
    out[`fallback.${context}`] = english(toUserMessage(new Error("raw"), context));
    out[`teapot.${context}`] = english(toUserMessage(new ApiRequestError(418, "x"), context));
  }
  out["wallet.declined"] = english(toUserMessage(new Error("User rejected"), "wallet"));
  out["wallet.locked"] = english(toUserMessage(new Error("locked"), "wallet"));
  out["wallet.missing"] = english(toUserMessage(new Error("no wallet"), "wallet"));
  out["wallet.slow"] = english(toUserMessage(new Error("timed out"), "wallet"));
  for (const seconds of [undefined, 0, 1, 2, 59, 60, 61, 120, 7200]) {
    out[`retryWhen.${String(seconds)}`] = english(retryWhen(seconds));
  }
  for (const seconds of [0, 1, 5]) out[`busyRetry.${seconds}`] = english(busyRetryNotice(seconds));
  out.walletAccountMismatch = english(walletAccountMismatch(OTHER, MASTER));
  for (const [name, reason] of Object.entries({
    UNREADABLE,
    OTHER_VERSION,
    OTHER_ACCOUNT,
    NOTHING_SAVED,
  } as const)) {
    out[`reviewReset.${name}`] = english(reviewResetNotice(reason));
    out[`choicesReset.${name}`] = english(choicesResetNotice(reason));
  }
  out.changedAssets = english(changedAssetsNotice(["USDC", "AQUA"]));
  out["planRefresh.busy"] = english(planRefreshFailure(ERRORS.busy30));
  out["planRefresh.api"] = english(planRefreshFailure(new ApiRequestError(409, "x")));
  out["planRefresh.offline"] = english(planRefreshFailure(new TypeError("x")));
  for (const name of [
    "WALLET_TIMED_OUT",
    "KEPT_ROUND_DECLINED",
    "KEPT_ROUND_TIMED_OUT",
    "PENDING_ROUND_EXPIRED",
    "SIGNER_RELEASED",
    "CLOCK_HINT",
    "UNCONFIRMED_NOTICE",
    "STILL_UNCONFIRMED_NOTICE",
    "CLOSE_FINISHED_NOTICE",
    "REVIEW_RESTORED",
    "CHOICES_RESTORED",
    "CLOSE_CHOICES_RESTORED",
    "CONFIRMATIONS_ASKED_AGAIN",
    "GONE_RECORD_CLEARED",
    "CLOSE_INTERRUPTED",
    "HASH_NOT_KEPT",
    "SIGNED_NOT_APPROVED",
    "NO_NEW_SIGNATURE",
    "OUTCOME_HELD",
    "CONFIRM_HELD",
    "CONFIRM_UNCHECKED",
    "CONFIRM_NOT_SAVED",
    "CONFIRM_SAVE_FAILED",
    "PLAN_REFRESH_FAILED",
    "PLAN_REFRESH_UNUSABLE",
    "PLAN_NEEDS_ANSWERS",
    "PLAN_REVIEW_LEFT",
    "PLAN_FLOOR_MISSING",
    "PLAN_FEES_UNREADABLE",
    "PLAN_NOT_COMPARABLE",
    "PLAN_HOLDINGS_CHANGED",
    "PROGRESS_NOT_SAVED",
    "NO_MERGE_CONFIRMED",
    "CHECK_FAILED_NOTICE",
    "PREIMAGE_EXPOSED",
    "DEFI_CONFIRMATION_NEEDED",
  ] as const) {
    out[`const.${name}`] = english(userError[name]);
  }
  for (const vector of REVOKE_VECTORS.filter((v) => v.verdict === "reject")) {
    const { unsignedXdr, networkPassphrase, expected } = vector.input;
    const err = caught(() =>
      verifyRevokeAllowanceTransaction(unsignedXdr, networkPassphrase, expected, vector.nowSeconds)
    );
    out[`revoke.${vector.name}`] = english(toUserMessage(err, "execute"));
  }
  for (const reason of Object.values(COSIGN_REFUSED)) {
    out[`cosignRefused.${reason}`] = english({ key: "cosignRefused", params: { reason } });
  }
  for (const reason of Object.values(COSIGN_UNAVAILABLE)) {
    out[`cosignUnavailable.${reason}`] = english({ key: "cosignUnavailable", params: { reason } });
  }
  for (const reason of Object.values(REFUSED)) {
    out[`stationRefused.${reason}`] = english({ key: "stationRefused", params: { reason } });
  }
  for (const code of ARTIFACT_CODES) {
    out[`cosignFile.${code}`] = english(toUserMessage(new CosignArtifactError(code), "wallet"));
  }
  for (const key of [
    "preimageKeepsSigner",
    "thresholdsNotReset",
    "masterMustSign",
    "preAuthFeeBump",
    "preAuthHashMismatch",
    "sponsorFeeFailed",
    "sponsorNoTransaction",
    "submitFailed",
    "submitUnconfirmed",
    "networkConnectFailed",
    "walletKitLoadFailed",
    "pollarLoadFailed",
    "ownerWalletNeeded",
    "ownerKeyMismatch",
    "noTransactionToSign",
    "signerAddedNothing",
    "allowancesReadFailed",
    "cosignedMismatch",
    "relayNoSignature",
    "sponsorNoFeeBump",
    "sponsoredMismatch",
    "sponsorDroppedSignature",
    "sponsorNoSignature",
    "noTimeLimit",
    "stepStillRunning",
    "missingInputs",
  ] as const) {
    out[`key.${key}`] = english({ key });
  }
  out["key.mayBeOnNetwork"] = english({ key: "mayBeOnNetwork", params: { hash: "abc123" } });
  const failures: Record<string, unknown> = {
    declined: ERRORS.walletDeclined,
    verification: ERRORS.verification,
    timeout: ERRORS.walletTimeout,
    hashNotKept: new UserFacingError(userError.HASH_NOT_KEPT),
    refusedPlain: new ApiRequestError(422, "Not enough XLM."),
    gone: new ApiRequestError(404, "gone", undefined, "account_not_found"),
    defi: new ApiRequestError(422, "x", undefined, "defi_positions_unavailable"),
  };
  for (const [name, err] of Object.entries(failures)) {
    for (const [planName, plan] of Object.entries(PLANS)) {
      for (const stage of ["before-submit", "submitted", "refused"] as const) {
        const key = `close.${name}.${planName}.${stage}`;
        out[key] = english(closeFailureMessage(err, stage, plan));
        if (stage === "refused") {
          out[`${key}.preimage`] = english(closeFailureMessage(err, stage, plan, true));
          out[`${key}.clock`] = english(closeFailureMessage(err, stage, plan, false, true));
        }
      }
    }
  }
  return out;
}

const EXPECTED: Record<string, string> = {
  "key.preimageKeepsSigner":
    "This transaction was not signed or sent. This preimage can't be used for this step: the step doesn't remove its signer, so the preimage would stay valid on the account once it is published. This step needs another signer.",
  "key.thresholdsNotReset":
    "Nothing was submitted and your funds stay where they are. This step removes signers without resetting the account's thresholds, so the master key alone could not act on the account afterwards.",
  "key.masterMustSign":
    "Nothing was submitted and your funds stay where they are. This step must include the account's master key, because the other signers are removed before the merge.",
  "key.preAuthFeeBump":
    "A fee-bump transaction cannot be used here - paste the inner transaction you pre-authorized.",
  "key.preAuthHashMismatch":
    "This transaction's hash does not match the pre-auth-tx signer's key. Double-check you pasted the exact transaction you pre-authorized for this close.",
  "key.sponsorFeeFailed": "Failed to obtain a sponsored fee for this transaction.",
  "key.sponsorNoTransaction": "The sponsor endpoint returned no transaction.",
  "key.submitFailed": "Failed to submit the transaction.",
  "key.submitUnconfirmed":
    "The transaction was submitted but we could not confirm it. Check your account before trying again.",
  "key.networkConnectFailed": "Failed to connect to the Stellar network. Please try again.",
  "key.walletKitLoadFailed":
    "The wallet connection could not load. Check your connection and try again.",
  "key.pollarLoadFailed":
    "Google, GitHub and email sign-in could not load. Check your connection and try again.",
  "key.ownerWalletNeeded": "Connect the wallet that owns this account first.",
  "key.ownerKeyMismatch": "That secret key does not match the account this allowance belongs to.",
  "key.noTransactionToSign": "The server returned no transaction to sign.",
  "key.signerAddedNothing": "The signer did not add a signature.",
  "key.allowancesReadFailed": "Failed to read allowances for this account.",
  "key.cosignedMismatch": "The co-signed transaction does not match what you approved.",
  "key.relayNoSignature": "The intermediate account did not add its signature.",
  "key.sponsorNoFeeBump": "The sponsor did not return a fee-bump transaction.",
  "key.sponsoredMismatch": "The sponsored transaction does not match what you approved.",
  "key.sponsorDroppedSignature": "The sponsor dropped a signature already on this transaction.",
  "key.sponsorNoSignature": "The sponsor did not add its signature.",
  "key.noTimeLimit": "This transaction has no time limit, so it was not sent. Nothing changed.",
  "key.stepStillRunning":
    "Another step of this close is still running. Wait for it to finish, then try again.",
  "key.missingInputs": "Missing account or destination.",
  "key.mayBeOnNetwork":
    "This transaction may already be on the network. Look up abc123 on an explorer before trying again.",
  "toUserMessage.signerReleased":
    "Signing stopped because the signer was cleared. Enter or connect a signer to continue.",
  "toUserMessage.walletTimeout":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key.",
  "toUserMessage.walletDeclined":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue.",
  "toUserMessage.walletDeclinedCatchAll":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue.",
  "toUserMessage.walletProblem":
    "Your wallet ran into a problem and did not sign. Open it, check it's unlocked, then try again.",
  "toUserMessage.walletIncomplete":
    "Your wallet could not complete the request and did not sign. Open it and try again.",
  "toUserMessage.walletUnsupported":
    "Your wallet can't sign this transaction. Change to another wallet or your secret key, then try again.",
  "toUserMessage.walletUnknownCode":
    "We couldn't reach your wallet. Make sure it's unlocked and try again.",
  "toUserMessage.walletLocked": "Your wallet is locked. Unlock it and try again.",
  "toUserMessage.walletMissing":
    "We couldn't find your wallet. Make sure the extension is installed and connected, then try again.",
  "toUserMessage.walletSlow": "Your wallet didn't respond in time. Open it, then try again.",
  "toUserMessage.walletOtherNetwork":
    "Your wallet is connected on the other network. Disconnect it, then connect it again here.",
  "toUserMessage.ledgerHashOff":
    "Turn on Blind signing in the Stellar app's settings on your Ledger, then try again. This transaction was not signed.",
  "toUserMessage.ledgerOpenApp": "Open the Stellar app on your Ledger, then try again.",
  "toUserMessage.ledgerLocked": "Unlock your Ledger and open the Stellar app, then try again.",
  "toUserMessage.ledgerBusy":
    "Your Ledger is still busy with an earlier request. Finish or reject it on the device, then try again.",
  "toUserMessage.ledgerInUse":
    "Another app or tab is using your Ledger. Close Ledger Live or the other tab, then try again.",
  "toUserMessage.ledgerDisconnected":
    "Your Ledger was disconnected. Plug it in, open the Stellar app, then try again.",
  "toUserMessage.ledgerNotChosen":
    "No Ledger was chosen in the browser's device prompt. Plug in your Ledger, open the Stellar app, then try again.",
  "toUserMessage.ledgerNoWebUsb":
    "This browser can't reach a Ledger over USB. Use Chrome or Edge on a computer, then try again.",
  "toUserMessage.ledgerNotLoaded":
    "This account is not loaded from your Ledger in this browser. Disconnect, connect your Ledger again and choose the account, then try again.",
  "toUserMessage.ledgerWrongKey":
    "Your Ledger signed with a different key than this account's, so nothing was used. Check that this is the device, and the passphrase, that hold this account, then try again.",
  "toUserMessage.ledgerHashNext":
    "Your Ledger could not show this whole transaction, so it was not signed. Try again to sign it by its hash: before you approve, check that the hash on the device starts and ends with the characters shown here. Blind signing must be on in the Stellar app's settings.",
  "toUserMessage.ledgerCannotShow":
    "Your Ledger could not show this transaction, so it was not signed. Update the Stellar app on the device with Ledger Live, or sign with another wallet or your secret key.",
  "toUserMessage.ledgerUnknown":
    "Your wallet ran into a problem and did not sign. Open it, check it's unlocked, then try again.",
  "toUserMessage.accountMismatch":
    "Your wallet signed with a different account (GBRP…OX2H). Switch your wallet to GAXD…VMXR, or disconnect it and choose a wallet that holds one of this account's signers.",
  "toUserMessage.wrongNetwork":
    "Your wallet signed for a different network than this page. Switch your wallet to TESTNET and try again.",
  "toUserMessage.wrongNetworkUnknown":
    "Your wallet signed for a different network than this page. Switch your wallet to this page's network and try again.",
  "toUserMessage.notUsableNetwork":
    "Your wallet is now on a different network than this page, so the wallet was not asked to sign. Switch it to TESTNET, then retry.",
  "toUserMessage.notUsableUnconfirmed":
    "Your wallet's network needs confirming again, so the wallet was not asked to sign. Confirm it is set to MAINNET, then retry.",
  "toUserMessage.notUsableSession":
    "Your wallet session changed before this signature, so the wallet was not asked to sign. Reconnect your wallet, then retry.",
  "toUserMessage.notConverged":
    "The close needed more steps than expected (12 of at most 10). Check your account, then try again - the close picks up where it stopped.",
  "toUserMessage.notConvergedEmpty":
    "The close stopped because the service reported more steps but had nothing to sign. Check your account, then try again - the close picks up where it stopped.",
  "toUserMessage.outcomeUnknown":
    "This transaction is not confirmed yet. Your account may already be closed, so check again before doing anything else.",
  "toUserMessage.preAuthInvalid":
    "This does not look like a valid transaction. Paste the exact XDR you pre-authorized.",
  "toUserMessage.preimageNotHex":
    "Enter the preimage as a hex-encoded value (0-9, a-f), with an even number of characters.",
  "toUserMessage.preimageTooLong": "The preimage is too long - it must be at most 64 bytes.",
  "toUserMessage.preimageMismatch":
    "This preimage does not hash to the signer's key. Double-check what you entered.",
  "toUserMessage.verification":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening.",
  "toUserMessage.failedPlain": "Not enough XLM.",
  "toUserMessage.failedRaw":
    "The close could not be completed. Check your account if you're unsure what happened, then try again - the close picks up where it stopped.",
  "toUserMessage.busy":
    "The service LumenWipe reads the Stellar network through is busy or not answering right now. This is not a problem with your connection. Try again in a moment.",
  "toUserMessage.busy1":
    "The service LumenWipe reads the Stellar network through is busy or not answering right now. This is not a problem with your connection. Try again in about 1 second.",
  "toUserMessage.busy30":
    "The service LumenWipe reads the Stellar network through is busy or not answering right now. This is not a problem with your connection. Try again in about 30 seconds.",
  "toUserMessage.busy61":
    "The service LumenWipe reads the Stellar network through is busy or not answering right now. This is not a problem with your connection. Try again in about 2 minutes.",
  "toUserMessage.busy3600":
    "The service LumenWipe reads the Stellar network through is busy or not answering right now. This is not a problem with your connection. Try again in about 60 minutes.",
  "toUserMessage.busySdk":
    "The service LumenWipe reads the Stellar network through is busy or not answering right now. This is not a problem with your connection. Try again in about 2 minutes.",
  "toUserMessage.unauthorized":
    "The service couldn't authorize this request. Please try again shortly.",
  "toUserMessage.forbidden":
    "The service couldn't authorize this request. Please try again shortly.",
  "toUserMessage.notFound":
    "We couldn't find that on this network. Check the address and the selected network.",
  "toUserMessage.tooMany": "Too many requests right now. Try again in a moment.",
  "toUserMessage.tooMany30": "Too many requests right now. Try again in about 30 seconds.",
  "toUserMessage.tooManyToday":
    "The daily limit for these requests has been reached. Try again in about 7 hours.",
  "toUserMessage.badPlain": "Choose a destination first.",
  "toUserMessage.badRaw":
    "The close could not be completed. Check your account if you're unsure what happened, then try again - the close picks up where it stopped.",
  "toUserMessage.teapot":
    "The close could not be completed. Check your account if you're unsure what happened, then try again - the close picks up where it stopped.",
  "toUserMessage.server": "The service is temporarily unavailable. Please try again in a moment.",
  "toUserMessage.sdkNotFound":
    "We couldn't find that on this network. Check the address and the selected network.",
  "toUserMessage.sdkServer":
    "The service is temporarily unavailable. Please try again in a moment.",
  "toUserMessage.timeout": "The service is temporarily unavailable. Please try again in a moment.",
  "toUserMessage.offline":
    "We couldn't reach the service. Please check your connection and try again.",
  "toUserMessage.unknown":
    "The close could not be completed. Check your account if you're unsure what happened, then try again - the close picks up where it stopped.",
  "fallback.analyze": "We couldn't analyze this account right now. Please try again.",
  "teapot.analyze": "We couldn't analyze this account right now. Please try again.",
  "fallback.review":
    "We couldn't prepare this step. Please go back, check your details and try again.",
  "teapot.review":
    "We couldn't prepare this step. Please go back, check your details and try again.",
  "fallback.execute":
    "The close could not be completed. Check your account if you're unsure what happened, then try again - the close picks up where it stopped.",
  "teapot.execute":
    "The close could not be completed. Check your account if you're unsure what happened, then try again - the close picks up where it stopped.",
  "fallback.wallet": "We couldn't reach your wallet. Make sure it's unlocked and try again.",
  "teapot.wallet": "We couldn't reach your wallet. Make sure it's unlocked and try again.",
  "fallback.generic": "Something went wrong. Please try again.",
  "teapot.generic": "Something went wrong. Please try again.",
  "wallet.declined":
    "You declined the connection request in your wallet, so it was not connected. Approve it when you're ready to continue.",
  "wallet.locked": "Your wallet is locked. Unlock it and try again.",
  "wallet.missing":
    "We couldn't find your wallet. Make sure the extension is installed and connected, then try again.",
  "wallet.slow": "Your wallet didn't respond in time. Open it, then try again.",
  "retryWhen.undefined": "Try again in a moment.",
  "retryWhen.0": "Try again in a moment.",
  "retryWhen.1": "Try again in about 1 second.",
  "retryWhen.2": "Try again in about 2 seconds.",
  "retryWhen.59": "Try again in about 59 seconds.",
  "retryWhen.60": "Try again in about 1 minute.",
  "retryWhen.61": "Try again in about 2 minutes.",
  "retryWhen.120": "Try again in about 2 minutes.",
  "retryWhen.7200": "Try again in about 2 hours.",
  "busyRetry.0":
    "The service LumenWipe reads the Stellar network through is busy or not answering right now. This is not a problem with your connection. LumenWipe will try again on its own now.",
  "busyRetry.1":
    "The service LumenWipe reads the Stellar network through is busy or not answering right now. This is not a problem with your connection. LumenWipe will try again on its own in about 1 second.",
  "busyRetry.5":
    "The service LumenWipe reads the Stellar network through is busy or not answering right now. This is not a problem with your connection. LumenWipe will try again on its own in about 5 seconds.",
  walletAccountMismatch:
    "Your wallet signed with a different account (GBRP…OX2H). Switch your wallet to GAXD…VMXR, or disconnect it and choose a wallet that holds one of this account's signers.",
  "reviewReset.UNREADABLE":
    "Your review was reset because the page was reloaded: this tab's saved choices could not be read. Make your choices again, then continue to review.",
  "choicesReset.UNREADABLE":
    "Your choices were reset because this tab's saved choices could not be read. Make them again before you continue.",
  "reviewReset.OTHER_VERSION":
    "Your review was reset because the page was reloaded: this tab's saved choices are from another version of LumenWipe. Make your choices again, then continue to review.",
  "choicesReset.OTHER_VERSION":
    "Your choices were reset because this tab's saved choices are from another version of LumenWipe. Make them again before you continue.",
  "reviewReset.OTHER_ACCOUNT":
    "Your review was reset because the page was reloaded: this tab's saved choices are for another account. Make your choices again, then continue to review.",
  "choicesReset.OTHER_ACCOUNT":
    "Your choices were reset because this tab's saved choices are for another account. Make them again before you continue.",
  "reviewReset.NOTHING_SAVED":
    "Your review was reset because the page was reloaded: this tab had no saved choices to restore. Make your choices again, then continue to review.",
  "choicesReset.NOTHING_SAVED":
    "Your choices were reset because this tab had no saved choices to restore. Make them again before you continue.",
  changedAssets:
    "These assets changed since you chose what to do with them, so they need an answer again: USDC, AQUA.",
  "planRefresh.busy":
    "The plan could not be checked again because the service LumenWipe reads the Stellar network through is busy or not answering, so signing has not started. This is not a problem with your connection. Try again in about 30 seconds.",
  "planRefresh.api":
    "The plan could not be checked again just now, so signing has not started. Try again in a moment.",
  "planRefresh.offline":
    "The plan could not be checked again just now, so signing has not started. Check your connection and try again.",
  "const.WALLET_TIMED_OUT":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key.",
  "const.KEPT_ROUND_DECLINED":
    "You declined the request in your wallet, so this transaction was not sent. The signatures already collected on it are kept: sign again or connect another signer to continue.",
  "const.KEPT_ROUND_TIMED_OUT":
    "Your wallet didn't respond in time, so this transaction was not sent. The signatures already collected on it are kept. Close the earlier prompt in your wallet before you sign again: a signature given there now will not be used.",
  "const.PENDING_ROUND_EXPIRED":
    "The partly signed transaction expired before it had enough signing weight, so it was not sent. Retry to build a new transaction: each signer will be asked to sign it again.",
  "const.SIGNER_RELEASED":
    "Signing stopped because the signer was cleared. Enter or connect a signer to continue.",
  "const.CLOCK_HINT": "If this keeps happening, check that your device's clock is set correctly.",
  "const.UNCONFIRMED_NOTICE":
    "This transaction is not confirmed yet, and your account may already be closed. Check again before doing anything else.",
  "const.STILL_UNCONFIRMED_NOTICE":
    "Still not confirmed. The network has no answer for this transaction yet, so check again in a moment.",
  "const.CLOSE_FINISHED_NOTICE":
    "This close is finished: the merge you signed is confirmed on the network.",
  "const.REVIEW_RESTORED":
    "The page was reloaded, so the plan is being built again from your account as it is now. Your choices for this account were kept in this tab: check them, then continue to review.",
  "const.CHOICES_RESTORED":
    "Your earlier choices for this account were kept in this tab. Check them before you continue.",
  "const.CLOSE_CHOICES_RESTORED":
    "Your answers from the close you started were kept in this browser. Check them before you continue. Confirmations are never kept: confirm the destination again, and any other confirmation the close needs is asked again below.",
  "const.CONFIRMATIONS_ASKED_AGAIN":
    "Confirmations that give value up are not kept across a reload: any DeFi position check and any position left behind is asked again below.",
  "const.GONE_RECORD_CLEARED":
    "This account no longer exists on the network, so this browser's saved record of a close for it was removed. Look the account up on an explorer to see what happened to it.",
  "const.CLOSE_INTERRUPTED":
    "This close was interrupted because another account was started in this tab, so nothing more was sent for it.",
  "const.HASH_NOT_KEPT":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again.",
  "const.SIGNED_NOT_APPROVED": "The signed transaction does not match what you approved.",
  "const.NO_NEW_SIGNATURE":
    "This signer didn't add a new signature. If you already signed with this key, connect a different signer.",
  "const.OUTCOME_HELD":
    "This account has a transaction whose outcome is unknown, and a revoke would use the same sequence number, so nothing was signed or sent. Open the close page on this network and choose Check again first.",
  "const.CONFIRM_HELD":
    "This account has a transaction whose outcome is unknown, so this plan was not started. Open the start page on this network and choose Check again first.",
  "const.CONFIRM_UNCHECKED":
    "The saved state of this close could not be checked, so this plan was not started. Try again.",
  "const.CONFIRM_NOT_SAVED":
    "This close is no longer the one open in this tab, so it was not saved and this confirm did not start it. Review the plan again before you continue.",
  "const.CONFIRM_SAVE_FAILED":
    "This browser could not save the close, so this confirm did not start it. A close needs this browser's storage to keep track of any transaction whose outcome is not known yet. Allow this site to store data, then try again.",
  "const.PLAN_REFRESH_FAILED":
    "The plan could not be checked again just now, so signing has not started. Check your connection and try again.",
  "const.PLAN_REFRESH_UNUSABLE":
    "The plan could not be checked again just now, so signing has not started. Try again in a moment.",
  "const.PLAN_NEEDS_ANSWERS":
    "Something on the account changed and needs an answer before this close can go on. Go back to decide what happens to it.",
  "const.PLAN_REVIEW_LEFT":
    "The review changed while the plan was being checked, so signing has not started. Review the plan again before you continue.",
  "const.PLAN_FLOOR_MISSING":
    "A swap in this plan has no minimum amount recorded, so what it delivers cannot be checked. Go back to choose again what happens to that asset.",
  "const.PLAN_FEES_UNREADABLE":
    "The plan's network fees could not be read, so signing has not started. Try again in a moment.",
  "const.PLAN_NOT_COMPARABLE":
    "This plan could not be compared with the one you reviewed. Go back to decide, then review it again.",
  "const.PLAN_HOLDINGS_CHANGED":
    "What the account holds changed since this plan was prepared, so its choices need to be made again. Go back to decide what happens to each item.",
  "const.PROGRESS_NOT_SAVED":
    "This browser could not save the progress of this close. Signing goes on, but if this page is lost the start page may not show how far the close got.",
  "const.NO_MERGE_CONFIRMED":
    "The service reported this close as finished, but no confirmed transaction merged this account, so it is not closed. Look the account up on an explorer, then try again.",
  "const.CHECK_FAILED_NOTICE":
    "That transaction failed on the network. Look at your account on an explorer, then resume the close.",
  "const.PREIMAGE_EXPOSED":
    "That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "const.DEFI_CONFIRMATION_NEEDED":
    "Retrying will not get past this. To continue, leave this page, analyze the account again and confirm what its trustlines are for.",
  "revoke.never-expires":
    "This transaction never expires, so it could be submitted long after you approved it.",
  "revoke.valid-past-fifteen-minutes":
    "This transaction stays valid for far longer than a revocation needs.",
  "revoke.transaction-source-not-owner":
    "This transaction is not sourced from the account being revoked for.",
  "revoke.carries-memo": "This transaction carries a memo, which a revocation never needs.",
  "revoke.memo-not-valid-text":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening.",
  "revoke.fee-above-cap": "This transaction's fee is higher than a revocation should ever need.",
  "revoke.two-operations": "This transaction has 2 operations; a revocation has exactly one.",
  "revoke.operation-source-not-owner":
    "The operation does not act as the account being revoked for.",
  "revoke.not-a-contract-call": "This transaction does not invoke a contract.",
  "revoke.other-token": "This transaction does not touch the expected token contract.",
  "revoke.calls-transfer": "This transaction does not call approve, so it is not a revocation.",
  "revoke.non-zero-amount":
    "This transaction does not revoke the expected spender's allowance on this token.",
  "revoke.other-spender":
    "This transaction does not revoke the expected spender's allowance on this token.",
  "revoke.three-arguments":
    "This transaction does not revoke the expected spender's allowance on this token.",
  "revoke.address-credentials":
    "This transaction authorizes more than the account's own revocation.",
  "revoke.nested-authorization":
    "This transaction authorizes a nested call, which a plain revocation never needs.",
  "revoke.muxed-address-argument":
    "This transaction references an address form that cannot be verified.",
  "revoke.foreign-account-argument":
    "This transaction references an account other than the one being revoked for.",
  "revoke.foreign-contract-argument":
    "This transaction references a contract other than the token or the spender.",
  "cosignRefused.otherAccount": "This response is for another account or network.",
  "cosignRefused.otherRound":
    "This response is for another transaction. Ask the cosigner to sign the current request.",
  "cosignRefused.unknownKey":
    "This response carries a signature that is not from one of this account's signers, so none of it was used.",
  "cosignRefused.duplicate":
    "This response repeats a signature that is already collected, so none of it was used.",
  "cosignRefused.tooMany": "This step cannot carry that many signatures.",
  "cosignRefused.impossible":
    "These signatures cannot be combined: with the master key's signature required on this step, one of them would go unused, which the network refuses. Rebuild the step and collect signatures from cosigners whose keys reach the signing weight with the master key only when all of them sign. If no set of this account's keys does that, the account cannot be closed this way.",
  "cosignRefused.signersChanged":
    "This account's signers changed since this step was built. Rebuild the step.",
  "cosignUnavailable.notPinned": "This step was not checked in a way another device can rely on.",
  "cosignUnavailable.notNormalization":
    "Only the step that removes the other signers can be signed on another device.",
  "cosignUnavailable.noMaster": "Sign this step with the master key here first, then export it.",
  "cosignUnavailable.expiring":
    "This step expires too soon to be signed on another device. Rebuild it.",
  "stationRefused.network": "This request is for another network.",
  "stationRefused.account": "This request is for another account.",
  "stationRefused.sequence": "This transaction can no longer be used.",
  "stationRefused.expiresSoon": "This request expires too soon. Ask for a new one.",
  "stationRefused.notYetValid": "This request is not valid yet. Ask for a new one.",
  "stationRefused.notNormalization": "This step cannot be signed on another device.",
  "stationRefused.closeBlocked":
    "This account has a setting that permanently stops it from being closed, so this step cannot be signed here.",
  "stationRefused.masterWeightZero":
    "The master key on this account has weight 0. Removing the other signers would leave no key able to act on the account, so this step cannot be signed.",
  "stationRefused.unreachable":
    "This account's signers cannot reach the weight this step needs, so it can never be completed. Do not sign.",
  "stationRefused.fingerprint":
    "The characters do not match. Do not sign. Check them with the initiator.",
  "stationRefused.notSigner": "This key is not one of the account's signers.",
  "stationRefused.tooLittleTime": "Too little time is left. Ask for a new request.",
  "stationRefused.notApproved": "The signed transaction does not match what you approved.",
  "stationRefused.alreadySigned": "This request already carries signatures. Ask for a new one.",
  "cosignFile.too_large": "This file is too large to be a LumenWipe cosign file.",
  "cosignFile.not_json": "This is not a LumenWipe cosign file.",
  "cosignFile.unknown_field": "This cosign file has a field LumenWipe does not accept.",
  "cosignFile.missing_field": "This cosign file is missing a field.",
  "cosignFile.duplicate_field": "This cosign file repeats a field.",
  "cosignFile.wrong_type": "This cosign file has a field of the wrong kind.",
  "cosignFile.unknown_format": "This is not a LumenWipe cosign file.",
  "cosignFile.unknown_version": "This cosign file is from a version LumenWipe does not support.",
  "cosignFile.unknown_direction": "This cosign file is neither a request nor a response.",
  "cosignFile.wrong_direction":
    "This is a cosign file of the other kind. Check which file you imported.",
  "cosignFile.unknown_network": "This cosign file names a network LumenWipe does not support.",
  "cosignFile.invalid_account": "This cosign file does not name a valid Stellar account.",
  "cosignFile.invalid_envelope": "This cosign file does not hold a readable transaction.",
  "cosignFile.fee_bump": "This cosign file holds a fee-bump transaction, which cannot be cosigned.",
  "cosignFile.request_signed": "This request already carries signatures. Ask for a new one.",
  "cosignFile.response_unsigned": "This response carries no signature.",
  "close.declined.none.before-submit":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. It is safe to retry.",
  "close.declined.none.submitted":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice.",
  "close.declined.none.refused":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. Its operations did not take effect, so it is safe to retry.",
  "close.declined.none.refused.preimage":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.declined.none.refused.clock":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. Its operations did not take effect, so it is safe to retry. If this keeps happening, check that your device's clock is set correctly.",
  "close.declined.partly.before-submit":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. It is safe to retry.",
  "close.declined.partly.submitted":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice.",
  "close.declined.partly.refused":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Its operations did not take effect, so it is safe to retry.",
  "close.declined.partly.refused.preimage":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.declined.partly.refused.clock":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Its operations did not take effect, so it is safe to retry. If this keeps happening, check that your device's clock is set correctly.",
  "close.declined.merged.before-submit":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. 2 of 2 plan steps are already confirmed, so your account is closed.",
  "close.declined.merged.submitted":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. 2 of 2 plan steps are already confirmed, so your account is closed. The last transaction could not be confirmed, so check it on the explorer.",
  "close.declined.merged.refused":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. 2 of 2 plan steps are already confirmed, so your account is closed. Its operations did not take effect.",
  "close.declined.merged.refused.preimage":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. 2 of 2 plan steps are already confirmed, so your account is closed. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.declined.merged.refused.clock":
    "You declined the request in your wallet. This transaction was not signed or sent - approve it when you're ready to continue. 2 of 2 plan steps are already confirmed, so your account is closed. Its operations did not take effect. If this keeps happening, check that your device's clock is set correctly.",
  "close.verification.none.before-submit":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. It is safe to retry.",
  "close.verification.none.submitted":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice.",
  "close.verification.none.refused":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. Its operations did not take effect, so it is safe to retry.",
  "close.verification.none.refused.preimage":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.verification.none.refused.clock":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. Its operations did not take effect, so it is safe to retry. If this keeps happening, check that your device's clock is set correctly.",
  "close.verification.partly.before-submit":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. It is safe to retry.",
  "close.verification.partly.submitted":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice.",
  "close.verification.partly.refused":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Its operations did not take effect, so it is safe to retry.",
  "close.verification.partly.refused.preimage":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.verification.partly.refused.clock":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Its operations did not take effect, so it is safe to retry. If this keeps happening, check that your device's clock is set correctly.",
  "close.verification.merged.before-submit":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. 2 of 2 plan steps are already confirmed, so your account is closed.",
  "close.verification.merged.submitted":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. 2 of 2 plan steps are already confirmed, so your account is closed. The last transaction could not be confirmed, so check it on the explorer.",
  "close.verification.merged.refused":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. 2 of 2 plan steps are already confirmed, so your account is closed. Its operations did not take effect.",
  "close.verification.merged.refused.preimage":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. 2 of 2 plan steps are already confirmed, so your account is closed. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.verification.merged.refused.clock":
    "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening. 2 of 2 plan steps are already confirmed, so your account is closed. Its operations did not take effect. If this keeps happening, check that your device's clock is set correctly.",
  "close.timeout.none.before-submit":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. It is safe to retry.",
  "close.timeout.none.submitted":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice.",
  "close.timeout.none.refused":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. Its operations did not take effect, so it is safe to retry.",
  "close.timeout.none.refused.preimage":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.timeout.none.refused.clock":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. Its operations did not take effect, so it is safe to retry. If this keeps happening, check that your device's clock is set correctly.",
  "close.timeout.partly.before-submit":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. It is safe to retry.",
  "close.timeout.partly.submitted":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice.",
  "close.timeout.partly.refused":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Its operations did not take effect, so it is safe to retry.",
  "close.timeout.partly.refused.preimage":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.timeout.partly.refused.clock":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Its operations did not take effect, so it is safe to retry. If this keeps happening, check that your device's clock is set correctly.",
  "close.timeout.merged.before-submit":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. 2 of 2 plan steps are already confirmed, so your account is closed.",
  "close.timeout.merged.submitted":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. 2 of 2 plan steps are already confirmed, so your account is closed. The last transaction could not be confirmed, so check it on the explorer.",
  "close.timeout.merged.refused":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. 2 of 2 plan steps are already confirmed, so your account is closed. Its operations did not take effect.",
  "close.timeout.merged.refused.preimage":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. 2 of 2 plan steps are already confirmed, so your account is closed. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.timeout.merged.refused.clock":
    "Your wallet didn't respond in time, so this transaction was not signed or sent. Close the earlier prompt in your wallet before you try again: a signature given there now will not be used. You can also change wallet or key. 2 of 2 plan steps are already confirmed, so your account is closed. Its operations did not take effect. If this keeps happening, check that your device's clock is set correctly.",
  "close.hashNotKept.none.before-submit":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. No new transaction was sent. It is safe to retry.",
  "close.hashNotKept.none.submitted":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice.",
  "close.hashNotKept.none.refused":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. Its operations did not take effect, so it is safe to retry.",
  "close.hashNotKept.none.refused.preimage":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.hashNotKept.none.refused.clock":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. Its operations did not take effect, so it is safe to retry. If this keeps happening, check that your device's clock is set correctly.",
  "close.hashNotKept.partly.before-submit":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. No new transaction was sent. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. It is safe to retry.",
  "close.hashNotKept.partly.submitted":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice.",
  "close.hashNotKept.partly.refused":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Its operations did not take effect, so it is safe to retry.",
  "close.hashNotKept.partly.refused.preimage":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.hashNotKept.partly.refused.clock":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Its operations did not take effect, so it is safe to retry. If this keeps happening, check that your device's clock is set correctly.",
  "close.hashNotKept.merged.before-submit":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. No new transaction was sent. 2 of 2 plan steps are already confirmed, so your account is closed.",
  "close.hashNotKept.merged.submitted":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. 2 of 2 plan steps are already confirmed, so your account is closed. The last transaction could not be confirmed, so check it on the explorer.",
  "close.hashNotKept.merged.refused":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. 2 of 2 plan steps are already confirmed, so your account is closed. Its operations did not take effect.",
  "close.hashNotKept.merged.refused.preimage":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. 2 of 2 plan steps are already confirmed, so your account is closed. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.hashNotKept.merged.refused.clock":
    "This browser could not save the details needed to check this transaction if the page is lost, so it was held back. Allow this site to store data, then try again. 2 of 2 plan steps are already confirmed, so your account is closed. Its operations did not take effect. If this keeps happening, check that your device's clock is set correctly.",
  "close.refusedPlain.none.before-submit":
    "Not enough XLM. No new transaction was sent. It is safe to retry.",
  "close.refusedPlain.none.submitted":
    "Not enough XLM. The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice.",
  "close.refusedPlain.none.refused":
    "Not enough XLM. Its operations did not take effect, so it is safe to retry.",
  "close.refusedPlain.none.refused.preimage":
    "Not enough XLM. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.refusedPlain.none.refused.clock":
    "Not enough XLM. Its operations did not take effect, so it is safe to retry. If this keeps happening, check that your device's clock is set correctly.",
  "close.refusedPlain.partly.before-submit":
    "Not enough XLM. No new transaction was sent. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. It is safe to retry.",
  "close.refusedPlain.partly.submitted":
    "Not enough XLM. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice.",
  "close.refusedPlain.partly.refused":
    "Not enough XLM. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Its operations did not take effect, so it is safe to retry.",
  "close.refusedPlain.partly.refused.preimage":
    "Not enough XLM. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.refusedPlain.partly.refused.clock":
    "Not enough XLM. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Its operations did not take effect, so it is safe to retry. If this keeps happening, check that your device's clock is set correctly.",
  "close.refusedPlain.merged.before-submit":
    "Not enough XLM. No new transaction was sent. 2 of 2 plan steps are already confirmed, so your account is closed.",
  "close.refusedPlain.merged.submitted":
    "Not enough XLM. 2 of 2 plan steps are already confirmed, so your account is closed. The last transaction could not be confirmed, so check it on the explorer.",
  "close.refusedPlain.merged.refused":
    "Not enough XLM. 2 of 2 plan steps are already confirmed, so your account is closed. Its operations did not take effect.",
  "close.refusedPlain.merged.refused.preimage":
    "Not enough XLM. 2 of 2 plan steps are already confirmed, so your account is closed. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.refusedPlain.merged.refused.clock":
    "Not enough XLM. 2 of 2 plan steps are already confirmed, so your account is closed. Its operations did not take effect. If this keeps happening, check that your device's clock is set correctly.",
  "close.gone.none.before-submit":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.none.submitted":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.none.refused":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.none.refused.preimage":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.none.refused.clock":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.partly.before-submit":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.partly.submitted":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.partly.refused":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.partly.refused.preimage":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.partly.refused.clock":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.merged.before-submit":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.merged.submitted":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.merged.refused":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.merged.refused.preimage":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.gone.merged.refused.clock":
    "This account is no longer on the network, and this close could not confirm that it was what removed it. Look the account up on an explorer to see what happened.",
  "close.defi.none.before-submit":
    "x No new transaction was sent. Retrying will not get past this. To continue, leave this page, analyze the account again and confirm what its trustlines are for.",
  "close.defi.none.submitted":
    "x The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice.",
  "close.defi.none.refused": "x Its operations did not take effect, so it is safe to retry.",
  "close.defi.none.refused.preimage":
    "x That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.defi.none.refused.clock":
    "x Its operations did not take effect, so it is safe to retry. If this keeps happening, check that your device's clock is set correctly.",
  "close.defi.partly.before-submit":
    "x No new transaction was sent. 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Retrying will not get past this. To continue, leave this page, analyze the account again and confirm what its trustlines are for.",
  "close.defi.partly.submitted":
    "x 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first and never sends a confirmed transaction twice.",
  "close.defi.partly.refused":
    "x 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Its operations did not take effect, so it is safe to retry.",
  "close.defi.partly.refused.preimage":
    "x 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.defi.partly.refused.clock":
    "x 1 of 2 plan steps are already confirmed, so your account is partly closed and still open. Its operations did not take effect, so it is safe to retry. If this keeps happening, check that your device's clock is set correctly.",
  "close.defi.merged.before-submit":
    "x No new transaction was sent. 2 of 2 plan steps are already confirmed, so your account is closed. Retrying will not get past this. To continue, leave this page, analyze the account again and confirm what its trustlines are for.",
  "close.defi.merged.submitted":
    "x 2 of 2 plan steps are already confirmed, so your account is closed. The last transaction could not be confirmed, so check it on the explorer.",
  "close.defi.merged.refused":
    "x 2 of 2 plan steps are already confirmed, so your account is closed. Its operations did not take effect.",
  "close.defi.merged.refused.preimage":
    "x 2 of 2 plan steps are already confirmed, so your account is closed. That transaction carried your preimage, so treat it as public: anyone who read it holds that signer's weight until the signer is removed. Do not assume this is harmless. Removing the signer is the next thing to do.",
  "close.defi.merged.refused.clock":
    "x 2 of 2 plan steps are already confirmed, so your account is closed. Its operations did not take effect. If this keeps happening, check that your device's clock is set correctly.",
};

describe("the plain-language errors in English", () => {
  test("read word for word as before", () => {
    expect(produced()).toEqual(EXPECTED);
  });
});
