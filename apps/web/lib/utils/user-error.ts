import {
  CloseDidNotConvergeError,
  CloseOutcomeUnknownError,
  CloseTransactionFailedError,
  LumenWipeApiError,
  LumenWipeTimeoutError,
} from "@lumenwipe/sdk";
import { apiRequestId } from "@/lib/api/error-body";
import { InvalidPreAuthTxError } from "@/lib/stellar/pre-auth-tx";
import { InvalidPreimageError } from "@/lib/stellar/hash-x";
import {
  deviceCannotShow,
  LEDGER_WALLET_ID,
  SignerReleasedError,
  WalletNotUsableError,
  WalletSignerMismatchError,
  WalletSigningError,
  WalletSigningTimeoutError,
  WalletWrongNetworkError,
} from "@/lib/stellar/signer";
import { NETWORK_NAME, NETWORK_PASSPHRASES, type Network } from "@/config/networks";
import { VerificationError } from "@/lib/stellar/verify";
import { RevokeAllowanceVerificationError } from "@/lib/stellar/verify-revoke-allowance";
import { TxSubmitError } from "@/lib/utils/errors";
import { allows } from "@/lib/journey/claims";
import { deriveJourneyState, type Journey } from "@/lib/journey/journey-state";
import type { PlannedStep } from "@/types/plan";

import { noticeText, type Notice } from "@/lib/i18n/notice";
import type { SnapshotProblem } from "@/lib/session/decision-snapshot";
import type { ErrorContext, RevokeRefusal } from "@/lib/i18n/messages/app/errors";
import { UserFacingError } from "@/lib/utils/user-facing-error";

export type { ErrorContext };
export { UserFacingError };

/** A non-2xx answer from the API proxy. The message is the API's own and is only shown when it
 *  reads as plain language; the status decides everything else. */
export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly requestId?: string,
    /** The envelope's `error.code`, which the close loop branches on; never shown. */
    readonly code?: string,
    /** The wait the answer's `Retry-After` asked for, when it gave a number of seconds. */
    readonly retryAfterSeconds?: number,
    /** The caller's own sentence, set only when the answer carried no message of its own. */
    readonly fallback?: Notice
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

/** The API refused a request because the account moved under its read; nothing was built. */
/** The API ran a newer plan request for the same account in place of this one: the newer one
 *  answers, so this one is neither an error nor retried. */
export function isPlanSuperseded(err: unknown): boolean {
  return err instanceof ApiRequestError && err.status === 429 && err.code === "plan_superseded";
}

export function isStateChanged(err: unknown): boolean {
  return err instanceof ApiRequestError && err.code === "state_changed";
}

const fallback = (context: ErrorContext): Notice => ({ key: "fallback", params: { context } });

const DECLINED = /declin|reject|den(y|ied)|cancel|dismiss|user closed|closed the/i;
const DECLINED_CONNECTION: Notice = { key: "declinedConnection" };
const DECLINED_TRANSACTION: Notice = { key: "declinedTransaction" };
const VERIFICATION_FAILED: Notice = { key: "verificationFailed" };

/** Shown when a wallet's signing prompt was given up on. Whatever the wallet answers later is
 *  dropped, so the user is told to decline it rather than wonder whether it was used. */
export const WALLET_TIMED_OUT: Notice = { key: "walletTimedOut" };
/** A wallet declined to sign a partly signed transaction, which is kept for the next attempt. */
export const KEPT_ROUND_DECLINED: Notice = { key: "keptRoundDeclined" };
/** A wallet did not answer in time on a partly signed transaction, which is kept for the next
 *  attempt. Its prompt may still be open, so the user is told to close it. */
export const KEPT_ROUND_TIMED_OUT: Notice = { key: "keptRoundTimedOut" };
/** A partly signed transaction passed its time limit before it had enough signing weight. */
export const PENDING_ROUND_EXPIRED: Notice = { key: "pendingRoundExpired" };
export const MERGE_CONFIRM_EXPIRED: Notice = { key: "mergeConfirmExpired" };
/** The relay account did not sign: the account received XLM the prepared payment does not carry. */
export const RELAY_BALANCE_CHANGED: Notice = { key: "relayBalanceChanged" };
/** A run whose signer the screen dropped, stopped before its next signature. */
export const SIGNER_RELEASED: Notice = { key: "signerReleased" };

