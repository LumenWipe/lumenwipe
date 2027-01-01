/**
 * Allowance discovery (#162, architecture.md §12): the amount always comes from a live
 * `allowance(from, spender)` read, never from an `approve` event's own data - only the
 * expiration ledger, which SEP-41's `allowance()` cannot return, comes from the event.
 */
import { expect, test } from "bun:test";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  INDEXER_MAX_PAGES,
  INDEXER_WINDOWS,
  MAX_CANDIDATES,
  defaultAllowancesDeps,
  discoverAllowances,
  onePerCode,
} from "@/lib/stellar/allowances";
import { entriesForNetwork } from "@/lib/contract-registry";
import {
  fakeAllowancesDeps,
  indexerInvocation,
  indexerOperationsBody,
  OWNER,
  type FakeIndexerAnswer,
} from "./fixtures/fake-allowances";
import type { ContractRegistryEntry } from "@/lib/contract-registry";

/** A checksum-valid `C...` contract address, deterministic per `seed` - `PairCandidates` rejects
 *  anything that fails `StrKey.isValidContract`, so a fabricated string with the right length but
 *  no real checksum would be silently dropped rather than exercising the cap. */
function contractAddress(seed: number): string {
  return StrKey.encodeContract(Buffer.alloc(32, seed % 256));
}

const TOKEN = "CCZGLAUBDKJSQK72QOZHVU7CUWKW45OZWYWCLL27AEK74U2OIBK6LXF2";
const SPENDER = "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF";
const OTHER_TOKEN = "CB3TLW74NBIOT3BUWOZ3TUM6RFDF6A4GVIRUQRQZABG5KPOUL4JJOV2F";
const OTHER_SPENDER = "CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD";

function registryEntry(over: Partial<ContractRegistryEntry> = {}): ContractRegistryEntry {
  return {
    network: "testnet",
    protocol: "blend",
    kind: "pool",
    address: SPENDER,
    wasmHash: "a".repeat(64),
    version: "v2",
    label: "test pool",
    verifiedLive: true,
    ...over,
  };
}

test("discoverAllowances › a live, non-zero allowance found via an approve event is reported with the event's expiration", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [
        { token: TOKEN, spender: SPENDER, amount: 5_000_000n, symbol: "XTAR", decimals: 7 },
      ],
      events: {
        "996001-1000000": [
          {
            token: TOKEN,
            spender: SPENDER,
            ledger: 999_000,
            amount: 5_000_000n,
            expirationLedger: 1_100_000,
          },
        ],
      },
    },
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  expect(result.allowances).toHaveLength(1);
  expect(result.allowances[0]).toMatchObject({
    token: TOKEN,
    tokenSymbol: "XTAR",
    tokenDecimals: 7,
    spender: SPENDER,
    spenderProtocol: null,
    amount: "5000000",
    expirationLedger: 1_100_000,
    sources: ["events"],
  });
});

test("discoverAllowances › a revoked allowance (live read zero) is not reported even though an approve event exists", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [{ token: TOKEN, spender: SPENDER, amount: 0n }],
      events: {
        "996001-1000000": [
          {
            token: TOKEN,
            spender: SPENDER,
            ledger: 999_000,
            amount: 5_000_000n,
            expirationLedger: 1_100_000,
          },
        ],
      },
    },
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  expect(result.allowances).toHaveLength(0);
});

test("discoverAllowances › the most recent approve event's expiration wins over an earlier one for the same pair, by ledger not by processing order", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [{ token: TOKEN, spender: SPENDER, amount: 1_000n, symbol: "XTAR" }],
      events: {
        // The higher-ledger (later) event is listed FIRST here, out of chronological order -
        // this only passes if the implementation tracks the max ledger seen, not "whichever
        // event this pair's entry was set from last while iterating the array".
        "996001-1000000": [
          {
            token: TOKEN,
            spender: SPENDER,
            ledger: 998_500,
            amount: 1_000n,
            expirationLedger: 1_200_000,
          },
          {
            token: TOKEN,
            spender: SPENDER,
            ledger: 997_000,
            amount: 9_000_000n,
            expirationLedger: 999_999,
          },
        ],
      },
    },
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  expect(result.allowances).toHaveLength(1);
  expect(result.allowances[0]!.amount).toBe("1000"); // the live read, not either event's amount
  expect(result.allowances[0]!.expirationLedger).toBe(1_200_000); // the higher-ledger event's
});

