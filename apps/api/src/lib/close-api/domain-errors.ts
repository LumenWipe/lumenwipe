import type { ErrorCode } from "@lumenwipe/types";
import { carryTexts, english, localized, text } from "@/i18n/text";
import { TruncatedCollectionError } from "@/lib/stellar/horizon-http";
import { PlanSupersededError } from "@/lib/close-api/plan-lanes";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import {
  AccountNotFoundError,
  AccountStateChangedError,
  AssetRouteLostError,
  UnusableProviderResponseError,
} from "@/lib/utils/errors";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import { UnreadTokensError } from "@/lib/stellar/soroban-tokens";
import { DestinationReadError, LedgerReadError } from "@/lib/close-api/merge-preflight";
import { IssuerReadError } from "@/lib/close-api/issuance-preflight";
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

export interface MappedError {
  code: ErrorCode;
  status: number;
  message: string;
  details?: unknown;
}

export interface DomainErrorEntry {
  type: new (...args: never[]) => Error;
  map: (error: unknown) => MappedError | null;
}

/** The mapped error keeps the error's own localized message, unless it says something else. */
function entry<E extends Error>(
  type: new (...args: never[]) => E,
  map: (error: E) => MappedError
): DomainErrorEntry {
  return {
    type,
    map: (error) => {
      if (!(error instanceof type)) return null;
      const mapped = map(error);
      return mapped.message === error.message ? carryTexts(error, mapped) : mapped;
    },
  };
}

const ACCOUNT_NOT_FOUND = entry(AccountNotFoundError, (e) => ({
  code: "account_not_found",
  status: 404,
  message: e.message,
}));

/** A property of the account, with a message that explains it - not a server fault. */
const ACCOUNT_TOO_LARGE = entry(TruncatedCollectionError, (e) => ({
  code: "account_too_large",
  status: 422,
  message: e.message,
}));

/** Not a fault: the account moved under the read, and the caller plans again from a fresh one. */
const STATE_CHANGED = entry(AccountStateChangedError, (e) => ({
  code: "state_changed",
  status: 409,
  message: e.message,
}));

/** A misconfigured provider, upstream of us rather than a fault in the request. */
const PROVIDER_UNUSABLE = entry(UnusableProviderResponseError, (e) => ({
  code: "provider_response_unusable",
  status: 502,
  message: e.message,
}));

/** A failed read, not an answer: retrying may succeed, so it must never read as "missing". */
const DESTINATION_READ_FAILED = entry(DestinationReadError, (e) => ({
  code: "destination_read_failed",
  status: 503,
  message: e.message,
}));

const ISSUER_READ_FAILED = entry(IssuerReadError, (e) => ({
  code: "issuer_read_failed",
  status: 503,
  message: e.message,
}));

const LEDGER_READ_FAILED = entry(LedgerReadError, (e) => ({
  code: "service_unavailable",
  status: 503,
  message: e.message,
}));

const LIVE_READ_FAILED = entry(LiveReadError, (e) => ({
  code: "service_unavailable",
  status: 503,
  message: e.message,
}));

/** A provider that could not be reached is an outage to retry; one that refused the request is a
 *  provider we cannot use. Neither message carries a status code or an address. */
const PLAN_SUPERSEDED = entry(PlanSupersededError, (e) => ({
  code: "plan_superseded",
  status: 429,
  message: e.message,
}));

const UPSTREAM_FAILED = entry(UpstreamError, (e) =>
  e.kind === "bad_response"
    ? { code: "provider_response_unusable", status: 502, message: e.message }
    : { code: "service_unavailable", status: 503, message: e.message }
);

/** A transfer answer naming a contract or muxed contract address: refused by kind, in the plan
 *  and in the transactions round alike, before anything is read or built. */
const UNSUPPORTED_TRANSFER_DESTINATION = entry(UnsupportedTransferDestinationError, (e) => ({
  code: "unsupported_address_type",
  status: 400,
  message: e.message,
  details: { addressType: e.kind, decisionId: decisionIdFor(e.asset) },
}));

export const UPSTREAM_ERRORS: readonly DomainErrorEntry[] = [UPSTREAM_FAILED];

/** What `close/plan` and each `close/batch-plan` address recognise as a planning failure. */
export const PLAN_ERRORS: readonly DomainErrorEntry[] = [
  ACCOUNT_NOT_FOUND,
  ACCOUNT_TOO_LARGE,
  STATE_CHANGED,
  PROVIDER_UNUSABLE,
  DESTINATION_READ_FAILED,
  ISSUER_READ_FAILED,
  LEDGER_READ_FAILED,
  UPSTREAM_FAILED,
  UNSUPPORTED_TRANSFER_DESTINATION,
  PLAN_SUPERSEDED,
];

/** What `close/transactions` recognises; anything else is a `transactions_failed`. */
export const TRANSACTION_ERRORS: readonly DomainErrorEntry[] = [
  ACCOUNT_NOT_FOUND,
  STATE_CHANGED,
  PROVIDER_UNUSABLE,
  DESTINATION_READ_FAILED,
  ISSUER_READ_FAILED,
  LEDGER_READ_FAILED,
  LIVE_READ_FAILED,
  UPSTREAM_FAILED,
  entry(AssetRouteLostError, () => {
    const message = text("tx.routeLost");
    return localized(
      { code: "quote_drifted" as const, status: 409, message: english(message) },
      { message }
    );
  }),
  UNSUPPORTED_TRANSFER_DESTINATION,
  entry(UnreadTokensError, (e) => {
    const blocker = unreadTokensBlocker(e.contracts);
    return carryTexts(blocker, {
      code: "soroban_token_unreadable" as const,
      status: 422,
      message: blocker.message,
      details: { decisionIds: e.contracts.map(tokenDecisionId), choice: LEAVE_CHOICE },
    });
  }),
  entry(MissingTransferDestinationError, (e) => ({
    code: "transfer_destination_missing",
    status: 422,
    message: e.message,
    details: { decisionId: decisionIdFor(e.asset) },
  })),
  entry(MissingConversionFloorError, (e) => ({
    code: "conversion_floor_missing",
    status: 422,
    message: e.message,
    details: { decisionId: tokenDecisionId(e.contract) },
  })),
  entry(InvalidConversionFloorError, (e) => ({
    code: "conversion_floor_missing",
    status: 422,
    message: e.message,
    details: { decisionId: decisionIdFor(e.asset) },
  })),
  entry(UnrecognizedConversionProviderError, (e) => ({
    code: "conversion_provider_unrecognized",
    status: 422,
    message: e.message,
    details: { decisionId: tokenDecisionId(e.contract) },
  })),
];

export function mapDomainError(
  entries: readonly DomainErrorEntry[],
  error: unknown
): MappedError | null {
  for (const candidate of entries) {
    const mapped = candidate.map(error);
    if (mapped) return mapped;
  }
  return null;
}