const shortKey = (key: string): string => `${key.slice(0, 4)}…${key.slice(-4)}`;

/** A wallet that reported signing with another account than the one it was asked for. */
export function walletAccountMismatch(reported: string, expected: string): Notice {
  return {
    key: "walletAccountMismatch",
    params: { reported: shortKey(reported), expected: shortKey(expected) },
  };
}

/** A wallet that signed for another network than the page's. */
export function walletWrongNetwork(network: Network | null): Notice {
  return network
    ? { key: "walletWrongNetwork", params: { network: NETWORK_NAME[network] } }
    : { key: "walletWrongNetworkUnknown" };
}

/** A wallet session that stopped being usable during a run, found before the wallet was asked. */
export function walletNotUsable(reason: WalletNotUsableError["reason"], network: Network): Notice {
  if (reason === "network") {
    return { key: "walletNetworkChanged", params: { network: NETWORK_NAME[network] } };
  }
  if (reason === "network-unconfirmed") {
    return { key: "walletNetworkUnconfirmed", params: { network: NETWORK_NAME[network] } };
  }
  return { key: "walletSessionChanged" };
}

function networkOf(passphrase: string): Network | null {
  const found = (Object.entries(NETWORK_PASSPHRASES) as [Network, string][]).find(
    ([, p]) => p === passphrase
  );
  return found ? found[0] : null;
}

/** Added to a refusal when this device's clock already said the transaction had expired. */
export const CLOCK_HINT: Notice = { key: "clockHint" };
const WALLET_UNSUPPORTED: Notice = { key: "walletUnsupported" };

export const LEDGER_HASH_SIGNING_OFF: Notice = { key: "ledgerHashSigningOff" };
export const LEDGER_OPEN_APP: Notice = { key: "ledgerOpenApp" };
export const LEDGER_LOCKED: Notice = { key: "ledgerLocked" };
export const LEDGER_NO_WEBUSB: Notice = { key: "ledgerNoWebUsb" };
export const LEDGER_BUSY: Notice = { key: "ledgerBusy" };
export const LEDGER_IN_USE: Notice = { key: "ledgerInUse" };
export const LEDGER_DISCONNECTED: Notice = { key: "ledgerDisconnected" };
export const LEDGER_NOT_CHOSEN: Notice = { key: "ledgerNotChosen" };
export const LEDGER_ACCOUNT_NOT_LOADED: Notice = { key: "ledgerAccountNotLoaded" };
export const LEDGER_WRONG_KEY: Notice = { key: "ledgerWrongKey" };
export const LEDGER_HASH_NEXT: Notice = { key: "ledgerHashNext" };
export const LEDGER_CANNOT_SHOW: Notice = { key: "ledgerCannotShow" };

/** Status words a Ledger answers with, and what they mean for the user. 0x6e00 to 0x6511 come
 *  from the dashboard or another app being open; 0x5515 and 0x6982 from a locked device. */
const LEDGER_STATUS: ReadonlyMap<number, Notice> = new Map<number, Notice>([
  [0x6c66, LEDGER_HASH_SIGNING_OFF],
  [0x6e00, LEDGER_OPEN_APP],
  [0x6e01, LEDGER_OPEN_APP],
  [0x6d00, LEDGER_OPEN_APP],
  [0x6511, LEDGER_OPEN_APP],
  [0x5515, LEDGER_LOCKED],
  [0x6982, LEDGER_LOCKED],
]);

/** Ledger library error classes that carry no status word, by name. */
const LEDGER_NAMES: ReadonlyMap<string, Notice> = new Map<string, Notice>([
  ["StellarHashSigningNotEnabledError", LEDGER_HASH_SIGNING_OFF],
  ["LockedDeviceError", LEDGER_LOCKED],
  ["TransportRaceCondition", LEDGER_BUSY],
  ["TransportInterfaceNotAvailable", LEDGER_IN_USE],
  ["DisconnectedDevice", LEDGER_DISCONNECTED],
  ["DisconnectedDeviceDuringOperation", LEDGER_DISCONNECTED],
  ["TransportOpenUserCancelled", LEDGER_NOT_CHOSEN],
]);