test("discoverAllowances › a pair only found via the registry (no approve event) is reported with a null expiration and its resolved protocol", async () => {
  const deps = fakeAllowancesDeps({
    world: { allowances: [{ token: TOKEN, spender: SPENDER, amount: 42n, symbol: "XTAR" }] },
    registryEntries: [registryEntry({ address: SPENDER, protocol: "blend", kind: "pool" })],
    knownTokens: [TOKEN],
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  expect(result.allowances).toHaveLength(1);
  expect(result.allowances[0]).toMatchObject({
    token: TOKEN,
    spender: SPENDER,
    spenderProtocol: "blend",
    amount: "42",
    expirationLedger: null,
    sources: ["registry"],
  });
});

test("discoverAllowances › the same pair found by both an event and the registry keeps the event's expiration and lists both sources", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [{ token: TOKEN, spender: SPENDER, amount: 7n, symbol: "XTAR" }],
      events: {
        "996001-1000000": [
          {
            token: TOKEN,
            spender: SPENDER,
            ledger: 999_000,
            amount: 7n,
            expirationLedger: 1_050_000,
          },
        ],
      },
    },
    registryEntries: [registryEntry({ address: SPENDER })],
    knownTokens: [TOKEN],
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  expect(result.allowances).toHaveLength(1);
  expect(result.allowances[0]!.expirationLedger).toBe(1_050_000);
  expect(result.allowances[0]!.sources.sort()).toEqual(["events", "registry"]);
});

test("discoverAllowances › a candidate whose allowance() never answers is unreadable, excluded, and warned about - never silently dropped", async () => {
  // A normal budget, so the event scan (reserved 6s ahead of the read phase) actually runs and
  // finds the pair; the hang is caught by the per-read ALLOWANCE_TIMEOUT_MS, not the budget.
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [{ token: TOKEN, spender: SPENDER, amount: 5n, hangs: true }],
      events: {
        "996001-1000000": [
          {
            token: TOKEN,
            spender: SPENDER,
            ledger: 999_000,
            amount: 5n,
            expirationLedger: 1_100_000,
          },
        ],
      },
    },
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  expect(result.allowances).toHaveLength(0);
  expect(result.warnings.some((w) => w.code === "allowances_unreadable")).toBe(true);
}, 15_000);

test("discoverAllowances › a getEvents failure is reported in coverage but the registry-derived pairs still come back", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [{ token: OTHER_TOKEN, spender: OTHER_SPENDER, amount: 11n, symbol: "USDC" }],
      events: { "996001-1000000": { error: "getEvents unavailable" } },
    },
    registryEntries: [
      registryEntry({ address: OTHER_SPENDER, protocol: "soroswap", kind: "router" }),
    ],
    knownTokens: [OTHER_TOKEN],
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  expect(result.coverage.find((c) => c.source === "events")).toMatchObject({ status: "failed" });
  expect(result.allowances).toHaveLength(1);
  expect(result.allowances[0]!.spenderProtocol).toBe("soroswap");
});

test("discoverAllowances › registry guesses stop at the overall cap instead of overflowing it, so a real approval never triggers a capped warning", async () => {
  const manyRegistryEntries: ContractRegistryEntry[] = Array.from({ length: 10 }, (_, i) =>
    registryEntry({ address: contractAddress(i) })
  );
  const manyTokens = Array.from({ length: 10 }, (_, i) => contractAddress(100 + i));
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [{ token: TOKEN, spender: SPENDER, amount: 1n, symbol: "XTAR" }],
      events: {
        "996001-1000000": [
          {
            token: TOKEN,
            spender: SPENDER,
            ledger: 999_000,
            amount: 1n,
            expirationLedger: 1_100_000,
          },
        ],
      },
    },
    registryEntries: manyRegistryEntries,
    knownTokens: manyTokens,
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  // 10 registry entries x 10 tokens is 100 possible guesses, far more than the cap. The source
  // now stops once the list is full rather than filling its own quota and pushing the total
  // past the cut - which used to discard exactly as many guesses as the account had real
  // approvals, and warn about it as if those approvals might have been missed.
  expect(result.warnings.some((w) => w.code === "allowances_capped")).toBe(false);
  // The one real, event-discovered allowance always survives regardless of how many registry
  // guesses compete for the remaining slots.
  expect(result.allowances.some((a) => a.token === TOKEN && a.spender === SPENDER)).toBe(true);
});

