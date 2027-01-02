import { afterEach, test, expect, mock, spyOn } from "bun:test";
import { Logger } from "@nestjs/common";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { ReadMemo } from "@/common/read-memo";
import { currentUpstreamMs, runInOwnContext } from "@/common/request-context";
import {
  DIRECT_READ_FALLBACK_TIMEOUT_MS,
  resolveDefiPositions,
  DEGRADED_SOURCE,
  DEGRADED_SOURCE_CONFIRMED,
  degradedFallbackCount,
  resetDegradedFallbackCount,
} from "@/lib/defi-positions/resolve-defi-positions";
import * as contractRegistry from "@/lib/contract-registry";
import { resetOctoPosAnswers } from "@/lib/defi-positions/octopos-http";
import { assessDefiPositionsGate } from "@/lib/defi-positions/positions-gate";
import {
  addressVal,
  detectDefiPositionsViaDirectRead,
} from "@/lib/defi-positions/testnet-direct-read";
import type { ContractRegistryEntry } from "@/lib/contract-registry";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { AMM_REGISTRY, ammRpc, newPool, newTokenSet } from "./fixtures/amm-ledger";
import { after, fakeClock } from "./fixtures/fake-providers";
import {
  contractInstanceEntry,
  mockRpc,
  phoenixLpEntries,
} from "./fixtures/testnet-direct-read-helpers";
import { virtualTime } from "./fixtures/virtual-time";
import { fakeFetch, neverAnswers } from "../support/fetch";
import { inRequestContext, showing } from "../support/request-context";
import { fakeRpcServer } from "../support/rpc-server";
import { unhandledDuring } from "../support/unhandled-rejections";

const ADDRESS = Keypair.random().publicKey();
const OCTOPOS_BASE = "https://octopos.example";
const PHOENIX_POOL = "CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD";
const PHOENIX_SHARE = "CDZPFQQU6EZVRKC7CJD6I6KIBKTBI76TLC75HA72PWLTCJ446ZNLNRGR";
const PHOENIX_WASM_HASH = "3".repeat(64);

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

// ─── testnet: designed primary path, never touches OctoPos ─────────────────

test("testnet always uses the direct-read path and never calls OctoPos", async () => {
  let octoposCalled = false;
  const octoposFetch = fakeFetch(() => {
    octoposCalled = true;
    throw new Error("OctoPos should never be called for testnet");
  });

  const result = await resolveDefiPositions(ADDRESS, "testnet", {
    octopos: { baseUrl: OCTOPOS_BASE, fetch: octoposFetch },
    directRead: { rpc: mockRpc([]), registryEntries: [] },
  });

  expect(octoposCalled).toBe(false);
  expect(result.network).toBe("testnet");
  expect(result.source).toBe("testnet-direct-read");
  expect(result.timestamp).not.toBeNull();
});

// ─── mainnet: OctoPos succeeds ───────────────────────────────────────────────

test("mainnet returns the normalized OctoPos result untouched on success", async () => {
  const raw = {
    positions: [],
    source: "empty",
    timestamp: "2026-01-01T00:00:00.000Z",
    queryKeys: {},
  };
  const octoposFetch = fakeFetch(() => jsonResponse(raw));

  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: OCTOPOS_BASE, apiKey: "key", fetch: octoposFetch },
    directRead: { rpc: mockRpc([]), registryEntries: [] },
    complete: { rpc: mockRpc([]), resolveCode: () => ({ status: "unknown", wasmHash: "" }) },
  });

  expect(result.network).toBe("mainnet");
  expect(result.source).toBe("empty");
  expect(result.timestamp).toBe("2026-01-01T00:00:00.000Z");
  expect(result.positions).toEqual([]);
});

test("mainnet completes an indexer's LP position from the pool's instance when the registry knows its code", async () => {
  const POOL = "CCSY43EHJAHT3NQDYKAMJXRFBEEH7OXDL3J3VNGO33UUSEXWNN27GBIZ";
  const SHARE = "CC4BPROIXISEFC7UKTB2HYBLNSNP27WNCR7YNZOHXLTPTGDKFMKYQ2YN";
  const XLM = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
  const AQUA = "CAUIKL3IYGMERDRUN6YSCLWVAKIFG5Q4YJHUKM4S4NJZQIA3BAS6OJPK";
  const HASH = "ba2e2579b70bb3bf1df0ce47908b4c490bb17a926d3836fd5fc033e598b556b5";
  const raw = {
    positions: [
      {
        protocol: "aquarius",
        type: "LP",
        poolAddress: POOL,
        shareAmount: "1000000",
        usdValue: null,
      },
    ],
    source: "snapshot",
    timestamp: "2026-01-01T00:00:00.000Z",
    queryKeys: {},
  };
  const octoposFetch = fakeFetch(() => jsonResponse(raw));
  const vec = (s: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(s)]);
  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: OCTOPOS_BASE, apiKey: "key", fetch: octoposFetch },
    directRead: { rpc: mockRpc([]), registryEntries: [] },
    complete: {
      rpc: mockRpc([
        contractInstanceEntry(POOL, HASH, [
          [vec("TokenA"), addressVal(XLM)],
          [vec("TokenB"), addressVal(AQUA)],
          [vec("TokenShare"), addressVal(SHARE)],
        ]),
      ]),
      resolveCode: (_network, { wasmHash: hash }) =>
        hash === HASH
          ? {
              status: "known",
              protocol: "aquarius",
              kind: "pool",
              version: "constant_product",
              wasmHash: hash,
            }
          : { status: "unknown", wasmHash: hash },
    },
  });
  expect(result.source).toBe("snapshot");
  expect(result.positions[0]).toMatchObject({
    protocol: "aquarius",
    contractAddress: POOL,
    tokens: [XLM, AQUA],
    shareToken: SHARE,
    poolType: "constant_product",
  });
});

