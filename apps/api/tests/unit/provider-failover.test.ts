import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Logger } from "@nestjs/common";
import { Address, Keypair } from "@stellar/stellar-sdk";
import {
  HORIZON_CATCH_UP_MS,
  HORIZON_CATCH_UP_RETRY_MS,
  MAX_PROVIDER_GAP_LEDGERS,
} from "@/config/constants";
import { inRequestContext } from "../support/request-context";
import { unhandledDuring } from "../support/unhandled-rejections";
import {
  HORIZON_FALLBACKS,
  PATH_ROUTING_API_HEADERS,
  PATH_ROUTING_API_URLS,
} from "@/config/networks";
import { assessIssuance, IssuerReadError } from "@/lib/close-api/issuance-preflight";
import * as resolveModule from "@/lib/defi-positions/resolve-defi-positions";
import type { ResolveDefiPositionsDeps } from "@/lib/defi-positions/resolve-defi-positions";
import {
  readAccountStateFrom,
  readNativeBalance,
  readTrustlinesOnly,
  type AccountReadOptions,
} from "@/lib/stellar/account-state";
import type { HorizonDeps } from "@/lib/stellar/horizon-http";
import { fetchConversionPath } from "@/lib/stellar/path-finding";
import {
  horizonFallbacksFor,
  isRetryableProviderFailure,
  pinHorizonSource,
  pinnedHorizonSource,
  providerFailoverCount,
  resetProviderFailoverCount,
  withHorizonFailover,
} from "@/lib/stellar/provider-failover";
import { noteTransactionLedger, resetRpcProviders } from "@/lib/stellar/rpc";
import { TruncatedCollectionError } from "@/lib/stellar/horizon-http";
import { readSponsoredOwners } from "@/lib/stellar/sponsorship";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import {
  AccountNotFoundError,
  AccountStateChangedError,
  UnusableProviderResponseError,
} from "@/lib/utils/errors";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { fakeSorobanDeps, OFFLINE_SOROBAN_TOKENS } from "./fixtures/fake-soroban-tokens";
import { after, fakeClock, fakeProviders, hang, type FakeAnswer } from "./fixtures/fake-providers";
import { virtualTime } from "./fixtures/virtual-time";

const ADDRESS = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const NO_DEFI: ResolveDefiPositionsDeps = {
  octopos: { baseUrl: "" },
  directRead: { registryEntries: [] },
};
const REFERENCE = 110;

function accountBody(over: Record<string, unknown> = {}) {
  return {
    sequence: "42",
    subentry_count: 0,
    thresholds: { low_threshold: 0, med_threshold: 1, high_threshold: 1 },
    signers: [{ key: ADDRESS, weight: 1, type: "ed25519_public_key" }],
    balances: [{ asset_type: "native", balance: "100.0000000" }],
    data: {},
    flags: { auth_immutable: false },
    num_sponsoring: 0,
    ...over,
  };
}

const EMPTY_PAGE = { _embedded: { records: [] } };

/** A conforming provider at `ledger`. */
function healthy(ledger: number, over: Record<string, unknown> = {}) {
  return (path: string): FakeAnswer => {
    if (/\/offers|\/claimable_balances|^\/accounts\?/.test(path))
      return { body: EMPTY_PAGE, ledger };
    return { body: accountBody(over), ledger };
  };
}

const down = (): FakeAnswer => ({ status: 500 });

function chain(fetch: typeof globalThis.fetch, ...hosts: string[]): HorizonDeps[] {
  return hosts.map((host) => ({
    baseUrl: `https://${host}`,
    fetch,
    client: { policy: { maxRetries: 0 }, random: () => 0 },
  }));
}

function read(deps: HorizonDeps[], over: AccountReadOptions = {}) {
  return readAccountStateFrom(ADDRESS, "testnet", deps[0]!, NO_DEFI, {
    ...OFFLINE_SOROBAN_TOKENS,
    fallbacks: deps.slice(1),
    referenceLedger: async () => REFERENCE,
    ledgerCloseTime: async () => 1_700_000_000,
    ...over,
  });
}

const realFetch = globalThis.fetch;
const realPrimary = PATH_ROUTING_API_URLS.testnet;
const realFallbacks = HORIZON_FALLBACKS.testnet;
const realHeaders = PATH_ROUTING_API_HEADERS.testnet;

beforeEach(() => resetProviderFailoverCount());
afterEach(() => {
  globalThis.fetch = realFetch;
  PATH_ROUTING_API_URLS.testnet = realPrimary;
  HORIZON_FALLBACKS.testnet = realFallbacks;
  PATH_ROUTING_API_HEADERS.testnet = realHeaders;
});

