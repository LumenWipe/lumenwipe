/**
 * The HTTP seam to OctoPos, the DeFi position provider (architecture.md §7.1).
 *
 * Unlike horizon-http.ts, this never throws: DeFi detection is an optional enhancement with a
 * designed degraded mode - an OctoPos outage never blocks a classic-only close (issue #145),
 * and architecture.md §7.1 has the same "classic entries process normally" fallback - so every
 * failure - unconfigured, timeout, a bad status, a malformed body - becomes a typed { ok: false }
 * the caller logs and falls back from, rather than a rejection that would have to be caught at
 * every call site.
 */

import { currentReadMemo } from "@/common/request-context";
import { OCTOPOS_TIMEOUT_MS } from "@/config/constants";
import { countedFetch, recordUpstream } from "@/lib/stellar/upstream-metrics";

export interface OctoPosDeps {
  /** Empty string means "not configured" - the caller intentionally opted out of DeFi detection. */
  baseUrl: string;
  apiKey?: string;
  /** Defaults to global fetch. Injected in tests to stub responses and count calls. */
  fetch?: typeof globalThis.fetch;
}

export type OctoPosResult =
  | { ok: true; raw: unknown }
  | { ok: false; reason: "unconfigured" | "unavailable" | "dropped"; detail: string };

/** The result of a read that was cut before it had an answer. */
export const OCTOPOS_DROPPED: OctoPosResult = {
  ok: false,
  reason: "dropped",
  detail: "OctoPos was no longer needed",
};

function normalizeBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

// One retry, not two: an OctoPos that stalls already costs up to 4 * OCTOPOS_TIMEOUT_MS (headers
// and body, twice) in AbortController timeouts alone, and that combined budget has to stay well
// under the web proxy's own request deadline.
const MAX_RETRIES = 1;
const BACKOFF_MS = 300;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * GETs an address's OctoPos portfolio. Retries a small, bounded number of times on 429/5xx -
 * short deliberately, since this is a non-essential enhancement that should fail fast into
 * degraded mode rather than stall an analyze call waiting on a third party. Aborting `dropped`
 * (with `NO_LONGER_NEEDED`) cuts what is on its way and asks nothing more.
 */
export function fetchOctoPosPortfolio(
  address: string,
  deps: OctoPosDeps,
  dropped?: AbortSignal
): Promise<OctoPosResult> {
  const reads = currentReadMemo();
  const read = (): Promise<OctoPosResult> => readAndRecord(address, deps, dropped);
  // A caller that waits for the answer never shares a read that another one may cut.
  return reads ? reads.read(`octopos:${dropped ? "droppable" : "whole"}:${address}`, read) : read();
}

async function readAndRecord(
  address: string,
  deps: OctoPosDeps,
  dropped: AbortSignal | undefined
): Promise<OctoPosResult> {
  const result = await readPortfolio(address, deps, dropped);
  if (!result.ok && result.reason === "unavailable") {
    recordUpstream("mainnet", "defi", "unavailable");
  }
  return result;
}

async function readPortfolio(
  address: string,
  deps: OctoPosDeps,
  dropped: AbortSignal | undefined
): Promise<OctoPosResult> {
  if (!deps.baseUrl) {
    return {
      ok: false,
      reason: "unconfigured",
      detail: "OctoPos is not configured",
    };
  }

  const doFetch = countedFetch("defi", "mainnet", deps.fetch ?? globalThis.fetch);
  const url = `${normalizeBase(deps.baseUrl)}/v1/positions/${address}`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (deps.apiKey) headers["x-api-key"] = deps.apiKey;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (dropped?.aborted) return OCTOPOS_DROPPED;
    let res: Response;
    let body = "";
    const controller = new AbortController();
    const cut = (): void => controller.abort();
    const signal = dropped ? AbortSignal.any([controller.signal, dropped]) : controller.signal;
    let timer = setTimeout(cut, OCTOPOS_TIMEOUT_MS);
    try {
      res = await doFetch(url, { headers, cache: "no-store", signal });
      // The body gets as long again: one that stalls after its headers would hold the read for good.
      clearTimeout(timer);
      timer = setTimeout(cut, OCTOPOS_TIMEOUT_MS);
      if (res.ok) body = await res.text();
    } catch (err) {
      if (dropped?.aborted) return OCTOPOS_DROPPED;
      if (attempt === MAX_RETRIES) {
        return {
          ok: false,
          reason: "unavailable",
          detail: `OctoPos request failed (${url}): ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      await sleep(BACKOFF_MS * 2 ** attempt);
      continue;
    } finally {
      clearTimeout(timer);
    }

    if (res.ok) {
      try {
        return { ok: true, raw: JSON.parse(body) as unknown };
      } catch (err) {
        return {
          ok: false,
          reason: "unavailable",
          detail: `OctoPos returned a non-JSON body (${url}): ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < MAX_RETRIES) {
      await sleep(BACKOFF_MS * 2 ** attempt);
      continue;
    }

    return {
      ok: false,
      reason: "unavailable",
      detail: `OctoPos request failed with ${res.status} (${url})`,
    };
  }

  return { ok: false, reason: "unavailable", detail: `OctoPos request exhausted retries (${url})` };
}
