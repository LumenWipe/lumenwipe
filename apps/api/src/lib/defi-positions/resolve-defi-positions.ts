/**
 * The single entry point for "detect this address's DeFi positions" (architecture.md §7.1, issue
 * #149), tying the OctoPos adapter (#146) and the direct-contract-read path (#148) into one
 * degraded-mode-aware resolver. Nothing outside this module needs to know which provider path
 * actually served a given result.
 *
 * Testnet always takes the direct-read path - not a fallback there, the designed primary path,
 * since OctoPos is mainnet-only. Mainnet prefers OctoPos; an outage, an unconfigured
 * deployment, or a payload the adapter cannot recognize all degrade the same way: this function
 * never throws or rejects, so a DeFi-detection failure never blocks the rest of an analysis call.
 *
 * On mainnet the direct read starts beside OctoPos, not after it, so an account OctoPos does not
 * track waits for the slower of the two instead of both in turn. When OctoPos does track the
 * account, the direct read is dropped.
 *
 * The degraded path still attempts the direct-contract-read fallback (best-effort, not a static
 * placeholder) rather than a separate stub, so the exact code every testnet CI run already
 * exercises is what actually runs during a real mainnet outage. Its result is stamped with a
 * null timestamp regardless of what the direct read found - `assessDefiPositionsGate`
 * (positions-gate.ts) already treats a null timestamp as "no confirmed snapshot" and surfaces the
 * plain-language "verify manually" warning this issue asks for, so degraded mode needs no second
 * warning mechanism of its own.
 *
 * The direct-read fallback itself depends on live RPC, which can fail too (a genuine RPC outage,
 * not an OctoPos one). That failure is caught here as well: an account already in degraded mode
 * because OctoPos is down must not lose the entire analysis call to a second, unrelated failure.
 * It reports an empty degraded result instead - honest about detecting nothing, not a crash.
 */

import { Logger } from "@nestjs/common";
import type { DefiPositionsResult, Network } from "@lumenwipe/types";
import { isRegistryFresh } from "@/lib/contract-registry";
import { ahead } from "@/lib/utils/ahead";
import { withTimeout } from "@/lib/utils/with-timeout";
import { completePositionsFromLedger, type CompletePositionsDeps } from "./complete-positions";
import { fetchOctoPosPortfolio, type OctoPosDeps } from "./octopos-http";
import { normalizeOctoPosPortfolio } from "./octopos-adapter";
import { detectDefiPositionsViaDirectRead, type DirectReadDeps } from "./testnet-direct-read";

export interface ResolveDefiPositionsDeps {
  octopos: OctoPosDeps;
  directRead?: DirectReadDeps;
  /** The ledger reads that complete an indexer's LP positions; defaults to the network's RPC. */
  complete?: CompletePositionsDeps;
}

/** Distinguishes a degraded-mode result from a real OctoPos source ("snapshot" | "empty" |
 *  "cache" | "not-tracked") or the designed testnet source ("testnet-direct-read"). Used both
 *  when the direct-read fallback itself also failed and when it succeeded but found a real
 *  position - either way, positions-gate.ts's null-timestamp rule is what surfaces the warning,
 *  not this string. */
export const DEGRADED_SOURCE = "octopos-degraded-fallback";

/** Like DEGRADED_SOURCE, but the direct-read fallback actually completed its sweep of every
 *  registered protocol - a materially stronger signal than "we couldn't check at all" (RPC also
 *  down, or OctoPos's response was unparseable), regardless of whether it found nothing or found
 *  real, fully-recognized positions. A positively identified position (matched against a known
 *  contract's own code hash, read directly off the ledger) is not a weaker confirmation than an
 *  empty result - if anything it's stronger, so this covers both: positions-gate.ts decides what
 *  each case unlocks (an empty result plus zero trustlines rules out classic AMM positions; a
 *  non-empty result is actionable regardless of trustlines, since it names something concrete).
 *  Still not a primary-vendor snapshot, so timestamp stays null and this still gates by default
 *  for a genuinely unconfirmed result (registry stale, or the sweep itself failed). */
export const DEGRADED_SOURCE_CONFIRMED = "octopos-degraded-direct-read-confirmed";

/** The direct-read fallback sweeps every registered protocol of the network (hundreds of pools
 *  on mainnet); past this it reports "detected nothing" rather than holding the analysis.
 *
 *  This was cut to 8s for latency, without measuring the real sweep against production RPC
 *  first - confirmed live on 2026-09-12 (a real zero-trustline mainnet account, `source`
 *  consistently landing on DEGRADED_SOURCE rather than DEGRADED_SOURCE_CONFIRMED across repeated
 *  requests) that 8s is not enough for the sweep to ever actually finish, which makes
 *  positions-gate.ts's confirmed leniency effectively unreachable - the exact case it was built
 *  for. Restored to the value this ran on before that cut. OctoPos's own ~5.3s worst case
 *  (octopos-http.ts) runs beside it, and the web proxy's maxDuration and SDK client timeout are
 *  sized with this number in mind - lower it again only after measuring the real sweep duration,
 *  not by guessing.
 *
 *  The sweep those measurements describe was sequential (~14 s alone on mainnet); since it
 *  issues reads concurrently (testnet-direct-read.ts, LEDGER_READ_CONCURRENCY) it completes in a
 *  few seconds, so this is now headroom against a slow RPC rather than the sweep's normal cost.
 *  Re-measure in production before lowering it. */