// ─── mainnet: both paths start together ──────────────────────────────────────

const PHOENIX_ENTRY: ContractRegistryEntry = {
  network: "mainnet",
  protocol: "phoenix",
  kind: "pool",
  address: PHOENIX_POOL,
  wasmHash: PHOENIX_WASM_HASH,
  version: "v1",
  label: "test fixture",
  verifiedLive: true,
};
interface SlowOctoPos {
  key?: string;
  mustFinish?: boolean;
  ledger?: ReturnType<typeof fakeRpcServer>;
  registryFresh?: boolean;
}
const TRACKED = {
  positions: [],
  source: "empty",
  timestamp: "2026-01-01T00:00:00.000Z",
  queryKeys: {},
};

test("the direct read starts while OctoPos is still thinking, and answers when OctoPos cannot", async () => {
  const ledger = mockRpc(
    phoenixLpEntries(PHOENIX_POOL, PHOENIX_WASM_HASH, PHOENIX_SHARE, ADDRESS, 42_0000000n)
  );
  let ledgerAsked!: () => void;
  const directReadStarted = new Promise<void>((resolve) => (ledgerAsked = resolve));
  const watched = fakeRpcServer({
    getLedgerEntries: (...keys) => {
      ledgerAsked();
      return ledger.getLedgerEntries(...keys);
    },
  });
  // OctoPos answers only once the direct read has asked the ledger: in turn, this never ends.
  const octoposFetch = fakeFetch(async () => {
    await directReadStarted;
    return jsonResponse({ ...TRACKED, source: "not-tracked", timestamp: null });
  });

  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: OCTOPOS_BASE, fetch: octoposFetch },
    directRead: { rpc: watched, registryEntries: [PHOENIX_ENTRY] },
  });

  expect(result.source).toBe(DEGRADED_SOURCE_CONFIRMED);
  expect(result.positions.map((p) => p.contractAddress)).toEqual([PHOENIX_POOL]);
});

test("what builds nothing goes on with OctoPos's snapshot alone when the ledger cannot be read", async () => {
  const answers = [
    { waited: 0, getLedgerEntries: () => Promise.reject(new Error("ECONNRESET")) },
    {
      waited: 0,
      getLedgerEntries: () => {
        throw new Error("no reader today");
      },
    },
    {
      waited: DIRECT_READ_FALLBACK_TIMEOUT_MS,
      getLedgerEntries: () => new Promise<never>(() => undefined),
    },
  ];
  for (const { waited, getLedgerEntries } of answers) {
    const clock = fakeClock(2 * DIRECT_READ_FALLBACK_TIMEOUT_MS);
    try {
      const unhandled = await unhandledDuring(async () => {
        const result = await resolveDefiPositions(ADDRESS, "mainnet", {
          octopos: { baseUrl: OCTOPOS_BASE, fetch: fakeFetch(() => jsonResponse(TRACKED)) },
          directRead: {
            rpc: fakeRpcServer({ getLedgerEntries }),
            registryEntries: [PHOENIX_ENTRY],
          },
          complete: { rpc: mockRpc([]), resolveCode: () => ({ status: "unknown", wasmHash: "" }) },
        });
        expect(result.source).toBe("empty");
        expect(clock.elapsed()).toBe(waited);
      });
      expect(unhandled).toEqual([]);
    } finally {
      clock.restore();
    }
  }
});