test("discoverAllowances › an event scan that stops at its candidate cap says so, since the pairs it drops are the newest ones", async () => {
  const pairs = Array.from({ length: 60 }, (_, i) => ({
    token: TOKEN,
    spender: contractAddress(i),
    ledger: 999_000 + i,
    amount: 1n,
    expirationLedger: 1_100_000,
  }));
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [{ token: TOKEN, spender: contractAddress(0), amount: 1n, symbol: "XTAR" }],
      events: { "996001-1000000": pairs },
    },
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  const warning = result.warnings.find((w) => w.code === "allowances_scan_incomplete");
  expect(warning).toBeDefined();
  expect(warning!.message).toContain("50 candidate pairs");
  expect(result.coverage.find((c) => c.source === "events")).toMatchObject({ status: "ok" });
});

test("discoverAllowances › a failed source is stated as a warning, not only in coverage", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [],
      events: { "996001-1000000": { error: "getEvents unavailable" } },
    },
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  // Coverage is a machine-readable footnote; a caller rendering only `warnings` would otherwise
  // show an empty list as an affirmative "this account has approved nobody".
  expect(result.warnings.some((w) => w.code === "allowances_source_failed")).toBe(true);
});

test("discoverAllowances › a source that was never run says so in warnings, not only in coverage", async () => {
  const deps = fakeAllowancesDeps({ world: { allowances: [] } });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  expect(result.allowances).toEqual([]);
  expect(result.coverage.find((c) => c.source === "registry")).toMatchObject({ status: "skipped" });
  // An empty list from a source that never ran is not "this account has approved nobody", and a
  // consumer reading only `warnings` has to be able to tell the difference.
  expect(result.warnings.some((w) => w.code === "allowances_source_skipped")).toBe(true);
});

test("discoverAllowances › two approve events landing in the same ledger break the tie by transaction/operation order, not array order", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [{ token: TOKEN, spender: SPENDER, amount: 3n, symbol: "XTAR" }],
      events: {
        "996001-1000000": [
          // Listed first in the array (and with the lower transactionIndex), but the SECOND one
          // below has the higher transactionIndex within the same ledger and must win.
          {
            token: TOKEN,
            spender: SPENDER,
            ledger: 999_000,
            amount: 3n,
            expirationLedger: 1_300_000,
            transactionIndex: 5,
          },
          {
            token: TOKEN,
            spender: SPENDER,
            ledger: 999_000,
            amount: 3n,
            expirationLedger: 900_000,
            transactionIndex: 2,
          },
        ],
      },
    },
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  expect(result.allowances).toHaveLength(1);
  expect(result.allowances[0]!.expirationLedger).toBe(1_300_000);
});

test("discoverAllowances › a plain account approved as a spender (SEP-41 allows it) is still discovered via an approve event", async () => {
  const accountSpender = "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ";
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [{ token: TOKEN, spender: accountSpender, amount: 9n, symbol: "XTAR" }],
      events: {
        "996001-1000000": [
          {
            token: TOKEN,
            spender: accountSpender,
            ledger: 999_000,
            amount: 9n,
            expirationLedger: 1_100_000,
          },
        ],
      },
    },
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  expect(result.allowances).toHaveLength(1);
  expect(result.allowances[0]!.spender).toBe(accountSpender);
  expect(result.allowances[0]!.spenderProtocol).toBeNull();
});

test("discoverAllowances › an approve event in a Stellar Asset Contract's own shape (a fourth topic naming the asset) is still discovered", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [
        { token: TOKEN, spender: SPENDER, amount: 8_046_156n, symbol: "BLND", decimals: 7 },
      ],
      events: {
        "996001-1000000": [
          {
            token: TOKEN,
            spender: SPENDER,
            ledger: 999_000,
            amount: 41_035_400n,
            expirationLedger: 1_100_000,
            sacAsset: "BLND:GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56",
          },
        ],
      },
    },
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  expect(result.allowances).toHaveLength(1);
  expect(result.allowances[0]).toMatchObject({
    token: TOKEN,
    spender: SPENDER,
    // The live read, not the event's own amount: a pool that approves a slippage-padded maximum
    // and then spends less leaves exactly this remainder standing.
    amount: "8046156",
    expirationLedger: 1_100_000,
    sources: ["events"],
  });
});

