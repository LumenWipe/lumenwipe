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

import { currentReadMemo, isRequestAnswered } from "@/common/request-context";
import { SharedReads } from "@/common/shared-reads";
import { OCTOPOS_TIMEOUT_MS } from "@/config/constants";
import { countedFetch, recordUpstream } from "@/lib/stellar/upstream-metrics";
import { describeError } from "@/lib/utils/errors";
import { withTimeout } from "@/lib/utils/with-timeout";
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

/** The longest anyone waits: for the headers and the body, twice, and for the pause between. */
const OCTOPOS_WAIT_MS = (MAX_RETRIES + 1) * 2 * OCTOPOS_TIMEOUT_MS + BACKOFF_MS;

/** How much longer an answer may take once every request that asked for it has been answered. */
const LEFT_BEHIND_MS = 60_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How long OctoPos's word that it does not track an address counts, from when it was asked. */
export const UNTRACKED_FOR_MS = 600_000;

const UNTRACKED: OctoPosResult = {
  ok: false,
  reason: "untracked",
  detail: "OctoPos does not track this address",
};

// Process-local: the newest thing OctoPos has said of each address, without an API key. That it does
// not track it holds from when it was asked. That it does holds from when it was heard, because a
// retry or a slow look can have found it out long after the question.
const newestAnswers = new Map<string, { since: number; isUntracked: boolean }>();

const sharedReads = new SharedReads();

/** Test-only: forgets what OctoPos said, and lets nobody join a question that is on its way. */
export function resetOctoPosAnswers(): void {
  newestAnswers.clear();
  sharedReads.clear();
}

/** Test-only: the addresses that are remembered. */
export function rememberedAddresses(): string[] {
  return [...newestAnswers.keys()];
}

function remember(address: string, askedAt: number, isUntracked: boolean): void {
  const expired = Date.now() - UNTRACKED_FOR_MS;
  for (const [known, answer] of newestAnswers) {
    if (answer.since <= expired) newestAnswers.delete(known);
  }
  const since = isUntracked ? askedAt : Date.now();
  // A question that was left on its way can be answered after a newer one.
  const newest = newestAnswers.get(address);
  if (!newest || newest.since <= since) newestAnswers.set(address, { since, isUntracked });
}

function isKnownUntracked(address: string): boolean {
  const newest = newestAnswers.get(address);
  return newest?.isUntracked === true && Date.now() - newest.since < UNTRACKED_FOR_MS;
}

/**
 * What OctoPos says of an address whose account is being read. Once it has said that it does not track
 * it, it is not asked again for `UNTRACKED_FOR_MS`, unless there is an API key. An analysis and a plan
 * that begin together ask once.
 */
export async function askOctoPos(address: string, deps: OctoPosDeps): Promise<OctoPosResult> {
  if (isKnownUntracked(address)) return UNTRACKED;
  const answer = sharedReads.read(address, () => fetchOctoPosPortfolio(address, deps));
  // The question may be one that an earlier run of the status probe has left on its way.
  return withTimeout(answer, OCTOPOS_WAIT_MS, `no answer in ${OCTOPOS_WAIT_MS} ms`).catch(
    (err: unknown): OctoPosResult => ({
      ok: false,
      reason: "unavailable",
      detail: `OctoPos request failed: ${describeError(err)}`,
    })
  );
}

/**
 * GETs an address's OctoPos portfolio. Retries a small, bounded number of times on 429/5xx -
 * short deliberately, since this is a non-essential enhancement that should fail fast into
 * degraded mode rather than stall an analyze call waiting on a third party. A request that has been
 * answered may have left this on its way: what arrives then still says whether the address is tracked.
 */
export function fetchOctoPosPortfolio(address: string, deps: OctoPosDeps): Promise<OctoPosResult> {
  const reads = currentReadMemo();
  const read = (): Promise<OctoPosResult> => readAndRecord(address, deps);
  return reads ? reads.read(`octopos:${address}`, read) : read();
}

async function readAndRecord(address: string, deps: OctoPosDeps): Promise<OctoPosResult> {
  const askedAt = Date.now();
  const result = await readPortfolio(address, deps);
  if (!result.ok) {
    if (result.reason === "unavailable") recordUpstream("mainnet", "defi", "unavailable");
    return result;
  }
  const isUntracked = saysUntracked(result.raw);
  // An API key may have subscriptions of its own, so with one OctoPos is asked every time.
  if (!deps.apiKey) remember(address, askedAt, isUntracked);
  return isUntracked ? UNTRACKED : result;
}

/**
 * Cuts what `controller` holds when it takes longer than `OCTOPOS_TIMEOUT_MS`, and returns what calls
 * that off. The process stands still between requests, so once the one that asked has been answered
 * the time that has passed says nothing about OctoPos, whose answer may have been there all along: it
 * gets `LEFT_BEHIND_MS` more.
 */
function cutWhenLate(controller: AbortController): () => void {
  const cut = (): void => controller.abort();
  let timer = setTimeout(() => {
    if (!isRequestAnswered()) return cut();
    timer = setTimeout(cut, LEFT_BEHIND_MS);
  }, OCTOPOS_TIMEOUT_MS);
  return () => clearTimeout(timer);
}

async function readPortfolio(address: string, deps: OctoPosDeps): Promise<OctoPosResult> {
  if (!deps.baseUrl) {
    return {
      ok: false,
      reason: "unconfigured",
      detail: "OctoPos is not configured",
    };
  }

  const doFetch = countedFetch("defi", "mainnet", deps.fetch ?? globalThis.fetch, false);
  const url = `${normalizeBase(deps.baseUrl)}/v1/positions/${address}`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (deps.apiKey) headers["x-api-key"] = deps.apiKey;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let res: Response;
    let body = "";
    // Once the request has been answered there is nobody to ask again for.
    const isLast = (): boolean => attempt === MAX_RETRIES || isRequestAnswered();
    const controller = new AbortController();
    let callOff = cutWhenLate(controller);
    try {
      res = await doFetch(url, { headers, cache: "no-store", signal: controller.signal });
      // The body gets as long again: one that stalls after its headers would hold the read for good.
      callOff();
      callOff = cutWhenLate(controller);
      if (res.ok) body = await res.text();
    } catch (err) {
      if (isLast()) {
        return {
          ok: false,
          reason: "unavailable",
          detail: `OctoPos request failed (${url}): ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      await sleep(BACKOFF_MS * 2 ** attempt);
      continue;
    } finally {
      callOff();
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
    if (retryable && !isLast()) {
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
