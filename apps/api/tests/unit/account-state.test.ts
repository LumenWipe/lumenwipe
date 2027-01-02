import { test, expect, describe } from "bun:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import {
  readAccountStateFrom,
  readNativeBalance,
  type AccountReadOptions,
  type RoundEntries,
} from "@/lib/stellar/account-state";
import { findStateDrift } from "@/lib/close-api/state-drift";
import {
  assessSignerNormalizationSafety,
  computeNeedsSignerNormalization,
} from "@/lib/stellar/tx-builder";
import { signerNormalizationOps } from "@/lib/stellar/tx-builder/signers";
import type { LiveLedger } from "@/lib/stellar/live-ledger";
import type { AccountSigner, AccountState } from "@lumenwipe/types";
import { OFFLINE_SOROBAN_TOKENS, fakeSorobanDeps } from "./fixtures/fake-soroban-tokens";
import { tokenAssetsById } from "@/lib/close-api/decisions";
import { AccountNotFoundError, UnusableProviderResponseError } from "@/lib/utils/errors";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import type { ResolveDefiPositionsDeps } from "@/lib/defi-positions/resolve-defi-positions";
import type { ContractRegistryEntry } from "@/lib/contract-registry";
import { mockRpc, phoenixLpEntries } from "./fixtures/testnet-direct-read-helpers";
import { AMM_REGISTRY, ammRpc, newPool, newTokenSet } from "./fixtures/amm-ledger";
import { after } from "./fixtures/fake-providers";
import { virtualTime } from "./fixtures/virtual-time";
import { fakeFetch } from "../support/fetch";
import { inRequestContext, showing } from "../support/request-context";
import { fakeRpcServer } from "../support/rpc-server";

// Every fixture below reports `num_sponsoring: 0`, which `enumerateSponsoredEntries` treats as
// a complete answer and returns without any I/O of its own. That keeps these tests measuring
// the account-state read alone without a module mock - `mock.module` is process-global in Bun
// and would leak this stub into every other suite in the same run.

const BASE = "https://horizon.example";
const ADDRESS = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();

// Testnet always takes the direct-read path regardless of OctoPos config, and an empty
// registry means the read loop iterates nothing - deterministic, zero network I/O, so these
// account-state tests (which are about the Horizon-compatible read, not DeFi detection) stay
// unit tests rather than accidentally becoming integration tests against live RPC.
const NO_DEFI: ResolveDefiPositionsDeps = {
  octopos: { baseUrl: "" },
  directRead: { registryEntries: [] },
};

function trustlineBalance(code: string) {
  return {
    asset_type: "credit_alphanum4",
    asset_code: code,
    asset_issuer: ISSUER,
    balance: "10.0000000",
    limit: "100",
    is_authorized: true,
  };
}

function accountBody(overrides: Record<string, unknown> = {}) {
  return {
    sequence: "42",
    subentry_count: 0,
    thresholds: { low_threshold: 0, med_threshold: 1, high_threshold: 1 },
    signers: [{ key: ADDRESS, weight: 1, type: "ed25519_public_key" }],
    balances: [{ asset_type: "native", balance: "100.0000000" }],
    data: {},
    flags: { auth_immutable: false },
    num_sponsoring: 0,
    ...overrides,
  };
}

function stubProvider(account: Record<string, unknown>) {
  const calls: string[] = [];
  const fetch = fakeFetch(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push(url);
    const lists = ["/offers", "/claimable_balances", "/accounts?"];
    const body = lists.some((list) => url.includes(list))
      ? { _embedded: { records: [] } }
      : account;
    return new Response(JSON.stringify(body), { status: 200 });
  });
  return { deps: { baseUrl: BASE, fetch }, calls };
}

// The regression this refactor exists to prevent. The previous implementation enumerated asset
// codes from an indexer that carried no balances, then issued one RPC read per trustline, so a
// single inbound request fanned out to hundreds of upstream calls. The count must not depend on
// how much the account holds.
test("one account read makes a constant number of upstream calls, whatever the account holds", async () => {
  const empty = stubProvider(accountBody());
  await readAccountStateFrom(ADDRESS, "testnet", empty.deps, NO_DEFI, OFFLINE_SOROBAN_TOKENS);
  expect(empty.calls).toHaveLength(3); // account, offers, claimable balances

  const codes = Array.from({ length: 40 }, (_, i) => `AST${i}`);
  const heavy = stubProvider(
    accountBody({
      subentry_count: 40,
      balances: [{ asset_type: "native", balance: "100.0000000" }, ...codes.map(trustlineBalance)],
    })
  );
  const state = await readAccountStateFrom(
    ADDRESS,
    "testnet",
    heavy.deps,
    NO_DEFI,
    OFFLINE_SOROBAN_TOKENS
  );

  expect(state.trustlines).toHaveLength(40);
  expect(heavy.calls).toHaveLength(3);
});