test("without a key, a finished direct read goes on and leaves OctoPos's answer on its way", async () => {
  resetDegradedFallbackCount();
  const requests: Array<AbortSignal | null | undefined> = [];
  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: {
      baseUrl: OCTOPOS_BASE,
      fetch: fakeFetch((_url, init) => {
        requests.push(init?.signal);
        return new Promise(() => undefined);
      }),
    },
    directRead: {
      rpc: mockRpc(
        phoenixLpEntries(PHOENIX_POOL, PHOENIX_WASM_HASH, PHOENIX_SHARE, ADDRESS, 42_0000000n)
      ),
      registryEntries: [PHOENIX_ENTRY],
    },
  });
  expect(requests.map((signal) => signal?.aborted)).toEqual([false]);
  // Nothing was wrong with OctoPos.
  expect(degradedFallbackCount()).toBe(0);
  expect(result.source).toBe(DEGRADED_SOURCE_CONFIRMED);
  expect(result.timestamp).toBeNull();
  expect(result.positions.map((p) => p.contractAddress)).toEqual([PHOENIX_POOL]);
});

test("once OctoPos has said that it does not track the account, a round goes on without it", async () => {
  resetDegradedFallbackCount();
  const warn = spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  let [asked, answer] = [0, (): void => undefined];
  const octopos = {
    baseUrl: OCTOPOS_BASE,
    fetch: fakeFetch(async () => {
      asked++;
      await new Promise<void>((resolve) => (answer = resolve));
      return jsonResponse({ ...TRACKED, source: "not-tracked", timestamp: null });
    }),
  };
  const read = (rpc: ReturnType<typeof fakeRpcServer>, mustFinish: boolean) =>
    resolveDefiPositions(ADDRESS, "mainnet", {
      octopos,
      directRead: { rpc, registryEntries: [PHOENIX_ENTRY] },
      mustFinish,
    });
  // The analysis does not wait for the answer, which arrives after it.
  expect((await read(HELD, false)).source).toBe(DEGRADED_SOURCE_CONFIRMED);
  answer();
  await new Promise((resolve) => setTimeout(resolve, 5));

  for (const isFresh of [true, false]) {
    spyOn(contractRegistry, "isRegistryFresh").mockReturnValue(isFresh);
    const round = await read(HELD, true);
    expect(round.source).toBe(isFresh ? DEGRADED_SOURCE_CONFIRMED : DEGRADED_SOURCE);
    expect(round.timestamp).toBeNull();
    expect(round.positions.map((p) => p.contractAddress)).toEqual([PHOENIX_POOL]);
  }
  expect(asked).toBe(1);
  // Nothing was wrong with OctoPos.
  expect(degradedFallbackCount()).toBe(0);
  expect(warn).not.toHaveBeenCalled();
  // What it said is no check of the account, so nothing is built without the ledger's.
  await expect(
    read(failingWith(new UpstreamError("unavailable", "rpc")), true)
  ).rejects.toBeInstanceOf(UpstreamError);
});

test("a request says how long it waited for OctoPos, whichever request asked", async () => {
  const clock = virtualTime();
  try {
    let asked = 0;
    const fetch = fakeFetch(() => {
      asked++;
      return after(600, jsonResponse({ ...TRACKED, source: "not-tracked", timestamp: null }));
    });
    const waited =
      (ledgerTakes: number, mustFinish = false) =>
      () =>
        (mustFinish ? inRequestContext : showing)(async () => {
          await resolveDefiPositions(ADDRESS, "mainnet", {
            mustFinish,
            octopos: { baseUrl: OCTOPOS_BASE, fetch },
            directRead: {
              rpc: fakeRpcServer({
                getLedgerEntries: async (...keys) => {
                  await after(ledgerTakes, null);
                  return HELD.getLedgerEntries(...keys);
                },
              }),
              registryEntries: [PHOENIX_ENTRY],
            },
          });
          return currentUpstreamMs()?.get("defi");
        });
    const analysisAndPlan = (read: () => Promise<number | undefined>) =>
      Promise.all([read(), read()]);
    expect(await analysisAndPlan(waited(2_000))).toEqual([600, 600]);
    expect(asked).toBe(1);
    resetOctoPosAnswers();
    const [analysis, plan] = await analysisAndPlan(waited(100));
    // They went on with the ledger's word, long before OctoPos gave its own.
    expect(analysis).toBeLessThan(600);
    expect(plan).toBe(analysis!);
    expect(asked).toBe(2);
    expect(await waited(100, true)()).toBe(600);
    expect(asked).toBe(3);
  } finally {
    clock.restore();
  }
});

