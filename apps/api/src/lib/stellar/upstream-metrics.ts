/**
 * Per-upstream, per-network counts of what the API asks of its providers.
 *
 * Recording is synchronous and in memory, so it adds no I/O to an upstream call. The buffer is
 * written to the durable store by `UpstreamMetricsService`.
 */

import { currentUpstreamCalls, currentUpstreamMs } from "@/common/request-context";
import type { Network } from "@/config/networks";

export type Upstream =
  "rpc" | "horizon" | "defi" | "indexer" | "paths" | "soroswap" | "xbull" | "xoxno";

export type UpstreamMetric =
  "requests" | "rate_limited" | "timeouts" | "server_errors" | "failovers" | "unavailable";

/** `unknown` is a read whose caller named no network, kept rather than dropped. */
export type MetricNetwork = Network | "unknown";

export interface UpstreamDelta {
  network: MetricNetwork;
  upstream: Upstream;
  metric: UpstreamMetric;
  count: number;
}

const pending = new Map<string, UpstreamDelta>();

function add(delta: UpstreamDelta): void {
  const key = `${delta.network}/${delta.upstream}/${delta.metric}`;
  const entry = pending.get(key);
  if (entry) entry.count += delta.count;
  else pending.set(key, { ...delta });
}

export function recordUpstream(
  network: MetricNetwork,
  upstream: Upstream,
  metric: UpstreamMetric
): void {
  add({ network, upstream, metric, count: 1 });
  if (metric !== "requests") return;
  const calls = currentUpstreamCalls();
  calls?.set(upstream, (calls.get(upstream) ?? 0) + 1);
}

// The JSON-RPC methods timed under their own name. Any other is timed as `rpc.other`, so a key is
// always one of a fixed set and never text taken from a request.
const TIMED_RPC_METHODS = [
  "getEvents",
  "getFeeStats",
  "getHealth",
  "getLatestLedger",
  "getLedgerEntries",
  "getLedgers",
  "getNetwork",
  "getTransaction",
  "getTransactions",
  "getVersionInfo",
  "sendTransaction",
  "simulateTransaction",
] as const;

type TimedRpcMethod = (typeof TIMED_RPC_METHODS)[number];

/** `rpc.paced` is the wait for a turn before a call is sent. No method's own time includes it, except
 *  that of a request that waited for the call of another one. */
export type UpstreamTimingKey =
  Exclude<Upstream, "rpc"> | `rpc.${TimedRpcMethod}` | "rpc.other" | "rpc.paced";

const isTimedRpcMethod = (method: unknown): method is TimedRpcMethod =>
  (TIMED_RPC_METHODS as readonly unknown[]).includes(method);

export function rpcTimingKey(method: unknown): UpstreamTimingKey {
  return isTimedRpcMethod(method) ? `rpc.${method}` : "rpc.other";
}

/**
 * Starts timing one upstream call for the current request's access line; the returned function
 * stops it. Times add up per key, so concurrent calls can sum to more than the request took.
 */
export function startUpstreamTimer(key: UpstreamTimingKey): () => void {
  const times = currentUpstreamMs();
  if (!times) return () => undefined;
  const started = performance.now();
  return () => times.set(key, (times.get(key) ?? 0) + performance.now() - started);
}

/** Waits for an answer, and times the wait for the current request's access line. */
export async function timed<T>(key: UpstreamTimingKey, answer: Promise<T>): Promise<T> {
  const stopTimer = startUpstreamTimer(key);
  try {
    return await answer;
  } finally {
    stopTimer();
  }
}

/** Empties the buffer: the caller owns the returned counts until they are written. */
export function drainUpstreamCounts(): UpstreamDelta[] {
  const deltas = [...pending.values()];
  pending.clear();
  return deltas;
}

export function restoreUpstreamCounts(deltas: readonly UpstreamDelta[]): void {
  deltas.forEach(add);
}

/** Why a call is cut when nobody waits for its answer any more. Any other cut is a timeout. */
export const NO_LONGER_NEEDED = new DOMException("No longer needed", "AbortError");

/**
 * Wraps a fetch so every attempt is counted, and timed until its response headers arrive, whichever
 * client or retry policy sits above it. A client whose attempts several requests may wait for times
 * the wait of each one itself.
 */
export function countedFetch(
  upstream: Exclude<Upstream, "rpc">,
  network: MetricNetwork,
  doFetch: typeof globalThis.fetch,
  isTimed = true
): typeof globalThis.fetch {
  const counted = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: RequestInit
  ): Promise<Response> => {
    recordUpstream(network, upstream, "requests");
    const stopTimer = isTimed ? startUpstreamTimer(upstream) : undefined;
    try {
      const res = await doFetch(input, init);
      if (res.status === 429) recordUpstream(network, upstream, "rate_limited");
      else if (res.status >= 500) recordUpstream(network, upstream, "server_errors");
      return res;
    } catch (error) {
      const cut = init?.signal?.aborted && init.signal.reason !== NO_LONGER_NEEDED;
      if (cut) recordUpstream(network, upstream, "timeouts");
      throw error;
    } finally {
      stopTimer?.();
    }
  };
  return counted as typeof globalThis.fetch;
}