// A round that builds what gets signed leaves the option out, so what it reads must be its own.
test("detection joins another request's only for a read that builds nothing", async () => {
  const server = ammRpc({ pairs: [], tokenSets: [newTokenSet(newPool())] });
  const callsOfTwo = async (buildsNothing?: boolean): Promise<number> => {
    const inRequest = buildsNothing ? showing : inRequestContext;
    const read = () =>
      readAccountStateFrom(
        ADDRESS,
        "testnet",
        stubProvider(accountBody()).deps,
        {
          octopos: { baseUrl: "" },
          directRead: { rpc: server.rpc, registryEntries: AMM_REGISTRY },
        },
        { ...OFFLINE_SOROBAN_TOKENS, buildsNothing }
      );
    server.reset();
    await Promise.all([inRequest(read), inRequest(read)]);
    return server.calls();
  };
  await callsOfTwo();
  expect(await callsOfTwo()).toBe(2);
  expect(await callsOfTwo(true)).toBe(1);
  expect(await callsOfTwo(false)).toBe(2);
});

test("balances, data entries, signers and thresholds all come from the single account call", async () => {
  const { deps, calls } = stubProvider(
    accountBody({
      subentry_count: 2,
      balances: [{ asset_type: "native", balance: "5.0000000" }, trustlineBalance("USDC")],
      data: { "lw-key": "dmFsdWU=" },
      thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 3 },
    })
  );
  const state = await readAccountStateFrom(
    ADDRESS,
    "testnet",
    deps,
    NO_DEFI,
    OFFLINE_SOROBAN_TOKENS
  );

  expect(state.nativeBalanceLumens).toBe("5.0000000");
  expect(state.trustlines.map((t) => t.code)).toEqual(["USDC"]);
  expect(state.dataEntries).toEqual([{ key: "lw-key", value: "dmFsdWU=" }]);
  expect(state.thresholds).toEqual({ low: 1, med: 2, high: 3 });
  expect(calls.filter((c) => c.includes("/accounts/") && !c.includes("/offers"))).toHaveLength(1);
});

describe("readNativeBalance", () => {
  test("reads the native balance with a single upstream call, none of the full reader's other work", async () => {
    const { deps, calls } = stubProvider(
      accountBody({
        balances: [{ asset_type: "native", balance: "12.3400000" }, trustlineBalance("USDC")],
      })
    );
    const result = await readNativeBalance(ADDRESS, "testnet", deps);
    expect(result).toEqual({ nativeBalanceLumens: "12.3400000" });
    expect(calls).toEqual([`${BASE}/accounts/${ADDRESS}`]);
  });

  test('defaults to "0" for an account holding no native balance entry', async () => {
    const { deps } = stubProvider(accountBody({ balances: [trustlineBalance("USDC")] }));
    const result = await readNativeBalance(ADDRESS, "testnet", deps);
    expect(result).toEqual({ nativeBalanceLumens: "0" });
  });

  test("throws AccountNotFoundError for a nonexistent account, same as the full reader", async () => {
    const fetch = fakeFetch(async () => new Response(null, { status: 404 }));
    await expect(readNativeBalance(ADDRESS, "testnet", { baseUrl: BASE, fetch })).rejects.toThrow(
      AccountNotFoundError
    );
  });
});

// Ground truth for completeness. Enumerating fewer entries than the ledger reports means the
// plan would leave entries behind and the merge would fail with op_has_sub_entries, so this has
// to surface rather than produce a quietly short plan. There is no second path to confirm it
// against any more - the mismatch is the answer.
test("enumerating fewer entries than the ledger reports surfaces a sub-entry mismatch", async () => {
  const { deps } = stubProvider(
    accountBody({
      subentry_count: 5,
      balances: [{ asset_type: "native", balance: "5.0000000" }, trustlineBalance("USDC")],
    })
  );
  const state = await readAccountStateFrom(
    ADDRESS,
    "testnet",
    deps,
    NO_DEFI,
    OFFLINE_SOROBAN_TOKENS
  );
  expect(state.subEntryMismatch).toBe(true);
});