test("an answer left on its way that later runs share is no outage for any of them", async () => {
  resetDegradedFallbackCount();
  const warn = spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  let asked = 0;
  const run = () =>
    resolveDefiPositions(ADDRESS, "mainnet", {
      octopos: {
        baseUrl: OCTOPOS_BASE,
        fetch: fakeFetch((url, init) => {
          asked++;
          return neverAnswers(url, init);
        }),
      },
      directRead: { rpc: mockRpc([]), registryEntries: [PHOENIX_ENTRY] },
    });
  const shared = new ReadMemo(60_000);
  try {
    for (let runs = 0; runs < 2; runs++) {
      const result = await runInOwnContext(60_000, run, shared);
      expect(result.source).toBe(DEGRADED_SOURCE_CONFIRMED);
    }
    expect(asked).toBe(1);
    expect(degradedFallbackCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

test("a round that builds asks for itself when an analysis has left its question on its way", async () => {
  const read = (mustFinish: boolean) =>
    (mustFinish ? inRequestContext : showing)(() =>
      resolveDefiPositions(ADDRESS, "mainnet", {
        octopos: {
          baseUrl: OCTOPOS_BASE,
          // Not even the cut that comes long after this test ends the first one.
          fetch: fakeFetch(() =>
            mustFinish ? jsonResponse(TRACKED) : new Promise(() => undefined)
          ),
        },
        directRead: { rpc: mockRpc([]), registryEntries: [PHOENIX_ENTRY] },
        complete: { rpc: mockRpc([]), resolveCode: () => ({ status: "unknown", wasmHash: "" }) },
        mustFinish,
      })
    );
  expect((await read(false)).source).toBe(DEGRADED_SOURCE_CONFIRMED);
  expect((await read(true)).source).toBe("empty");
});

const REFUSED = { getLedgerEntries: () => Promise.reject(new Error("refused")) };

test.each([
  ["it has a key", { key: "key" }],
  ["the caller builds a round", { mustFinish: true }],
  ["the direct read failed", { ledger: fakeRpcServer(REFUSED) }],
  ["the registry is out of date", { registryFresh: false }],
])("a slower OctoPos is waited for when %s", async (_when, given: SlowOctoPos) => {
  spyOn(contractRegistry, "isRegistryFresh").mockReturnValue(given.registryFresh ?? true);
  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: {
      baseUrl: OCTOPOS_BASE,
      apiKey: given.key,
      fetch: fakeFetch(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return jsonResponse(TRACKED);
      }),
    },
    directRead: { rpc: given.ledger ?? mockRpc([]), registryEntries: [PHOENIX_ENTRY] },
    complete: { rpc: mockRpc([]), resolveCode: () => ({ status: "unknown", wasmHash: "" }) },
    mustFinish: given.mustFinish,
  });
  expect(result.source).toBe("empty");
  expect(result.timestamp).toBe(TRACKED.timestamp);
});

test("the mainnet direct read joins another one only when neither builds anything", async () => {
  const server = ammRpc({ pairs: [], tokenSets: [newTokenSet(newPool())] });
  const directRead = { rpc: server.rpc, registryEntries: AMM_REGISTRY };
  const callsOfTwo = async (inRequest: typeof showing): Promise<number> => {
    server.reset();
    const read = () =>
      resolveDefiPositions(ADDRESS, "mainnet", { octopos: { baseUrl: "" }, directRead });
    await Promise.all([inRequest(read), inRequest(read)]);
    return server.calls();
  };
  await callsOfTwo(inRequestContext);
  expect(await callsOfTwo(inRequestContext)).toBe(2);
  expect(await callsOfTwo(showing)).toBe(1);
});

test("a direct read that never ends is given up on, and confirms nothing", async () => {
  const clock = fakeClock(2 * DIRECT_READ_FALLBACK_TIMEOUT_MS);
  try {
    const result = await resolveDefiPositions(ADDRESS, "mainnet", {
      octopos: { baseUrl: "" },
      directRead: {
        rpc: fakeRpcServer({ getLedgerEntries: () => new Promise<never>(() => undefined) }),
        registryEntries: [PHOENIX_ENTRY],
      },
    });
    expect(result.source).toBe(DEGRADED_SOURCE);
    expect(clock.elapsed()).toBe(DIRECT_READ_FALLBACK_TIMEOUT_MS);
  } finally {
    clock.restore();
  }
});

// ─── mainnet: degraded mode ──────────────────────────────────────────────────

test("mainnet degrades to a direct read when OctoPos is unconfigured", async () => {
  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: "" },
    directRead: { rpc: mockRpc([]), registryEntries: [] },
  });

  expect(result.network).toBe("mainnet");
  // The direct read ran and found nothing - a stronger signal than "we don't know," and
  // distinct from the direct read itself also failing (DEGRADED_SOURCE, still unconfirmed).
  expect(result.source).toBe(DEGRADED_SOURCE_CONFIRMED);
  expect(result.timestamp).toBeNull();
  expect(result.positions).toEqual([]);
});

test("mainnet degrades to a direct read when OctoPos is unavailable", async () => {
  const octoposFetch = fakeFetch(() => new Response("", { status: 503 }));

  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: OCTOPOS_BASE, fetch: octoposFetch },
    directRead: { rpc: mockRpc([]), registryEntries: [] },
  });

  expect(result.source).toBe(DEGRADED_SOURCE_CONFIRMED);
  expect(result.timestamp).toBeNull();
});