export const DIRECT_READ_FALLBACK_TIMEOUT_MS = 20_000;

const logger = new Logger("resolve-defi-positions");

/** Calls into degraded mode since this process started (same pattern as horizon-http.ts's
 *  rateLimitHits): surfaced at /health so a rising count - OctoPos degrading more than
 *  expected - is an operational signal, not something discovered from a user's screenshot. */
let degradedFallbackCallCount = 0;

export function degradedFallbackCount(): number {
  return degradedFallbackCallCount;
}

/** Test-only: clears the counter so one test's degraded calls don't leak into another's
 *  assertion. */
export function resetDegradedFallbackCount(): void {
  degradedFallbackCallCount = 0;
}

function emptyDegradedResult(address: string, network: Network): DefiPositionsResult {
  return {
    address,
    network,
    positions: [],
    unrecognizedPositions: [],
    enrichment: {},
    source: DEGRADED_SOURCE,
    timestamp: null,
    queryKeys: {
      rpcEndpoints: [],
      rpcPolicy: { maxKeysPerCall: 0, recommendedConcurrency: 0, backoffOn429Ms: [], timeoutMs: 0 },
      slices: {},
    },
  };
}

/** Async, so that even a synchronous failure is the promise's and detection still never rejects. */
async function boundedDirectRead(
  address: string,
  network: Network,
  deps: DirectReadDeps | undefined
): Promise<DefiPositionsResult> {
  return withTimeout(
    detectDefiPositionsViaDirectRead(address, network, deps),
    DIRECT_READ_FALLBACK_TIMEOUT_MS,
    `direct read exceeded ${DIRECT_READ_FALLBACK_TIMEOUT_MS} ms`
  );
}

async function degradedFallback(
  address: string,
  network: Network,
  directRead: Promise<DefiPositionsResult>,
  reason: string
): Promise<DefiPositionsResult> {
  degradedFallbackCallCount++;
  logger.warn(
    `OctoPos unavailable for ${network} (${reason}); falling back to a best-effort direct read`
  );
  try {
    const direct = await directRead;
    // A registry past its validUntil can't back a genuine "we swept everything" claim - rotated
    // addresses or a protocol never added would sweep clean too. soroswapConversionContracts
    // already fails closed on this same flag for conversions; detection needs the same rule.
    // Whether the sweep found nothing or found real positions doesn't change whether it can be
    // trusted - only whether the registry it swept against was itself still current.
    const confirmed = isRegistryFresh();
    return {
      ...direct,
      source: confirmed ? DEGRADED_SOURCE_CONFIRMED : DEGRADED_SOURCE,
      timestamp: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(
      `direct-read fallback for ${network} also failed (${message}); reporting unavailable`
    );
    return emptyDegradedResult(address, network);
  }
}

export async function resolveDefiPositions(
  address: string,
  network: Network,
  deps: ResolveDefiPositionsDeps
): Promise<DefiPositionsResult> {
  if (network === "testnet") {
    return detectDefiPositionsViaDirectRead(address, network, deps.directRead);
  }

  const directRead = ahead(boundedDirectRead(address, network, deps.directRead));
  const degrade = (reason: string): Promise<DefiPositionsResult> =>
    degradedFallback(address, network, directRead, reason);

  const fetched = await fetchOctoPosPortfolio(address, deps.octopos);
  if (!fetched.ok) return degrade(`${fetched.reason}: ${fetched.detail}`);

  let normalized: DefiPositionsResult;
  try {
    normalized = normalizeOctoPosPortfolio(fetched.raw, address, network);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return degrade(`unrecognizable response: ${message}`);
  }
  // OctoPos's genuine "not-tracked" carries the same "no confirmed snapshot" status as an
  // outage (positions-gate.ts already gates both identically), so it gets the same shot at a
  // direct-read confirmation rather than a hard blocker with no on-chain check ever attempted.
  if (normalized.source === "not-tracked") {
    return degrade("not-tracked by OctoPos");
  }
  // `source` is normalizeOctoPosPortfolio's verbatim pass-through of the vendor's raw response
  // field - untrusted input. DEGRADED_SOURCE and DEGRADED_SOURCE_CONFIRMED are internal markers
  // this module alone may assign, only after a direct read has actually run; a malicious or
  // compromised OctoPos claiming either one here would let a forged "already confirmed" result
  // (hiding a real position, or bypassing positions-gate.ts's trustline-based leniency) through
  // without any on-chain check ever happening. Treated as unrecognizable so a real direct read
  // decides regardless.
  if (normalized.source === DEGRADED_SOURCE || normalized.source === DEGRADED_SOURCE_CONFIRMED) {
    return degrade("OctoPos claimed a reserved internal source");
  }
  // The indexer names an LP position by pool and shares only; the exit's verifier needs the
  // pool's tokens (and share token) too, read from the pool itself. Never throws.
  return completePositionsFromLedger(normalized, network, deps.complete);
}