test("a fully enumerated account reports no mismatch", async () => {
  const { deps } = stubProvider(
    accountBody({
      subentry_count: 1,
      balances: [{ asset_type: "native", balance: "5.0000000" }, trustlineBalance("USDC")],
    })
  );
  const state = await readAccountStateFrom(
    ADDRESS,
    "testnet",
    deps,
    NO_DEFI,
    OFFLINE_SOROBAN_TOKENS
  );
  expect(state.subEntryMismatch).toBe(false);
});

test("a missing account is not found rather than an empty state", async () => {
  const fetch = fakeFetch(async () => new Response("", { status: 404 }));
  await expect(
    readAccountStateFrom(
      ADDRESS,
      "testnet",
      { baseUrl: BASE, fetch },
      NO_DEFI,
      OFFLINE_SOROBAN_TOKENS
    )
  ).rejects.toThrow(/does not exist on this network/i);
});

// Pointing at a different Horizon-compatible host is configuration, not code. This is the
// "pluggable provider" property, asserted at the only place it can be: the requests themselves.
//
// Scope, stated so this is not read as more than it is: this covers the account-state read.
// `enumerateSponsoredEntries` still resolves its own base from PATH_ROUTING_API_URLS rather
// than taking these deps, so an account that sponsors entries has part of its state read
// outside this seam. That path is unaffected by `baseUrl` here, and its 429s do not reach
// `rateLimitHits()`. Every fixture uses `num_sponsoring: 0`, which short-circuits it - so this
// test would pass either way, and says nothing about that path.
test("every account-state request goes to the configured provider", async () => {
  const other = "https://horizon.other-provider.example";
  const calls: string[] = [];
  const fetch = fakeFetch(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push(url);
    const body =
      url.includes("/offers") || url.includes("/claimable_balances")
        ? { _embedded: { records: [] } }
        : accountBody();
    return new Response(JSON.stringify(body), { status: 200 });
  });

  await readAccountStateFrom(
    ADDRESS,
    "testnet",
    { baseUrl: other, fetch },
    NO_DEFI,
    OFFLINE_SOROBAN_TOKENS
  );
  expect(calls).toHaveLength(3);
  expect(calls.every((c) => c.startsWith(other))).toBe(true);
});

// The defect that motivated `assertUsableAccountBody`: `detectSubEntryMismatch` is
// `enumerated < numSubEntries`, and `7 < undefined` is false, so a provider omitting the field
// would have reported "complete" for every account, silently, forever. Each field below fails
// the read rather than defaulting, because there is no safe default for "we could not tell".
const LOAD_BEARING: Array<[string, Record<string, unknown>]> = [
  ["subentry_count", { subentry_count: undefined }],
  ["balances", { balances: undefined }],
  ["signers", { signers: undefined }],
  ["thresholds", { thresholds: undefined }],
  // `med` gates signer normalization; an undefined there compares false and skips it.
  ["thresholds.med", { thresholds: { low_threshold: 0, high_threshold: 1 } }],
  // A missing AUTH_IMMUTABLE would walk a user through selling assets and removing trustlines
  // for an account that can never be merged.
  ["flags", { flags: undefined }],
  ["sequence", { sequence: undefined }],
];

for (const [label, override] of LOAD_BEARING) {
  test(`refuses a provider response missing ${label}`, async () => {
    const { deps } = stubProvider(accountBody(override));
    await expect(
      readAccountStateFrom(ADDRESS, "testnet", deps, NO_DEFI, OFFLINE_SOROBAN_TOKENS)
    ).rejects.toThrow(/unusable/i);
  });
}

// The rejection has to be identifiable, not just descriptive. The account controller maps
// AccountNotFoundError and TruncatedCollectionError to their own statuses and collapses
// everything else into a generic 500 - so an anonymous Error here reaches the user as "Failed
// to fetch account data", which is precisely the outcome the controller's own comment argues
// against for the truncation case. A named type lets the boundary tell an actionable
// misconfiguration apart from an unexpected fault.
test("refuses with a typed error the API boundary can recognise", async () => {
  const { deps } = stubProvider(accountBody({ subentry_count: undefined }));
  await expect(
    readAccountStateFrom(ADDRESS, "testnet", deps, NO_DEFI, OFFLINE_SOROBAN_TOKENS)
  ).rejects.toBeInstanceOf(UnusableProviderResponseError);
});