test("mainnet degrades when OctoPos returns a payload the adapter cannot recognize", async () => {
  const octoposFetch = fakeFetch(() => jsonResponse({ nope: "not a portfolio" }));

  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: OCTOPOS_BASE, fetch: octoposFetch },
    directRead: { rpc: mockRpc([]), registryEntries: [] },
  });

  expect(result.source).toBe(DEGRADED_SOURCE_CONFIRMED);
  expect(result.timestamp).toBeNull();
});

// OctoPos's genuine "not-tracked" response (a real 200, not a failure) carries exactly the
// same "no confirmed snapshot" status as an outage - positions-gate.ts already treats both
// identically - so it deserves the same chance at a direct-read confirmation rather than
// going straight to the hard blocker with no on-chain check at all. It counts as no failure.
test("a genuine not-tracked OctoPos response also attempts a direct-read confirmation", async () => {
  resetDegradedFallbackCount();
  const warn = spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  const raw = { positions: [], source: "not-tracked", timestamp: null, queryKeys: {} };
  const octoposFetch = fakeFetch(() => jsonResponse(raw));

  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: OCTOPOS_BASE, fetch: octoposFetch },
    directRead: { rpc: mockRpc([]), registryEntries: [] },
    mustFinish: true,
  });

  expect(result.source).toBe(DEGRADED_SOURCE_CONFIRMED);
  expect(result.timestamp).toBeNull();
  expect(degradedFallbackCount()).toBe(0);
  expect(warn).not.toHaveBeenCalled();
});

// A malicious or misbehaving OctoPos controls `raw.source` verbatim (normalizeOctoPosPortfolio
// passes it through untouched) - if it could forge our own internal "the direct read already
// confirmed this is empty" sentinel, it could hide a real position behind a claim that was
// never actually verified on-chain. That sentinel must only ever come from this module's own
// fallback logic actually running the direct read, never from a vendor-supplied string.
test("a forged 'source' claiming the internal degraded-confirmed-empty marker is not trusted - the direct read still runs for real", async () => {
  const entry: ContractRegistryEntry = {
    network: "mainnet",
    protocol: "phoenix",
    kind: "pool",
    address: PHOENIX_POOL,
    wasmHash: PHOENIX_WASM_HASH,
    version: "v1",
    label: "test fixture",
    verifiedLive: true,
  };
  const rpc = mockRpc([
    ...phoenixLpEntries(PHOENIX_POOL, PHOENIX_WASM_HASH, PHOENIX_SHARE, ADDRESS, 42_0000000n),
  ]);
  const raw = {
    positions: [],
    unrecognizedPositions: [],
    source: DEGRADED_SOURCE_CONFIRMED,
    timestamp: null,
    queryKeys: {},
  };
  const octoposFetch = fakeFetch(() => jsonResponse(raw));

  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: OCTOPOS_BASE, fetch: octoposFetch },
    directRead: { rpc, registryEntries: [entry] },
  });

  expect(result.positions).toEqual([
    {
      protocol: "phoenix",
      positionType: "lp",
      contractAddress: PHOENIX_POOL,
      wasmHash: PHOENIX_WASM_HASH,
      shareAmount: "420000000",
      shareToken: PHOENIX_SHARE,
      usdValue: null,
    },
  ]);
});

// The direct-read fallback's registry has a `validUntil` and a documented fail-closed rule for
// *conversions* (soroswapConversionContracts) - but detectDefiPositionsViaDirectRead reads
// entriesForNetwork() directly, with no freshness check at all. A stale registry (rotated
// contract addresses, a protocol never added) sweeping "nothing" is not the same confidence as
// a fresh one doing the same - it must not be trusted as a genuine confirmation either.
test("a stale contract registry is never trusted as a genuine confirmed-empty result", async () => {
  spyOn(contractRegistry, "isRegistryFresh").mockReturnValue(false);

  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: "" },
    directRead: { rpc: mockRpc([]), registryEntries: [] },
  });

  expect(result.source).toBe(DEGRADED_SOURCE);
  expect(result.timestamp).toBeNull();
});

afterEach(() => {
  mock.restore();
});

// The whole point of tightening OctoPos's patience (octopos-http.ts) is that degraded mode
// should be rare - but "rare" is unverifiable without a count. rateLimitHits() in
// horizon-http.ts is the established pattern for exactly this: a process-lifetime counter
// surfaced at /health, so a rising value is an early operational signal, not a discovery made
// from user complaints.
test("degradedFallbackCount counts every fallback into degraded mode, not just some reasons", async () => {
  resetDegradedFallbackCount();
  expect(degradedFallbackCount()).toBe(0);

  await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: "" }, // unconfigured
    directRead: { rpc: mockRpc([]), registryEntries: [] },
  });
  expect(degradedFallbackCount()).toBe(1);

  const octoposFetch = fakeFetch(() => new Response("", { status: 503 }));
  await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: OCTOPOS_BASE, apiKey: "key", fetch: octoposFetch },
    directRead: { rpc: mockRpc([]), registryEntries: [] },
  });
  expect(degradedFallbackCount()).toBe(2);
});

