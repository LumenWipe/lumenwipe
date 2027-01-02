import { Controller, Get, Logger } from "@nestjs/common";
import { ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
  type HealthIndicatorResult,
} from "@nestjs/terminus";
import { Public } from "../auth/public.decorator";
import { DependencyProbes, liveDependencyProbes, type DependencyStatus } from "./dependency-probes";
import { registryDaysRemaining } from "@/lib/exchange-registry";
import { rateLimitHits } from "@/lib/stellar/horizon-http";
import { degradedFallbackCount } from "@/lib/defi-positions/resolve-defi-positions";
import { defiPositionsDepsFor } from "@/lib/stellar/account-state";
import { askHealth, buildRpcServer } from "@/lib/stellar/rpc";
import type { Network } from "@/config/networks";
import { VALID_NETWORKS } from "@/config/networks";
import { ApiLocaleHeader } from "@/i18n/api-locale-header.decorator";

const RPC_HEALTH_TIMEOUT_MS = 3000;
// This route is public and unthrottled by design (an uptime monitor needs no API key), which
// otherwise means every request fans out into `VALID_NETWORKS.length` real outbound RPC calls
// with no limit on how often that can happen - a free amplification vector against the
// configured RPC providers, worse than useless during a real outage (hammering an already-
// struggling provider). Coalescing same-in-flight-or-recent results into one shared promise
// bounds the real call rate to at most once per this window, independent of how many requests
// arrive.
const DEEP_CHECK_CACHE_MS = 2000;

export type RpcProbeFailure = "timeout" | "unreachable";

const logger = new Logger("health");

// A provider URL can carry a credential in its path or query, so logs keep the host only.
function hostOnly(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (url) => {
    try {
      return new URL(url).host;
    } catch {
      return "[url]";
    }
  });
}

@ApiTags("health")
@ApiLocaleHeader()
@Controller("health")
export class HealthController {
  private cachedDeepCheck: {
    result: ReturnType<HealthCheckService["check"]>;
    expiresAt: number;
  } | null = null;
  private readonly dependencyProbes = new DependencyProbes(liveDependencyProbes());

  constructor(
    private readonly health: HealthCheckService,
    private readonly indicators: HealthIndicatorService
  ) {}

  @Public()
  @Get()
  @ApiOperation({ summary: "Liveness check (public, no API key)." })
  @ApiResponse({
    status: 200,
    description:
      'Service is up: `{ "status": "ok", "upstreamRateLimitHits": n, "defiDegradedFallbackCount": ' +
      'n, "octoposConfigured": bool }`. The first counter is how many upstream account-state ' +
      "requests the provider refused with 429 since this process started - a rising value is " +
      "the signal to point PATH_ROUTING_API_* at a provider with more headroom. The second is " +
      "how many DeFi-position reads fell back to a direct on-chain sweep because OctoPos was " +
      "unconfigured, unavailable or unrecognizable, or answered without a snapshot time. That it " +
      "does not track an address is its usual answer and is not counted. `octoposConfigured` is a plain " +
      "deploy-time fact - false means OCTOPOS_API_URL_MAINNET was never set on this revision, " +
      "so every mainnet DeFi read is degrading by design, not because OctoPos is having an " +
      "outage. All three are weeks-early operational signals, not something discovered from a " +
      "user's screenshot. Both counters are since-start values for this process: they reset on " +
      "every cold start, and the durable per-upstream counts live in Firestore.",
  })
  check(): {
    status: string;
    upstreamRateLimitHits: number;
    defiDegradedFallbackCount: number;
    octoposConfigured: boolean;
  } {
    // Exposed here because a counter nothing can read is not an early warning. The two counts
    // are lifetime totals for this process, not a rate - with the service pinned at one
    // instance that is still the whole picture, but they would need aggregating if that ever
    // changes. octoposConfigured is not a counter at all, just the config this process actually
    // booted with - distinguishing "OctoPos is unconfigured" from "OctoPos is unhealthy" needed
    // its own signal, since both look identical from the degraded-fallback count alone.
    return {
      status: "ok",
      upstreamRateLimitHits: rateLimitHits(),
      defiDegradedFallbackCount: degradedFallbackCount(),
      octoposConfigured: defiPositionsDepsFor().octopos.baseUrl !== "",
    };
  }