test("the rejection names every field that was missing, not just the first", async () => {
  const { deps } = stubProvider(accountBody({ subentry_count: undefined, flags: undefined }));
  const err = await readAccountStateFrom(
    ADDRESS,
    "testnet",
    deps,
    NO_DEFI,
    OFFLINE_SOROBAN_TOKENS
  ).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(UnusableProviderResponseError);
  expect((err as Error).message).toContain("subentry_count");
  expect((err as Error).message).toContain("flags.auth_immutable");
});

// ─── issue #150: resolveDefiPositions is actually wired into the account read ───────────────

const PHOENIX_POOL = "CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD";
const PHOENIX_SHARE = "CDZPFQQU6EZVRKC7CJD6I6KIBKTBI76TLC75HA72PWLTCJ446ZNLNRGR";
const PHOENIX_WASM_HASH = "2".repeat(64);

function phoenixRegistryEntry(): ContractRegistryEntry {
  return {
    network: "testnet",
    protocol: "phoenix",
    kind: "pool",
    address: PHOENIX_POOL,
    wasmHash: PHOENIX_WASM_HASH,
    version: "v1",
    label: "test fixture",
    verifiedLive: true,
  };
}

// Proves the wiring is real, not just plumbed through as an always-empty stub: a position the
// direct-read path actually decodes has to reach the returned AccountState, the same way it
// would reach a real `GET /account/:address` response.
test("a detected DeFi position flows into the returned account state", async () => {
  const { deps } = stubProvider(accountBody());
  const defiDeps: ResolveDefiPositionsDeps = {
    octopos: { baseUrl: "" },
    directRead: {
      rpc: mockRpc([
        ...phoenixLpEntries(PHOENIX_POOL, PHOENIX_WASM_HASH, PHOENIX_SHARE, ADDRESS, 42_0000000n),
      ]),
      registryEntries: [phoenixRegistryEntry()],
    },
  };

  const state = await readAccountStateFrom(
    ADDRESS,
    "testnet",
    deps,
    defiDeps,
    OFFLINE_SOROBAN_TOKENS
  );

  expect(state.defiPositions.positions).toEqual([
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
  expect(state.defiPositionsWarnings).toEqual([]);
});

// The share token a Phoenix position carries is the position, exited by its adapter: whoever
// proposes it as a balance, it is never a token of its own to transfer, convert or leave.
test("a detected Phoenix position's share token is never offered as its own token decision", async () => {
  const { deps } = stubProvider(accountBody());
  const defiDeps: ResolveDefiPositionsDeps = {
    octopos: { baseUrl: "" },
    directRead: {
      rpc: mockRpc(
        phoenixLpEntries(PHOENIX_POOL, PHOENIX_WASM_HASH, PHOENIX_SHARE, ADDRESS, 42_0000000n)
      ),
      registryEntries: [phoenixRegistryEntry()],
    },
  };
  const state = await readAccountStateFrom(ADDRESS, "testnet", deps, defiDeps, {
    ...OFFLINE_SOROBAN_TOKENS,
    sorobanTokensDeps: () =>
      fakeSorobanDeps({
        world: {
          tokens: [{ contract: PHOENIX_SHARE, balance: 42_0000000n, symbol: "PHO", decimals: 7 }],
          latestLedger: 1_000_000,
          account: ADDRESS,
          events: [{ contract: PHOENIX_SHARE }],
        },
        listCandidates: [PHOENIX_SHARE],
        manualCandidates: [PHOENIX_SHARE],
      }),
  });
  expect(state.defiPositions.positions.map((p) => p.contractAddress)).toEqual([PHOENIX_POOL]);
  expect(state.sorobanTokens?.tokens).toEqual([]);
  expect(tokenAssetsById(state)).toEqual([]);
});

// A mainnet OctoPos outage degrades rather than fails the whole read (issue #149) - and that
// degraded, unconfirmed state has to surface as a plain-language warning on AccountState, not
// silently look like "no positions" (the epic's "no silent skips" principle, enforced here for
// the first time in the account-read path rather than only in unit tests of the gate itself).
test("a degraded DeFi read surfaces as a warning, not a silent empty result", async () => {
  const { deps } = stubProvider(accountBody());
  const octoposFetch = fakeFetch(async () => new Response("", { status: 401 }));
  const defiDeps: ResolveDefiPositionsDeps = {
    octopos: { baseUrl: "https://octopos.example", fetch: octoposFetch },
    directRead: { registryEntries: [] },
  };

  const state = await readAccountStateFrom(
    ADDRESS,
    "mainnet",
    deps,
    defiDeps,
    OFFLINE_SOROBAN_TOKENS
  );

  expect(state.defiPositions.timestamp).toBeNull();
  // The fixture account has zero trustlines and the direct-read fallback (registryEntries: [])
  // completes with nothing found, so this is the softer, non-trapping code (positions-gate.ts) -
  // still a surfaced warning, never a silent empty result, just a more accurate one.
  expect(state.defiPositionsWarnings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "defi_positions_unconfirmed_no_trustlines" }),
    ])
  );
});

