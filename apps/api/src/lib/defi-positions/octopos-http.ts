/**
 * The HTTP seam to OctoPos, the DeFi position provider (architecture.md §7.1).
 *
 * Unlike horizon-http.ts, this never throws: DeFi detection is an optional enhancement with a
 * designed degraded mode - an OctoPos outage never blocks a classic-only close (issue #145),
 * and architecture.md §7.1 has the same "classic entries process normally" fallback - so every
 * failure - unconfigured, timeout, a bad status, a malformed body - becomes a typed { ok: false }
 * the caller logs and falls back from, rather than a rejection that would have to be caught at
 * every call site.
 *
 * OctoPos keeps data only for the addresses subscribed to it, and the API subscribes none. That it
 * does not track an address is therefore its usual answer, and `askOctoPos` remembers it.
 */

import { currentReadMemo, isRequestOver } from "@/common/request-context";
import { SharedReads } from "@/common/shared-reads";
import { OCTOPOS_TIMEOUT_MS } from "@/config/constants";
import { countedFetch, recordUpstream } from "@/lib/stellar/upstream-metrics";
import { saysUntracked } from "./octopos-adapter";

export interface OctoPosDeps {
  /** Empty string means "not configured" - the caller intentionally opted out of DeFi detection. */
  baseUrl: string;
  apiKey?: string;
  /** Defaults to global fetch. Injected in tests to stub responses and count calls. */
  fetch?: typeof globalThis.fetch;
}

export type OctoPosResult =
  | { ok: true; raw: unknown }
  | { ok: false; reason: "unconfigured" | "unavailable" | "untracked"; detail: string };

function normalizeBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

// One retry, not two: an OctoPos that stalls already costs up to 4 * OCTOPOS_TIMEOUT_MS (headers
// and body, twice) in AbortController timeouts alone, and that combined budget has to stay well
// under the web proxy's own request deadline.
const MAX_RETRIES = 1;
const BACKOFF_MS = 300;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How long OctoPos's word that it does not track an address counts, from when it was asked. */
export const UNTRACKED_FOR_MS = 600_000;

// Process-local: the addresses OctoPos does not track, and when it was asked about each.
const untracked = new Map<string, number>();

const sharedReads = new SharedReads();

/** Test-only: forgets what OctoPos said, and the questions nobody waits for any more. */
export function resetOctoPosAnswers(): void {
  untracked.clear();
  sharedReads.clear();
}

function noteUntracked(address: string, askedAt: number): void {
  const expired = Date.now() - UNTRACKED_FOR_MS;
  for (const [known, at] of untracked) {
    if (at <= expired) untracked.delete(known);
  }
  untracked.set(address, askedAt);
}

function isKnownUntracked(address: string): boolean {
  const askedAt = untracked.get(address);
  return askedAt !== undefined && Date.now() - askedAt < UNTRACKED_FOR_MS;
}

/**
 * What OctoPos says of an address whose account is being read, or null when it has said in the last
 * `UNTRACKED_FOR_MS` that it does not track it. With an API key, which may have subscriptions of its
 * own, it is always asked. An analysis and a plan that begin together ask once.
 */
export async function askOctoPos(
  address: string,
  deps: OctoPosDeps
): Promise<OctoPosResult | null> {
  if (!deps.apiKey && isKnownUntracked(address)) return null;
  return sharedReads.read(address, () => fetchOctoPosPortfolio(address, deps));
}

/**
 * GETs an address's OctoPos portfolio. Retries a small, bounded number of times on 429/5xx -
 * short deliberately, since this is a non-essential enhancement that should fail fast into
 * degraded mode rather than stall an analyze call waiting on a third party. A request that is over
 * may have left this on its way: what arrives then still says whether the address is tracked.
 */
export function fetchOctoPosPortfolio(address: string, deps: OctoPosDeps): Promise<OctoPosResult> {
  const reads = currentReadMemo();
  const read = (): Promise<OctoPosResult> => readAndRecord(address, deps);
  return reads ? reads.read(`octopos:${address}`, read) : read();
}

async function readAndRecord(address: string, deps: OctoPosDeps): Promise<OctoPosResult> {
  const askedAt = Date.now();
  const result = await readPortfolio(address, deps);
  if (result.ok && saysUntracked(result.raw)) {
    noteUntracked(address, askedAt);
    return { ok: false, reason: "untracked", detail: "OctoPos does not track this address" };
  }
  if (!result.ok && result.reason === "unavailable") {
    recordUpstream("mainnet", "defi", "unavailable");
  }
  return result;
}

async function readPortfolio(address: string, deps: OctoPosDeps): Promise<OctoPosResult> {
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
    let res: Response;
    let body = "";
    const controller = new AbortController();
    // The process stands still between requests, so once nobody waits the time that has passed says
    // nothing about OctoPos, whose answer may have been there all along.
    const cut = (): void => {
      if (!isRequestOver()) controller.abort();
    };
    let timer = setTimeout(cut, OCTOPOS_TIMEOUT_MS);
    try {
      res = await doFetch(url, { headers, cache: "no-store", signal: controller.signal });
      // The body gets as long again: one that stalls after its headers would hold the read for good.
      clearTimeout(timer);
      timer = setTimeout(cut, OCTOPOS_TIMEOUT_MS);
      if (res.ok) body = await res.text();
    } catch (err) {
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
