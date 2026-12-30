import { describe, expect, test } from "bun:test";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import { HttpException } from "@nestjs/common";
import { FILTER_CATCH_EXCEPTIONS } from "@nestjs/common/constants";
import type { ArgumentsHost } from "@nestjs/common";
import { PlanErrorFilter, TransactionErrorFilter } from "@/close/domain-error.filters";
import { CloseBuildError } from "@/lib/close-api/build-transactions";
import {
  decisionIdFor,
  InvalidConversionFloorError,
  LEAVE_CHOICE,
  MissingConversionFloorError,
  MissingTransferDestinationError,
  tokenDecisionId,
  unreadTokensBlocker,
  UnrecognizedConversionProviderError,
  UnsupportedTransferDestinationError,
} from "@/lib/close-api/decisions";
import { mapDomainError, PLAN_ERRORS, TRANSACTION_ERRORS } from "@/lib/close-api/domain-errors";
import { DestinationReadError, LedgerReadError } from "@/lib/close-api/merge-preflight";
import { IssuerReadError } from "@/lib/close-api/issuance-preflight";
import { planBatch } from "@/lib/close-api/batch-plan";
import { TruncatedCollectionError } from "@/lib/stellar/horizon-http";
import { UnreadTokensError } from "@/lib/stellar/soroban-tokens";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { PlanSupersededError } from "@/lib/close-api/plan-lanes";
import {
  AccountNotFoundError,
  AccountStateChangedError,
  AssetRouteLostError,
  UnusableProviderResponseError,
} from "@/lib/utils/errors";
import { ALL_ON } from "@/config/kill-switches";
import { respondIn } from "../support/request-context";

const ADDRESS = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const CONTRACT = "CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE";

function respondWith(filter: PlanErrorFilter | TransactionErrorFilter, error: unknown) {
  const sent: { status?: number; body?: unknown; headers: Record<string, string> } = {
    headers: {},
  };
  const res = {
    getHeader: (name: string) => sent.headers[name],
    setHeader(name: string, value: string) {
      sent.headers[name] = value;
    },
    status(code: number) {
      sent.status = code;
      return res;
    },
    json(body: unknown) {
      sent.body = body;
    },
  };
  const host = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ArgumentsHost;
  filter.catch(error, host);
  return sent;
}

/** Every 503 tells the client when to retry, the domain-mapped ones included. */
const retryAfterFor = (status: number): Record<string, string> =>
  status === 503 ? { "Retry-After": "30" } : {};

type Case = [string, Error, number, string, unknown];

const PLAN_CASES: Case[] = [
  ["account not found", new AccountNotFoundError(ADDRESS), 404, "account_not_found", undefined],
  [
    "account changed",
    new AccountStateChangedError("sequence moved"),
    409,
    "state_changed",
    undefined,
  ],
  [
    "truncated collection",
    new TruncatedCollectionError("too many offers"),
    422,
    "account_too_large",
    undefined,
  ],
  [
    "unusable provider",
    new UnusableProviderResponseError(ADDRESS, ["offers"]),
    502,
    "provider_response_unusable",
    undefined,
  ],
  [
    "destination read failed",
    new DestinationReadError(ADDRESS),
    503,
    "destination_read_failed",
    undefined,
  ],
  ["issuer read failed", new IssuerReadError(), 503, "issuer_read_failed", undefined],
  ["ledger read failed", new LedgerReadError(), 503, "service_unavailable", undefined],
  [
    "provider timed out",
    new UpstreamError("timeout", "horizon"),
    503,
    "service_unavailable",
    undefined,
  ],
  [
    "provider rate limited",
    new UpstreamError("rate_limited", "horizon"),
    503,
    "service_unavailable",
    undefined,
  ],
  [
    "provider refused the request",
    new UpstreamError("bad_response", "horizon"),
    502,
    "provider_response_unusable",
    undefined,
  ],
  [
    "unsupported transfer destination",
    new UnsupportedTransferDestinationError(`USDC:${ADDRESS}`, "muxed_contract"),
    400,
    "unsupported_address_type",
    { addressType: "muxed_contract", decisionId: decisionIdFor(`USDC:${ADDRESS}`) },
  ],
  ["replaced by a newer plan", new PlanSupersededError(), 429, "plan_superseded", undefined],
];