test("only a read that builds nothing carries a position check that did not finish", async () => {
  const outage = new UpstreamError("unavailable", "rpc");
  const notTracked = fakeFetch(async () => {
    const answer = { positions: [], source: "not-tracked", timestamp: null, queryKeys: {} };
    return new Response(JSON.stringify(answer));
  });
  const read = (options: AccountReadOptions): Promise<AccountState> =>
    readAccountStateFrom(
      ADDRESS,
      "mainnet",
      stubProvider(accountBody()).deps,
      {
        octopos: { baseUrl: "https://octopos.example", fetch: notTracked },
        directRead: {
          rpc: fakeRpcServer({ getLedgerEntries: () => Promise.reject(outage) }),
          registryEntries: [phoenixRegistryEntry()],
        },
      },
      { ...OFFLINE_SOROBAN_TOKENS, ...options }
    );

  const shown = await read({ buildsNothing: true });
  expect(shown.defiPositions.positions).toEqual([]);
  expect(shown.defiPositionsWarnings.map((w) => w.code)).toEqual(["defi_positions_unavailable"]);
  await expect(read({})).rejects.toBe(outage);
});

test("OctoPos is asked once, before the account has answered", async () => {
  for (const buildsNothing of [true, false]) {
    const { deps } = stubProvider(accountBody());
    const seen: string[] = [];
    const slowHorizon = fakeFetch(async (url, init) => {
      await after(5, undefined);
      if (url.endsWith(ADDRESS)) seen.push("the account has answered");
      return deps.fetch(url, init);
    });
    const octopos = fakeFetch(() => {
      seen.push("OctoPos is asked");
      return new Response("", { status: 401 });
    });
    await readAccountStateFrom(
      ADDRESS,
      "mainnet",
      { ...deps, fetch: slowHorizon },
      {
        octopos: { baseUrl: "https://octopos.example", fetch: octopos },
        directRead: { registryEntries: [] },
      },
      { ...OFFLINE_SOROBAN_TOKENS, buildsNothing }
    );
    expect({ buildsNothing, seen }).toEqual({
      buildsNothing,
      seen: ["OctoPos is asked", "the account has answered"],
    });
  }
});

test("OctoPos is asked again for an account that took a second or more to answer, and that answer counts", async () => {
  const clock = virtualTime();
  try {
    for (const [takes, answers] of [
      [999, 1],
      [1_000, 2],
    ] as const) {
      let asked = 0;
      const octopos = fakeFetch(() => {
        const source = `answer ${++asked}`;
        const timestamp = new Date().toISOString();
        return Response.json({ address: ADDRESS, positions: [], source, timestamp });
      });
      const { deps } = stubProvider(accountBody());
      const slowHorizon = fakeFetch(async (url, init) => {
        if (url.endsWith(ADDRESS)) await new Promise((resolve) => setTimeout(resolve, takes));
        return deps.fetch(url, init);
      });
      const { defiPositions } = await readAccountStateFrom(
        ADDRESS,
        "mainnet",
        { ...deps, fetch: slowHorizon },
        {
          octopos: { baseUrl: "https://octopos.example", fetch: octopos },
          directRead: { registryEntries: [] },
        },
        OFFLINE_SOROBAN_TOKENS
      );
      expect({ takes, asked }).toEqual({ takes, asked: answers });
      expect(defiPositions.source).toBe(`answer ${answers}`);
    }
  } finally {
    clock.restore();
  }
});