/* eslint-disable no-restricted-syntax -- the kit's own error texts, matched and never shown */
/** The kit's own Ledger module texts, matched whole: it throws them as plain errors. */
const LEDGER_TEXTS: ReadonlyMap<string, Notice> = new Map<string, Notice>([
  ["Ledger wallets can not be used", LEDGER_NO_WEBUSB],
  ["Ledger can not be used with this device.", LEDGER_NO_WEBUSB],
  ["This address has not been loaded from this ledger", LEDGER_ACCOUNT_NOT_LOADED],
  [
    "There is no path available, please call the `getAddress` method first.",
    LEDGER_ACCOUNT_NOT_LOADED,
  ],
  // stellar-sdk's addSignature, inside the kit: the device's signature does not verify for the
  // account it was asked to sign for.
  ["Invalid signature", LEDGER_WRONG_KEY],
]);
/* eslint-enable no-restricted-syntax */

/** A Ledger failure in plain words, from its status word, class or the kit's own text; null for
 *  any other wallet or a failure none of them names. */
function ledgerMessage(err: WalletSigningError): Notice | null {
  if (err.walletId !== LEDGER_WALLET_ID) return null;
  if (deviceCannotShow(err.device))
    return err.hashSigningNext ? LEDGER_HASH_NEXT : LEDGER_CANNOT_SHOW;
  return (
    (err.device.status !== null ? LEDGER_STATUS.get(err.device.status) : undefined) ??
    (err.device.name !== null ? LEDGER_NAMES.get(err.device.name) : undefined) ??
    LEDGER_TEXTS.get(err.message) ??
    null
  );
}

/** What each wallet kit error code means, when the wallet's own text says nothing more. */
const WALLET_CODES: Record<number, Notice> = {
  [-1]: { key: "walletProblem" },
  [-2]: { key: "walletIncomplete" },
  [-3]: WALLET_UNSUPPORTED,
};

const WALLET_PATTERNS: ReadonlyArray<[RegExp, Notice]> = [
  // WalletConnect's refusal of a request on a chain the session was not paired for.
  [/request\(\) chainId/i, { key: "walletOtherNetwork" }],
  [/locked|unlock/i, { key: "walletLocked" }],
  [/not (installed|found|available|connected)|no wallet|extension/i, { key: "walletNotFound" }],
  [/time(d)? ?out/i, { key: "walletSlow" }],
];

const HTTP_MESSAGES: Record<number, Notice> = {
  401: { key: "notAuthorized" },
  403: { key: "notAuthorized" },
  404: { key: "notFoundOnNetwork" },
};

const UNAVAILABLE: Notice = { key: "unavailable" };
const PROVIDER_BUSY: Notice = { key: "providerBusy" };
const REFRESH_BUSY: Notice = { key: "refreshBusy" };
const REFRESH_LIMITED: Notice = { key: "refreshLimited" };

const HOUR_SECONDS = 3600;

/** When to try again, from the seconds a `Retry-After` asked for. Never a countdown: the user
 *  may retry whenever they like. */
export function retryWhen(seconds: number | undefined): Notice {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return { key: "retryMoment" };
  }
  if (seconds < 60) return { key: "retrySeconds", params: { count: seconds } };
  if (seconds < 2 * HOUR_SECONDS) {
    return { key: "retryMinutes", params: { count: Math.ceil(seconds / 60) } };
  }
  return { key: "retryHours", params: { count: Math.ceil(seconds / HOUR_SECONDS) } };
}

/** Shown while the page waits out a busy answer before asking once more on its own. */
export function busyRetryNotice(seconds: number): Notice {
  return {
    parts: [
      PROVIDER_BUSY,
      seconds <= 0 ? { key: "autoRetryNow" } : { key: "autoRetryIn", params: { count: seconds } },
    ],
  };
}

