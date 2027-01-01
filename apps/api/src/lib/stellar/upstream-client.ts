/**
 * The one outbound read client every upstream provider call goes through.
 *
 * A failed read is never an answer: it ends as a typed `UpstreamError`, so a caller can tell an
 * outage from an empty result. Reads are retried with jittered backoff inside the request's
 * deadline; nothing here retries a transaction submission, which is not a read.
 */

import { Logger } from "@nestjs/common";
import {
  HORIZON_TIMEOUT_MS,
  REQUEST_DEADLINE_MS,
  SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS,
} from "@/config/constants";
import { createDeadline, untilOver, type Deadline } from "@/common/deadline";
import { currentDeadline, isBuildingNothing } from "@/common/request-context";
import { SharedReads } from "@/common/shared-reads";
import type { Network } from "@/config/networks";
import { countedFetch, recordUpstream, timed, type Upstream } from "./upstream-metrics";
import { english, localized, text, type Text } from "@/i18n/text";

export type UpstreamErrorKind = "rate_limited" | "timeout" | "unavailable" | "bad_response";

const MESSAGES: Record<UpstreamErrorKind, Text> = {
  rate_limited: text("error.upstream.rate_limited"),
  timeout: text("error.upstream.timeout"),
  unavailable: text("error.upstream.unavailable"),
  bad_response: text("error.upstream.bad_response"),
};

export class UpstreamError extends Error {
  constructor(
    readonly kind: UpstreamErrorKind,
    readonly target: string,
    message?: string
  ) {
    super(message ?? english(MESSAGES[kind]));
    if (message === undefined) localized(this, { message: MESSAGES[kind] });
    this.name = "UpstreamError";
  }
}

export interface UpstreamPolicy {
  maxRetries: number;
  baseBackoffMs: number;
  maxRetryAfterMs: number;
  perAttemptMs: number;
}

export const DEFAULT_UPSTREAM_POLICY: UpstreamPolicy = {
  maxRetries: 3,
  baseBackoffMs: 400,
  maxRetryAfterMs: 5_000,
  perAttemptMs: HORIZON_TIMEOUT_MS,
};

export interface UpstreamOptions {
  /** A short label for logs and errors; never a URL. */
  target: string;
  /** Which network's counters this read lands in. */
  network?: Network;
  fetch?: typeof globalThis.fetch;
  deadline?: Deadline;
  policy?: Partial<UpstreamPolicy>;
  /** Answers 404 with null instead of an error. */
  notFoundIsNull?: boolean;
  random?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  /** Sent with every attempt. Belongs to `baseUrl`: never shared across providers. */
  headers?: Record<string, string>;
  /** Sees the headers of the response whose body is returned. */
  onHeaders?: (headers: Pick<Headers, "get">) => void;
  /** False for an optional read: its 429 fails only itself and puts no hold on the origin, so a
   *  hint never stops the reads other callers need. It still respects a hold already in place. */
  holdOnRateLimit?: boolean;
}

const logger = new Logger("upstream");

let rateLimitHitCount = 0;
let errorCount = 0;

/**
 * How many upstream requests have been rate-limited since this process started.
 *
 * The public Horizon limits each IP address (3000 requests, per its `X-Ratelimit-Limit` header on
 * 2026-12-01), and Cloud Run egresses every request from one address, so the whole service shares
 * that budget. A non-zero and rising count is
 * the signal to move `PATH_ROUTING_API_*` to a provider with headroom - weeks before it turns
 * into a user-visible outage.
 */
export function rateLimitHits(): number {
  return rateLimitHitCount;
}

/** Reads that ended in an `UpstreamError` since this process started. */
export function upstreamErrorCount(): number {
  return errorCount;
}

/** Test-only: clears the counters so one test's failures don't leak into another's assertion. */
export function resetUpstreamCounters(): void {
  rateLimitHitCount = 0;
  errorCount = 0;
}

/** How long a provider that answered 429 without a usable `Retry-After` is left alone. */
export const RATE_LIMIT_HOLD_MS = SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS * 1000;
/** The longest `Retry-After` a provider can impose on the whole service. */
export const MAX_RATE_LIMIT_HOLD_MS = 300_000;

// Process-local, per origin: until when a provider that answered 429 gets no request at all.
// Retrying a refusal, or letting the rest of a fan-out keep going, only spends more of the
// shared budget and keeps the provider refusing for longer.
const heldUntil = new Map<string, number>();

// Process-local: the reads other requests may wait for, by everything that decides their outcome.
const sharedReads = new SharedReads();