test("discoverAllowances › the event scan asks for both approve topic shapes, since the RPC matches topics by exact segment count", async () => {
  const deps = fakeAllowancesDeps({
    world: { allowances: [], events: {} },
  });

  await discoverAllowances(OWNER, "testnet", deps);

  const topics = deps.rpc.eventRequests[0]?.topics;
  expect(topics).toBeDefined();
  // A SEP-41 token emits [approve, from, spender]; a SAC appends the asset as a fourth topic.
  // Asking only for the three-segment shape misses every approval on a classic asset's SAC.
  expect(topics!.map((pattern) => pattern.length).sort((a, b) => a - b)).toEqual([3, 4]);
  const approve = xdr.ScVal.scvSymbol("approve").toXDR("base64");
  const owner = new Address(OWNER).toScVal().toXDR("base64");
  for (const pattern of topics!) {
    // Pinning the first two segments is what keeps the scan to THIS account's approvals: a
    // pattern that wildcarded either one would still have the right lengths while matching
    // other events, or other people's.
    expect(pattern[0]).toBe(approve);
    expect(pattern[1]).toBe(owner);
    expect(pattern.slice(2).every((segment) => segment === "*")).toBe(true);
  }
});

test("discoverAllowances › a registry cross-product the budget could not finish is recorded in coverage, without a warning about guesses", async () => {
  const manyRegistryEntries: ContractRegistryEntry[] = Array.from({ length: 30 }, (_, i) =>
    registryEntry({ address: contractAddress(i) })
  );
  const manyTokens = Array.from({ length: 4 }, (_, i) => contractAddress(100 + i));
  const deps = fakeAllowancesDeps({
    world: { allowances: [] },
    registryEntries: manyRegistryEntries,
    knownTokens: manyTokens,
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  const registry = result.coverage.find((c) => c.source === "registry");
  // 30 entries x 4 tokens is 120 combinations against a 50-pair budget: the answer is honest
  // about how much of its own guessing it got through...
  expect(registry).toMatchObject({ status: "ok" });
  expect(registry!.detail).toContain("of 120");
  // ...but it does not warn, because these are guesses, not approvals the account is known to
  // have granted. Saying "N were not checked" reads as "we may have missed yours".
  expect(result.warnings.some((w) => w.code === "allowances_scan_incomplete")).toBe(false);
});

test("discoverAllowances › the registry budget is spread across entries, so a later protocol still gets probed", async () => {
  const entries: ContractRegistryEntry[] = Array.from({ length: 40 }, (_, i) =>
    registryEntry({ address: contractAddress(i) })
  );
  const tokens = Array.from({ length: 3 }, (_, i) => contractAddress(100 + i));
  const last = contractAddress(39);
  const deps = fakeAllowancesDeps({
    world: {
      // The only live allowance sits on the LAST registry entry. Entry-major iteration would
      // spend the whole budget on the first entries and never reach it.
      allowances: [{ token: contractAddress(100), spender: last, amount: 7n, symbol: "XTAR" }],
    },
    registryEntries: entries,
    knownTokens: tokens,
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  expect(result.allowances.some((a) => a.spender === last)).toBe(true);
});

test("discoverAllowances › a scan that stopped on its time budget reads as a sentence, with the raw detail in parentheses", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [],
      events: { "996001-1000000": { error: "time budget" } },
    },
  });

  const result = await discoverAllowances(OWNER, "testnet", deps);

  const warning = result.warnings.find((w) => w.code === "allowances_source_failed");
  expect(warning).toBeDefined();
  // The detail is a diagnostic string, not a clause: interpolating it mid-sentence produced
  // "The approval event scan time budget, so ...".
  expect(warning!.message).toBe(
    "The approval event scan did not finish (time budget), so this list may be incomplete."
  );
});

