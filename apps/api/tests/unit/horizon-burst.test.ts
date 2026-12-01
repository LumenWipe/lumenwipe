import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Keypair } from "@stellar/stellar-sdk";
import type { AccountState, PlanResponse } from "@lumenwipe/types";
import { HORIZON_FALLBACKS, PATH_ROUTING_API_URLS } from "@/config/networks";
import * as readAccount from "@/lib/close-api/read-account";
import * as mergePreflight from "@/lib/close-api/merge-preflight";
import { PATH_FINDING_CONCURRENCY } from "@/lib/close-api/account-plan";
import { PRICE_SOURCE_UNAVAILABLE } from "@/lib/close-api/decisions";
import { PlanSupersededError } from "@/lib/close-api/plan-lanes";
import type { StatsService } from "@/stats/stats.service";
import { closeControllerWith } from "../support/close-controller";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { authorizationOf } from "./fixtures/trustline";
import { stubIssuance } from "./fixtures/issuance";
import { stubLedgerConfirmation } from "./fixtures/ledger-confirmation";

// Replays the 2026-12-01 burst: one account with 150 trustlines re-planned 40 times while its
// answers changed, against a path provider that starts answering 429 once a budget is spent.
const TRUSTLINES = 150;
const PLANS = 40;
const SPACING_MS = 60;
const HORIZON_LATENCY_MS = 15;
const HORIZON_BUDGET = 3_000;

const BIG = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const issuers = Array.from({ length: TRUSTLINES }, () => Keypair.random().publicKey());
const assetOf = (i: number) => `A${String(i).padStart(3, "0")}:${issuers[i]}`;

function stateOf(address: string, count: number): AccountState {
  return {
    address,
    network: "mainnet",
    sequence: "100",
    nativeBalanceLumens: "500.0000000",
    dataEntries: [],
    signers: [{ key: address, weight: 1, type: "ed25519_public_key" }],
    thresholds: { low: 0, med: 1, high: 1 },
    numSubEntries: count,
    numSponsoring: 0,
    sponsoredBy: null,
    authImmutable: false,
    trustlines: Array.from({ length: count }, (_, i) => ({
      asset: assetOf(i),
      balance: "10.0000000",
      ...authorizationOf(true),
      issuer: issuers[i]!,
      code: `A${String(i).padStart(3, "0")}`,
      limit: "1000",
    })),
    openOffers: [],
    poolShares: [],
    claimableBalances: [],
    subEntryMismatch: false,
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
    defiPositions: emptyDefiPositionsResult(address),
    defiPositionsWarnings: [],
  };
}

const horizon = {
  calls: 0,
  firstLimitedAt: null as number | null,
  limited: 0,
  inFlight: 0,
  peak: 0,
};
const executions = { reads: 0 };
const originalUrl = PATH_ROUTING_API_URLS.mainnet;
const originalFallbacks = HORIZON_FALLBACKS.mainnet;

beforeEach(() => {
  stubIssuance();
  stubLedgerConfirmation();
  spyOn(mergePreflight, "assessMergePreflight").mockResolvedValue([]);
  PATH_ROUTING_API_URLS.mainnet = "https://horizon.example";
  HORIZON_FALLBACKS.mainnet = [];
  spyOn(readAccount, "readAccountState").mockImplementation(async (address) =>
    address === BIG ? (executions.reads++, stateOf(BIG, TRUSTLINES)) : stateOf(OTHER, 3)
  );
  spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes("/paths/strict-send")) throw new Error(`unexpected upstream call: ${url}`);
    horizon.calls++;
    horizon.inFlight++;
    horizon.peak = Math.max(horizon.peak, horizon.inFlight);
    try {
      await Bun.sleep(HORIZON_LATENCY_MS);
      if (horizon.calls > HORIZON_BUDGET) {
        horizon.limited++;
        horizon.firstLimitedAt ??= horizon.calls;
        return new Response("", { status: 429 });
      }
      return new Response(
        JSON.stringify({ _embedded: { records: [{ destination_amount: "1.0000000", path: [] }] } }),
        { status: 200 }
      );
    } finally {
      horizon.inFlight--;
    }
  }) as typeof fetch);
});

afterEach(() => {
  mock.restore();
  PATH_ROUTING_API_URLS.mainnet = originalUrl;
  HORIZON_FALLBACKS.mainnet = originalFallbacks;
});

const blockedOnPrices = (plan: PlanResponse) =>
  plan.blockers.some((b) => b.message === PRICE_SOURCE_UNAVAILABLE);

test("a burst of re-plans from one account leaves the path provider usable for everyone else", async () => {
  const stats: Partial<StatsService> = {};
  const controller = closeControllerWith(stats as StatsService);
  const plan = async (source: string, decisions: unknown[]) => {
    try {
      return (await controller.plan("mainnet", { source, decisions })) as PlanResponse;
    } catch (e) {
      return e;
    }
  };

  const burst: Promise<unknown>[] = [];
  for (let i = 0; i < PLANS; i++) {
    const answers = Array.from({ length: i }, (_, k) => ({
      id: `asset:${assetOf(k).replace(":", "-")}`,
      choice: "convert_to_xlm",
    }));
    burst.push(plan(BIG, answers));
    await Bun.sleep(SPACING_MS);
  }
  const results = await Promise.all(burst);
  const callsAfterBurst = horizon.calls;
  const other = await plan(OTHER, []);

  const report = {
    horizonPathCalls: callsAfterBurst,
    callsAfterFirst429:
      horizon.firstLimitedAt === null ? 0 : callsAfterBurst - horizon.firstLimitedAt + 1,
    answered429: horizon.limited,
    peakHorizonInFlight: horizon.peak,
    planExecutionsForOneAccount: executions.reads,
    burstPlansBlockedOnPrices: results.filter(
      (r) => r && typeof r === "object" && "blockers" in r && blockedOnPrices(r as PlanResponse)
    ).length,
    burstPlansSuperseded: results.filter((r) => r instanceof PlanSupersededError).length,
    burstPlansFailed: results.filter(
      (r) => r instanceof Error && !(r instanceof PlanSupersededError)
    ).length,
    otherUserBlockedOnPrices:
      other instanceof Error ? `error: ${other.message}` : blockedOnPrices(other as PlanResponse),
  };

  expect(report.horizonPathCalls).toBeLessThan(HORIZON_BUDGET);
  expect(report.answered429).toBe(0);
  expect(report.burstPlansFailed).toBe(0);
  expect(report.burstPlansSuperseded + report.planExecutionsForOneAccount).toBe(PLANS);
  expect(report.otherUserBlockedOnPrices).toBe(false);
  expect(report.callsAfterFirst429).toBeLessThanOrEqual(PATH_FINDING_CONCURRENCY);
}, 120_000);