const TRANSACTION_CASES: Case[] = [
  ["account not found", new AccountNotFoundError(ADDRESS), 404, "account_not_found", undefined],
  [
    "account changed",
    new AccountStateChangedError("sequence moved"),
    409,
    "state_changed",
    undefined,
  ],
  [
    "asset route lost",
    new AssetRouteLostError(`USDC:${ADDRESS}`, "USDC"),
    409,
    "quote_drifted",
    undefined,
  ],
  [
    "destination read failed",
    new DestinationReadError(ADDRESS),
    503,
    "destination_read_failed",
    undefined,
  ],
  [
    "unusable provider",
    new UnusableProviderResponseError(ADDRESS, ["balances"]),
    502,
    "provider_response_unusable",
    undefined,
  ],
  ["issuer read failed", new IssuerReadError(), 503, "issuer_read_failed", undefined],
  ["ledger read failed", new LedgerReadError(), 503, "service_unavailable", undefined],
  [
    "provider timed out",
    new UpstreamError("timeout", "horizon"),
    503,
    "service_unavailable",
    undefined,
  ],
  [
    "provider rate limited",
    new UpstreamError("rate_limited", "horizon"),
    503,
    "service_unavailable",
    undefined,
  ],
  [
    "provider refused the request",
    new UpstreamError("bad_response", "horizon"),
    502,
    "provider_response_unusable",
    undefined,
  ],
  [
    "live balance read failed",
    new LiveReadError("The USDC balance"),
    503,
    "service_unavailable",
    undefined,
  ],

  [
    "unsupported transfer destination",
    new UnsupportedTransferDestinationError(`USDC:${ADDRESS}`, "muxed_contract"),
    400,
    "unsupported_address_type",
    { addressType: "muxed_contract", decisionId: decisionIdFor(`USDC:${ADDRESS}`) },
  ],
  [
    "token balance unread",
    new UnreadTokensError([CONTRACT]),
    422,
    "soroban_token_unreadable",
    { decisionIds: [tokenDecisionId(CONTRACT)], choice: LEAVE_CHOICE },
  ],
  [
    "missing transfer destination",
    new MissingTransferDestinationError(`USDC:${ADDRESS}`),
    422,
    "transfer_destination_missing",
    { decisionId: decisionIdFor(`USDC:${ADDRESS}`) },
  ],
  [
    "missing conversion floor",
    new MissingConversionFloorError(CONTRACT),
    422,
    "conversion_floor_missing",
    { decisionId: tokenDecisionId(CONTRACT) },
  ],
  [
    "malformed classic conversion floor",
    new InvalidConversionFloorError(`USDC:${ADDRESS}`),
    422,
    "conversion_floor_missing",
    { decisionId: decisionIdFor(`USDC:${ADDRESS}`) },
  ],
  [
    "unrecognized provider",
    new UnrecognizedConversionProviderError(CONTRACT, "xbulll"),
    422,
    "conversion_provider_unrecognized",
    { decisionId: tokenDecisionId(CONTRACT) },
  ],
];

describe("PlanErrorFilter", () => {
  test.each(PLAN_CASES)("%s", (_name, error, status, code, details) => {
    const expected: Record<string, unknown> = { code, message: error.message };
    if (details !== undefined) expected.details = details;
    expect(respondWith(new PlanErrorFilter(), error)).toEqual({
      status,
      body: { error: expected },
      headers: retryAfterFor(status),
    });
  });
});