test("a snapshot is one provider's: a partial read on A never counts in B's span", async () => {
  const fake = fakeProviders({
    a: (path) => (path.includes("/offers") ? down() : healthy(100)(path)),
    b: healthy(110),
  });
  const state = await read(chain(fake.fetch, "a", "b"));
  expect(state.snapshotLedger).toBe(110);
  expect(fake.callsOn("b").filter((c) => c.path === `/accounts/${ADDRESS}`)).toHaveLength(1);
  expect(providerFailoverCount()).toBe(1);
});

test("every read of the round, sponsorship included, lands on the winning provider", async () => {
  const fake = fakeProviders({
    a: down,
    b: healthy(110, { num_sponsoring: 1 }),
  });
  PATH_ROUTING_API_URLS.testnet = "https://a";
  const [a, b] = chain(fake.fetch, "a", "b");
  const state = await read([a!, { ...b!, headers: { "x-key": "synthetic-b" } }]);
  const onA = fake.callsOn("a");
  expect(onA).toHaveLength(1);
  expect(onA[0]!.path).toBe(`/accounts/${ADDRESS}`);
  const onB = fake.callsOn("b").map((c) => c.path);
  for (const list of ["/accounts", "/offers", "/claimable_balances"]) {
    expect(onB.some((p) => p.startsWith(`${list}?sponsor=${ADDRESS}`))).toBe(true);
  }
  expect(state.sponsorshipEnumerationIncomplete).toBe(true);
});

test("a later read of the same request stays on the provider of the snapshot", async () => {
  const fake = fakeProviders({ a: down, b: healthy(110) });
  PATH_ROUTING_API_URLS.testnet = "https://a";
  const saved = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    await inRequestContext(async () => {
      await read(chain(fake.fetch, "a", "b"));
      await readSponsoredOwners(ADDRESS, [{ kind: "account", owner: ADDRESS }], "testnet");
    });
  } finally {
    globalThis.fetch = saved;
  }
  expect(fake.callsOn("a")).toHaveLength(1);
  expect(fake.callsOn("b").some((c) => c.path.startsWith(`/accounts?sponsor=${ADDRESS}`))).toBe(
    true
  );
});

test("a primary answering without subentry_count fails over to a conforming provider", async () => {
  const fake = fakeProviders({
    a: healthy(110, { subentry_count: undefined }),
    b: healthy(110),
  });
  const state = await read(chain(fake.fetch, "a", "b"));
  expect(state.numSubEntries).toBe(0);
  expect(fake.callsOn("b").length).toBeGreaterThan(0);
});

test("a primary answering without flags fails over to a conforming provider", async () => {
  const fake = fakeProviders({ a: healthy(110, { flags: undefined }), b: healthy(110) });
  const state = await read(chain(fake.fetch, "a", "b"));
  expect(state.authImmutable).toBe(false);
  expect(fake.callsOn("b").length).toBeGreaterThan(0);
});

test("a lagging provider is an outage on the next one's behalf, not a change", async () => {
  const fake = fakeProviders({ a: healthy(100), b: healthy(109) });
  const state = await read(chain(fake.fetch, "a", "b"));
  expect(state.snapshotLedger).toBe(109);
});

/** What a round's read of the account ends in, and when, if this process knows that the account's last
 *  transaction is in `sentIn` and the providers stay where they are. */
async function readAfterSending(sentIn: number, first: number, second: number) {
  const clock = virtualTime();
  try {
    noteTransactionLedger("testnet", ADDRESS, sentIn);
    const fake = fakeProviders({ a: healthy(first), b: healthy(second) });
    const ends: unknown = await read(chain(fake.fetch, "a", "b")).catch((e: unknown) => e);
    return { ends, took: clock.elapsed() };
  } finally {
    clock.restore();
    resetRpcProviders();
  }
}

test.each([
  { first: REFERENCE - 1, sentIn: REFERENCE },
  { first: REFERENCE - 2, sentIn: REFERENCE },
  { first: REFERENCE - 10, sentIn: REFERENCE - 8 },
])(
  "a provider that stays at $first, before the last transaction in $sentIn, is left for the next one",
  async ({ first, sentIn }) => {
    const { ends } = await readAfterSending(sentIn, first, REFERENCE);
    expect(ends).toMatchObject({ snapshotLedger: REFERENCE });
  }
);

test("the wait for that transaction is one for the whole list, and the last provider has the client ask again", async () => {
  const { ends, took } = await readAfterSending(REFERENCE, REFERENCE - 1, REFERENCE - 1);
  expect(ends).toBeInstanceOf(AccountStateChangedError);
  expect(took).toBeLessThan(HORIZON_CATCH_UP_MS + HORIZON_CATCH_UP_RETRY_MS);
});