test("a round asks OctoPos nothing once an analysis has heard that it does not track the account", async () => {
  const clock = virtualTime();
  try {
    let asked = 0;
    const octopos = fakeFetch(async () => {
      asked++;
      await after(600, undefined);
      return Response.json({ positions: [], source: "not-tracked", timestamp: null });
    });
    const read = async (takes: number, buildsNothing: boolean): Promise<number> => {
      const { deps } = stubProvider(accountBody());
      const slowHorizon = fakeFetch(async (url, init) => {
        if (url.endsWith(ADDRESS)) await after(takes, undefined);
        return deps.fetch(url, init);
      });
      const startedAt = clock.elapsed();
      await readAccountStateFrom(
        ADDRESS,
        "mainnet",
        { ...deps, fetch: slowHorizon },
        {
          octopos: { baseUrl: "https://octopos.example", fetch: octopos },
          directRead: { registryEntries: [] },
        },
        { ...OFFLINE_SOROBAN_TOKENS, buildsNothing }
      );
      return clock.elapsed() - startedAt;
    };
    expect(await read(100, true)).toBe(100);
    await after(600, undefined);
    // Neither beside the account nor after one that took more than a second.
    for (const takes of [100, 1_500]) expect(await read(takes, false)).toBe(takes);
    expect(asked).toBe(1);
  } finally {
    clock.restore();
  }
});

test.each([
  ["before the round has heard", 700],
  ["after it", 2_400],
])(
  "a round keeps hearing what OctoPos reports when an older answer that knew of nothing arrives %s",
  async (_when, older) => {
    const clock = virtualTime();
    try {
      let asked = 0;
      const octopos = fakeFetch(async () => {
        if (++asked === 1) {
          await after(older, undefined);
          return Response.json({ positions: [], source: "not-tracked", timestamp: null });
        }
        await after(300, undefined);
        const positions = [{ protocol: "fxdao", type: "VAULT_OF_TOMORROW" }];
        return Response.json({
          positions,
          source: "snapshot",
          timestamp: new Date().toISOString(),
        });
      });
      const read = (buildsNothing: boolean) =>
        readAccountStateFrom(
          ADDRESS,
          "mainnet",
          stubProvider(accountBody()).deps,
          {
            octopos: { baseUrl: "https://octopos.example", fetch: octopos },
            directRead: { registryEntries: [] },
          },
          { ...OFFLINE_SOROBAN_TOKENS, buildsNothing }
        );
      const shown = await read(true);
      expect(shown.defiPositions?.unrecognizedPositions).toEqual([]);
      for (const pause of [500, 5_000]) {
        await after(pause, undefined);
        const round = await read(false);
        expect(round.defiPositions?.unrecognizedPositions).toHaveLength(1);
      }
      expect(asked).toBe(3);
    } finally {
      clock.restore();
    }
  }
);

test("a round hears of everything in the account that its state holds, but the tokens", async () => {
  const [cosigner, pool] = [Keypair.random().publicKey(), "ab".repeat(32)];
  const body = accountBody({
    subentry_count: 5,
    signers: [
      { key: ADDRESS, weight: 1, type: "ed25519_public_key" },
      { key: cosigner, weight: 1, type: "ed25519_public_key" },
    ],
    balances: [
      { asset_type: "native", balance: "100.0000000" },
      trustlineBalance("USDC"),
      { asset_type: "liquidity_pool_shares", liquidity_pool_id: pool, balance: "3.0000000" },
    ],
    data: { note: "eA==" },
  });
  const offer = {
    id: "7",
    seller: ADDRESS,
    selling: { asset_type: "native" },
    buying: { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER },
    amount: "1.0000000",
    price: "2.0000000",
  };
  const claimable = {
    id: `00000000${"c".repeat(64)}`,
    asset: `USDC:${ISSUER}`,
    amount: "1.0000000",
    claimants: [{ destination: ADDRESS, predicate: { unconditional: true } }],
    last_modified_time: "2026-01-01T00:00:00Z",
  };
  const fetch = fakeFetch((url) => {
    const list = url.includes("/offers")
      ? [offer]
      : url.includes("/claimable_balances")
        ? [claimable]
        : null;
    return Response.json(list ? { _embedded: { records: list } } : body, {
      headers: { "Latest-Ledger": "200" },
    });
  });
  const [lp, share] = [1, 2].map((n) => StrKey.encodeContract(Buffer.alloc(32, n)));
  const wasmHash = "3".repeat(64);
  const entry: ContractRegistryEntry = {
    ...{ network: "testnet", protocol: "phoenix", kind: "pool", address: lp!, wasmHash },
    ...{ version: "v1", label: "test fixture", verifiedLive: true },
  };
  const directRead = {
    registryEntries: [entry],
    rpc: mockRpc(phoenixLpEntries(lp!, wasmHash, share!, ADDRESS, 5n)),
  };
  const told: RoundEntries[] = [];
  const state = await readAccountStateFrom(
    ADDRESS,
    "testnet",
    { baseUrl: BASE, fetch },
    { ...NO_DEFI, directRead },
    {
      ...OFFLINE_SOROBAN_TOKENS,
      liquidityPools: async () => new Map(),
      ledgerCloseTime: async () => 1_700_000_000,
      onEntries: (entries) => void told.push(entries),
    }
  );
  const { address, sequence, nativeBalanceLumens, numSubEntries, thresholds } = state;
  const { signers, trustlines, openOffers, dataEntries, poolShares } = state;
  const { claimableBalances, defiPositions, ledgerCloseTime } = state;
  expect(told).toEqual([
    {
      ...{ address, sequence, nativeBalanceLumens, numSubEntries, thresholds },
      ...{ signers, trustlines, openOffers, dataEntries, snapshotLedger: 200 },
      ...{ numSponsoring: 0, sponsorshipEnumerationIncomplete: false },
      ...{ claimableBalances, ledgerCloseTime },
      defiPositions: { ...defiPositions, enrichment: {} },
      poolShares: [{ poolId: pool, balance: "3.0000000" }],
    },
  ]);
  const { positions } = defiPositions;
  const all = [signers, trustlines, openOffers, dataEntries, poolShares, claimableBalances];
  expect([...all, positions].map((held) => held.length)).toEqual([2, 1, 1, 1, 1, 1, 1]);
  expect(ledgerCloseTime).toBe(1_700_000_000);
});

