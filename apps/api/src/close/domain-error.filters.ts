import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from "@nestjs/common";
import type { Response } from "express";
import {
  ErrorEnvelopeFilter,
  setServiceUnavailableRetryAfter,
} from "@/common/error-envelope.filter";
import { localize } from "@/i18n/localize";
import { carryTexts } from "@/i18n/text";
import { currentLocale } from "@/common/request-context";
import {
  type DomainErrorEntry,
  mapDomainError,
  PLAN_ERRORS,
  TRANSACTION_ERRORS,
} from "@/lib/close-api/domain-errors";

function respond(
  entries: readonly DomainErrorEntry[],
  exception: unknown,
  host: ArgumentsHost,
  localized: boolean
) {
  const mapped = mapDomainError(entries, exception);
  if (!mapped) {
    new ErrorEnvelopeFilter(localized).catch(exception, host);
    return;
  }
  const error: Record<string, unknown> = carryTexts(mapped, {
    code: mapped.code,
    message: mapped.message,
  });
  if (mapped.details !== undefined) error.details = mapped.details;
  const res = host.switchToHttp().getResponse<Response>();
  setServiceUnavailableRetryAfter(res, mapped.status);
  const body = { error };
  res.status(mapped.status).json(localized ? localize(body, currentLocale()) : body);
}

/** A planning error, its message in the language the request asked for. */
@Catch(...PLAN_ERRORS.map((e) => e.type))
export class PlanErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    respond(PLAN_ERRORS, exception, host, true);
  }
}

/** A refusal a plan route raises itself, its message in the language the request asked for. */
@Catch(HttpException)
export class PlanHttpErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    new ErrorEnvelopeFilter(true).catch(exception, host);
  }
}

@Catch(...TRANSACTION_ERRORS.map((e) => e.type))
export class TransactionErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    respond(TRANSACTION_ERRORS, exception, host, false);
  }
}