/** Test-only: lifts every hold so one test's 429 doesn't refuse another test's reads. */
export function resetUpstreamHolds(): void {
  heldUntil.clear();
  sharedReads.clear();
}

const SAFE_PATH = /^\/(?!\/)[^\\\s]*$/;

/**
 * The only way a request URL is made: a trusted base from configuration plus a path-and-query
 * that must start with a single "/". Anything that could re-point the request (an absolute URL,
 * "//host", backslashes, whitespace) is refused, and the result is checked to still sit on the
 * base's origin. Callers encode each user-derived segment before it reaches here.
 */
export function resolveUpstreamUrl(baseUrl: string, path: string, target: string): URL {
  let base: URL;
  try {
    base = new URL(baseUrl.replace(/\/+$/, ""));
  } catch {
    throw new UpstreamError("unavailable", target);
  }
  if (!SAFE_PATH.test(path)) throw new UpstreamError("bad_response", target);
  const resolved = new URL(`${base.pathname.replace(/\/+$/, "")}${path}`, base.origin);
  if (resolved.origin !== base.origin) throw new UpstreamError("bad_response", target);
  return resolved;
}

/**
 * The path of the page after `path`: the same request, with only the cursor taken from the
 * provider's `next` link. The link itself is never followed, so it cannot send the read to another
 * host or collection, and a provider behind a proxy whose links name an internal address works.
 */
export function nextPagePath(path: string, nextHref: string, target: string): string {
  let cursor: string | null;
  try {
    cursor = new URL(nextHref, "https://relative.invalid").searchParams.get("cursor");
  } catch {
    cursor = null;
  }
  const [route = "", search] = path.split("?");
  const params = new URLSearchParams(search);
  // Without one the next request would be the first page again.
  if (!cursor) throw new UpstreamError("bad_response", target);
  params.set("cursor", cursor);
  return `${route}?${params}`;
}

export function resolveDeadline(explicit?: Deadline): Deadline {
  return explicit ?? currentDeadline() ?? createDeadline(REQUEST_DEADLINE_MS);
}

/**
 * The wait a `Retry-After` header asks for, in ms, or null when it is absent, malformed, in the
 * past or not positive. The value comes from the provider, so it is capped.
 */
export function parseRetryAfter(header: string | null, now: number, maxMs: number): number | null {
  if (header === null) return null;
  const value = header.trim();
  if (value === "") return null;
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(value)) {
    ms = Number(value) * 1000;
  } else {
    const date = Date.parse(value);
    if (Number.isNaN(date)) return null;
    ms = date - now;
  }
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(ms, maxMs);
}

/** Ends after `ms`, or as soon as the signal fires. */
export const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

/** How soon a connection has to break for its read to be made again. One that cannot be opened takes
 *  longer to say so, and would only do it twice. */
export const CUT_WITHIN_MS = 5_000;

/**
 * Makes a read again, once and at once, when its connection broke before any answer came. One kept
 * from an earlier request may have been closed by the provider since, and the next request on it is
 * what finds out. A `read` that waits before its request leaves calls `leaves` then. `wasCut` tells
 * a broken connection from the other failures.
 */
export async function againIfCut<T>(
  read: (leaves: () => void) => Promise<T>,
  wasCut: (error: unknown) => boolean
): Promise<T> {
  let leftAt = Date.now();
  const leaves = (): void => {
    leftAt = Date.now();
  };
  try {
    return await read(leaves);
  } catch (error) {
    if (!wasCut(error) || Date.now() - leftAt > CUT_WITHIN_MS) throw error;
    return read(leaves);
  }
}

/** Wraps the fetch of a provider that is only read. A request whose signal has fired is not made
 *  again. */
export function fetchAgainIfCut(doFetch: typeof globalThis.fetch): typeof globalThis.fetch {
  const fetchUpToTwice = (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit
  ): Promise<Response> =>
    againIfCut(
      () => doFetch(input, init),
      () => !init?.signal?.aborted
    );
  return fetchUpToTwice as typeof globalThis.fetch;
}

type Outcome =
  | { ok: true; body: unknown; headers?: Array<[string, string]> }
  | { ok: false; retryable: true; kind: UpstreamErrorKind; retryAfterMs: number | null }
  | { ok: false; retryable: false; kind: UpstreamErrorKind };

function failWith(error: UpstreamError, upstream: Upstream, network?: Network): never {
  errorCount++;
  if (error.kind === "unavailable") recordUpstream(network ?? "unknown", upstream, "unavailable");
  logger.warn({ message: "upstream read failed", target: error.target, kind: error.kind });
  throw error;
}