test("a round hears how many reserves the account pays for others, and when its body does not say", async () => {
  const heard = async (numSponsoring: number | undefined): Promise<unknown> => {
    const { deps } = stubProvider(accountBody({ num_sponsoring: numSponsoring }));
    const told: RoundEntries[] = [];
    await readAccountStateFrom(ADDRESS, "testnet", deps, NO_DEFI, {
      ...OFFLINE_SOROBAN_TOKENS,
      onEntries: (entries) => void told.push(entries),
    });
    return told.map((entries) => [entries.numSponsoring, entries.sponsorshipEnumerationIncomplete]);
  };
  expect(await heard(3)).toEqual([[3, false]]);
  expect(await heard(undefined)).toEqual([[0, true]]);
});

test("the account read carries the Soroban token balances discovery confirmed, and its warnings", async () => {
  const { deps } = stubProvider(accountBody());
  const TOKEN = "CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV";
  const state = await readAccountStateFrom(ADDRESS, "testnet", deps, NO_DEFI, {
    ...OFFLINE_SOROBAN_TOKENS,
    sorobanTokensDeps: () =>
      fakeSorobanDeps({
        world: {
          tokens: [{ contract: TOKEN, balance: 100_000_000n, symbol: "deJTRSY", decimals: 7 }],
          latestLedger: 1_000_000,
          eventsRefused: { error: "down" },
        },
        listCandidates: [TOKEN],
      }),
  });
  expect(state.sorobanTokens?.tokens).toEqual([
    { contract: TOKEN, balance: "100000000", symbol: "deJTRSY", decimals: 7, sources: ["list"] },
  ]);
  expect(state.sorobanTokens?.warnings.map((w) => w.code)).toEqual(["soroban_tokens_partial"]);
});

test("a discovery that throws leaves a read that builds nothing intact, with a warning and every token asked about unread", async () => {
  const { deps } = stubProvider(accountBody());
  const asked = ["CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV"];
  const state = await readAccountStateFrom(ADDRESS, "testnet", deps, NO_DEFI, {
    ...OFFLINE_SOROBAN_TOKENS,
    buildsNothing: true,
    manualTokenCandidates: asked,
    sorobanTokensDeps: () => {
      throw new Error("no deps today");
    },
  });
  expect(state.sorobanTokens?.tokens).toEqual([]);
  expect(state.sorobanTokens?.unreadable).toEqual(asked);
  expect(state.sorobanTokens?.warnings[0]?.code).toBe("soroban_tokens_partial");
});