test("lag at the tolerance passes and one ledger past it does not", async () => {
  const atTolerance = fakeProviders({ a: healthy(REFERENCE - 2), b: down });
  expect((await read(chain(atTolerance.fetch, "a", "b"))).snapshotLedger).toBe(REFERENCE - 2);
  const past = fakeProviders({ a: healthy(REFERENCE - 3), b: healthy(REFERENCE) });
  expect((await read(chain(past.fetch, "a", "b"))).snapshotLedger).toBe(REFERENCE);
});

test("a round that builds leaves a provider far ahead of the RPC for the next one, and an analysis does not", async () => {
  const most = REFERENCE + MAX_PROVIDER_GAP_LEDGERS;
  const listsAt =
    (ledger: number) =>
    (path: string): FakeAnswer =>
      healthy(path.includes("/offers") ? ledger : REFERENCE)(path);
  for (const [first, buildsNothing, used] of [
    [healthy(most), false, most],
    [healthy(most + 1), false, REFERENCE],
    [listsAt(most + 1), false, REFERENCE],
    [healthy(most + 1), true, most + 1],
  ] as const) {
    const fake = fakeProviders({ a: first, b: healthy(REFERENCE) });
    const state = await read(chain(fake.fetch, "a", "b"), { buildsNothing });
    expect(state.snapshotLedger).toBe(used);
    expect(fake.callsOn("b").length > 0).toBe(used === REFERENCE);
  }
});

test("lag across every provider is unavailable, never state_changed", async () => {
  const fake = fakeProviders({ a: healthy(100), b: healthy(101) });
  const failure = await read(chain(fake.fetch, "a", "b")).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(UpstreamError);
  expect(failure).toMatchObject({ kind: "unavailable" });
});

test("a lagging provider whose reads also span ledgers is judged on lag first", async () => {
  const spanning = (path: string): FakeAnswer => {
    const ledger = path.includes("/offers") ? REFERENCE : 100;
    return healthy(ledger)(path);
  };
  const fake = fakeProviders({ a: spanning, b: spanning });
  const failure = await read(chain(fake.fetch, "a", "b")).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(UpstreamError);
  expect(failure).not.toBeInstanceOf(AccountStateChangedError);
  for (const host of ["a", "b"]) {
    const bodies = fake.callsOn(host).filter((c) => c.path === `/accounts/${ADDRESS}`);
    expect(bodies).toHaveLength(2);
  }
});

test("a provider that kept up while the RPC was slow to name its ledger is not taken for a late one", async () => {
  let ledger = 110;
  const fake = fakeProviders({ a: (path) => healthy(ledger)(path), b: down });
  const state = await read(chain(fake.fetch, "a", "b"), {
    referenceLedger: async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return (ledger = 115);
    },
  });
  expect(state.snapshotLedger).toBe(115);
  expect(providerFailoverCount()).toBe(0);
});

test("a second read is held to the network's ledger as the first one is", async () => {
  let bodies = 0;
  const fake = fakeProviders({
    a: (path) => {
      if (path === `/accounts/${ADDRESS}`) bodies++;
      if (bodies > 1) return healthy(100)(path);
      return healthy(path.includes("/offers") ? 113 : 110)(path);
    },
    b: healthy(109),
  });
  expect((await read(chain(fake.fetch, "a", "b"))).snapshotLedger).toBe(109);
  expect(bodies).toBe(2);
});

test("a snapshot response with no Latest-Ledger is unavailable, when failover is configured", async () => {
  const headerless = (path: string): FakeAnswer => ({ ...healthy(110)(path), ledger: null });
  const fake = fakeProviders({ a: headerless, b: healthy(110) });
  const state = await read(chain(fake.fetch, "a", "b"));
  expect(state.snapshotLedger).toBe(110);
});

test("a header missing from one collection counts as much as one missing from all", async () => {
  const fake = fakeProviders({
    a: (path) => (path.includes("/offers") ? { body: EMPTY_PAGE } : healthy(110)(path)),
    b: healthy(110),
  });
  await read(chain(fake.fetch, "a", "b"));
  expect(fake.callsOn("b").length).toBeGreaterThan(0);
});

test("a sponsor's lists without Latest-Ledger are neither a lag verdict nor a failover", async () => {
  const sponsoredBalance = {
    id: "00".repeat(36),
    asset: "native",
    amount: "1.0000000",
    sponsor: ADDRESS,
    last_modified_time: "2026-01-01T00:00:00Z",
    claimants: [{ destination: ISSUER, predicate: { unconditional: true } }],
  };
  const sponsoring = healthy(110, { num_sponsoring: 1 });
  const fake = fakeProviders({
    a: (path) =>
      path.startsWith("/claimable_balances?sponsor=")
        ? { body: { _embedded: { records: [sponsoredBalance] } }, ledger: null }
        : path.includes("?sponsor=")
          ? { body: EMPTY_PAGE, ledger: null }
          : sponsoring(path),
    b: healthy(110),
  });
  const state = await read(chain(fake.fetch, "a", "b"));
  expect(fake.callsOn("b")).toHaveLength(0);
  expect(providerFailoverCount()).toBe(0);
  expect(state.snapshotLedger).toBe(110);
  expect(state.sponsorshipEnumerationIncomplete).toBe(false);
  expect(state.sponsoredEntries).toHaveLength(1);
});

