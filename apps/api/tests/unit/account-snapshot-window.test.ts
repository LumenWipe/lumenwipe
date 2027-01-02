import { afterEach, expect, test } from "bun:test";
import { Address, Contract, Keypair } from "@stellar/stellar-sdk";
import { createDeadline } from "@/common/deadline";
import {
  HORIZON_BEHIND_RETRY_MS,
  HORIZON_CATCH_UP_MS,
  RPC_REFUSED_RETRY_MS,
} from "@/config/constants";
import { RPC_FALLBACKS, RPC_URLS } from "@/config/networks";
import type { ContractRegistryEntry } from "@/lib/contract-registry";
import { MAX_SNAPSHOT_LEDGER_SPAN, readAccountStateFrom } from "@/lib/stellar/account-state";
import type { HorizonDeps } from "@/lib/stellar/horizon-http";
import { getRpcServer, resetRpcProviders } from "@/lib/stellar/rpc";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { AccountStateChangedError } from "@/lib/utils/errors";
import type { ResolveDefiPositionsDeps } from "@/lib/defi-positions/resolve-defi-positions";
import { OFFLINE_SOROBAN_TOKENS } from "./fixtures/fake-soroban-tokens";
import { virtualTime } from "./fixtures/virtual-time";
import { fakeFetch } from "../support/fetch";
import { inRequestContext } from "../support/request-context";

const BASE = "https://horizon.example";
const ADDRESS = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const NO_DEFI: ResolveDefiPositionsDeps = {
  octopos: { baseUrl: "" },
  directRead: { registryEntries: [] },
};
const POOL: ContractRegistryEntry = {
  network: "testnet",
  protocol: "phoenix",
  kind: "pool",
  address: Address.contract(Buffer.alloc(32, 1)).toString(),
  wasmHash: "ab".repeat(32),
  version: "v1",
  label: "test fixture",
  verifiedLive: true,
};
const PAGE = 200;

function offer(id: number) {
  return {
    id: String(id),
    selling: { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER },
    buying: { asset_type: "native" },
    amount: "1.0000000",
    price: "1.0000000",
  };
}

const account = {
  sequence: "42",
  subentry_count: PAGE + 1,
  thresholds: { low_threshold: 0, med_threshold: 1, high_threshold: 1 },
  signers: [{ key: ADDRESS, weight: 1, type: "ed25519_public_key" }],
  balances: [{ asset_type: "native", balance: "100.0000000" }],
  data: {},
  flags: { auth_immutable: false },
  num_sponsoring: 0,
};

/** Answers the account, a two-page offer collection and an empty claimable-balance list, each
 *  stamped with the ledger `ledgerFor` gives that request; `null` sends no ledger header. `waits`
 *  are the pauses the read makes, which take no time here. */
function provider(ledgerFor: (url: string, call: number) => number | null) {
  const calls: string[] = [];
  const waits: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    waits.push(ms);
  };
  const fetch = fakeFetch(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push(url);
    const body = url.includes("cursor=page2")
      ? { _embedded: { records: [offer(PAGE + 1)] } }
      : url.includes("/offers")
        ? {
            _embedded: { records: Array.from({ length: PAGE }, (_, i) => offer(i + 1)) },
            _links: { next: { href: `${BASE}/accounts/${ADDRESS}/offers?limit=200&cursor=page2` } },
          }
        : url.includes("/claimable_balances")
          ? { _embedded: { records: [] } }
          : account;
    const ledger = ledgerFor(url, calls.length);
    const headers = ledger === null ? undefined : { "Latest-Ledger": String(ledger) };
    return new Response(JSON.stringify(body), { status: 200, headers });
  });
  return { deps: { baseUrl: BASE, fetch, client: { sleep } }, calls, waits };
}

const read = (deps: HorizonDeps, { buildsNothing = false, defi = NO_DEFI } = {}) =>
  readAccountStateFrom(ADDRESS, "testnet", deps, defi, {
    ...OFFLINE_SOROBAN_TOKENS,
    buildsNothing,
  });