  // Deliberately its own route, not a change to the check above (#59): `check()` is a cheap
  // liveness probe with no external dependency - Cloud Run's own startup check is a bare TCP
  // dial, not this endpoint, but nothing rules out an external uptime monitor already polling
  // it, and making it depend on RPC would turn a third-party provider's blip into this
  // service's reported downtime for no operational benefit. This is the separate, deeper
  // check: is Stellar RPC actually reachable on both networks right now.
  @Public()
  @Get("deep")
  @HealthCheck()
  @ApiOperation({
    summary: "Deep check (public, no API key): is Stellar RPC reachable on every network.",
  })
  @ApiResponse({
    status: 200,
    description:
      "RPC reachable on every network; each `rpc_<network>` entry carries its `responseTime` in " +
      "ms. `details.exchange_registry.daysRemaining` is the whole " +
      "days left before the exchange registry expires (negative once expired); it is reported, " +
      "never a failure, so a monitor can alert on it without the probe going down.",
  })
  @ApiResponse({
    status: 503,
    description:
      "RPC unreachable on at least one network. Each failed network reports only a fixed " +
      '`message` (`"timeout"` or `"unreachable"`) and its `responseTime` in ms; the upstream ' +
      "detail is logged, never returned.",
  })
  deep(): ReturnType<HealthCheckService["check"]> {
    const now = Date.now();
    if (this.cachedDeepCheck && this.cachedDeepCheck.expiresAt > now) {
      return this.cachedDeepCheck.result;
    }
    const result = this.health.check([
      ...VALID_NETWORKS.map((network) => () => this.checkRpc(network)),
      () => this.checkRegistry(),
    ]);
    this.cachedDeepCheck = { result, expiresAt: now + DEEP_CHECK_CACHE_MS };
    return result;
  }

  // Its own route so /health stays dependency-free and /health/deep stays the cheap RPC check.
  // Never point a startup or liveness probe here: it spends third-party quota.
  @Public()
  @Get("dependencies")
  @ApiOperation({
    summary: "Dependency view (public, no API key): each upstream's last probed state.",
  })
  @ApiResponse({
    status: 200,
    description:
      "One row per upstream and network: `upstream`, `network`, `state` (`up`, `degraded` when " +
      "only some of a provider list answered, `down`, `unconfigured`), `latencyMs`, " +
      "`lastSuccessAt` and `lastErrorClass` (`rate_limited`, `timeout`, `unavailable`, " +
      "`bad_response`). Probes are cached and coalesced per row, so this answers 200 whatever " +
      "the state. `lastSuccessAt` and `lastErrorClass` are since-start values for this process.",
  })
  async dependencies(): Promise<{ dependencies: DependencyStatus[] }> {
    return { dependencies: await this.dependencyProbes.statuses() };
  }

  private checkRegistry(): HealthIndicatorResult {
    return this.indicators
      .check("exchange_registry")
      .up({ daysRemaining: registryDaysRemaining() });
  }

  private async checkRpc(network: Network): Promise<HealthIndicatorResult> {
    const indicator = this.indicators.check(`rpc_${network}`);
    const startedAt = Date.now();
    try {
      // A dedicated, short-timeout server, never the shared getRpcServer() singleton every real
      // close operation uses - `timeout` here aborts the actual in-flight HTTP request (the SDK
      // wires it into a real AbortSignal), so an unreachable provider can't leave this route
      // holding an open outbound connection for however long that provider takes to give up.
      await askHealth(buildRpcServer(network, { timeout: RPC_HEALTH_TIMEOUT_MS }));
      return indicator.up({ responseTime: Date.now() - startedAt });
    } catch (error) {
      const responseTime = Date.now() - startedAt;
      const failure: RpcProbeFailure =
        responseTime >= RPC_HEALTH_TIMEOUT_MS ? "timeout" : "unreachable";
      logger.warn(
        `rpc_${network} probe failed (${failure}, ${responseTime} ms): ${hostOnly(
          error instanceof Error ? error.message : String(error)
        )}`
      );
      return indicator.down({ message: failure, responseTime });
    }
  }
}
