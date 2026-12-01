import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Keypair } from "@stellar/stellar-sdk";
import type { AccountState } from "@lumenwipe/types";
import { ALL_ON } from "@/config/kill-switches";
import { HORIZON_FALLBACKS, PATH_ROUTING_API_URLS } from "@/config/networks";
import * as readAccount from "@/lib/close-api/read-account";
import * as mergePreflight from "@/lib/close-api/merge-preflight";
import { buildAccountPlan, PATH_FINDING_CONCURRENCY } from "@/lib/close-api/account-plan";
import { mapDomainError, PLAN_ERRORS } from "@/lib/close-api/domain-errors";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { authorizationOf } from "./fixtures/trustline";
import { stubIssuance } from "./fixtures/issuance";
import { stubLedgerConfirmation } from "./fixtures/ledger-confirmation";

const SOURCE = Keypair.random().publicKey();
const ASSETS = 150;
const issuers = Array.from({ length: ASSETS }, () => Keypair.random().publicKey());
const originalUrl = PATH_ROUTING_API_URLS.mainnet;
const originalFallbacks = HORIZON_FALLBACKS.mainnet;

function state(): AccountState {
  return {
    address: SOURCE,
    network: "mainnet",
    sequence: "100",
    nativeBalanceLumens: "500.0000000",
    dataEntries: [],
    signers: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }],
    thresholds: { low: 0, med: 1, high: 1 },
    numSubEntries: ASSETS,
    numSponsoring: 0,
    sponsoredBy: null,
    authImmutable: false,
    trustlines: issuers.map((issuer, i) => ({
      asset: `T${i}:${issuer}`,
      balance: "10.0000000",
      ...authorizationOf(true),
      issuer,
      code: `T${i}`,
      limit: "1000",
    })),
    openOffers: [],
    poolShares: [],
    claimableBalances: [],
    subEntryMismatch: false,
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
    defiPositions: emptyDefiPositionsResult(SOURCE),
    defiPositionsWarnings: [],
  };
}

/** A path provider that refuses the `refuseAt`-th lookup with `retryAfter`, and answers the rest. */
function provider(refuseAt: number, retryAfter = "30") {
  let lookups = 0;
  spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes("/paths/strict-send")) throw new Error(`unexpected upstream call: ${url}`);
    lookups++;
    await Bun.sleep(2);
    if (lookups === refuseAt) {
      return new Response("", { status: 429, headers: { "Retry-After": retryAfter } });
    }
    return new Response(
      JSON.stringify({ _embedded: { records: [{ destination_amount: "1.0000000", path: [] }] } }),
      { status: 200 }
    );
  }) as typeof fetch);
  return { lookups: () => lookups };
}

beforeEach(() => {
  stubIssuance();
  stubLedgerConfirmation();
  spyOn(mergePreflight, "assessMergePreflight").mockResolvedValue([]);
  spyOn(readAccount, "readAccountState").mockResolvedValue(state());
  PATH_ROUTING_API_URLS.mainnet = "https://paths.example";
  HORIZON_FALLBACKS.mainnet = [];
});

afterEach(() => {
  mock.restore();
  PATH_ROUTING_API_URLS.mainnet = originalUrl;
  HORIZON_FALLBACKS.mainnet = originalFallbacks;
});

const plan = () => buildAccountPlan(SOURCE, null, [], "mainnet", ALL_ON).catch((e: unknown) => e);

test("a 429 stops the plan's lookups: only those already in flight are sent", async () => {
  const refuseAt = 20;
  const { lookups } = provider(refuseAt);

  const failure = await plan();

  expect(failure).toBeInstanceOf(UpstreamError);
  expect(failure).toMatchObject({ kind: "rate_limited" });
  expect(lookups()).toBeLessThanOrEqual(refuseAt + PATH_FINDING_CONCURRENCY - 1);
});

test("a plan during the hold sends no lookup and answers 503", async () => {
  const { lookups } = provider(1);
  await plan();
  const sent = lookups();

  const failure = await plan();

  expect(lookups()).toBe(sent);
  expect(mapDomainError(PLAN_ERRORS, failure)).toMatchObject({
    status: 503,
    code: "service_unavailable",
  });
});

test("once the hold passes, the next plan is priced", async () => {
  provider(1, "1");
  await plan();
  await Bun.sleep(1_050);

  const priced = await plan();

  expect(priced).not.toBeInstanceOf(Error);
  expect(JSON.stringify(priced)).not.toContain("unavailable");
});