test("the allowed span is two ledgers", () => {
  expect(MAX_SNAPSHOT_LEDGER_SPAN).toBe(2);
});

test("reads on one ledger report it as the snapshot ledger, with no second read", async () => {
  const { deps, calls } = provider(() => 500);
  const state = await read(deps);
  expect(state.snapshotLedger).toBe(500);
  expect(state.openOffers).toHaveLength(PAGE + 1);
  expect(calls).toHaveLength(4);
});

test("reads spread over exactly the allowed span are accepted", async () => {
  const { deps, calls } = provider((url) =>
    url.includes("cursor=page2") ? 500 + MAX_SNAPSHOT_LEDGER_SPAN : 500
  );
  const state = await read(deps);
  expect(state.snapshotLedger).toBe(500 + MAX_SNAPSHOT_LEDGER_SPAN);
  expect(calls).toHaveLength(4);
});

test("an offer page from a later ledger re-reads once and keeps the settled read", async () => {
  const { deps, calls, waits } = provider((url, call) =>
    call <= 4 && !url.includes("cursor=page2") ? 500 : 500 + MAX_SNAPSHOT_LEDGER_SPAN + 1
  );
  const state = await read(deps);
  expect(calls).toHaveLength(8);
  expect(state.snapshotLedger).toBe(500 + MAX_SNAPSHOT_LEDGER_SPAN + 1);
  expect(waits).toEqual([]);
});

test("lists from too many ledgers after the account's body are read again along with it", async () => {
  const { deps, calls } = provider((_url, call) =>
    call === 1 ? 500 : 500 + MAX_SNAPSHOT_LEDGER_SPAN + 1
  );
  const state = await read(deps);
  expect(calls).toHaveLength(8);
  expect(state.snapshotLedger).toBe(500 + MAX_SNAPSHOT_LEDGER_SPAN + 1);
});

test("reads that still span too many ledgers on the second try are refused as a changed account", async () => {
  const { deps, calls } = provider((url, call) =>
    url.includes("cursor=page2") ? 600 + call : 600
  );
  await expect(read(deps)).rejects.toBeInstanceOf(AccountStateChangedError);
  expect(calls).toHaveLength(8);
});

test("a list from before the account's body is read again along with it, a moment later", async () => {
  for (const behind of ["/offers?", "cursor=page2", "/claimable_balances"]) {
    const { deps, calls, waits } = provider((url, call) =>
      call <= 4 && url.includes(behind) ? 499 : 500
    );
    const state = await read(deps);
    expect(calls).toHaveLength(8);
    expect(state.snapshotLedger).toBe(500);
    expect(waits).toEqual([HORIZON_BEHIND_RETRY_MS]);
  }
});

/** How a read in a request with `budgetMs` ends, and after how long, when `/claimable_balances` comes
 *  from before the account for its first `behindMs`. */
async function readWithOneBehind(behindMs: number, budgetMs: number) {
  const clock = virtualTime();
  try {
    const { deps, calls } = provider((url) =>
      url.includes("/claimable_balances") && clock.elapsed() < behindMs ? 499 : 500
    );
    const deadline = createDeadline(budgetMs);
    const ends = await read({ ...deps, client: undefined, deadline }).then(
      ({ snapshotLedger }) => snapshotLedger,
      (error: unknown) => error
    );
    return { ends, took: clock.elapsed(), reads: calls.length / 4 };
  } finally {
    clock.restore();
  }
}

test("a provider whose lists are behind its account is asked again for five seconds", async () => {
  expect(await readWithOneBehind(HORIZON_CATCH_UP_MS, 40_000)).toEqual({
    ends: 500,
    took: HORIZON_CATCH_UP_MS,
    reads: 1 + HORIZON_CATCH_UP_MS / HORIZON_BEHIND_RETRY_MS,
  });
});

test("a provider whose lists stay behind its account is an outage, not a changed account", async () => {
  const { ends, took, reads } = await readWithOneBehind(Infinity, 40_000);
  expect(ends).toBeInstanceOf(UpstreamError);
  expect(ends).toMatchObject({ kind: "unavailable", target: "horizon" });
  expect([took, reads]).toEqual([
    HORIZON_CATCH_UP_MS,
    1 + HORIZON_CATCH_UP_MS / HORIZON_BEHIND_RETRY_MS,
  ]);
});

