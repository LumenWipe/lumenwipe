import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  CloseDidNotConvergeError,
  CloseTransactionFailedError,
  LumenWipeApiError,
  LumenWipeTimeoutError,
} from "@lumenwipe/sdk";
import { fetchCloseTransactions } from "@/lib/api/close-client";
import { VerificationError } from "@/lib/stellar/verify";
import { VERIFICATION_ERROR_CODES } from "@/lib/stellar/verification-error";
import { TxSubmitError } from "@/lib/utils/errors";
import {
  SignerReleasedError,
  WalletNotUsableError,
  WalletSignerMismatchError,
  WalletSigningError,
  WalletSigningTimeoutError,
  WalletWrongNetworkError,
} from "@/lib/stellar/signer";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import {
  apiErrorText as apiErrorTextNotice,
  ApiRequestError,
  closeFailureMessage as closeFailureMessageNotice,
  DEFI_CONFIRMATION_NEEDED,
  closeRetryIsSafe,
  PREIMAGE_EXPOSED,
  SIGNED_NOT_APPROVED,
  SIGNER_RELEASED,
  STILL_UNCONFIRMED_NOTICE,
  UNCONFIRMED_NOTICE,
  PLAN_REFRESH_FAILED,
  PLAN_REFRESH_UNUSABLE,
  planRefreshFailure as planRefreshFailureNotice,
  readApiError,
  retryWhen as retryWhenNotice,
  CLOCK_HINT,
  toUserMessage as toUserMessageNotice,
  UserFacingError,
  WALLET_TIMED_OUT,
  type CloseFailureStage,
  type ErrorContext,
} from "@/lib/utils/user-error";
import { rateLimitedResponse } from "@/lib/api/proxy-error";
import { noticeText } from "@/lib/i18n/notice";
import { en } from "./fixtures/notice";
import type { PlannedStep, StepStatus, StepType } from "@/types/plan";
import { VARIAL_ID } from "@creit-tech/stellar-wallets-kit/modules/varial";

const toUserMessage = (err: unknown, context?: ErrorContext): string =>
  en(toUserMessageNotice(err, context));
const closeFailureMessage = (...args: Parameters<typeof closeFailureMessageNotice>): string =>
  en(closeFailureMessageNotice(...args));
const retryWhen = (seconds: number | undefined): string => en(retryWhenNotice(seconds));
const planRefreshFailure = (err: unknown): string => en(planRefreshFailureNotice(err));
const apiErrorText = (body: unknown, fallback: string): string =>
  en(apiErrorTextNotice(body, { text: fallback }));