test("the registry probe takes one entry per code, so pools listed by address do not crowd out other protocols", () => {
  const mainnet = entriesForNetwork("mainnet");
  const probed = onePerCode(mainnet);
  const spenders = mainnet.filter((e) => e.kind !== "executable-owner");
  const hashes = spenders.flatMap((e) => (e.wasmHash ? [e.wasmHash] : []));
  expect(probed.filter((e) => e.wasmHash !== null).length).toBe(new Set(hashes).size);
  expect(probed.length).toBeLessThan(mainnet.length);
  for (const protocol of ["blend", "aquarius", "soroswap", "phoenix", "xbull"]) {
    expect(probed.some((e) => e.protocol === protocol)).toBe(true);
  }
});

test("an executable owner is never probed as a spender: it only names other contracts' code", () => {
  const owner = registryEntry({
    protocol: "aquarius",
    kind: "executable-owner",
    address: OTHER_SPENDER,
    wasmHash: "c".repeat(64),
  });
  expect(onePerCode([registryEntry(), owner])).toEqual([registryEntry()]);
});

const STRANGER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const NOT_FOUND = { status: 404, body: {} };

test("discoverAllowances › an approve nested in an operation StellarIndex lists is found, confirmed on the ledger, and carries its expiration", async () => {
  const deps = fakeAllowancesDeps({
    world: { allowances: [{ token: TOKEN, spender: SPENDER, amount: 7n }] },
    indexer: (path) =>
      path === `/accounts/${OWNER}/operations`
        ? {
            status: 200,
            body: indexerOperationsBody(
              [
                {
                  ...indexerInvocation(OTHER_SPENDER, "deposit", [OWNER]),
                  authorizations: [
                    indexerInvocation(
                      OTHER_SPENDER,
                      "deposit",
                      [OWNER],
                      [
                        indexerInvocation(TOKEN, "approve", [OWNER, SPENDER, "7", "1200000"]),
                        indexerInvocation(OTHER_TOKEN, "approve", [STRANGER, SPENDER, "1", "5"]),
                        indexerInvocation(OTHER_TOKEN, "transfer", [OWNER, SPENDER, "1"]),
                      ]
                    ),
                  ],
                },
              ],
              null
            ),
          }
        : NOT_FOUND,
  });
  const result = await discoverAllowances(OWNER, "testnet", deps);
  expect(result.allowances).toHaveLength(1);
  expect(result.allowances[0]).toMatchObject({
    token: TOKEN,
    spender: SPENDER,
    amount: "7",
    expirationLedger: 1_200_000,
    sources: ["indexer"],
  });
  expect(result.coverage).toContainEqual({ source: "indexer", status: "ok" });
  expect(deps.indexerCalls[0]?.authorization).toBe("Bearer sip_test");
  expect(deps.indexerCalls[0]?.query.get("limit")).toBe("200");
});

test("discoverAllowances › a StellarIndex client without a key sends no authorization header", async () => {
  const deps = fakeAllowancesDeps({
    world: { allowances: [] },
    indexer: () => ({ status: 200, body: indexerOperationsBody([], null) }),
    indexerApiKey: null,
  });
  await discoverAllowances(OWNER, "testnet", deps);
  expect(deps.indexerCalls.length).toBeGreaterThan(0);
  expect(deps.indexerCalls.every((c) => c.authorization === null)).toBe(true);
});

test("discoverAllowances › an approve row in a token's transfer feed is a candidate with its live_until_ledger", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [
        { token: TOKEN, spender: SPENDER, amount: 3n },
        { token: TOKEN, spender: OTHER_SPENDER, amount: 0n },
      ],
    },
    indexerTransferTokens: [TOKEN],
    indexer: (path, query) => {
      if (path === `/accounts/${OWNER}/operations`) {
        return { status: 200, body: indexerOperationsBody([], null) };
      }
      if (path === `/contracts/${TOKEN}/transfers` && query.get("from") === OWNER) {
        return {
          status: 200,
          body: {
            data: {
              transfers: [
                { event_kind: "approve", from: OWNER, to: SPENDER, live_until_ledger: 1_300_000 },
                { event_kind: "approve", from: OWNER, to: SPENDER, live_until_ledger: 1_000 },
                { event_kind: "approve", from: OWNER, to: OTHER_SPENDER, live_until_ledger: 9 },
                { event_kind: "transfer", from: OWNER, to: OTHER_SPENDER, amount: "1" },
              ],
            },
          },
        };
      }
      return NOT_FOUND;
    },
  });
  const result = await discoverAllowances(OWNER, "testnet", deps);
  expect(result.allowances.map((a) => [a.spender, a.expirationLedger, a.sources])).toEqual([
    [SPENDER, 1_300_000, ["indexer"]],
  ]);
});