/** A 503: the API, or a data provider behind it, is rate limited, too slow or unavailable. */
function isServiceBusy(err: unknown): err is ApiRequestError | LumenWipeApiError {
  return (err instanceof ApiRequestError || err instanceof LumenWipeApiError) && err.status === 503;
}

function retryAfterOf(err: ApiRequestError | LumenWipeApiError): number | undefined {
  if (err instanceof ApiRequestError) return err.retryAfterSeconds;
  return err.retryAfterMs === undefined ? undefined : Math.ceil(err.retryAfterMs / 1000);
}

/** The delta-seconds form only: the proxy relays the API's wait in that form. */
function retryAfterSecondsOf(header: string | null): number | undefined {
  return header !== null && /^\d+$/.test(header) ? Number(header) : undefined;
}

function isLimited(err: unknown): err is ApiRequestError | LumenWipeApiError {
  return (err instanceof ApiRequestError || err instanceof LumenWipeApiError) && err.status === 429;
}

/** What a 429 says: only a daily limit, which starts again at 00:00 UTC, asks for an hour or more. */
function limitedParts(err: ApiRequestError | LumenWipeApiError): Notice[] {
  const seconds = retryAfterOf(err);
  const daily = seconds !== undefined && Number.isFinite(seconds) && seconds >= HOUR_SECONDS;
  return [{ key: daily ? "dailyLimitReached" : "tooManyRequests" }, retryWhen(seconds)];
}