const LEAKS = /\b(tx|op)_[a-z_]+\b|Error:|\bat \S+ \(|undefined|\[object|stack|\(\d{3}\)/i;

let errorSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => errorSpy.mockRestore());

describe("toUserMessage", () => {
  test("a run stopped because its signer was cleared says so", () => {
    expect(toUserMessage(new SignerReleasedError(), "execute")).toBe(en(SIGNER_RELEASED));
  });

  test("a wallet rejection becomes a calm, actionable message", () => {
    const msg = toUserMessage(
      new WalletSigningError(-4, VARIAL_ID, "User declined access"),
      "execute"
    );
    expect(msg).toMatch(/declined the request in your wallet/);
    expect(msg).not.toMatch(/User declined access/);
  });

  test.each([
    [-1, /ran into a problem and did not sign/],
    [-2, /could not complete the request and did not sign/],
    [-3, /can't sign this transaction/],
    [-4, /declined the request in your wallet/],
  ])("wallet code %d maps to its own plain message, whatever the wallet wrote", (code, copy) => {
    const msg = toUserMessage(new WalletSigningError(code, VARIAL_ID, "Error 0x6985"), "execute");
    expect(msg).toMatch(copy);
    expect(msg).not.toContain("0x6985");
  });

  test("an unknown wallet code falls back to the generic wallet message", () => {
    expect(toUserMessage(new WalletSigningError(4001, null, "Ledger says no"), "execute")).toBe(
      "We couldn't reach your wallet. Make sure it's unlocked and try again."
    );
  });

  test("a wallet's own text refines only an error typed as the wallet's", () => {
    expect(toUserMessage(new WalletSigningError(-1, null, "Wallet is locked"), "execute")).toMatch(
      /locked/
    );
    expect(toUserMessage(new Error("Wallet is locked"), "execute")).not.toMatch(/locked/);
  });

  test("an unanswered wallet prompt reads as a wallet that did not respond", () => {
    const msg = toUserMessage(new WalletSigningTimeoutError("wallet_connect", 120_000), "execute");
    expect(msg).toBe(en(WALLET_TIMED_OUT));
    expect(msg).toMatch(/this transaction was not signed or sent/);
    expect(msg).toMatch(/Close the earlier prompt in your wallet before you try again/);
  });

  test("a timeout says once that this transaction was not sent", () => {
    const msg = closeFailureMessage(
      new WalletSigningTimeoutError(null, 120_000),
      "before-submit",
      []
    );
    expect(msg).toMatch(/^Your wallet didn't respond in time/);
    expect(msg).not.toMatch(/No new transaction was sent/);
  });

  test("a round refused for the DeFi confirmation says how to continue instead of retrying", () => {
    const refused = new ApiRequestError(
      422,
      "A direct on-chain check found no open DeFi positions in the protocols LumenWipe recognizes, but this account holds trustlines that check cannot rule out.",
      undefined,
      "defi_positions_unavailable"
    );
    const msg = closeFailureMessage(refused, "before-submit", []);
    expect(msg.endsWith(en(DEFI_CONFIRMATION_NEEDED))).toBe(true);
    expect(msg).not.toMatch(/safe to retry/);
  });

  test("a refusal adds the clock hint only when this device's clock said it had expired", () => {
    const tooLate = new ApiRequestError(
      422,
      "Transaction expired before it was confirmed. Please retry.",
      undefined,
      "submit_rejected"
    );
    const hinted = closeFailureMessage(tooLate, "refused", [], false, true);
    expect(hinted).toMatch(/Transaction expired before it was confirmed/);
    expect(hinted).toMatch(/Its operations did not take effect/);
    expect(hinted.endsWith(en(CLOCK_HINT))).toBe(true);
    expect(closeFailureMessage(tooLate, "refused", [])).not.toContain(en(CLOCK_HINT));
    expect(closeFailureMessage(tooLate, "before-submit", [], false, true)).not.toContain(
      en(CLOCK_HINT)
    );
  });

  test("a decline in the wallet's own words counts only under the catch-all code -1", () => {
    expect(
      toUserMessage(new WalletSigningError(-1, null, "User declined the request"), "execute")
    ).toMatch(/declined the request in your wallet/);
    expect(
      toUserMessage(new WalletSigningError(-2, null, "User declined the request"), "execute")
    ).toMatch(/could not complete the request and did not sign/);
  });

  test("an unrelated timeout outside the wallet signer is not reported as a wallet timeout", () => {
    // The bug: any message matching /time(d)? ?out/ in the execute context read as the wallet.
    for (const err of [new Error("request timed out"), new Error("Request timed out")]) {
      const msg = toUserMessage(err, "execute");
      expect(msg).not.toMatch(/wallet/i);
      expect(msg).toBe(toUserMessage(new Error("anything else"), "execute"));
    }
  });

  test("an untyped decline-like message in the execute context is not read as a wallet decline", () => {
    expect(toUserMessage(new Error("User declined access"), "execute")).not.toMatch(/declined/);
  });

  test("a wallet error thrown as a plain object is still recognized", () => {
    expect(
      toUserMessage({ code: -4, message: "The user rejected this request." }, "wallet")
    ).toMatch(/declined/);
  });

  test("connection timeouts and locked wallets are mapped in the connection flow", () => {
    expect(toUserMessage(new Error("Request timed out"), "wallet")).toMatch(/didn't respond/);
    expect(toUserMessage(new Error("Wallet is locked"), "wallet")).toMatch(/locked/);
  });

  test("wallet wording is not interpreted outside signing contexts", () => {
    expect(toUserMessage(new Error("user rejected"), "analyze")).toBe(
      toUserMessage(new Error("anything else"), "analyze")
    );
  });

  test("a verification failure never leaks its technical detail", () => {
    const msg = toUserMessage(
      new VerificationError("transfer_not_chosen", "op 2 pays GABC to unexpected dest"),
      "execute"
    );
    expect(msg).toMatch(/doesn't match what you approved/);
    expect(msg).not.toMatch(/GABC|op 2/);
  });

  test("every verification code maps to the same plain copy, whatever the message", () => {
    const VERIFICATION_FAILED =
      "This transaction doesn't match what you approved, so it was not signed or sent. Contact support if it keeps happening.";
    for (const code of VERIFICATION_ERROR_CODES) {
      for (const context of ["execute", "generic"] as const) {
        expect(toUserMessage(new VerificationError(code, `detail for ${code}`), context)).toBe(
          VERIFICATION_FAILED
        );
      }
    }
  });

  test("API status codes map to plain copy", () => {
    expect(toUserMessage(new ApiRequestError(429, ""), "execute")).toMatch(/Too many requests/);
    expect(toUserMessage(new ApiRequestError(502, "Bad Gateway"), "execute")).toMatch(
      /temporarily unavailable/
    );
    expect(toUserMessage(new LumenWipeApiError(503, {}), "analyze")).toMatch(/busy/);
    expect(toUserMessage(new LumenWipeTimeoutError(30000), "execute")).toMatch(/temporarily/);
  });

  test("a close that cannot finish reads as plain language that says it can be resumed", () => {
    for (const reason of ["round_limit", "empty_batch"] as const) {
      const message = toUserMessage(new CloseDidNotConvergeError(30, 25, reason), "execute");
      expect(message).toMatch(/picks up where it stopped/);
      expect(message).not.toMatch(/CloseDidNotConverge|round_limit|empty_batch/);
    }
  });

  test("a plain 422 message from the API is kept, a code-shaped one is not", () => {
    expect(toUserMessage(new ApiRequestError(422, "Choose a destination first."), "review")).toBe(
      "Choose a destination first."
    );
    expect(
      toUserMessage(new ApiRequestError(422, "simulation failed: op_underfunded"), "review")
    ).not.toMatch(LEAKS);
  });

  test("merge pre-flight refusals keep their plain explanation and a failed read stays retryable", () => {
    const sequence =
      "This account's sequence number is too far ahead for the network to merge it. Retrying does not help: it can be closed only once the network's ledger count catches up.";
    const missing =
      "The destination account does not exist on testnet. A close never creates it: fund the destination first, or choose a different account.";
    expect(toUserMessage(new ApiRequestError(422, sequence), "review")).toBe(sequence);
    expect(toUserMessage(new ApiRequestError(422, missing), "review")).toBe(missing);
    expect(
      toUserMessage(new ApiRequestError(503, "The destination could not be read."), "review")
    ).toMatch(/busy or not answering/);
  });

  test("a failed fetch is reported as a connection problem", () => {
    expect(toUserMessage(new TypeError("Failed to fetch"), "execute")).toMatch(
      /check your connection/
    );
  });

  test("authored messages pass through unchanged", () => {
    expect(toUserMessage(new UserFacingError({ text: "Reconnect your wallet." }))).toBe(
      "Reconnect your wallet."
    );
    expect(
      toUserMessage(
        new TxSubmitError("The network fee was too low. Please retry.", "tx_insufficient_fee")
      )
    ).toBe("The network fee was too low. Please retry.");
  });

  test("a signed transaction that is not the approved one is reported as such, in plain words", () => {
    const message = toUserMessage(new UserFacingError(SIGNED_NOT_APPROVED), "execute");
    expect(message).toBe("The signed transaction does not match what you approved.");
    expect(message).not.toMatch(LEAKS);
  });

  const contexts: ErrorContext[] = ["analyze", "review", "execute", "wallet", "generic"];
  const unexpected: unknown[] = [
    new Error("HostFunctionError: simulation failed at wasm_trap (host.rs:42)"),
    new Error("tx_bad_seq"),
    "RPC_ERROR_-32602",
    { code: 1234 },
    null,
    undefined,
    42,
  ];
  test.each(contexts)("%s: unmapped errors collapse to the fallback and are logged", (context) => {
    for (const err of unexpected) {
      const msg = toUserMessage(err, context);
      expect(msg.length).toBeGreaterThan(0);
      expect(msg).not.toMatch(LEAKS);
      expect(msg).not.toMatch(/wasm|HostFunction|RPC_ERROR|1234/);
    }
    expect(errorSpy).toHaveBeenCalled();
  });
});

describe("apiErrorText", () => {
  test("keeps a plain message", () => {
    expect(apiErrorText({ error: { code: "x", message: "Account not found." } }, "x")).toBe(
      "Account not found."
    );
  });

  test.each([
    { error: { message: "op_no_trust" } },
    { error: "Account not found." },
    { error: "Error: boom at fn (a.ts:1:2)" },
    { message: "Request failed (502)" },
    { error: { message: "x".repeat(300) } },
  ])("falls back for non-plain or non-envelope bodies %#", (body) => {
    expect(apiErrorText(body, "fallback")).toBe("fallback");
  });
});

describe("a busy or unavailable service", () => {
  const BUSY =
    "The service LumenWipe reads the Stellar network through is busy or not answering right now. This is not a problem with your connection.";

  test.each([
    [
      "rate limited",
      "service_unavailable",
      "The data provider is busy right now. Try again in a moment.",
    ],
    [
      "timed out",
      "service_unavailable",
      "The data provider took too long to answer. Try again in a moment.",
    ],
    [
      "unavailable",
      "service_unavailable",
      "The data provider is unavailable right now. Try again in a moment.",
    ],
    ["destination unread", "destination_read_failed", "The destination could not be read."],
  ])("a 503 from a provider that %s says so in every context", (_case, code, message) => {
    const err = new ApiRequestError(503, message, "req", code, 30);
    for (const context of ["analyze", "review", "execute", "generic"] as const) {
      expect(toUserMessage(err, context)).toBe(`${BUSY} Try again in about 30 seconds.`);
    }
  });

  test("the SDK's own 503 carries its wait too", () => {
    const err = new LumenWipeApiError(503, {}, new Headers({ "Retry-After": "45" }));
    expect(toUserMessage(err, "analyze")).toBe(`${BUSY} Try again in about 45 seconds.`);
  });

  test.each([
    [undefined, "Try again in a moment."],
    [0, "Try again in a moment."],
    [Number.POSITIVE_INFINITY, "Try again in a moment."],
    [1, "Try again in about 1 second."],
    [30, "Try again in about 30 seconds."],
    [60, "Try again in about 1 minute."],
    [90, "Try again in about 2 minutes."],
    [600, "Try again in about 10 minutes."],
    [3600, "Try again in about 60 minutes."],
    [7199, "Try again in about 120 minutes."],
    [7200, "Try again in about 2 hours."],
    [7201, "Try again in about 3 hours."],
    [86_400, "Try again in about 24 hours."],
  ])("a wait of %p seconds reads as %p", (seconds, phrase) => {
    expect(retryWhen(seconds)).toBe(phrase);
  });

  test("other server failures keep their own copy, and no response still names the connection", () => {
    expect(toUserMessage(new ApiRequestError(500, ""), "analyze")).toMatch(
      /temporarily unavailable/
    );
    expect(toUserMessage(new ApiRequestError(502, ""), "analyze")).toMatch(
      /temporarily unavailable/
    );
    expect(toUserMessage(new TypeError("Failed to fetch"), "analyze")).toMatch(
      /check your connection/
    );
  });

  test("an unmapped failure on analyze does not blame the connection", () => {
    spyOn(console, "error").mockImplementation(() => {});
    expect(toUserMessage(new Error("boom"), "analyze")).toBe(
      "We couldn't analyze this account right now. Please try again."
    );
  });

  test("a close that stops on a busy service says it, and still that it is safe to retry", () => {
    const msg = closeFailureMessage(
      new ApiRequestError(503, "", undefined, undefined, 30),
      "before-submit",
      []
    );
    expect(msg).toContain(`${BUSY} Try again in about 30 seconds.`);
    expect(msg).toContain("It is safe to retry.");
  });

  test("the review's check names the busy service, other answers, and no answer apart", () => {
    const busy = planRefreshFailure(
      new ApiRequestError(503, "", undefined, "service_unavailable", 30)
    );
    expect(busy).toContain("busy or not answering");
    expect(busy).toContain("signing has not started");
    expect(busy).toContain("Try again in about 30 seconds.");
    expect(busy).not.toMatch(/check your connection/i);
    expect(planRefreshFailure(new LumenWipeApiError(503, {}))).toContain("Try again in a moment.");
    expect(planRefreshFailure(new ApiRequestError(500, ""))).toBe(en(PLAN_REFRESH_UNUSABLE));
    expect(planRefreshFailure(new ApiRequestError(404, ""))).toBe(en(PLAN_REFRESH_UNUSABLE));
    expect(planRefreshFailure(new TypeError("Failed to fetch"))).toBe(en(PLAN_REFRESH_FAILED));
    expect(planRefreshFailure(new UserFacingError({ text: "Failed to connect" }))).toBe(
      en(PLAN_REFRESH_FAILED)
    );
  });
});

describe("a request over a limit", () => {
  const limited = (seconds?: number): ApiRequestError =>
    new ApiRequestError(429, "Too many requests.", "req", "rate_limited", seconds);

  test.each([
    [undefined, "Too many requests right now. Try again in a moment."],
    [20, "Too many requests right now. Try again in about 20 seconds."],
    [3599, "Too many requests right now. Try again in about 60 minutes."],
    [3600, "The daily limit for these requests has been reached. Try again in about 60 minutes."],
    [23_400, "The daily limit for these requests has been reached. Try again in about 7 hours."],
  ])("a Retry-After of %p seconds reads as %p", (seconds, phrase) => {
    for (const context of ["analyze", "review", "execute", "generic"] as const) {
      expect(toUserMessage(limited(seconds), context)).toBe(phrase);
    }
  });

  test("the daily limit answer of the web's own routes says when it ends, in both languages", async () => {
    const err = await readApiError(rateLimitedResponse(new Date("2027-01-02T17:30:00Z")));
    expect(toUserMessage(err, "analyze")).toBe(
      "The daily limit for these requests has been reached. Try again in about 7 hours."
    );
    expect(noticeText(toUserMessageNotice(err, "analyze"), "es")).toBe(
      "Se alcanzó el límite diario de estas solicitudes. Vuelve a intentarlo en unas 7 horas."
    );
  });

  test("the SDK's own 429 carries its wait too", () => {
    const err = new LumenWipeApiError(429, {}, new Headers({ "Retry-After": "40" }));
    expect(toUserMessage(err, "execute")).toBe(
      "Too many requests right now. Try again in about 40 seconds."
    );
  });

  test("the review's check says signing has not started and when to try again", () => {
    expect(planRefreshFailure(limited(23_400))).toBe(
      "The plan could not be checked again, so signing has not started. The daily limit for these requests has been reached. Try again in about 7 hours."
    );
    expect(planRefreshFailure(limited(20))).toContain("Try again in about 20 seconds.");
    expect(planRefreshFailure(new ApiRequestError(429, "", undefined, "plan_superseded"))).toBe(
      en(PLAN_REFRESH_UNUSABLE)
    );
  });
});

describe("readApiError", () => {
  function response(body: unknown, status: number): Response {
    return new Response(JSON.stringify(body), { status });
  }

  test("carries the envelope message and status", async () => {
    const err = await readApiError(
      response({ error: { code: "bad_request", message: "Choose a destination first." } }, 422)
    );
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(err.status).toBe(422);
    expect(err.code).toBe("bad_request");
    expect(toUserMessage(err, "review")).toBe("Choose a destination first.");
  });

  test.each([
    ["30", 30],
    ["0", 0],
    [null, undefined],
    ["", undefined],
    ["30abc", undefined],
    ["-5", undefined],
    ["Wed, 21 Oct 2015 07:28:00 GMT", undefined],
  ])("a Retry-After of %p is read as %p seconds", async (header, seconds) => {
    const headers = header === null ? undefined : { "Retry-After": header };
    const err = await readApiError(
      new Response(JSON.stringify({ error: { code: "service_unavailable", message: "m" } }), {
        status: 503,
        headers,
      })
    );
    expect(err.retryAfterSeconds).toBe(seconds);
  });

  test("a body without a code carries none", async () => {
    const err = await readApiError(response({ error: { message: "m" } }, 409));
    expect(err.code).toBeUndefined();
  });

  test("an old flat body reads as the generic fallback, never its raw text", async () => {
    const raw = "Account not found here";
    const err = await readApiError(response({ error: raw }, 422));
    expect(err.message).toBe("");
    expect(toUserMessage(err, "review")).not.toContain(raw);
    expect(toUserMessage(err, "review")).toBe(
      toUserMessage(new ApiRequestError(422, ""), "review")
    );
  });

  test("the close client reads a flat body as the generic fallback", async () => {
    const raw = "Account not found here";
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(response({ error: raw }, 422));
    try {
      const err = await fetchCloseTransactions({} as never, "testnet").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiRequestError);
      expect(toUserMessage(err, "execute")).not.toContain(raw);
      expect(toUserMessage(err, "execute")).toBe(
        toUserMessage(new ApiRequestError(422, ""), "execute")
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("a missing message falls back to the caller's text", async () => {
    const err = await readApiError(new Response("not json", { status: 500 }), { text: "Failed." });
    expect(err.message).toBe("Failed.");
  });
});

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

describe("closeFailureMessage truthfulness", () => {
  const plan: PlannedStep[] = [];
  const gone = new ApiRequestError(404, "gone", undefined, "account_not_found");

  test("a refused transaction says it did not take effect", () => {
    const msg = closeFailureMessage(new ApiRequestError(422, "Not enough XLM."), "refused", plan);
    expect(msg).toContain("Not enough XLM.");
    expect(msg).toMatch(/did not take effect/);
    expect(closeRetryIsSafe(new Error("x"), "refused")).toBe(true);
  });

  test("a refused transaction that carried a preimage never reads as safe", () => {
    const msg = closeFailureMessage(new ApiRequestError(422, "No."), "refused", plan, true);
    expect(msg).toContain(en(PREIMAGE_EXPOSED));
    expect(msg).not.toMatch(/safe to retry/i);
    expect(closeRetryIsSafe(new Error("x"), "refused", true)).toBe(false);
  });

  test("a preimage changes nothing before anything was sent", () => {
    expect(closeRetryIsSafe(new Error("x"), "before-submit", true)).toBe(true);
  });

  test("an account gone without a confirmed merge claims neither completion nor safety", () => {
    for (const stage of ["before-submit", "submitted", "refused"] as const) {
      const msg = closeFailureMessage(gone, stage, plan);
      expect(msg).toMatch(/could not confirm/);
      expect(msg).not.toMatch(/safe to retry|is closed|finished/i);
      expect(closeRetryIsSafe(gone, stage)).toBe(false);
    }
  });

  test("a failed transaction's own message passes only when plain", () => {
    const submission = { hash: "a", covers: [], validUntil: null };
    expect(
      toUserMessage(new CloseTransactionFailedError(submission, "Not enough XLM."), "execute")
    ).toBe("Not enough XLM.");
    expect(
      toUserMessage(new CloseTransactionFailedError(submission, "tx_bad_auth raw"), "execute")
    ).not.toContain("tx_bad_auth");
  });

  test("the unknown-outcome copy claims neither failure nor success", () => {
    expect(en(UNCONFIRMED_NOTICE)).not.toMatch(/failed|safe to retry/i);
    expect(en(STILL_UNCONFIRMED_NOTICE)).not.toMatch(/failed|safe to retry/i);
  });
});

describe("closeFailureMessage", () => {
  const roundOne = [step(0, "CANCEL_OFFERS", "pending"), step(1, "MERGE", "pending")];
  const roundTwo = [step(0, "CANCEL_OFFERS", "confirmed"), step(1, "MERGE", "pending")];
  const declined = new WalletSigningError(-4, VARIAL_ID, "User declined access");
  const mismatch = new VerificationError(
    "transfer_not_chosen",
    "op 2 pays GABC to unexpected dest"
  );

  test("a wallet decline in round one speaks only for this transaction", () => {
    const msg = closeFailureMessage(declined, "before-submit", roundOne);
    expect(msg).toMatch(/declined the request in your wallet/);
    expect(msg).toMatch(/This transaction was not signed or sent/);
    expect(msg).not.toMatch(/plan steps|nothing was sent/i);
  });

  test("a wallet decline in round two states what is already confirmed", () => {
    const msg = closeFailureMessage(declined, "before-submit", roundTwo);
    expect(msg).toMatch(/This transaction was not signed or sent/);
    expect(msg).toMatch(
      /1 of 2 plan steps are already confirmed, so your account is partly closed and still open/
    );
    expect(msg).not.toMatch(/nothing was sent/i);
  });

  test("a verification failure in round one says once that this transaction was not signed or sent", () => {
    const msg = closeFailureMessage(mismatch, "before-submit", roundOne);
    expect(msg).toMatch(/doesn't match what you approved, so it was not signed or sent/);
    expect(msg.match(/not signed/g)).toHaveLength(1);
    expect(msg).not.toMatch(/plan steps|nothing was sent|GABC/i);
  });

  test("a verification failure reads the same in a close whatever its code", () => {
    const expected = closeFailureMessage(mismatch, "before-submit", roundOne);
    for (const code of VERIFICATION_ERROR_CODES) {
      const err = new VerificationError(code, mismatch.message);
      expect(closeFailureMessage(err, "before-submit", roundOne)).toBe(expected);
    }
  });

  test("a verification failure in round two states what is already confirmed", () => {
    const msg = closeFailureMessage(mismatch, "before-submit", roundTwo);
    expect(msg).toMatch(/1 of 2 plan steps are already confirmed/);
    expect(msg).not.toMatch(/nothing was sent/i);
  });

  test("a confirmed merge reads as a closed account, never as still open", () => {
    const merged = [step(0, "CANCEL_OFFERS", "confirmed"), step(1, "MERGE", "confirmed")];
    const msg = closeFailureMessage(new Error("boom"), "submitted", merged);
    expect(msg).toMatch(/2 of 2 plan steps are already confirmed, so your account is closed/);
    expect(msg).not.toMatch(/still open/);
  });

  test("the connect flow keeps its own decline copy", () => {
    // Connecting is not signing: the kit's answer reaches it untyped.
    expect(toUserMessage(new Error("User declined access"), "wallet")).toBe(
      "You declined the connection request in your wallet, so it was not connected. Approve it when you're ready to continue."
    );
  });

  const kinds: Array<[string, unknown, CloseFailureStage]> = [
    ["wallet decline", declined, "before-submit"],
    ["verification failure", mismatch, "before-submit"],
    ["build failure", new ApiRequestError(503, ""), "before-submit"],
    ["unknown before submit", new Error("boom"), "before-submit"],
    ["submit-time service error", new ApiRequestError(500, ""), "submitted"],
    ["submit-time timeout", new ApiRequestError(504, ""), "submitted"],
    ["submit-time network error", new TypeError("Failed to fetch"), "submitted"],
    ["unknown after submit", new Error("boom"), "submitted"],
  ];

  test.each(kinds)("%s states whether retrying is safe and what has happened", (_, err, stage) => {
    for (const plan of [roundOne, roundTwo]) {
      const msg = closeFailureMessage(err, stage, plan);
      expect(msg).toMatch(/It is safe to retry\.|retrying is also safe/);
      expect(msg).toMatch(/not signed or sent|No new transaction was sent|could not be confirmed/);
      expect(msg.includes("plan steps are already confirmed")).toBe(plan === roundTwo);
      expect(msg).not.toMatch(LEAKS);
      if (stage === "submitted") {
        expect(msg).not.toMatch(/nothing was sent|not sent/i);
        expect(msg).toMatch(
          /The last transaction could not be confirmed, so check it on the explorer; retrying is also safe, because LumenWipe re-reads your account first/
        );
      }
    }
  });
});

describe("closeFailureMessage after a confirmed merge", () => {
  const merged = [step(0, "CANCEL_OFFERS", "confirmed"), step(1, "MERGE", "confirmed")];

  test.each<CloseFailureStage>(["before-submit", "submitted", "refused"])(
    "%s never calls a closed account safe to retry",
    (stage) => {
      const msg = closeFailureMessage(new Error("boom"), stage, merged);
      expect(msg).toMatch(/2 of 2 plan steps are already confirmed, so your account is closed\./);
      expect(msg).not.toMatch(/safe to retry|retrying is also safe/i);
      expect(msg).not.toMatch(/still open/);
    }
  );
});

describe("wallet pre-check errors", () => {
  test("a wallet that signed with another account is named in plain words", () => {
    const expected = Keypair.random().publicKey();
    const reported = Keypair.random().publicKey();
    const message = toUserMessage(
      new WalletSignerMismatchError(VARIAL_ID, expected, reported),
      "execute"
    );
    expect(message).toContain(
      `Your wallet signed with a different account (${reported.slice(0, 4)}…${reported.slice(-4)}).`
    );
    expect(message).toContain(`${expected.slice(0, 4)}…${expected.slice(-4)}`);
  });

  test.each([
    [Networks.PUBLIC, Networks.TESTNET, "MAINNET"],
    [Networks.TESTNET, Networks.PUBLIC, "TESTNET"],
  ])(
    "a wallet that signed for another network is told to switch to the page's",
    (requested, signedFor, name) => {
      expect(
        toUserMessage(new WalletWrongNetworkError(VARIAL_ID, requested, signedFor), "execute")
      ).toBe(
        `Your wallet signed for a different network than this page. Switch your wallet to ${name} and try again.`
      );
    }
  );
});

describe("wallet not usable at the moment of signing", () => {
  test.each([
    ["network", "mainnet", /different network than this page.*Switch it to MAINNET, then retry\./],
    ["network-unconfirmed", "testnet", /Confirm it is set to TESTNET, then retry\./],
    ["session", "mainnet", /session changed before this signature.*Reconnect your wallet/],
  ] as const)("%s on %s reads as plain copy", (reason, network, copy) => {
    expect(toUserMessage(new WalletNotUsableError(reason, network), "execute")).toMatch(copy);
  });
});
