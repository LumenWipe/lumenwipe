import { expect, test } from "bun:test";
import { Address, Keypair } from "@stellar/stellar-sdk";
import type { AccountState } from "@lumenwipe/types";
import type { ContractRegistryEntry } from "@/lib/contract-registry";
import { readAccountStateFrom } from "@/lib/stellar/account-state";
import { fakeProviders, type FakeAnswer } from "./fixtures/fake-providers";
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
}

const EMPTY_PAGE = { _embedded: { records: [] } };

function horizonAnswer(path: string, { number, sequence }: Ledger): FakeAnswer {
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

/** The read of a round that builds. Each provider is asked anew which ledger it is on every time. */
async function readToBuild(
  on: { horizon: () => Ledger; rpc: () => Ledger },
  firstHorizonDown = false
): Promise<AccountState> {
  const providers = fakeProviders({
    a: async (path) => {
      if (!firstHorizonDown) return horizonAnswer(path, on.horizon());
      // Long enough for any read that does not wait for the account to be answered.
      await new Promise((resolve) => setTimeout(resolve, 2));
      return { status: 500 };
    },
    b: (path) => horizonAnswer(path, on.horizon()),
  });
  const [first, second] = ["a", "b"].map((host) => ({
    baseUrl: `https://${host}`,
    fetch: providers.fetch,
    client: { policy: { maxRetries: 0 }, random: () => 0 },
  }));
  const positions = fakeRpcServer({
    getLedgerEntries: async (...keys) =>
      mockRpc(phoenixLpEntries(POOL, CODE, SHARE, ADDRESS, on.rpc().shares)).getLedgerEntries(
        ...keys
      ),
  });
  const payout = { contract: PAYOUT, balance: 0n };
  const tokens = fakeSorobanDeps({ world: { tokens: [payout] }, manualCandidates: [PAYOUT] });
  tokens.scanEvents = false;
  const simulate = tokens.rpc.simulateTransaction;
  tokens.rpc.simulateTransaction = (...args) => {
    payout.balance = on.rpc().payout;
    return simulate(...args);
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
  const after: Ledger = { number: 101, sequence: "43", shares: 0n, payout: 9n };
  const moments = await atEveryMoment(async (rpcCaughtUp) => {
    const state = await readToBuild({
      horizon: () => after,
      rpc: () => (rpcCaughtUp() ? after : before),
    });
    const found = [
      ...state.defiPositions.positions.map((p) => p.contractAddress),
      ...(state.sorobanTokens?.tokens ?? []).map((t) => t.contract),
    ];
    expect([[POOL], [PAYOUT], [POOL, PAYOUT]]).toContainEqual(found);
  });
  expect(moments).toBeGreaterThan(4);
});

test("an account read after a deposit comes with the position the deposit made", async () => {
  const before: Ledger = { number: 100, sequence: "42", shares: 0n, payout: 9n };
  const after: Ledger = { number: 101, sequence: "43", shares: 7n, payout: 0n };
  for (const firstHorizonDown of [false, true]) {
    const moments = await atEveryMoment(async (landed) => {
      const now = (): Ledger => (landed() ? after : before);
      const state = await readToBuild({ horizon: now, rpc: now }, firstHorizonDown);
      if (state.sequence === before.sequence) return;
      expect(state.defiPositions.positions.map((p) => p.contractAddress)).toEqual([POOL]);
    });
    expect(moments).toBeGreaterThan(6);
  }
});
