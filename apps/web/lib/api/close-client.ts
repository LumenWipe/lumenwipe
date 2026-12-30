import type {
  ClosePlanRequest,
  CloseTransactionsRequest,
  PlanResponse,
  TransactionsResponse,
} from "@lumenwipe/sdk";
import type { Network } from "@/config/networks";
import { appLocale, appLocaleHeaders } from "@/lib/i18n/app-locale";
import type { Locale } from "@/lib/i18n/locale";
import { readApiError } from "@/lib/utils/user-error";
import { retryOnceWhenBusy, type BusyRetryOptions } from "@/lib/api/busy-retry";

/** Builds the deterministic close plan (decision points, estimate) via the proxy. Planning
 *  changes nothing, so with `busy` a busy answer is waited out and the plan asked for once more.
 *  The plan's text is asked for in `locale`, read once for the whole call, so a switch during a
 *  busy wait never changes the language the answer is in from the one the caller recorded.
 *  `ahead` gives the answer to this same request when it was already asked for, else null. */
export async function fetchClosePlan(
  body: ClosePlanRequest,
  network: Network,
  signal?: AbortSignal,
  busy?: BusyRetryOptions,
  locale: Locale = appLocale(),
  ahead?: () => Promise<Response | null>
): Promise<PlanResponse> {
  const once = async (): Promise<PlanResponse> => {
    const res =
      (await ahead?.()) ??
      (await fetch(`/api/v1/${network}/close/plan`, {
        signal,
        method: "POST",
        headers: { "Content-Type": "application/json", ...appLocaleHeaders(locale) },
        body: JSON.stringify(body),
      }));
    if (!res.ok) throw await readApiError(res);
    return (await res.json()) as PlanResponse;
  };
  return busy ? retryOnceWhenBusy(once, busy) : once();
}

/**
 * Requests the next batch of unsigned close transactions via the proxy. A close can span
 * several rounds: sign + submit the returned transactions, then call again while
 * `remaining.requiresAnotherCall` is true.
 */
export async function fetchCloseTransactions(
  body: CloseTransactionsRequest,
  network: Network
): Promise<TransactionsResponse> {
  const res = await fetch(`/api/v1/${network}/close/transactions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...appLocaleHeaders() },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await readApiError(res);
  return (await res.json()) as TransactionsResponse;
}