test("a round stops at a sponsor's lists from before the account, which an analysis shows", async () => {
  const sponsoredBalance = (id: string): Record<string, unknown> => ({
    id: id.repeat(36),
    sponsor: ADDRESS,
    claimants: [{ destination: ISSUER, predicate: { unconditional: true } }],
  });
  const sponsoring = healthy(110, { num_sponsoring: 1 });
  const fake = fakeProviders({
    a: (path) =>
      path.startsWith("/claimable_balances?sponsor=")
        ? {
            body: { _embedded: { records: [sponsoredBalance("aa"), sponsoredBalance("bb")] } },
            ledger: 109,
          }
        : sponsoring(path),
  });
  await expect(read(chain(fake.fetch, "a"))).rejects.toBeInstanceOf(AccountStateChangedError);
  const shown = await read(chain(fake.fetch, "a"), { buildsNothing: true });
  expect(shown.sponsoredEntries).toHaveLength(2);
  expect(shown.sponsorshipEnumerationIncomplete).toBe(false);
});

test("a sponsor's list that fails once is asked again of the snapshot's provider, which another one follows", async () => {
  const clock = virtualTime();
  const warned = spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  try {
    let failures = 0;
    const sponsoring = healthy(110, { num_sponsoring: 2 });
    const owner = { ...accountBody({ num_sponsoring: 0 }), account_id: ISSUER, sponsor: ADDRESS };
    const fake = fakeProviders({
      a: (path) => {
        if (!path.startsWith("/accounts?sponsor=")) return sponsoring(path);
        failures += 1;
        return failures === 1 ? down() : { body: { _embedded: { records: [owner] } }, ledger: 110 };
      },
      b: healthy(110),
    });
    const [a, b] = ["a", "b"].map((host) => ({ baseUrl: `https://${host}`, fetch: fake.fetch }));
    const state = await read([a!, b!]);
    expect(state.sponsorshipEnumerationIncomplete).toBe(false);
    expect(state.sponsoredEntries).toEqual([{ kind: "account", owner: ISSUER }]);
    expect(fake.callsOn("b")).toHaveLength(0);
  } finally {
    warned.mockRestore();
    clock.restore();
  }
});

test("a state change seen by a fresh provider is terminal: the next one is never asked", async () => {
  const moving = (path: string): FakeAnswer => {
    const ledger = path.includes("/offers") ? 120 : 110;
    return healthy(ledger)(path);
  };
  const fake = fakeProviders({ a: moving, b: healthy(120) });
  const failure = await read(chain(fake.fetch, "a", "b")).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(AccountStateChangedError);
  expect(fake.callsOn("b")).toHaveLength(0);
});

test("a primary's 404 is the answer and the next provider is never asked", async () => {
  const fake = fakeProviders({ a: () => ({ status: 404 }), b: healthy(110) });
  await expect(read(chain(fake.fetch, "a", "b"))).rejects.toBeInstanceOf(AccountNotFoundError);
  const deps = chain(fake.fetch, "a", "b");
  await expect(
    readNativeBalance(ADDRESS, "testnet", deps[0]!, deps.slice(1))
  ).rejects.toBeInstanceOf(AccountNotFoundError);
  expect(await readTrustlinesOnly(ADDRESS, "testnet", deps[0]!, deps.slice(1))).toBeNull();
  expect(fake.callsOn("b")).toHaveLength(0);
});

test("the fallbacks are every provider after the first, in order, with their own headers", () => {
  PATH_ROUTING_API_URLS.testnet = "https://a";
  HORIZON_FALLBACKS.testnet = [
    { url: "https://b", headers: { "x-other": "synthetic-b" } },
    { url: "https://c", headers: {} },
  ];
  expect(horizonFallbacksFor("testnet")).toEqual([
    { baseUrl: "https://b", network: "testnet", headers: { "x-other": "synthetic-b" } },
    { baseUrl: "https://c", network: "testnet", headers: {} },
  ]);
  HORIZON_FALLBACKS.testnet = [];
  expect(horizonFallbacksFor("testnet")).toEqual([]);
});

test("a lone provider's 404 is the answer", async () => {
  const fake = fakeProviders({ a: () => ({ status: 404 }) });
  const [lone] = chain(fake.fetch, "a");
  expect(await readTrustlinesOnly(ADDRESS, "testnet", lone, [])).toBeNull();
});

