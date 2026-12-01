import { beforeEach, expect, spyOn, test } from "bun:test";
import * as pathFinding from "@/lib/stellar/path-finding";
import {
  cachedConversionPath,
  PATH_QUOTE_CACHE_MAX_ENTRIES,
  PATH_QUOTE_TTL_MS,
} from "@/lib/stellar/path-quote-cache";
import { UpstreamError } from "@/lib/stellar/upstream-client";

const USDC = "USDC:GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const route = (receive: string): pathFinding.PathResult => ({
  kind: "route",
  path: {
    fromAsset: USDC,
    toAsset: "native",
    path: [],
    estimatedReceive: receive,
    destMin: receive,
  },
});

let lookups: string[] = [];
beforeEach(() => {
  lookups = [];
});

function provider(answer: (amount: string) => pathFinding.PathResult, latencyMs = 1) {
  spyOn(pathFinding, "fetchConversionPath").mockImplementation(async (asset, amount) => {
    lookups.push(`${asset}@${amount}`);
    if (latencyMs > 0) await Bun.sleep(latencyMs);
    return answer(amount);
  });
}

test("the same asset and amount is looked up once while the answer is young", async () => {
  provider(() => route("9.0000000"));
  let clock = 1_000;
  const now = () => clock;

  const first = await cachedConversionPath(USDC, "10", "mainnet", now);
  clock += PATH_QUOTE_TTL_MS - 1;
  const second = await cachedConversionPath(USDC, "10", "mainnet", now);

  expect(second).toEqual(first);
  expect(lookups).toHaveLength(1);
});

test("an answer older than the TTL is looked up again", async () => {
  provider(() => route("9.0000000"));
  let clock = 1_000;
  const now = () => clock;

  await cachedConversionPath(USDC, "10", "mainnet", now);
  clock += PATH_QUOTE_TTL_MS;
  await cachedConversionPath(USDC, "10", "mainnet", now);

  expect(lookups).toHaveLength(2);
});

test("another amount, asset or network is its own lookup", async () => {
  provider(() => route("9.0000000"));
  await cachedConversionPath(USDC, "10", "mainnet");
  await cachedConversionPath(USDC, "11", "mainnet");
  await cachedConversionPath(USDC, "10", "testnet");
  await cachedConversionPath(`EURC:${USDC.split(":")[1]}`, "10", "mainnet");
  expect(lookups).toHaveLength(4);
});

test("lookups of one key already in flight share one request", async () => {
  provider(() => route("9.0000000"));
  const answers = await Promise.all(
    Array.from({ length: 5 }, () => cachedConversionPath(USDC, "10", "mainnet"))
  );
  expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
  expect(lookups).toHaveLength(1);
});

test("an unavailable answer is never kept", async () => {
  provider(() => ({ kind: "unavailable", error: new UpstreamError("unavailable", "paths") }));
  await cachedConversionPath(USDC, "10", "mainnet");
  await cachedConversionPath(USDC, "10", "mainnet");
  expect(lookups).toHaveLength(2);
});

test("a no-route answer is kept like a route", async () => {
  provider(() => ({ kind: "none", reason: "no_market" }));
  await cachedConversionPath(USDC, "10", "mainnet");
  await cachedConversionPath(USDC, "10", "mainnet");
  expect(lookups).toHaveLength(1);
});

test("the oldest answer is dropped past the entry limit", async () => {
  provider(() => route("1.0000000"), 0);
  for (let i = 0; i <= PATH_QUOTE_CACHE_MAX_ENTRIES; i++) {
    await cachedConversionPath(USDC, String(i + 1), "mainnet");
  }
  lookups = [];
  await cachedConversionPath(USDC, String(PATH_QUOTE_CACHE_MAX_ENTRIES + 1), "mainnet");
  await cachedConversionPath(USDC, "1", "mainnet");
  expect(lookups).toEqual([`${USDC}@1`]);
});
