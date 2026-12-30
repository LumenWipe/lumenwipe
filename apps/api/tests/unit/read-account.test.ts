import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { Logger } from "@nestjs/common";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { AccountState, DefiPosition, SorobanTokensResult } from "@lumenwipe/types";
import { analyzeAccount } from "@/account/analyze-account";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import * as accountStateModule from "@/lib/stellar/account-state";
import * as sorobanTokens from "@/lib/stellar/soroban-tokens";
import { readKillSwitches } from "@/config/kill-switches";
import { buildAccountPlan } from "@/lib/close-api/account-plan";
import {
  CLOSE_ROUND_TOKENS_BUDGET_MS,
  readAccountState,
  readTokensAgain,
} from "@/lib/close-api/read-account";

const ADDRESS = Keypair.random().publicKey();
const indexerKey = process.env.STELLARINDEX_API_KEY;

const STATE: AccountState = {
  address: ADDRESS,
  network: "testnet",
  sequence: "100",
  nativeBalanceLumens: "5.0000000",
  dataEntries: [],
  signers: [{ key: ADDRESS, weight: 1, type: "ed25519_public_key" }],
  thresholds: { low: 0, med: 1, high: 1 },
  numSubEntries: 0,
  numSponsoring: 0,
  sponsoredBy: null,
  authImmutable: false,
  trustlines: [],
  openOffers: [],
  poolShares: [],
  claimableBalances: [],
  subEntryMismatch: false,
  sponsoredEntries: [],
  sponsorshipEnumerationIncomplete: false,
  defiPositions: emptyDefiPositionsResult(ADDRESS),
  defiPositionsWarnings: [],
};

afterEach(() => {
  mock.restore();
  if (indexerKey === undefined) delete process.env.STELLARINDEX_API_KEY;
  else process.env.STELLARINDEX_API_KEY = indexerKey;
});

test("a close round reads the account with the quick token scan inside its budget, without the indexer", async () => {
  const read = spyOn(accountStateModule, "getAccountState").mockResolvedValue(STATE);
  const contract = StrKey.encodeContract(Buffer.alloc(32, 7));
  expect(await readAccountState(ADDRESS, "testnet", [contract])).toBe(STATE);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(ADDRESS, "testnet", {
    manualTokenCandidates: [contract],
    sorobanTokensBudgetMs: 8_000,
    scanTokenEvents: false,
    useTokenIndexer: false,
    buildsNothing: false,
  });
  expect(CLOSE_ROUND_TOKENS_BUDGET_MS).toBe(8_000);
});

test("a plan reads the account as one that builds nothing", async () => {
  const read = spyOn(accountStateModule, "getAccountState").mockRejectedValue(new Error("enough"));
  const plan = buildAccountPlan(ADDRESS, null, [], "testnet", readKillSwitches("testnet"));
  await expect(plan).rejects.toThrow("enough");
  expect(read.mock.calls[0]?.[2]?.buildsNothing).toBe(true);
});

test("an analysis reads the account as one that builds nothing, and looks for tokens nobody named", async () => {
  const read = spyOn(accountStateModule, "getAccountState").mockResolvedValue(STATE);
  await analyzeAccount(ADDRESS, "testnet", [], new Logger("test"));
  expect(read.mock.calls[0]?.[2]).toMatchObject({ buildsNothing: true, scanTokenEvents: true });
});

test("without named contracts a round passes no manual candidates", async () => {
  const read = spyOn(accountStateModule, "getAccountState").mockResolvedValue(STATE);
  await readAccountState(ADDRESS, "testnet");
  expect(read.mock.calls[0]?.[2]?.manualTokenCandidates).toEqual([]);
});

test("the second token read of a round asks for what the first did: the lists, its positions and the named ones", async () => {
  const none: SorobanTokensResult = {
    tokens: [],
    unreadable: [],
    coverage: [],
    eventsScanned: null,
    warnings: [],
  };
  const read = spyOn(sorobanTokens, "discoverSorobanTokens").mockResolvedValue(none);
  const [named, pool, asset] = [7, 8, 9].map((n) => StrKey.encodeContract(Buffer.alloc(32, n))) as [
    string,
    string,
    string,
  ];
  const positions: DefiPosition[] = [
    {
      protocol: "blend",
      positionType: "supply",
      contractAddress: pool,
      assetAddress: asset,
      bTokenAmount: "1",
      usdValue: null,
    },
  ];
  const state = { ...STATE, defiPositions: { ...STATE.defiPositions, positions } };
  process.env.STELLARINDEX_API_KEY = "sip_test";
  expect(await readTokensAgain(state, [named], new Set())).toBe(none);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(
    ADDRESS,
    "testnet",
    expect.objectContaining({
      manualCandidates: [named],
      listCandidates: sorobanTokens.bundledListCandidates("testnet"),
      positions,
      scanEvents: false,
      indexer: null,
      budgetMs: CLOSE_ROUND_TOKENS_BUDGET_MS,
    })
  );
});

test("the second token read of a round does not ask about the tokens that stay behind", async () => {
  const read = spyOn(sorobanTokens, "discoverSorobanTokens").mockRejectedValue(new Error("enough"));
  const [listed, ...others] = sorobanTokens.bundledListCandidates("testnet");
  const [named, left] = [7, 8].map((n) => StrKey.encodeContract(Buffer.alloc(32, n)));
  const second = readTokensAgain(STATE, [named!, left!], new Set([left!, listed!]));
  await expect(second).rejects.toThrow("enough");
  expect(others.length).toBeGreaterThan(0);
  expect(read.mock.calls[0]?.[2]).toMatchObject({
    manualCandidates: [named],
    listCandidates: others,
  });
});