test("the last provider keeps its own retries", async () => {
  let answered = 0;
  const fake = fakeProviders({
    a: down,
    b: () => (++answered === 1 ? down() : { body: accountBody() }),
  });
  const a = chain(fake.fetch, "a")[0]!;
  const b: HorizonDeps = {
    baseUrl: "https://b",
    fetch: fake.fetch,
    client: { policy: { maxRetries: 1 }, random: () => 0, sleep: async () => undefined },
  };
  const result = await readNativeBalance(ADDRESS, "testnet", a, [b]);
  expect(result.nativeBalanceLumens).toBe("100.0000000");
  expect(answered).toBe(2);
});

test("a failover is a counter and a structured line naming hostnames, nothing more", async () => {
  const warn = spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  try {
    const fake = fakeProviders({
      a: () => ({ status: 429 }),
      b: healthy(110, { flags: undefined }),
      c: healthy(110),
    });
    const deps = ["a.test/synthetic-key", "b.test/synthetic-key", "c.test"].map((base) => ({
      baseUrl: `https://${base}`,
      fetch: (async (input: string, init: RequestInit) =>
        fake.fetch(
          input.replace(/\.test\/synthetic-key|\.test/, ""),
          init
        )) as typeof globalThis.fetch,
      client: { policy: { maxRetries: 0 } },
    }));
    await read(deps);
    const lines = warn.mock.calls.map((call) => call[0] as { message: string });
    expect(lines.filter((line) => line.message === "provider failover")).toEqual([
      {
        message: "provider failover",
        kind: "horizon",
        network: "testnet",
        from: "a.test",
        to: "b.test",
        reason: "rate_limited",
      },
      {
        message: "provider failover",
        kind: "horizon",
        network: "testnet",
        from: "b.test",
        to: "c.test",
        reason: "unusable_response",
      },
    ] as never);
    expect(providerFailoverCount()).toBe(2);
  } finally {
    warn.mockRestore();
  }
});

test("the snapshot's provider is remembered per network and per request", async () => {
  const source = { baseUrl: "https://b" };
  expect(
    await inRequestContext(async () => {
      pinHorizonSource("testnet", source);
      return [pinnedHorizonSource("testnet"), pinnedHorizonSource("mainnet")];
    })
  ).toEqual([{ ...source, network: "testnet" }, undefined]);
  expect(pinnedHorizonSource("testnet")).toBeUndefined();
});

test("a fallback's 404 is unavailable, never account-not-found", async () => {
  const fake = fakeProviders({ a: down, b: () => ({ status: 404 }) });
  const deps = chain(fake.fetch, "a", "b");
  for (const attempt of [
    read(deps),
    readNativeBalance(ADDRESS, "testnet", deps[0]!, deps.slice(1)),
    readTrustlinesOnly(ADDRESS, "testnet", deps[0]!, deps.slice(1)),
  ]) {
    const failure = await attempt.catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(UpstreamError);
    expect(failure).toMatchObject({ kind: "unavailable" });
  }
});

test("every provider failing is the typed unavailable, whatever each one's fault was", async () => {
  const fake = fakeProviders({
    a: () => ({ status: 429 }),
    b: healthy(110, { flags: undefined }),
  });
  const failure = await read(chain(fake.fetch, "a", "b")).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(UpstreamError);
  expect(failure).toMatchObject({ kind: "unavailable" });
});

test("a lone provider behaves as it always did: no reference, and its faults come back as they are", async () => {
  let referenced = 0;
  const lone = fakeProviders({ a: healthy(100, { flags: undefined }) });
  const failure = await read(chain(lone.fetch, "a"), {
    referenceLedger: async () => {
      referenced++;
      return 500;
    },
  }).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(UnusableProviderResponseError);
  expect(referenced).toBe(0);
});

test("a lagging lone provider still ends in the existing state_changed", async () => {
  const moving = (path: string): FakeAnswer => {
    const ledger = path.includes("/offers") ? 104 : 100;
    return healthy(ledger)(path);
  };
  const fake = fakeProviders({ a: moving });
  await expect(read(chain(fake.fetch, "a"))).rejects.toBeInstanceOf(AccountStateChangedError);
  expect(providerFailoverCount()).toBe(0);
});