test("discoverAllowances › when StellarIndex answers, only its pairs are read: no event scan and no registry sweep", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [
        { token: TOKEN, spender: SPENDER, amount: 5n },
        { token: OTHER_TOKEN, spender: OTHER_SPENDER, amount: 9n },
      ],
      events: {
        "996001-1000000": [
          {
            token: OTHER_TOKEN,
            spender: OTHER_SPENDER,
            ledger: 999_000,
            amount: 9n,
            expirationLedger: 1_100_000,
          },
        ],
      },
    },
    registryEntries: [registryEntry({ address: OTHER_SPENDER })],
    knownTokens: [OTHER_TOKEN],
    indexer: () => ({
      status: 200,
      body: indexerOperationsBody(
        [indexerInvocation(TOKEN, "approve", [OWNER, SPENDER, "5", "1100000"])],
        null
      ),
    }),
  });
  let simulations = 0;
  const simulate = deps.rpc.simulateTransaction.bind(deps.rpc);
  deps.rpc.simulateTransaction = (tx) => {
    simulations++;
    return simulate(tx);
  };
  const result = await discoverAllowances(OWNER, "testnet", deps);
  expect(result.allowances.map((a) => [a.token, a.spender, a.sources])).toEqual([
    [TOKEN, SPENDER, ["indexer"]],
  ]);
  expect(deps.rpc.eventRequests).toEqual([]);
  expect(simulations).toBe(3);
  expect(result.eventsScanned).toBeNull();
  expect(result.coverage).toEqual([
    { source: "indexer", status: "ok" },
    { source: "events", status: "skipped", detail: "StellarIndex answered" },
    { source: "registry", status: "skipped", detail: "StellarIndex answered" },
  ]);
  expect(result.warnings).toEqual([]);
});

test("discoverAllowances › a pair whose newest approve expired before the current ledger is not read", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      latestLedger: 1_000_000,
      allowances: [
        { token: TOKEN, spender: SPENDER, amount: 5n },
        { token: OTHER_TOKEN, spender: SPENDER, amount: 7n },
      ],
    },
    indexer: () => ({
      status: 200,
      body: indexerOperationsBody(
        [
          indexerInvocation(TOKEN, "approve", [OWNER, SPENDER, "5", "999999"]),
          indexerInvocation(OTHER_TOKEN, "approve", [OWNER, SPENDER, "7", "1000000"]),
          indexerInvocation(OTHER_TOKEN, "approve", [OWNER, SPENDER, "7", "10"]),
        ],
        null
      ),
    }),
  });
  const result = await discoverAllowances(OWNER, "testnet", deps);
  // TOKEN still holds 5 on the ledger stub, so it would be listed had it been read.
  expect(result.allowances.map((a) => [a.token, a.expirationLedger])).toEqual([
    [OTHER_TOKEN, 1_000_000],
  ]);
});

test("discoverAllowances › without a history start or a ledger cursor, operations are paged one after another up to the page budget", async () => {
  let page = 0;
  const deps = fakeAllowancesDeps({
    world: { allowances: [] },
    indexer: (path) =>
      path === `/accounts/${OWNER}`
        ? NOT_FOUND
        : { status: 200, body: indexerOperationsBody([], `c${page++}`) },
  });
  const result = await discoverAllowances(OWNER, "testnet", deps);
  const pages = deps.indexerCalls.filter((c) => c.path.endsWith("/operations"));
  expect(pages).toHaveLength(INDEXER_MAX_PAGES);
  expect(pages[1]?.query.get("cursor")).toBe("c0");
  expect(result.coverage).toContainEqual({
    source: "indexer",
    status: "ok",
    detail: `${INDEXER_MAX_PAGES} operation pages read; older ones were not`,
  });
  expect(result.warnings.map((w) => w.code)).toEqual(["allowances_scan_incomplete"]);
});

const HISTORY_START = 1_000;
const HISTORY_FIRST_CURSOR = "1990.4.0";

/** An account created at ledger 1,000 whose first page ends at ledger 1,990; `window` answers every
 *  later cursor, keyed by the ledger it names. */
