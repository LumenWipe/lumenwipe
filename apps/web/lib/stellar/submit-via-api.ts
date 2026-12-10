import type { TransactionLookupResponse } from "@lumenwipe/sdk";
import type { Network } from "@/config/networks";
import { readApiError, UserFacingError } from "@/lib/utils/user-error";
import { appLocaleHeaders } from "@/lib/i18n/app-locale";

// Past the route's maxDuration, so the server always gets to answer first.
const SUBMIT_TIMEOUT_MS = 60_000;
const LOOKUP_TIMEOUT_MS = 60_000;

export interface SubmitResult {
  txHash: string;
  ledger: number;
}

/**
 * Submits a client-signed transaction through the server-side proxy
 * (`POST /api/v1/:network/submit` → apps/api), which relays it to the network
 * and waits for confirmation. The browser never talks to Stellar RPC directly;
 * signing stays client-side, submission is the API's job.
 */
export async function submitViaApi(signedXdr: string, network: Network): Promise<SubmitResult> {
  const res = await fetch(`/api/v1/${network}/submit`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...appLocaleHeaders() },
    body: JSON.stringify({ signedXdr }),
    signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
  });

  if (!res.ok) throw await readApiError(res, { key: "submitFailed" });

  const data = (await res.json().catch(() => ({}))) as { hash?: string; ledger?: number };

  // A 2xx with no hash means the response contract drifted; fail loudly rather
  // than marking a step "confirmed" with an empty hash.
  if (!data.hash) {
    throw new UserFacingError({ key: "submitUnconfirmed" });
  }

  return { txHash: data.hash, ledger: data.ledger ?? 0 };
}

/** Looks a transaction up by hash through the proxy. Sends nothing. A thrown error here says
 *  nothing about the transaction. */
export async function lookupViaApi(
  hash: string,
  network: Network
): Promise<TransactionLookupResponse> {
  const res = await fetch(`/api/v1/${network}/transactions/${hash}`, {
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    headers: appLocaleHeaders(),
  });
  if (!res.ok) throw await readApiError(res);
  return (await res.json()) as TransactionLookupResponse;
}