test("with nothing to build, every read that needs only the address is asked before the account body is answered", async () => {
  const token = Address.contract(Buffer.alloc(32, 1)).toString();
  const tokens = fakeSorobanDeps({ world: { tokens: [] }, listCandidates: [token] });
  const pending = new Set([
    "reference",
    "positions",
    "close time",
    "offers",
    "claimable balances",
    "token events",
    "token balance",
  ]);
  let nonePending!: () => void;
  const allAsked = new Promise<void>((resolve) => (nonePending = resolve));
  const asked = <T>(what: string, answer: () => T): T => {
    pending.delete(what);
    if (pending.size === 0) nonePending();
    return answer();
  };
  const { latestLedger } = tokens;
  tokens.latestLedger = () => asked("token events", latestLedger);
  const simulate = tokens.rpc.simulateTransaction;
  tokens.rpc.simulateTransaction = (...args) => asked("token balance", () => simulate(...args));
  const detection = spyOn(resolveModule, "resolveDefiPositions").mockImplementation(async () =>
    asked("positions", () => emptyDefiPositionsResult(ADDRESS))
  );
  const fake = fakeProviders({
    a: async (path) => {
      const page = (): FakeAnswer => healthy(110)(path);
      if (path.includes("/offers")) return asked("offers", page);
      if (path.includes("/claimable_balances")) return asked("claimable balances", page);
      // A read that waited for this answer would keep it from ever coming.
      await allAsked;
      return page();
    },
    b: down,
  });
  try {
    const state = await read(chain(fake.fetch, "a", "b"), {
      sorobanTokensDeps: () => tokens,
      referenceLedger: async () => asked("reference", () => REFERENCE),
      ledgerCloseTime: async () => asked("close time", () => 1),
      buildsNothing: true,
    });
    expect(state.snapshotLedger).toBe(110);
  } finally {
    detection.mockRestore();
  }
});

test("the account body is asked for first, and a round that builds asks for the positions once it is in", async () => {
  let positionsAsked!: () => void;
  const asked = new Promise<void>((resolve) => (positionsAsked = resolve));
  const fake = fakeProviders({
    a: async (path) => {
      // Positions that waited for the account's lists would keep them from ever being answered.
      if (path !== `/accounts/${ADDRESS}`) await asked;
      return healthy(110)(path);
    },
  });
  const state = await read(chain(fake.fetch, "a"), {
    ledgerCloseTime: async () => {
      positionsAsked();
      return 1;
    },
  });
  expect(state.snapshotLedger).toBe(110);
  expect(fake.calls[0]!.path).toBe(`/accounts/${ADDRESS}`);
});

test("a snapshot that moves to the next provider repeats its own reads, and a round that builds its positions too", async () => {
  for (const buildsNothing of [true, false]) {
    const runs = { reference: 0, detection: 0, tokens: 0 };
    const fake = fakeProviders({
      a: (path) => (path.includes("/offers") ? down() : healthy(110)(path)),
      b: healthy(110),
    });
    await read(chain(fake.fetch, "a", "b"), {
      referenceLedger: async () => {
        runs.reference++;
        return REFERENCE;
      },
      ledgerCloseTime: async () => {
        runs.detection++;
        return 1;
      },
      sorobanTokensDeps: () => {
        runs.tokens++;
        return fakeSorobanDeps({ world: { tokens: [] } });
      },
      buildsNothing,
    });
    expect(fake.callsOn("b")).toHaveLength(3);
    expect(runs).toEqual({ reference: 1, detection: buildsNothing ? 1 : 2, tokens: 1 });
  }
});

test("an account that does not exist is that answer, whatever fails beside it", async () => {
  const outage = async (): Promise<never> => {
    throw new UpstreamError("unavailable", "rpc");
  };
  const fake = fakeProviders({
    a: (path) => (path === `/accounts/${ADDRESS}` ? { status: 404 } : down()),
    b: healthy(110),
  });
  const unhandled = await unhandledDuring(async () => {
    for (const buildsNothing of [true, false]) {
      await expect(
        read(chain(fake.fetch, "a", "b"), {
          referenceLedger: outage,
          ledgerCloseTime: outage,
          sorobanTokensDeps: () => {
            throw new Error("no deps today");
          },
          buildsNothing,
        })
      ).rejects.toBeInstanceOf(AccountNotFoundError);
    }
  });
  expect(unhandled).toEqual([]);
  expect(fake.callsOn("b")).toHaveLength(0);
});

test("a reference ledger that cannot be read is the RPC's outage, and Horizon is not blamed", async () => {
  const outage = new UpstreamError("unavailable", "rpc");
  const fake = fakeProviders({ a: healthy(110), b: healthy(110) });
  const failure = await read(chain(fake.fetch, "a", "b"), {
    referenceLedger: async () => {
      throw outage;
    },
  }).catch((e: unknown) => e);
  expect(failure).toBe(outage);
  expect(fake.callsOn("b")).toHaveLength(0);
  expect(providerFailoverCount()).toBe(0);
});

