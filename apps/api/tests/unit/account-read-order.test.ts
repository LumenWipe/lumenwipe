import { expect, test } from "bun:test";
import { Address, Keypair } from "@stellar/stellar-sdk";
import type { AccountState } from "@lumenwipe/types";
import type { ContractRegistryEntry } from "@/lib/contract-registry";
import { MAX_SNAPSHOT_LEDGER_SPAN, readAccountStateFrom } from "@/lib/stellar/account-state";
import { EVENTS_CHUNK_LEDGERS } from "@/lib/stellar/soroban-tokens";
import { after, fakeProviders, type FakeAnswer } from "./fixtures/fake-providers";
import { fakeSorobanDeps } from "./fixtures/fake-soroban-tokens";
import { mockRpc, phoenixLpEntries } from "./fixtures/testnet-direct-read-helpers";
import { fakeRpcServer } from "../support/rpc-server";

// What a round builds rests on this read, and the ledger moves on while it runs. Each test below
// replays one change at every moment of the read it could land in.

const ADDRESS = Keypair.random().publicKey();
const contract = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();
const POOL = contract(1);
const SHARE = contract(2);
const PAYOUT = contract(3);
const CODE = "ab".repeat(32);
const REGISTRY: ContractRegistryEntry[] = [
  {
    network: "testnet",
    protocol: "phoenix",
    kind: "pool",
    address: POOL,
    wasmHash: CODE,
    version: "v1",
    label: "test fixture",
    verifiedLive: true,
  },
];

interface Ledger {
  number: number;
  /** The account's sequence number. */
  sequence: string;
  /** What it holds in the pool, and of the token the pool pays out. */
  shares: bigint;
  payout: bigint;
  /** Whether it has set a claimable balance aside for itself. */
  setAside?: boolean;
}

const EMPTY_PAGE = { _embedded: { records: [] } };

const SET_ASIDE = {
  id: "00".repeat(36),
  asset: "native",
  amount: "30.0000000",
  last_modified_time: "2026-01-01T00:00:00Z",
  claimants: [{ destination: ADDRESS, predicate: { unconditional: true } }],
};

function horizonAnswer(path: string, { number, sequence, setAside }: Ledger): FakeAnswer {
  if (path.includes("/claimable_balances") && setAside) {
    return { body: { _embedded: { records: [SET_ASIDE] } }, ledger: number };
  }
  if (path.includes("/offers") || path.includes("/claimable_balances")) {
    return { body: EMPTY_PAGE, ledger: number };
  }
  const body = {
    sequence,
    subentry_count: 0,
    thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
    signers: [{ key: ADDRESS, weight: 1, type: "ed25519_public_key" }],
    balances: [{ asset_type: "native", balance: "50.0000000" }],
    data: {},
    flags: { auth_immutable: false },
    num_sponsoring: 0,
  };
  return { body, ledger: number };
}

interface World {
  /** What each provider shows, asked anew on every request. */
  horizon: () => Ledger;
  rpc: () => Ledger;
  /** What the first Horizon provider fails to answer. */
  fails?: "everything" | "the account's lists";
  /** Whether that provider answers for the account itself after its lists, not before. */
  bodyLast?: boolean;
  /** Whether only the recent events tell of the token the pool pays out. */
  unlisted?: boolean;
}

const LATEST = 1_000_000;

