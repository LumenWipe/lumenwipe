import type { RateLimit } from "@/lib/utils/pacer";

/**
 * The RPC providers whose calls are paced, by domain, a few calls under what each one accepts: a
 * submit and a health probe are sent without waiting for a turn.
 *
 * `sorobanrpc.com` is left out on purpose. It accepts 60 calls every 10 seconds and names a
 * `Retry-After` beyond that, and waiting that long for turns costs more than the one retry.
 */
export const RPC_RATE_LIMITS: Record<string, RateLimit> = {
  // 30 a second, per key or per IP without one, and no `Retry-After` when it refuses.
  "gateway.fm": { calls: 27, windowMs: 1_000 },
};

/** One object per provider, whichever of its hosts is asked, so its networks share one limit. */
export function rpcRateLimit(hostname: string): RateLimit | null {
  for (const [domain, limit] of Object.entries(RPC_RATE_LIMITS)) {
    if (hostname === domain || hostname.endsWith(`.${domain}`)) return limit;
  }
  return null;
}