test("the wait for a provider that is behind ends with the request", async () => {
  for (const budgetMs of [HORIZON_BEHIND_RETRY_MS / 2, HORIZON_BEHIND_RETRY_MS * 2.5]) {
    const { ends, took } = await readWithOneBehind(Infinity, budgetMs);
    expect(ends).toBeInstanceOf(UpstreamError);
    expect(took).toBe(budgetMs);
  }
});

test("a read that builds nothing takes its lists as they come", async () => {
  const { deps, calls } = provider((url) => (url.includes("/claimable_balances") ? 499 : 500));
  const state = await read(deps, { buildsNothing: true });
  expect(state.snapshotLedger).toBe(500);
  expect(calls).toHaveLength(4);
});

const realFetch = globalThis.fetch;
const [realRpc, realFallbacks] = [RPC_URLS.testnet, RPC_FALLBACKS.testnet];

afterEach(() => {
  globalThis.fetch = realFetch;
  RPC_URLS.testnet = realRpc;
  RPC_FALLBACKS.testnet = realFallbacks;
  resetRpcProviders();
});

test("the positions a build reads, and all that follows, come from no earlier than the account's body", async () => {
  const server = getRpcServer("testnet");
  RPC_URLS.testnet = server.serverURL.origin;
  RPC_FALLBACKS.testnet = [];
  const onePool = { ...NO_DEFI, directRead: { registryEntries: [POOL] } };
  const refused = { kind: "unavailable", target: "rpc" };
  // What the RPC answers from, for the positions and then for one more read.
  for (const [positionsAt, nextAt, outcome] of [
    [499, 500, refused],
    [500, 499, refused],
    [500, 500, { latestLedger: 500 }],
  ] as const) {
    resetRpcProviders();
    let latestLedger: number = positionsAt;
    const rpcAsked = Promise.withResolvers<void>();
    globalThis.fetch = fakeFetch(async () => {
      rpcAsked.resolve();
      return Response.json({ jsonrpc: "2.0", id: 1, result: { entries: [], latestLedger } });
    });
    // The lists come after the positions were asked for, and from a later ledger, which the RPC
    // need not have reached.
    const { deps } = provider((url) => (url.endsWith(ADDRESS) ? 500 : 501));
    const listsLast = fakeFetch(async (input: string | URL | Request) => {
      if (!input.toString().endsWith(ADDRESS)) await rpcAsked.promise;
      return deps.fetch(input);
    });
    const answer = await inRequestContext(async () => {
      await read({ ...deps, fetch: listsLast }, { defi: onePool });
      latestLedger = nextAt;
      return server.getLedgerEntries(new Contract(POOL.address).getFootprint());
    }, RPC_REFUSED_RETRY_MS / 2).catch((e: unknown) => e);
    expect([positionsAt, nextAt, answer]).toEqual([
      positionsAt,
      nextAt,
      expect.objectContaining(outcome),
    ]);
  }
});

test("what only shows the account does not make its request wait for the RPC to reach it", async () => {
  const server = getRpcServer("testnet");
  RPC_URLS.testnet = server.serverURL.origin;
  RPC_FALLBACKS.testnet = [];
  globalThis.fetch = fakeFetch(async () =>
    Response.json({ jsonrpc: "2.0", id: 1, result: { entries: [], latestLedger: 499 } })
  );
  const { deps } = provider(() => 500);
  const later = await inRequestContext(async () => {
    await read(deps, { buildsNothing: true });
    return server.getLedgerEntries(new Contract(POOL.address).getFootprint());
  }, RPC_REFUSED_RETRY_MS / 2);
  expect(later.latestLedger).toBe(499);
});

test("a provider that reports no ledger leaves the snapshot ledger unset and reads once", async () => {
  const { deps, calls } = provider(() => null);
  const state = await read(deps);
  expect(state.snapshotLedger).toBeUndefined();
  expect(calls).toHaveLength(4);
});