test("a detection failure is the read's failure and restarts nothing", async () => {
  const boom = new UpstreamError("unavailable", "defi");
  for (const buildsNothing of [true, false]) {
    const fake = fakeProviders({ a: healthy(110), b: healthy(110) });
    const failure = await read(chain(fake.fetch, "a", "b"), {
      ledgerCloseTime: async () => {
        throw boom;
      },
      buildsNothing,
    }).catch((e: unknown) => e);
    expect(failure).toBe(boom);
    expect(fake.callsOn("b")).toHaveLength(0);
  }
});

test("a detection rejecting after the read already failed is never an unhandled rejection", async () => {
  const fake = fakeProviders({
    a: (path) => (path.includes("/offers") ? down() : healthy(110)(path)),
    b: down,
  });
  const unhandled = await unhandledDuring(async () => {
    let detectionFailed!: () => void;
    const failedLate = new Promise<void>((resolve) => (detectionFailed = resolve));
    const failure = await read(chain(fake.fetch, "a", "b"), {
      ledgerCloseTime: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        detectionFailed();
        throw new Error("late detection failure");
      },
      buildsNothing: true,
    }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(UpstreamError);
    await failedLate;
  });
  expect(unhandled).toEqual([]);
});

test("each provider gets its own headers and no other's", async () => {
  const fake = fakeProviders({ a: down, b: healthy(110) });
  const [a, b] = chain(fake.fetch, "a", "b");
  await read([
    { ...a!, headers: { "x-key": "synthetic-a" } },
    { ...b!, headers: { "x-other": "synthetic-b" } },
  ]);
  expect(fake.callsOn("a")[0]!.headers["x-key"]).toBe("synthetic-a");
  for (const call of fake.callsOn("b")) {
    expect(call.headers["x-key"]).toBeUndefined();
    expect(call.headers["x-other"]).toBe("synthetic-b");
  }
});

test("the allowlist admits outages and non-conformance and nothing else", () => {
  for (const kind of ["rate_limited", "timeout", "unavailable", "bad_response"] as const) {
    expect(isRetryableProviderFailure(new UpstreamError(kind, "horizon"))).toBe(true);
  }
  expect(isRetryableProviderFailure(new UnusableProviderResponseError(ADDRESS, ["x"]))).toBe(true);
  expect(isRetryableProviderFailure(new AccountStateChangedError("moved"))).toBe(false);
  expect(isRetryableProviderFailure(new TruncatedCollectionError("big"))).toBe(false);
  expect(isRetryableProviderFailure(new AccountNotFoundError(ADDRESS))).toBe(false);
  expect(isRetryableProviderFailure(new Error("anything else"))).toBe(false);
});

test("an unclassified failure is rethrown as is and asks nobody else", async () => {
  const boom = new Error("a bug, not an outage");
  let reads = 0;
  const failure = await withHorizonFailover(
    "testnet",
    { baseUrl: "https://a" },
    [{ baseUrl: "https://b" }],
    async () => {
      reads++;
      throw boom;
    }
  ).catch((e: unknown) => e);
  expect(failure).toBe(boom);
  expect(reads).toBe(1);
});

test("no provider is asked once the request's budget is gone", async () => {
  const controller = new AbortController();
  const deadline = { signal: controller.signal, remainingMs: () => 0 };
  const asked: string[] = [];
  const failure = await withHorizonFailover(
    "testnet",
    { baseUrl: "https://a", deadline },
    [{ baseUrl: "https://b" }],
    async (attempt) => {
      asked.push(attempt.baseUrl);
      controller.abort();
      throw new UpstreamError("timeout", "horizon");
    }
  ).catch((e: unknown) => e);
  expect(asked).toEqual(["https://a"]);
  expect(failure).toMatchObject({ kind: "unavailable" });
});

test("budget: a hung primary gets one attempt, and a third provider answers inside 40 s", async () => {
  const clock = fakeClock(40_000);
  try {
    const fake = fakeProviders({
      a: hang,
      b: hang,
      c: () => after(1_000, { body: accountBody(), ledger: 110 }),
    });
    const deps = ["a", "b", "c"].map((host) => ({
      baseUrl: `https://${host}`,
      fetch: fake.fetch,
      deadline: clock.deadline,
    }));
    const result = await readNativeBalance(ADDRESS, "testnet", deps[0]!, deps.slice(1));
    expect(result.nativeBalanceLumens).toBe("100.0000000");
    expect(fake.callsOn("a")).toHaveLength(1);
    expect(fake.callsOn("b")).toHaveLength(1);
    expect(clock.elapsed()).toBeLessThan(40_000);
  } finally {
    clock.restore();
  }
});

test("budget: a short remainder is split, so the provider after a hung one still gets its share", async () => {
  const clock = fakeClock(12_000);
  try {
    const fake = fakeProviders({
      a: hang,
      b: () => after(5_000, { body: accountBody(), ledger: 110 }),
    });
    const deps = ["a", "b"].map((host) => ({
      baseUrl: `https://${host}`,
      fetch: fake.fetch,
      deadline: clock.deadline,
    }));
    const result = await readNativeBalance(ADDRESS, "testnet", deps[0]!, deps.slice(1));
    expect(result.nativeBalanceLumens).toBe("100.0000000");
    expect(clock.elapsed()).toBe(11_000);
  } finally {
    clock.restore();
  }
});