/**
 * GETs `path` on the configured `baseUrl` and returns its parsed JSON body, or null for a 404 when `notFoundIsNull`.
 *
 * Retries 5xx, timeouts and network faults; any other status is `bad_response` at once. A 429
 * is not retried: it holds every read to that origin, from any caller, until its `Retry-After`
 * passes, or `RATE_LIMIT_HOLD_MS` without one, and reads during the hold fail as `rate_limited`
 * without a request. Each attempt is waited for no longer than the per-attempt limit and what is left of the
 * deadline, and no backoff sleeps past the deadline.
 */
export async function upstreamGetJson<T>(
  baseUrl: string,
  path: string,
  options: UpstreamOptions
): Promise<T | null> {
  const policy = { ...DEFAULT_UPSTREAM_POLICY, ...options.policy };
  const { target, network } = options;
  const upstream: Upstream = target === "paths" ? "paths" : "horizon";
  const send = options.fetch ?? globalThis.fetch;
  const doFetch = countedFetch(upstream, network ?? "unknown", send, false);
  const deadline = resolveDeadline(options.deadline);
  // Another request may still wait for an attempt when the time of this read is over.
  const budget = (isBuildingNothing() && currentDeadline()) || deadline;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? pause;
  const now = options.now ?? Date.now;
  const fail: (kind: UpstreamErrorKind) => never = (kind) =>
    failWith(new UpstreamError(kind, target), upstream, network);
  const resolved = resolveUpstreamUrl(baseUrl, path, target);
  const url = resolved.href;
  // All that decides how an attempt ends, so that no read gets the outcome of a different one.
  const { headers, notFoundIsNull, holdOnRateLimit } = options;
  const key = JSON.stringify([url, headers, notFoundIsNull, holdOnRateLimit, policy.perAttemptMs]);
  let lastKind: UpstreamErrorKind = "unavailable";

  const ask = async (): Promise<Outcome> => {
    const controller = new AbortController();
    const limitMs = Math.min(policy.perAttemptMs, budget.remainingMs());
    const timer = setTimeout(() => controller.abort(), limitMs);
    const signal = AbortSignal.any([controller.signal, budget.signal]);
    try {
      const res = await doFetch(url, {
        headers: { Accept: "application/json", ...headers },
        cache: "no-store",
        signal,
      });
      if (res.status === 404 && notFoundIsNull) return { ok: true, body: null };
      if (res.ok) {
        try {
          return { ok: true, body: await res.json(), headers: [...res.headers] };
        } catch {
          if (signal.aborted) throw new DOMException("aborted", "AbortError");
          return { ok: false, retryable: false, kind: "bad_response" };
        }
      }
      if (res.status === 429) {
        rateLimitHitCount++;
        const hold =
          parseRetryAfter(res.headers.get("Retry-After"), now(), MAX_RATE_LIMIT_HOLD_MS) ??
          RATE_LIMIT_HOLD_MS;
        const until = now() + hold;
        const holds = holdOnRateLimit !== false;
        if (holds && until > (heldUntil.get(resolved.origin) ?? 0)) {
          heldUntil.set(resolved.origin, until);
        }
        return { ok: false, retryable: false, kind: "rate_limited" };
      }
      if (res.status >= 500) {
        return { ok: false, retryable: true, kind: "unavailable", retryAfterMs: null };
      }
      return { ok: false, retryable: false, kind: "bad_response" };
    } catch {
      return {
        ok: false,
        retryable: true,
        kind: signal.aborted ? "timeout" : "unavailable",
        retryAfterMs: null,
      };
    } finally {
      clearTimeout(timer);
    }
  };

  for (let attempt = 0; attempt <= policy.maxRetries; attempt++) {
    if (deadline.signal.aborted || deadline.remainingMs() <= 0) fail("timeout");
    if ((heldUntil.get(resolved.origin) ?? 0) > now()) fail("rate_limited");

    const attempted = sharedReads.read(key, ask);
    const outcome = await timed(
      upstream,
      untilOver(attempted, deadline, () => fail("timeout"))
    );
    if (outcome.ok) {
      if (outcome.headers) options.onHeaders?.(new Headers(outcome.headers));
      return outcome.body as T | null;
    }
    if (deadline.signal.aborted) fail("timeout");
    if (!outcome.retryable) fail(outcome.kind);
    lastKind = outcome.kind;
    if (attempt === policy.maxRetries) break;

    const wait = outcome.retryAfterMs ?? Math.floor(random() * policy.baseBackoffMs * 2 ** attempt);
    if (wait >= deadline.remainingMs()) fail("timeout");
    await sleep(wait, deadline.signal);
  }

  return fail(lastKind);
}
