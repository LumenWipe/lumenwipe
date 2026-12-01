import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Keypair } from "@stellar/stellar-sdk";
import type { AccountState } from "@lumenwipe/types";
import { ALL_ON } from "@/config/kill-switches";
import { HORIZON_FALLBACKS, PATH_ROUTING_API_URLS } from "@/config/networks";
import * as readAccount from "@/lib/close-api/read-account";
import * as mergePreflight from "@/lib/close-api/merge-preflight";
import { buildAccountPlan } from "@/lib/close-api/account-plan";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { authorizationOf } from "./fixtures/trustline";
import { stubIssuance } from "./fixtures/issuance";
import { stubLedgerConfirmation } from "./fixtures/ledger-confirmation";

const SOURCE = Keypair.random().publicKey();
const ASSETS = 150;
const issuers = Array.from({ length: ASSETS }, () => Keypair.random().publicKey());
const assetOf = (i: number) => `T${i}:${issuers[i]}`;
const originalUrl = PATH_ROUTING_API_URLS.mainnet;
const originalFallbacks = HORIZON_FALLBACKS.mainnet;
let lookups: string[] = [];

function state(balanceOf: (i: number) => string = () => "10.0000000"): AccountState {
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
      asset: assetOf(i),
      balance: balanceOf(i),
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

beforeEach(() => {
  lookups = [];
  stubIssuance();
  stubLedgerConfirmation();
  spyOn(mergePreflight, "assessMergePreflight").mockResolvedValue([]);
  PATH_ROUTING_API_URLS.mainnet = "https://paths.example";
  HORIZON_FALLBACKS.mainnet = [];
  spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname !== "/paths/strict-send") throw new Error(`unexpected upstream call: ${url}`);
    lookups.push(
      `${url.searchParams.get("source_asset_code")}@${url.searchParams.get("source_amount")}`
    );
    return new Response(
      JSON.stringify({ _embedded: { records: [{ destination_amount: "1.0000000", path: [] }] } }),
      { status: 200 }
    );
  }) as typeof fetch);
});

afterEach(() => {
  mock.restore();
  PATH_ROUTING_API_URLS.mainnet = originalUrl;
  HORIZON_FALLBACKS.mainnet = originalFallbacks;
});

const plan = (decisions: Parameters<typeof buildAccountPlan>[2] = []) =>
  buildAccountPlan(SOURCE, null, decisions, "mainnet", ALL_ON);

test("a re-plan whose priced amounts did not change makes no new lookup", async () => {
  spyOn(readAccount, "readAccountState").mockResolvedValue(state());
  await plan();
  expect(lookups).toHaveLength(ASSETS);

  await plan([{ id: `asset:${assetOf(0).replace(":", "-")}`, choice: "transfer_to_account" }]);

  expect(lookups).toHaveLength(ASSETS);
});

test("a re-plan looks up only the asset whose priced amount changed", async () => {
  const read = spyOn(readAccount, "readAccountState").mockResolvedValue(state());
  await plan();
  lookups = [];

  read.mockResolvedValue(state((i) => (i === 7 ? "12.5000000" : "10.0000000")));
  await plan();

  expect(lookups).toEqual(["T7@12.5000000"]);
});