test("issuance never fails over: a primary outage with no pin refuses, and no fallback is asked", async () => {
  const fake = fakeProviders({ a: down, b: () => ({ body: EMPTY_PAGE }) });
  PATH_ROUTING_API_URLS.testnet = "https://a";
  HORIZON_FALLBACKS.testnet = [{ url: "https://b", headers: {} }];
  globalThis.fetch = fake.fetch;
  await expect(assessIssuance(ADDRESS, "testnet")).rejects.toBeInstanceOf(IssuerReadError);
  expect(fake.callsOn("a")).toHaveLength(2);
  expect(fake.callsOn("b")).toHaveLength(0);
  expect(providerFailoverCount()).toBe(0);
});

test("issuance reads the snapshot's provider, on the issuance read's own policy", async () => {
  const fake = fakeProviders({ a: down, b: () => ({ body: EMPTY_PAGE }) });
  PATH_ROUTING_API_URLS.testnet = "https://a";
  const summary = await inRequestContext(async () => {
    pinHorizonSource("testnet", { baseUrl: "https://b", fetch: fake.fetch });
    return (await Promise.all([assessIssuance(ADDRESS, "testnet")]))[0];
  });
  expect(summary).toBeNull();
  expect(fake.callsOn("b").some((c) => c.path.startsWith("/assets"))).toBe(true);
  expect(fake.callsOn("a").some((c) => c.path.startsWith("/assets"))).toBe(false);
});

test("an outage on the snapshot's provider refuses too, and the primary is not asked", async () => {
  const fake = fakeProviders({ a: () => ({ body: EMPTY_PAGE }), b: down });
  PATH_ROUTING_API_URLS.testnet = "https://a";
  HORIZON_FALLBACKS.testnet = [{ url: "https://c", headers: {} }];
  await inRequestContext(async () => {
    pinHorizonSource("testnet", { baseUrl: "https://b", fetch: fake.fetch });
    await expect(assessIssuance(ADDRESS, "testnet")).rejects.toBeInstanceOf(IssuerReadError);
  });
  expect(fake.callsOn("b")).toHaveLength(2);
  expect(fake.callsOn("a")).toHaveLength(0);
});

test("a full read pins its winner, so the issuance read that follows lands on it", async () => {
  const fake = fakeProviders({
    a: down,
    b: (path) => (path.startsWith("/assets") ? { body: EMPTY_PAGE } : healthy(110)(path)),
  });
  PATH_ROUTING_API_URLS.testnet = "https://a";
  await inRequestContext(async () => {
    await read(chain(fake.fetch, "a", "b"));
    expect(await assessIssuance(ADDRESS, "testnet")).toBeNull();
  });
  expect(fake.callsOn("a")).toHaveLength(1);
  expect(fake.callsOn("b").some((c) => c.path.startsWith("/assets"))).toBe(true);
});

test("conversion paths fail over too, with each provider's own headers", async () => {
  const fake = fakeProviders({
    a: down,
    b: () => ({
      body: { _embedded: { records: [{ destination_amount: "1.0000000", path: [] }] } },
    }),
  });
  PATH_ROUTING_API_URLS.testnet = "https://a";
  PATH_ROUTING_API_HEADERS.testnet = { "x-key": "synthetic-a" };
  HORIZON_FALLBACKS.testnet = [{ url: "https://b", headers: { "x-other": "synthetic-b" } }];
  const result = await fetchConversionPath(`USDC:${ISSUER}`, "1", "testnet", "native", {
    fetch: fake.fetch,
    client: { policy: { maxRetries: 0 } },
  });
  expect(result.kind).toBe("route");
  expect(fake.callsOn("a")[0]!.headers["x-key"]).toBe("synthetic-a");
  expect(fake.callsOn("b")[0]!.headers["x-key"]).toBeUndefined();
  expect(fake.callsOn("b")[0]!.headers["x-other"]).toBe("synthetic-b");
});

test("every provider failing a path lookup stays an absence of an answer", async () => {
  const fake = fakeProviders({ a: down, b: down });
  PATH_ROUTING_API_URLS.testnet = "https://a";
  HORIZON_FALLBACKS.testnet = [{ url: "https://b", headers: {} }];
  const result = await fetchConversionPath(`USDC:${ISSUER}`, "1", "testnet", "native", {
    fetch: fake.fetch,
    client: { policy: { maxRetries: 0 } },
  });
  expect(result.kind).toBe("unavailable");
});