/** The read of a round that builds. */
async function readToBuild({
  horizon,
  rpc,
  fails,
  bodyLast,
  unlisted,
}: World): Promise<AccountState> {
  const providers = fakeProviders({
    a: async (path) => {
      const isBody = path === `/accounts/${ADDRESS}`;
      // Long enough for any read that did not wait for this one to be answered.
      if (fails === "everything" || isBody === (bodyLast ?? false)) await after(2, null);
      if (fails === "everything" || (fails && !isBody)) return { status: 500 };
      return horizonAnswer(path, horizon());
    },
    b: (path) => horizonAnswer(path, horizon()),
  });
  const [first, second] = ["a", "b"].map((host) => ({
    baseUrl: `https://${host}`,
    fetch: providers.fetch,
    client: { policy: { maxRetries: 0 }, random: () => 0 },
  }));
  const positions = fakeRpcServer({
    getLedgerEntries: async (...keys) =>
      mockRpc(phoenixLpEntries(POOL, CODE, SHARE, ADDRESS, rpc().shares)).getLedgerEntries(...keys),
  });
  const payout = { contract: PAYOUT, balance: 0n };
  const received = { contracts: [] as string[] };
  const tokens = fakeSorobanDeps({
    world: {
      latestLedger: LATEST,
      tokens: [payout],
      events: { [`${LATEST - EVENTS_CHUNK_LEDGERS + 1}-${LATEST}`]: received },
    },
    manualCandidates: unlisted ? [] : [PAYOUT],
  });
  const { simulateTransaction, getEvents } = tokens.rpc;
  tokens.rpc.simulateTransaction = (...args) => {
    payout.balance = rpc().payout;
    return simulateTransaction(...args);
  };
  tokens.rpc.getEvents = (...args) => {
    received.contracts = unlisted && rpc().payout > 0n ? [PAYOUT] : [];
    return getEvents(...args);
  };
  return readAccountStateFrom(
    ADDRESS,
    "testnet",
    first!,
    { octopos: { baseUrl: "" }, directRead: { rpc: positions, registryEntries: REGISTRY } },
    {
      fallbacks: [second!],
      referenceLedger: async () => 100,
      ledgerCloseTime: async () => 1_700_000_000,
      sorobanTokensDeps: () => tokens,
    }
  );
}

/** Runs `read` once with the change landing before each request that asks, and once with it landing
 *  after them all. Returns how many moments that made. */
async function atEveryMoment(read: (landed: () => boolean) => Promise<void>): Promise<number> {
  for (let moment = 0; ; moment++) {
    let asked = 0;
    await read(() => asked++ >= moment);
    if (asked <= moment) return moment + 1;
  }
}

test("an exit the RPC is late to show is read as the position or as what it paid out, never as neither", async () => {
  const before: Ledger = { number: 100, sequence: "42", shares: 7n, payout: 0n };
  const landed: Ledger = { number: 101, sequence: "43", shares: 0n, payout: 9n };
  for (const unlisted of [false, true]) {
    const moments = await atEveryMoment(async (rpcCaughtUp) => {
      const state = await readToBuild({
        horizon: () => landed,
        rpc: () => (rpcCaughtUp() ? landed : before),
        unlisted,
      });
      const found = [
        ...state.defiPositions.positions.map((p) => p.contractAddress),
        ...(state.sorobanTokens?.tokens ?? []).map((t) => t.contract),
      ];
      expect([[POOL], [PAYOUT], [POOL, PAYOUT]]).toContainEqual(found);
    });
    expect(moments).toBeGreaterThan(4);
  }
});

test("an account read after a deposit comes with the position the deposit made, from an RPC as recent", async () => {
  const before: Ledger = { number: 100, sequence: "42", shares: 0n, payout: 9n };
  const landed: Ledger = { number: 101, sequence: "43", shares: 7n, payout: 0n };
  // Every way the account comes to be read again: from the next provider, after the first gave
  // nothing or only its body, and from the same one, when its reads are too many ledgers apart.
  const worlds: Array<{ landed: Ledger; fails?: World["fails"] }> = [
    { landed },
    { landed, fails: "everything" },
    { landed, fails: "the account's lists" },
    { landed: { ...landed, number: before.number + MAX_SNAPSHOT_LEDGER_SPAN + 1 } },
  ];
  for (const { landed, fails } of worlds) {
    const moments = await atEveryMoment(async (hasLanded) => {
      const now = (): Ledger => (hasLanded() ? landed : before);
      const state = await readToBuild({ horizon: now, rpc: now, fails });
      if (state.sequence === before.sequence) return;
      expect(state.defiPositions.positions.map((p) => p.contractAddress)).toEqual([POOL]);
    });
    expect(moments).toBeGreaterThan(6);
  }
});

test("an account read after it set a balance aside for itself comes with that balance", async () => {
  const before: Ledger = { number: 100, sequence: "42", shares: 0n, payout: 0n };
  const landed: Ledger = { ...before, number: 101, sequence: "43", setAside: true };
  const moments = await atEveryMoment(async (hasLanded) => {
    const now = (): Ledger => (hasLanded() ? landed : before);
    const state = await readToBuild({ horizon: now, rpc: now, bodyLast: true });
    if (state.sequence === before.sequence) return;
    expect(state.claimableBalances.map((b) => b.id)).toEqual([SET_ASIDE.id]);
  });
  expect(moments).toBeGreaterThan(6);
});