function windowedIndexer(
  window: (cursorLedger: number, cursor: string) => FakeIndexerAnswer
): (path: string, query: URLSearchParams) => FakeIndexerAnswer {
  return (path, query) => {
    if (path === `/accounts/${OWNER}`)
      return { status: 200, body: { data: { seq_num: String(BigInt(HISTORY_START) << 32n) } } };
    if (path !== `/accounts/${OWNER}/operations`) return NOT_FOUND;
    const cursor = query.get("cursor");
    if (cursor === null)
      return {
        status: 200,
        body: operationsAt(
          [[1_995, indexerInvocation(TOKEN, "approve", [OWNER, SPENDER, "5", "5000000"])]],
          HISTORY_FIRST_CURSOR
        ),
      };
    return window(Number(cursor.split(".")[0]), cursor);
  };
}

function operationsAt(
  rows: Array<[number, Record<string, unknown>]>,
  nextCursor: string | null
): unknown {
  return {
    data: {
      account: OWNER,
      operations: rows.map(([ledger, fields]) => ({
        ledger,
        type: "invoke_host_function",
        fields,
      })),
      next_cursor: nextCursor,
    },
  };
}

test("discoverAllowances › past the first page, the rest of the history is read as parallel ledger windows down to the account's start", async () => {
  const deps = fakeAllowancesDeps({
    world: {
      allowances: [
        { token: TOKEN, spender: SPENDER, amount: 5n },
        { token: OTHER_TOKEN, spender: OTHER_SPENDER, amount: 9n },
      ],
    },
    indexer: windowedIndexer((ledger, cursor) => {
      if (cursor === `${HISTORY_START}.0.0`) return { status: 200, body: operationsAt([], null) };
      if (cursor === HISTORY_FIRST_CURSOR)
        return { status: 200, body: operationsAt([[1_990, {}]], null) };
      const top = ledger - 1;
      const rows: Array<[number, Record<string, unknown>]> = [[top, {}]];
      if (top < 1_150)
        rows.push([
          HISTORY_START,
          indexerInvocation(OTHER_TOKEN, "approve", [OWNER, OTHER_SPENDER, "9", "5000000"]),
        ]);
      return { status: 200, body: operationsAt(rows, null) };
    }),
  });
  const result = await discoverAllowances(OWNER, "testnet", deps);
  expect(result.allowances.map((a) => [a.token, a.spender])).toEqual(
    [
      [TOKEN, SPENDER],
      [OTHER_TOKEN, OTHER_SPENDER],
    ].sort((a, b) => a[0]!.localeCompare(b[0]!) || a[1]!.localeCompare(b[1]!))
  );
  expect(result.coverage).toContainEqual({ source: "indexer", status: "ok" });
  const cursors = deps.indexerCalls
    .filter((c) => c.path.endsWith("/operations"))
    .map((c) => c.query.get("cursor"));
  expect(cursors).toHaveLength(1 + INDEXER_WINDOWS + 1);
  expect(cursors).toContain(HISTORY_FIRST_CURSOR);
  expect(cursors).toContain(`${HISTORY_START}.0.0`);
});

test("discoverAllowances › a window stops once its rows reach the next window's ledgers", async () => {
  const deps = fakeAllowancesDeps({
    world: { allowances: [] },
    indexer: windowedIndexer((ledger, cursor) =>
      cursor === `${HISTORY_START}.0.0`
        ? { status: 200, body: operationsAt([], null) }
        : { status: 200, body: operationsAt([[ledger - 200, {}]], `${ledger - 200}.1.0`) }
    ),
  });
  const result = await discoverAllowances(OWNER, "testnet", deps);
  expect(deps.indexerCalls.filter((c) => c.path.endsWith("/operations"))).toHaveLength(
    1 + INDEXER_WINDOWS + 1
  );
  expect(result.coverage).toContainEqual({ source: "indexer", status: "ok" });
});