test("only a read that builds nothing carries a token balance nobody answered for", async () => {
  const outage = new UpstreamError("rate_limited", "rpc");
  const LISTED = "CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV";
  const tokens = fakeSorobanDeps({
    world: { tokens: [{ contract: LISTED, balance: 5n }] },
    listCandidates: [LISTED],
  });
  tokens.rpc.simulateTransaction = () => Promise.reject(outage);
  const read = (options: AccountReadOptions): Promise<AccountState> =>
    readAccountStateFrom(ADDRESS, "testnet", stubProvider(accountBody()).deps, NO_DEFI, {
      ...OFFLINE_SOROBAN_TOKENS,
      sorobanTokensDeps: () => tokens,
      ...options,
    });

  const shown = await read({ buildsNothing: true });
  expect(shown.sorobanTokens?.unreadable).toEqual([LISTED]);
  expect(shown.sorobanTokens?.warnings.map((w) => w.code)).toEqual(["soroban_tokens_unreadable"]);
  await expect(read({})).rejects.toBe(outage);
});

test("the ledger close time the claim predicates are judged at is read once and carried on the state", async () => {
  const provider = stubProvider(accountBody());
  const state = await readAccountStateFrom(ADDRESS, "testnet", provider.deps, NO_DEFI, {
    ...OFFLINE_SOROBAN_TOKENS,
    ledgerCloseTime: () => Promise.resolve(1_800_000_000),
  });
  expect(state.ledgerCloseTime).toBe(1_800_000_000);

  const unread = await readAccountStateFrom(ADDRESS, "testnet", provider.deps, NO_DEFI, {
    ...OFFLINE_SOROBAN_TOKENS,
    ledgerCloseTime: () => Promise.resolve(null),
  });
  expect("ledgerCloseTime" in unread).toBe(false);
});

describe("signer types as Horizon names them", () => {
  const HASH_X = StrKey.encodeSha256Hash(Buffer.alloc(32, 7));
  const PRE_AUTH = StrKey.encodePreAuthTx(Buffer.alloc(32, 8));
  const SIGNED_PAYLOAD = StrKey.encodeSignedPayload(
    Buffer.concat([Keypair.random().rawPublicKey(), Buffer.from([0, 0, 0, 4]), Buffer.from("abcd")])
  );

  function ledgerWith(signers: Array<{ key: string; weight: number }>): LiveLedger {
    return {
      account: {
        sequence: "42",
        numSubEntries: signers.length,
        numSponsoring: 0,
        balance: 1_000_000_000n,
        thresholds: { master: 1, low: 0, med: 1, high: 1 },
        signers,
      },
      trustlines: new Map(),
      offers: new Map(),
      data: new Map(),
      latestLedger: 200,
    };
  }

  async function read(key: string, horizonType: string, high = 1) {
    const { deps } = stubProvider(
      accountBody({
        subentry_count: 1,
        thresholds: { low_threshold: 0, med_threshold: 1, high_threshold: high },
        signers: [
          { key: ADDRESS, weight: 1, type: "ed25519_public_key" },
          { key, weight: 1, type: horizonType },
        ],
      })
    );
    return readAccountStateFrom(ADDRESS, "testnet", deps, NO_DEFI, OFFLINE_SOROBAN_TOKENS);
  }

  async function expectKept(
    key: string,
    horizonType: string,
    type: AccountSigner["type"]
  ): Promise<void> {
    const state = await read(key, horizonType);

    const kept: AccountSigner = { key, weight: 1, type };
    expect(state.signers).toContainEqual(kept);
    expect(state.subEntryMismatch).toBe(false);
    expect(findStateDrift(state, ledgerWith([{ key, weight: 1 }]))).toBeNull();
  }

  test("a sha256_hash signer stays in the state and agrees with the ledger", async () => {
    await expectKept(HASH_X, "sha256_hash", "hash_x");
  });

  test("a preauth_tx signer stays in the state and agrees with the ledger", async () => {
    await expectKept(PRE_AUTH, "preauth_tx", "preauth_tx");
  });

  test("an ed25519_signed_payload signer stays in the state and agrees with the ledger", async () => {
    await expectKept(SIGNED_PAYLOAD, "ed25519_signed_payload", "ed25519_signed_payload");
  });

  test("a sha256_hash signer is removed by normalization and its weight counts as satisfiable", async () => {
    const state = await read(HASH_X, "sha256_hash", 2);

    expect(computeNeedsSignerNormalization(state)).toBe(true);
    expect(assessSignerNormalizationSafety(state)).toEqual([]);
    const ops = signerNormalizationOps(state.signers, ADDRESS);
    expect(ops).toHaveLength(2);
  });
});