test("degradedFallbackCount does not increment on a normal OctoPos success", async () => {
  resetDegradedFallbackCount();
  const raw = {
    positions: [],
    source: "empty",
    timestamp: new Date().toISOString(),
    queryKeys: {},
  };
  const octoposFetch = fakeFetch(() => jsonResponse(raw));

  await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: OCTOPOS_BASE, apiKey: "key", fetch: octoposFetch },
    directRead: { rpc: mockRpc([]), registryEntries: [] },
    complete: { rpc: mockRpc([]), resolveCode: () => ({ status: "unknown", wasmHash: "" }) },
  });

  expect(degradedFallbackCount()).toBe(0);
});

test("a degraded mainnet fallback still surfaces positions the direct read actually finds", async () => {
  const entry: ContractRegistryEntry = {
    network: "mainnet",
    protocol: "phoenix",
    kind: "pool",
    address: PHOENIX_POOL,
    wasmHash: PHOENIX_WASM_HASH,
    version: "v1",
    label: "test fixture",
    verifiedLive: true,
  };
  const rpc = mockRpc([
    ...phoenixLpEntries(PHOENIX_POOL, PHOENIX_WASM_HASH, PHOENIX_SHARE, ADDRESS, 42_0000000n),
  ]);

  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: "" },
    directRead: { rpc, registryEntries: [entry] },
  });

  // Proves this reuses the same decode path detectDefiPositionsViaDirectRead exercises on every
  // testnet CI run, rather than a separate stub that only ever returns an empty placeholder.
  // A real, fully-recognized finding is confirmed, exactly like the empty case - a positively
  // identified position (matched against a known contract's own code hash) is a stronger signal
  // than "we don't know," not a weaker one, so positions-gate.ts can act on it.
  expect(result.source).toBe(DEGRADED_SOURCE_CONFIRMED);
  expect(result.timestamp).toBeNull();
  expect(result.positions).toEqual([
    {
      protocol: "phoenix",
      positionType: "lp",
      contractAddress: PHOENIX_POOL,
      wasmHash: PHOENIX_WASM_HASH,
      shareAmount: "420000000",
      shareToken: PHOENIX_SHARE,
      usdValue: null,
    },
  ]);

  const direct = await detectDefiPositionsViaDirectRead(ADDRESS, "mainnet", {
    rpc,
    registryEntries: [entry],
  });
  expect(direct.positions).toEqual(result.positions);
});

test("never throws even when both OctoPos and the direct-read RPC dependency fail", async () => {
  const octoposFetch = fakeFetch(() => new Response("", { status: 500 }));
  const failingRpc = fakeRpcServer({
    getLedgerEntries: async () => {
      throw new Error("ECONNRESET");
    },
  });

  const entry: ContractRegistryEntry = {
    network: "mainnet",
    protocol: "phoenix",
    kind: "pool",
    address: PHOENIX_POOL,
    wasmHash: PHOENIX_WASM_HASH,
    version: "v1",
    label: "test fixture",
    verifiedLive: true,
  };

  const result = await resolveDefiPositions(ADDRESS, "mainnet", {
    octopos: { baseUrl: OCTOPOS_BASE, fetch: octoposFetch },
    directRead: { rpc: failingRpc, registryEntries: [entry] },
  });

  expect(result.source).toBe(DEGRADED_SOURCE);
  expect(result.timestamp).toBeNull();
  expect(result.positions).toEqual([]);
});

// ─── when the ledger decides, and what a round that builds asks of it ────────

/** Every way OctoPos leaves the answer to the ledger; null when it is not configured. */
const NO_ANSWER: Record<string, (() => Response) | null> = {
  "not configured": null,
  "not tracked": () => jsonResponse({ ...TRACKED, source: "not-tracked", timestamp: null }),
  "no snapshot time": () => jsonResponse({ ...TRACKED, timestamp: null }),
  "a snapshot time that is not text": () => jsonResponse({ ...TRACKED, timestamp: 1_767_225_600 }),
  down: () => new Response("", { status: 503 }),
  unreadable: () => jsonResponse({ hello: "world" }),
  "a source only this API assigns": () =>
    jsonResponse({ ...TRACKED, source: DEGRADED_SOURCE_CONFIRMED }),
};

const holding = (shares: bigint) =>
  mockRpc(phoenixLpEntries(PHOENIX_POOL, PHOENIX_WASM_HASH, PHOENIX_SHARE, ADDRESS, shares));