describe("the language of a domain error", () => {
  test("both filters keep the message for the response boundary to write in the request's language", async () => {
    const error = new AccountNotFoundError(ADDRESS);
    for (const filter of [new PlanErrorFilter(), new TransactionErrorFilter()]) {
      expect(await respondIn("es", () => respondWith(filter, error).body)).toEqual({
        error: {
          code: "account_not_found",
          message: `La cuenta ${ADDRESS} no existe en esta red.`,
        },
      });
      expect(respondWith(filter, error).body).toEqual({
        error: { code: "account_not_found", message: error.message },
      });
    }
  });

  test("a message taken from a blocker is written in it too", async () => {
    const filter = new TransactionErrorFilter();
    const error = new UnreadTokensError([CONTRACT]);
    expect(await respondIn("es", () => respondWith(filter, error).body)).toEqual({
      error: {
        code: "soroban_token_unreadable",
        message: expect.stringContaining("No se pudo leer el saldo del token CA3D…GAXE"),
        details: { decisionIds: [tokenDecisionId(CONTRACT)], choice: LEAVE_CHOICE },
      },
    });
  });
});

describe("TransactionErrorFilter", () => {
  test.each(TRANSACTION_CASES)("%s", (_name, error, status, code, details) => {
    const expected: Record<string, unknown> = { code, message: expectedMessage(error) };
    if (details !== undefined) expected.details = details;
    expect(respondWith(new TransactionErrorFilter(), error)).toEqual({
      status,
      body: { error: expected },
      headers: retryAfterFor(status),
    });
  });
});

function expectedMessage(error: Error): string {
  if (error instanceof AssetRouteLostError) {
    return "A conversion route is no longer available; re-plan and retry.";
  }
  if (error instanceof UnreadTokensError) return unreadTokensBlocker(error.contracts).message;
  return error.message;
}

describe("what each filter catches", () => {
  const caught = (filter: object): unknown[] =>
    Reflect.getMetadata(FILTER_CATCH_EXCEPTIONS, filter.constructor) as unknown[];

  test("the plan filter catches exactly the planning errors", () => {
    expect(new Set(caught(new PlanErrorFilter()))).toEqual(
      new Set(PLAN_CASES.map(([, e]) => e.constructor))
    );
  });

  test("the transactions filter catches exactly the build-time domain errors", () => {
    expect(new Set(caught(new TransactionErrorFilter()))).toEqual(
      new Set(TRANSACTION_CASES.map(([, e]) => e.constructor))
    );
  });

  test("neither mapping claims an HttpException or a CloseBuildError", () => {
    const passThrough = [
      new HttpException({ error: { code: "invalid_body" } }, 400),
      new CloseBuildError("memo_required", "memo", 422),
      new Error("boom"),
    ];
    for (const error of passThrough) {
      expect(mapDomainError(PLAN_ERRORS, error)).toBeNull();
      expect(mapDomainError(TRANSACTION_ERRORS, error)).toBeNull();
    }
  });

  test("plan-only errors stay out of the transactions mapping and the reverse", () => {
    expect(mapDomainError(TRANSACTION_ERRORS, new TruncatedCollectionError("x"))).toBeNull();
    expect(mapDomainError(PLAN_ERRORS, new AssetRouteLostError("a", "A"))).toBeNull();
  });
});

describe("close/plan and close/batch-plan share one mapping", () => {
  test.each(PLAN_CASES)("%s is the same blocker code", async (_name, error, _status, code) => {
    const [{ plan }] = await planBatch([ADDRESS], null, "testnet", ALL_ON, {
      buildAccountPlan: () => Promise.reject(error),
    });
    expect(plan.status).toBe("blocked");
    expect(plan.blockers).toEqual([{ code, message: error.message }]);
  });

  test("an unrecognized error falls back to plan_failed", async () => {
    const [{ plan }] = await planBatch([ADDRESS], null, "testnet", ALL_ON, {
      buildAccountPlan: () => Promise.reject(new Error("boom")),
    });
    expect(plan.blockers).toEqual([
      { code: "plan_failed", message: `Failed to build the close plan for ${ADDRESS}.` },
    ]);
  });
});