function looksPlain(message: string): boolean {
  return (
    message.length > 0 &&
    message.length <= 240 &&
    !/\b(tx|op)_[a-z_]+\b/.test(message) &&
    !/\b\w*(Error|Exception)\b|\bat \S+ \(|undefined|\[object|[{}]|\(\d{3}\)/.test(message)
  );
}

function envelopeField(body: unknown, field: "code" | "message"): string {
  if (typeof body !== "object" || body === null) return "";
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return "";
  const value = (error as Record<string, unknown>)[field];
  return typeof value === "string" ? value : "";
}

function envelopeMessage(body: unknown): string {
  return envelopeField(body, "message");
}

/**
 * The plain-language message in an `{ error: { code, message } }` body, else the fallback. The
 * body comes from `res.json()`, which is `any`, so its shape is checked here rather than trusted:
 * anything else, including a flat `{ error: "..." }`, reads as the fallback.
 */
export function apiErrorText(body: unknown, fallback: Notice): Notice {
  const message = envelopeMessage(body);
  return looksPlain(message) ? { text: message } : fallback;
}

/** Reads a failed proxy response into an `ApiRequestError`, whose message `toUserMessage` alone
 *  decides whether to show. A `fallback` is shown where the API's own message would have been. */
export async function readApiError(res: Response, fallback?: Notice): Promise<ApiRequestError> {
  const body: unknown = await res.json().catch(() => ({}));
  const message = envelopeMessage(body);
  const ownFallback = message === "" ? fallback : undefined;
  return new ApiRequestError(
    res.status,
    message || (ownFallback ? noticeText(ownFallback, "en") : ""),
    apiRequestId(res, body),
    envelopeField(body, "code") || undefined,
    retryAfterSecondsOf(res.headers.get("Retry-After")),
    ownFallback
  );
}

function rawMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (typeof err === "object" && err !== null) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return "";
}

function fromStatus(
  status: number,
  apiMessage: string,
  context: ErrorContext,
  ownFallback?: Notice
): Notice {
  const mapped = HTTP_MESSAGES[status];
  if (mapped) return mapped;
  if ((status === 400 || status === 422) && looksPlain(apiMessage)) {
    return ownFallback ?? { text: apiMessage };
  }
  if (status >= 500) return UNAVAILABLE;
  return fallback(context);
}

/** The id to quote when reporting a failed API call, when the error came from one. */
export function requestIdOf(err: unknown): string | undefined {
  const carriesOne =
    err instanceof ApiRequestError ||
    err instanceof LumenWipeApiError ||
    err instanceof UserFacingError;
  return carriesOne ? err.requestId : undefined;
}

/**
 * A wallet's refusal, read from the kit's code first. Its own text is only consulted for an error
 * that is typed as the wallet's, and only to tell a locked or missing wallet from another
 * failure; it is never shown.
 */
function walletSigningMessage(err: WalletSigningError): Notice {
  if (err.code === -4) return DECLINED_TRANSACTION;
  const ledger = ledgerMessage(err);
  if (ledger) return ledger;
  if (err.code === -3) return WALLET_UNSUPPORTED;
  // -1 is the kit's catch-all, which some wallets use for a decline; any other code says what it is.
  if (err.code === -1 && DECLINED.test(err.message)) return DECLINED_TRANSACTION;
  const pattern = WALLET_PATTERNS.find(([re]) => re.test(err.message));
  if (pattern) return pattern[1];
  return WALLET_CODES[err.code] ?? fallback("wallet");
}

const OPERATION_COUNT = /^This transaction has (\d+) operations; a revocation has exactly one\.$/;

/** The allowance anchor's refusal, worded from its stable code: its message is English only. */
function revokeRefusal(err: RevokeAllowanceVerificationError): Notice {
  if (err.code !== "revoke_operation_count") {
    return { key: "revokeRefused", params: { code: err.code as RevokeRefusal } };
  }
  const count = OPERATION_COUNT.exec(err.message)?.[1];
  return count === undefined
    ? { text: err.message }
    : { key: "revokeOperationCount", params: { count: Number(count) } };
}

/**
 * Turns anything thrown in the close flow into a notice that is safe to render. Raw SDK, wallet
 * and network text never passes through: unknown errors collapse to a context-specific fallback
 * and the original is logged for debugging instead.
 */
export function toUserMessage(err: unknown, context: ErrorContext = "generic"): Notice {
  if (err instanceof WalletSigningTimeoutError) return WALLET_TIMED_OUT;
  if (err instanceof WalletSigningError) return walletSigningMessage(err);
  if (err instanceof WalletSignerMismatchError) {
    return walletAccountMismatch(err.reported, err.expected);
  }
  if (err instanceof WalletWrongNetworkError) return walletWrongNetwork(networkOf(err.requested));
  if (err instanceof WalletNotUsableError) return walletNotUsable(err.reason, err.network);
  if (err instanceof SignerReleasedError) return SIGNER_RELEASED;
  if (err instanceof UserFacingError) return err.notice;
  if (err instanceof CloseDidNotConvergeError) {
    return err.reason === "empty_batch"
      ? { key: "closeEmptyBatch" }
      : { key: "closeNotConverged", params: { rounds: err.rounds, bound: err.bound } };
  }
  if (err instanceof CloseOutcomeUnknownError) return { key: "closeOutcomeUnknown" };
  if (err instanceof RevokeAllowanceVerificationError) return revokeRefusal(err);
  if (err instanceof TxSubmitError) return { text: err.message };
  if (err instanceof VerificationError) return VERIFICATION_FAILED;
  if (err instanceof CloseTransactionFailedError) {
    return looksPlain(err.message) ? { text: err.message } : fallback(context);
  }
  if (isServiceBusy(err)) return { parts: [PROVIDER_BUSY, retryWhen(retryAfterOf(err))] };
  if (isLimited(err)) return { parts: limitedParts(err) };
  if (err instanceof ApiRequestError) {
    return fromStatus(err.status, err.message, context, err.fallback);
  }
  if (err instanceof LumenWipeApiError) return fromStatus(err.status, "", context);
  if (err instanceof LumenWipeTimeoutError) return UNAVAILABLE;

  const message = rawMessage(err);
  if (err instanceof TypeError && /fetch|network|load failed/i.test(message)) {
    return { key: "unreachable" };
  }
  // The connection flow has no typed error to read yet, so its patterns stay. A signing failure is
  // only ever a WalletSigningError, handled above: in the execute context, a message that merely
  // reads like a wallet's ("request timed out") is not one.
  if (context === "wallet") {
    if (DECLINED.test(message)) return DECLINED_CONNECTION;
    const wallet = WALLET_PATTERNS.find(([pattern]) => pattern.test(message));
    if (wallet) return wallet[1];
  }

  console.error("[close-flow] unmapped error:", err);
  return fallback(context);
}

/** Whether the transaction in flight when a close failed had already been handed to the network. */
export type CloseFailureStage = "before-submit" | "submitted" | "refused";

/** Shown while a transaction's outcome is unknown. Claims neither a failure nor a success. */
export const UNCONFIRMED_NOTICE: Notice = { key: "unconfirmed" };
export const STILL_UNCONFIRMED_NOTICE: Notice = { key: "stillUnconfirmed" };
export const CLOSE_FINISHED_NOTICE: Notice = { key: "closeFinished" };

/** Shown on /analyze after a reload of /review handed this tab's saved choices back to it. */
export const REVIEW_RESTORED: Notice = { key: "reviewRestored" };
export const CHOICES_RESTORED: Notice = { key: "choicesRestored" };

export function reviewResetNotice(reason: SnapshotProblem): Notice {
  return { key: "reviewReset", params: { reason } };
}

export function choicesResetNotice(reason: SnapshotProblem): Notice {
  return { key: "choicesReset", params: { reason } };
}

/** Shown on /analyze when a resumed close handed the answers its record kept back to it. */
export const CLOSE_CHOICES_RESTORED: Notice = { key: "closeChoicesRestored" };

/** Shown when choices restored after a reload meet DeFi positions: the confirmations that give
 *  value up are never restored. A return to an issuer is an answer, and it is restored. */
export const CONFIRMATIONS_ASKED_AGAIN: Notice = { key: "confirmationsAskedAgain" };

export function changedAssetsNotice(assets: readonly string[]): Notice {
  return { key: "changedAssets", params: { assets } };
}

/** Shown on /analyze when the account read found no account and a saved close of it was removed.
 *  It does not say the close finished: a missing account is not proof of that. */
export const GONE_RECORD_CLEARED: Notice = { key: "goneRecordCleared" };

export const CLOSE_INTERRUPTED: Notice = { key: "closeInterrupted" };
export const HASH_NOT_KEPT: Notice = { key: "hashNotKept" };
/** A signer returned a transaction other than the one that was verified, so it was not sent. */
export const SIGNED_NOT_APPROVED: Notice = { key: "signedNotApproved" };
/** A signing call that added no signature the account counts, from the named signer or at all. */
export const NO_NEW_SIGNATURE: Notice = { key: "noNewSignature" };
export const OUTCOME_HELD: Notice = { key: "outcomeHeld" };
export const CONFIRM_HELD: Notice = { key: "confirmHeld" };
export const CONFIRM_UNCHECKED: Notice = { key: "confirmUnchecked" };
export const CONFIRM_NOT_SAVED: Notice = { key: "confirmNotSaved" };
export const CONFIRM_SAVE_FAILED: Notice = { key: "confirmSaveFailed" };
/** /review checks the plan again before signing; these say why it did not move on. */
export const PLAN_REFRESH_FAILED: Notice = { key: "planRefreshFailed" };
export const PLAN_REFRESH_UNUSABLE: Notice = { key: "planRefreshUnusable" };
export const PLAN_NEEDS_ANSWERS: Notice = { key: "planNeedsAnswers" };
export const PLAN_REVIEW_LEFT: Notice = { key: "planReviewLeft" };
export const PLAN_FLOOR_MISSING: Notice = { key: "planFloorMissing" };
export const PLAN_FEES_UNREADABLE: Notice = { key: "planFeesUnreadable" };
export const PLAN_NOT_COMPARABLE: Notice = { key: "planNotComparable" };
export const PLAN_HOLDINGS_CHANGED: Notice = { key: "planHoldingsChanged" };
/** The account changed while a plan was prepared on /analyze: that plan was not used. */
export const ANALYZE_STATE_CHANGED: Notice = { key: "analyzeStateChanged" };
/** The same, met on the way to /review: the plan is refreshed in its place. */
export const PLAN_STATE_CHANGED: Notice = { key: "planStateChanged" };
/** The plan asked for on the way to /review needs a new answer: the plan is refreshed. */
export const PLAN_NEW_DECISION: Notice = { key: "planNewDecision" };

/** Why /review's check of the plan failed: a busy service, a limit, another answer, or none. */
export function planRefreshFailure(err: unknown): Notice {
  if (isServiceBusy(err)) return { parts: [REFRESH_BUSY, retryWhen(retryAfterOf(err))] };
  if (isLimited(err) && !isPlanSuperseded(err))
    return { parts: [REFRESH_LIMITED, ...limitedParts(err)] };
  if (err instanceof ApiRequestError || err instanceof LumenWipeApiError) {
    return PLAN_REFRESH_UNUSABLE;
  }
  return PLAN_REFRESH_FAILED;
}

export const PROGRESS_NOT_SAVED: Notice = { key: "progressNotSaved" };
export const NO_MERGE_CONFIRMED: Notice = { key: "noMergeConfirmed" };
export const CHECK_FAILED_NOTICE: Notice = { key: "checkFailed" };

export const PREIMAGE_EXPOSED: Notice = { key: "preimageExposed" };
const ACCOUNT_GONE: Notice = { key: "accountGone" };

export function isAccountGone(err: unknown): boolean {
  return err instanceof ApiRequestError && err.code === "account_not_found";
}

/** A retry sends the same answers and is refused the same way: the trustline confirmation is
 *  only asked on the analysis page. */
export const DEFI_CONFIRMATION_NEEDED: Notice = { key: "defiConfirmationNeeded" };

function needsDefiConfirmation(err: unknown): boolean {
  return err instanceof ApiRequestError && err.code === "defi_positions_unavailable";
}

function progressSentence(journey: Journey): Notice | null {
  if (journey.confirmed === 0) return null;
  return {
    key: "confirmedSoFar",
    params: {
      confirmed: journey.confirmed,
      total: journey.total,
      closed: allows(journey, "account-closed"),
    },
  };
}

/** The wallet and verification refusals already say this transaction was not sent. */
const SCOPED: ReadonlySet<string> = new Set([
  "declinedTransaction",
  "verificationFailed",
  "walletTimedOut",
  "relayBalanceChanged",
]);

/**
 * The message for a close that stopped part way. Every claim is scoped to the one transaction
 * in flight, because earlier rounds may already be on the ledger; what is confirmed is read only
 * from the plan's confirmed steps, and retrying is called safe only where the journey allows it.
 * Its journey is built with inFlight false and saved true, because each stage describes a
 * transaction that is not, or no longer, the one in flight; the submitted stage's retry sentence is
 * unchanged from before.
 */
export function closeFailureMessage(
  err: unknown,
  stage: CloseFailureStage,
  plan: readonly PlannedStep[],
  carriedPreimage = false,
  /** This device's clock was already past the refused transaction's `maxTime`. */
  clockPastExpiry = false
): Notice {
  if (isAccountGone(err)) return ACCOUNT_GONE;
  const base = toUserMessage(err, "execute");
  const journey = deriveJourneyState({ phase: "STEP_FAILED", plan, inFlight: false, saved: true });
  const progress = progressSentence(journey);
  const retrySafe = allows(journey, "safe-to-retry");
  const parts = (list: (Notice | null)[]): Notice => ({
    parts: list.filter((part): part is Notice => part !== null),
  });
  if (stage === "refused") {
    return parts([
      base,
      progress,
      carriedPreimage ? PREIMAGE_EXPOSED : { key: "refused", params: { retrySafe } },
      clockPastExpiry ? CLOCK_HINT : null,
    ]);
  }
  if (stage === "submitted") {
    return parts([base, progress, { key: "lastUnconfirmed", params: { retrySafe } }]);
  }
  const scoped = "key" in base && SCOPED.has(base.key);
  return parts([
    base,
    scoped || !allows(journey, "no-new-sent") ? null : { key: "noNewSent" },
    progress,
    needsDefiConfirmation(err)
      ? DEFI_CONFIRMATION_NEEDED
      : retrySafe
        ? { key: "safeToRetry" }
        : null,
  ]);
}

/** Whether the note under Retry may say so. Goes with `closeFailureMessage`, same arguments. */
export function closeRetryIsSafe(
  err: unknown,
  stage: CloseFailureStage,
  carriedPreimage = false
): boolean {
  return !isAccountGone(err) && !(stage === "refused" && carriedPreimage);
}