const HELD = holding(42_0000000n);
const failingWith = (error: Error) =>
  fakeRpcServer({ getLedgerEntries: () => Promise.reject(error) });

/** Detection with OctoPos answering `octopos`, its waits between attempts on a virtual clock. */
async function detect(
  octopos: (() => Response) | null,
  rpc: ReturnType<typeof fakeRpcServer>,
  mustFinish: boolean
) {
  // Every case asks for itself, also after one in which OctoPos does not track the account.
  resetOctoPosAnswers();
  let asked = 0;
  const fetch = fakeFetch(() => {
    asked++;
    return octopos!();
  });
  const clock = fakeClock(2 * DIRECT_READ_FALLBACK_TIMEOUT_MS);
  try {
    return await resolveDefiPositions(ADDRESS, "mainnet", {
      octopos: { baseUrl: octopos ? OCTOPOS_BASE : "", fetch },
      directRead: { rpc, registryEntries: [PHOENIX_ENTRY] },
      complete: { rpc: mockRpc([]), resolveCode: () => ({ status: "unknown", wasmHash: "" }) },
      mustFinish,
    });
  } finally {
    clock.restore();
    expect(asked > 0).toBe(octopos !== null);
  }
}

test("the ledger decides whenever OctoPos confirms nothing, whatever it answers", async () => {
  for (const octopos of Object.values(NO_ANSWER)) {
    for (const mustFinish of [true, false]) {
      const result = await detect(octopos, HELD, mustFinish);
      expect(result.source).toBe(DEGRADED_SOURCE_CONFIRMED);
      expect(result.positions.map((p) => p.contractAddress)).toEqual([PHOENIX_POOL]);
    }
  }
});

test("a position OctoPos names without a snapshot time is kept, for the gate to hold the close", async () => {
  const read = { protocol: "phoenix", type: "LP", poolAddress: PHOENIX_POOL, shareAmount: "7" };
  const unreadable = { protocol: "phoenix", type: "LP" };
  const kept = async (position: object) => {
    const answer = () => jsonResponse({ ...TRACKED, positions: [position], timestamp: null });
    const result = await detect(answer, holding(0n), true);
    expect(result.source).toBe("empty");
    return assessDefiPositionsGate(result, new Date(), 0, true).map((b) => b.code);
  };
  expect(await kept(read)).toEqual(["defi_positions_unavailable"]);
  expect(await kept(unreadable)).toContain("defi_position_unrecognized");
});

test("a protocol the ledger read does not cover, named without a snapshot time, is left to the user", async () => {
  const listing = (protocol: string) => () =>
    jsonResponse({ ...TRACKED, positions: [{ protocol, type: "SUPPLY" }], timestamp: null });
  const asked = async (protocol: string, acknowledged: boolean) => {
    const result = await detect(listing(protocol), holding(0n), true);
    return assessDefiPositionsGate(result, new Date(), 0, acknowledged).map((b) => b.code);
  };
  expect(await asked("untangled-vault", false)).toEqual(["defi_positions_unavailable"]);
  expect(await asked("untangled-vault", true)).toEqual([
    "defi_positions_unconfirmed_user_verified",
  ]);
  // The account's own balances are not a position.
  expect(await asked("stellar-wallet", false)).toEqual([
    "defi_positions_unconfirmed_no_trustlines",
  ]);
  // The user's word does not stand in for the ledger read.
  await expect(
    detect(listing("untangled-vault"), failingWith(new Error("refused")), true)
  ).rejects.toBeInstanceOf(UpstreamError);
});

test("a fault of ours that ends a direct read is logged with its stack, an outage is not", async () => {
  const warn = spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  const error = spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  const fault = new TypeError("cannot read properties of undefined");
  const failed = (lines: { mock: { calls: unknown[][] } }) =>
    lines.mock.calls.filter(([line]) => String(line).includes("failed"));
  const readBoth = async (rpc: ReturnType<typeof fakeRpcServer>) => {
    await detect(null, rpc, false);
    await expect(
      resolveDefiPositions(ADDRESS, "testnet", {
        octopos: { baseUrl: "" },
        directRead: { rpc, registryEntries: [{ ...PHOENIX_ENTRY, network: "testnet" }] },
      })
    ).rejects.toBeInstanceOf(UpstreamError);
  };

  await readBoth(failingWith(new UpstreamError("unavailable", "rpc")));
  expect(failed(warn)).toHaveLength(2);
  expect(error).not.toHaveBeenCalled();

  await readBoth(failingWith(fault));
  expect(failed(warn)).toHaveLength(2);
  expect(error.mock.calls).toEqual([
    [`direct-read fallback for mainnet also failed (${fault.message})`, fault.stack],
    [`direct read for testnet failed (${fault.message})`, fault.stack],
  ]);
});