test("discoverAllowances › a history window whose cursor is not honored is a gap, never trusted", async () => {
  const deps = fakeAllowancesDeps({
    world: { allowances: [{ token: TOKEN, spender: SPENDER, amount: 5n }] },
    indexer: windowedIndexer((ledger, cursor) =>
      cursor === HISTORY_FIRST_CURSOR || cursor === `${HISTORY_START}.0.0`
        ? { status: 200, body: operationsAt([], null) }
        : { status: 200, body: operationsAt([[ledger + 500, {}]], null) }
    ),
  });
  const result = await discoverAllowances(OWNER, "testnet", deps);
  expect(result.coverage.find((c) => c.source === "indexer")?.detail).toBe(
    `${INDEXER_WINDOWS - 1} of ${INDEXER_WINDOWS} history windows failed: the operations cursor was not honored`
  );
  expect(result.warnings.map((w) => w.code)).toEqual(["allowances_scan_incomplete"]);
});

test("discoverAllowances › a window that needs more than its page budget, and history before the account's start, are both reported", async () => {
  const deps = fakeAllowancesDeps({
    world: { allowances: [] },
    indexer: windowedIndexer((ledger, cursor) => {
      if (cursor === `${HISTORY_START}.0.0`)
        return { status: 200, body: operationsAt([[HISTORY_START - 1, {}]], null) };
      if (cursor === HISTORY_FIRST_CURSOR || cursor === "1900.1.0")
        return { status: 200, body: operationsAt([[1_900, {}]], "1900.1.0") };
      return { status: 200, body: operationsAt([], null) };
    }),
  });
  const result = await discoverAllowances(OWNER, "testnet", deps);
  expect(result.coverage.find((c) => c.source === "indexer")?.detail).toBe(
    `1 of ${INDEXER_WINDOWS} history windows were not read to the end; ` +
      `operations before ledger ${HISTORY_START} were not read`
  );
});

test("discoverAllowances › a StellarIndex failure falls back to the event scan and registry sweep, with the same result as without it", async () => {
  for (const reply of [{ throws: "socket hang up" }, { status: 503, body: {} }]) {
    const withIt = fakeAllowancesDeps({
      world: { allowances: [{ token: TOKEN, spender: SPENDER, amount: 1n }] },
      registryEntries: [registryEntry()],
      knownTokens: [TOKEN],
      indexer: () => reply,
    });
    const without = fakeAllowancesDeps({
      world: { allowances: [{ token: TOKEN, spender: SPENDER, amount: 1n }] },
      registryEntries: [registryEntry()],
      knownTokens: [TOKEN],
    });
    const a = await discoverAllowances(OWNER, "testnet", withIt);
    const b = await discoverAllowances(OWNER, "testnet", without);
    expect(a.allowances).toEqual(b.allowances);
    expect(a.warnings).toEqual(b.warnings);
    expect(a.coverage.find((c) => c.source === "indexer")?.status).toBe("failed");
    expect(b.coverage.find((c) => c.source === "indexer")?.status).toBe("skipped");
  }
});

test("discoverAllowances › more StellarIndex pairs than one request reads are capped with a warning", async () => {
  const flood = Array.from({ length: MAX_CANDIDATES + 5 }, (_, i) =>
    indexerInvocation(contractAddress(100 + i), "approve", [OWNER, SPENDER, "1", "2000000"])
  );
  const deps = fakeAllowancesDeps({
    world: { allowances: [] },
    indexer: () => ({ status: 200, body: indexerOperationsBody(flood, null) }),
  });
  const result = await discoverAllowances(OWNER, "testnet", deps);
  expect(result.warnings.map((w) => w.code)).toEqual(["allowances_capped"]);
});

test("defaultAllowancesDeps › StellarIndex only with a key, never when turned off, and the transfer feed off", () => {
  const saved = process.env.STELLARINDEX_API_KEY;
  try {
    delete process.env.STELLARINDEX_API_KEY;
    expect(defaultAllowancesDeps("mainnet").indexer).toBeNull();
    process.env.STELLARINDEX_API_KEY = "sip_abc";
    expect(defaultAllowancesDeps("mainnet").indexer?.baseUrl).toBe(
      "https://api.stellarindex.io/v1"
    );
    expect(defaultAllowancesDeps("mainnet", { useIndexer: false }).indexer).toBeNull();
    expect(defaultAllowancesDeps("mainnet").indexerTransferTokens).toEqual([]);
    expect(defaultAllowancesDeps("testnet").indexerTransferTokens).toEqual([]);
  } finally {
    if (saved === undefined) delete process.env.STELLARINDEX_API_KEY;
    else process.env.STELLARINDEX_API_KEY = saved;
  }
});