test("a round that builds gets the failure of a direct read, as an outage to retry", async () => {
  const busy = new UpstreamError("rate_limited", "rpc");
  const unavailable = { name: "UpstreamError", kind: "unavailable" };
  for (const octopos of Object.values(NO_ANSWER)) {
    await expect(detect(octopos, failingWith(busy), true)).rejects.toBe(busy);
    await expect(detect(octopos, failingWith(new Error("refused")), true)).rejects.toMatchObject(
      unavailable
    );
    expect((await detect(octopos, failingWith(busy), false)).source).toBe(DEGRADED_SOURCE);
  }
});

test("on testnet, whatever broke the direct read is an outage to retry", async () => {
  const busy = new UpstreamError("rate_limited", "rpc");
  const read = (error: Error) =>
    resolveDefiPositions(ADDRESS, "testnet", {
      octopos: { baseUrl: "" },
      directRead: {
        rpc: failingWith(error),
        registryEntries: [{ ...PHOENIX_ENTRY, network: "testnet" }],
      },
    });
  await expect(read(busy)).rejects.toBe(busy);
  await expect(read(new Error("refused"))).rejects.toMatchObject({
    name: "UpstreamError",
    kind: "unavailable",
  });
});

test("a round that builds gives up on a direct read that never ends", async () => {
  const clock = fakeClock(2 * DIRECT_READ_FALLBACK_TIMEOUT_MS);
  try {
    const read = resolveDefiPositions(ADDRESS, "mainnet", {
      octopos: { baseUrl: "" },
      directRead: {
        rpc: fakeRpcServer({ getLedgerEntries: () => new Promise(() => undefined) }),
        registryEntries: [PHOENIX_ENTRY],
      },
      mustFinish: true,
    });
    await expect(read).rejects.toBeInstanceOf(UpstreamError);
    expect(clock.elapsed()).toBe(DIRECT_READ_FALLBACK_TIMEOUT_MS);
  } finally {
    clock.restore();
  }
});

test("a round that builds takes a check that finished, even against a registry past its date", async () => {
  spyOn(contractRegistry, "isRegistryFresh").mockReturnValue(false);
  const result = await detect(null, HELD, true);
  expect(result.source).toBe(DEGRADED_SOURCE);
  expect(result.positions.map((p) => p.contractAddress)).toEqual([PHOENIX_POOL]);
});

/** OctoPos's answer for an account it tracks, as it stood up to two minutes ago. */
const tracked =
  (...positions: object[]) =>
  () =>
    jsonResponse({ ...TRACKED, source: "snapshot", positions });
const sharesIn = (poolAddress: string, shareAmount: string) => ({
  protocol: "phoenix",
  type: "LP",
  poolAddress,
  shareAmount,
});
const OTHER_POOL = Address.contract(Buffer.alloc(32, 9)).toString();

/** A plan must show what the round after it will find, so both read an account the same way. */
const PLAN_AND_ROUND = [false, true];

test("the ledger has the last word on a contract it shows, and a snapshot adds the others", async () => {
  // A second position in the first pool, which the account has left since.
  const octopos = tracked(
    sharesIn(PHOENIX_POOL, "7"),
    sharesIn(PHOENIX_POOL, "3"),
    sharesIn(OTHER_POOL, "5")
  );
  for (const mustFinish of PLAN_AND_ROUND) {
    const { source, timestamp, positions } = await detect(octopos, HELD, mustFinish);
    expect([source, timestamp]).toEqual(["snapshot", TRACKED.timestamp]);
    expect(positions.map((p) => [p.contractAddress, "shareAmount" in p && p.shareAmount])).toEqual([
      [PHOENIX_POOL, "420000000"],
      [OTHER_POOL, "5"],
    ]);
  }
});

test("a deposit made after the snapshot is seen", async () => {
  for (const mustFinish of PLAN_AND_ROUND) {
    const { positions } = await detect(tracked(), HELD, mustFinish);
    expect(positions.map((p) => p.contractAddress)).toEqual([PHOENIX_POOL]);
  }
});

test("what either of them could not recognize is reported", async () => {
  const withoutConfig = mockRpc([contractInstanceEntry(PHOENIX_POOL, PHOENIX_WASM_HASH)]);
  const octopos = tracked({ protocol: "phoenix", type: "LP" });
  for (const mustFinish of PLAN_AND_ROUND) {
    const { unrecognizedPositions } = await detect(octopos, withoutConfig, mustFinish);
    expect(unrecognizedPositions.map((p) => p.rawType)).toEqual(["pool-config-unreadable", "LP"]);
  }
});

test("a round that builds does not rest on a snapshot alone when the ledger cannot be read", async () => {
  const busy = new UpstreamError("rate_limited", "rpc");
  await expect(detect(tracked(), failingWith(busy), true)).rejects.toBe(busy);
  expect((await detect(tracked(), failingWith(busy), false)).source).toBe("snapshot");
});
