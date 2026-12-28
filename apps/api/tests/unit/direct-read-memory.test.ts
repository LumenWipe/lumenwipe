import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { Contract, Keypair, xdr } from "@stellar/stellar-sdk";
import * as fc from "fast-check";
import type { DefiPositionsResult } from "@lumenwipe/types";
import {
  addressVal,
  aquariusTokensHash,
  contractDataKey,
  detectDefiPositionsViaDirectRead,
  POOL_CATALOGUE_TTL_MS,
  variantVal,
} from "@/lib/defi-positions/testnet-direct-read";
import { fakeRpcServer } from "../support/rpc-server";
import {
  AMM_REGISTRY,
  ammRpc,
  CONCENTRATED_CODE,
  FACTORY,
  newPair,
  newPool,
  newTokenSet,
  randomContract,
  ROUTER,
  STABLE_CODE,
  UNKNOWN_CODE,
  type AmmLedger,
} from "./fixtures/amm-ledger";

const ALICE = Keypair.random().publicKey();
const BOB = Keypair.random().publicKey();

type Rpc = ReturnType<typeof fakeRpcServer>;

const sweep = (rpc: Rpc, account: string, rememberedPools?: boolean) =>
  detectDefiPositionsViaDirectRead(account, "testnet", {
    rpc,
    registryEntries: AMM_REGISTRY,
    rememberedPools,
  });

/** What a sweep found, without the moment it ran. */
const found = ({ positions, unrecognizedPositions }: DefiPositionsResult) => ({
  positions,
  unrecognizedPositions,
});

/** The same account read by a server nothing was ever remembered for. */
const fresh = async (ledger: AmmLedger, account: string) =>
  found(await sweep(ammRpc(ledger).rpc, account));

const instanceId = (contract: string) => new Contract(contract).getFootprint().toXdr("base64");
const balanceId = (token: string, account: string) =>
  contractDataKey(token, variantVal("Balance", addressVal(account))).toXdr("base64");
const pairIndexId = (i: number) =>
  contractDataKey(FACTORY, variantVal("PairAddressesNIndexed", xdr.ScVal.scvU32(i))).toXdr(
    "base64"
  );
const poolMapId = (tokens: string[]) =>
  contractDataKey(
    ROUTER,
    variantVal("TokensSetPools", xdr.ScVal.scvBytes(aquariusTokensHash(tokens)))
  ).toXdr("base64");

const smallLedger = (): AmmLedger => ({
  pairs: [newPair(), newPair({ [ALICE]: 7n }), newPair()],
  tokenSets: [
    newTokenSet(newPool({ [ALICE]: 11n }), newPool({}, STABLE_CODE)),
    newTokenSet(newPool({}, CONCENTRATED_CODE)),
  ],
});

afterEach(() => {
  setSystemTime();
});

describe("a sweep fetches ahead what the last one asked for", () => {
  test("the second sweep makes one round of reads, for the same account or another", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE);
    expect(server.waves()).toBeGreaterThan(3);

    for (const account of [ALICE, BOB]) {
      server.reset();
      const result = await sweep(server.rpc, account);
      expect(server.waves()).toBe(1);
      expect(found(result)).toEqual(await fresh(ledger, account));
    }
  });

  test("each account is read on its own balances, never on the ones the last account had", async () => {
    const ledger = smallLedger();
    const [set] = ledger.tokenSets;
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE);
    server.reset();
    const result = await sweep(server.rpc, BOB);
    expect(result.positions).toEqual([]);
    const asked = server.asked();
    for (const token of [ledger.pairs[1]!.address, set!.pools[0]!.shareToken!]) {
      expect(asked.has(balanceId(token, BOB))).toBe(true);
      expect(asked.has(balanceId(token, ALICE))).toBe(false);
    }
  });

  test("a key the last sweep did not ask for is still read, one round later", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, BOB);
    server.reset();
    const result = await sweep(server.rpc, ALICE);
    expect(server.waves()).toBe(2);
    expect(found(result)).toEqual(await fresh(ledger, ALICE));
    expect(result.positions).toHaveLength(2);
  });

  test("no key is asked for twice in one sweep", async () => {
    const server = ammRpc(smallLedger());
    const sizes: number[] = [];
    const counting = fakeRpcServer({
      getLedgerEntries: (...keys: xdr.LedgerKey[]) => {
        sizes.push(keys.length);
        return server.rpc.getLedgerEntries(...keys);
      },
    });
    await sweep(counting, ALICE);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(server.asked().size);
  });

  test("a read ahead that fails fails the sweep, and the next one starts clean", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    let failing = false;
    const rpc = fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        if (failing) throw new Error("boom");
        return server.rpc.getLedgerEntries(...keys);
      },
    });
    await sweep(rpc, ALICE);
    failing = true;
    await expect(sweep(rpc, ALICE)).rejects.toThrow("boom");
    failing = false;
    expect(found(await sweep(rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
  });
});

describe("a sweep allowed to remember pools reads only what can have changed", () => {
  test("neither the pair index nor a pool nobody holds is read again; every balance is", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE);
    await sweep(server.rpc, ALICE, true);
    server.reset();
    const result = await sweep(server.rpc, ALICE, true);
    expect(server.waves()).toBe(1);
    expect(found(result)).toEqual(await fresh(ledger, ALICE));

    const asked = server.asked();
    const pools = ledger.tokenSets.flatMap((set) => set.pools);
    const [held, ...others] = pools;
    ledger.pairs.forEach((pair, i) => {
      expect(asked.has(pairIndexId(i))).toBe(false);
      expect(asked.has(balanceId(pair.address, ALICE))).toBe(true);
    });
    for (const pool of others) expect(asked.has(instanceId(pool.address))).toBe(false);
    // What the account holds is judged on the contract as it is now.
    expect(asked.has(instanceId(held!.address))).toBe(true);
    expect(asked.has(instanceId(ledger.pairs[1]!.address))).toBe(true);
    // A pool can join a token set at any time, so every set's pools are listed again.
    for (const { tokens } of ledger.tokenSets) expect(asked.has(poolMapId(tokens))).toBe(true);
  });

  test("a sweep that is not allowed to remember reads every pool again, even right after one", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE);
    await sweep(server.rpc, ALICE, true);
    server.reset();
    await sweep(server.rpc, ALICE);
    const asked = server.asked();
    expect(server.waves()).toBe(1);
    ledger.pairs.forEach((_, i) => expect(asked.has(pairIndexId(i))).toBe(true));
    for (const { pools } of ledger.tokenSets) {
      for (const pool of pools) expect(asked.has(instanceId(pool.address))).toBe(true);
    }
  });

  test("the first sweep of a process reads everything, allowed to remember or not", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    expect(found(await sweep(server.rpc, ALICE, true))).toEqual(await fresh(ledger, ALICE));
    const asked = server.asked();
    ledger.pairs.forEach((_, i) => expect(asked.has(pairIndexId(i))).toBe(true));
  });

  test("what was remembered expires, and is read again in one round", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    const start = Date.now();
    setSystemTime(start);
    await sweep(server.rpc, ALICE, true);
    const [set] = ledger.tokenSets;
    const askedForPools = async () => {
      server.reset();
      await sweep(server.rpc, BOB, true);
      return server.asked().has(instanceId(set!.pools[1]!.address));
    };
    // The first remembering sweep still fetches ahead everything the full one asked for.
    await askedForPools();
    setSystemTime(start + POOL_CATALOGUE_TTL_MS - 1);
    expect(await askedForPools()).toBe(false);
    setSystemTime(start + POOL_CATALOGUE_TTL_MS);
    expect(await askedForPools()).toBe(true);
    expect(server.waves()).toBe(1);
    // The full read above is what the next ones remember.
    expect(await askedForPools()).toBe(false);
  });

  test("a held pool upgraded to code the registry does not know is flagged at once", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE, true);
    ledger.tokenSets[0]!.pools[0]!.code = UNKNOWN_CODE;
    const result = await sweep(server.rpc, ALICE, true);
    expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-code-unknown"]);
    expect(found(result)).toEqual(await fresh(ledger, ALICE));
  });

  test("a held pool that no longer names the remembered share token is swept again in full", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE, true);
    const pool = ledger.tokenSets[0]!.pools[0]!;
    const before = pool.shareToken!;
    pool.shareToken = randomContract();
    pool.shares = { [ALICE]: 99n };
    // The old token still holds a balance, so the remembered pool still looks held.
    ledger.pairs.push({ address: before, code: UNKNOWN_CODE, shares: { [ALICE]: 11n } });
    const result = await sweep(server.rpc, ALICE, true);
    expect(found(result)).toEqual(await fresh(ledger, ALICE));
    expect(result.positions).toContainEqual(
      expect.objectContaining({ contractAddress: pool.address, shareAmount: "99" })
    );
  });

  test("a list with a gap is not remembered: the gap is reported by every sweep until it closes", async () => {
    const ledger = smallLedger();
    const twice = ledger.pairs[0]!;
    ledger.pairs.push(twice);
    const server = ammRpc(ledger);
    for (let i = 0; i < 3; i++) {
      const result = await sweep(server.rpc, BOB, true);
      expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["factory-index-gap"]);
    }
    ledger.pairs[ledger.pairs.length - 1] = newPair({ [BOB]: 3n });
    const result = await sweep(server.rpc, BOB, true);
    expect(found(result)).toEqual(await fresh(ledger, BOB));
    expect(result.positions).toHaveLength(1);
  });
});

test("after any mix of new pools, moved balances and upgrades, a remembering sweep reports what a fresh one does", async () => {
  const amount = fc.bigInt({ min: 0n, max: 1_000n });
  const index = fc.nat({ max: 50 });
  const code = fc.constantFrom(STABLE_CODE, UNKNOWN_CODE);
  const change = fc.oneof(
    fc.record({ kind: fc.constant("pair" as const), amount }),
    fc.record({ kind: fc.constant("tokenSet" as const), amount }),
    fc.record({ kind: fc.constant("pool" as const), index, amount }),
    fc.record({ kind: fc.constant("pairBalance" as const), index, amount }),
    fc.record({ kind: fc.constant("poolBalance" as const), index, amount }),
    fc.record({ kind: fc.constant("pairCode" as const), index }),
    fc.record({ kind: fc.constant("poolCode" as const), index, code }),
    fc.record({ kind: fc.constant("sweep" as const), rememberedPools: fc.boolean() })
  );
  await fc.assert(
    fc.asyncProperty(fc.array(change, { maxLength: 8 }), async (changes) => {
      const ledger = smallLedger();
      const server = ammRpc(ledger);
      await sweep(server.rpc, ALICE);
      const at = <T>(items: T[], i: number): T => items[i % items.length]!;
      const pools = () => ledger.tokenSets.flatMap((set) => set.pools);
      for (const step of changes) {
        if (step.kind === "pair") ledger.pairs.push(newPair({ [ALICE]: step.amount }));
        else if (step.kind === "tokenSet")
          ledger.tokenSets.push(newTokenSet(newPool({ [ALICE]: step.amount })));
        else if (step.kind === "pool")
          at(ledger.tokenSets, step.index).pools.push(newPool({ [ALICE]: step.amount }));
        else if (step.kind === "pairBalance")
          at(ledger.pairs, step.index).shares = { [ALICE]: step.amount };
        else if (step.kind === "poolBalance")
          at(pools(), step.index).shares = { [ALICE]: step.amount };
        else if (step.kind === "pairCode") at(ledger.pairs, step.index).code = UNKNOWN_CODE;
        else if (step.kind === "poolCode")
          at(
            pools().filter((pool) => pool.shareToken !== null),
            step.index
          ).code = step.code;
        else await sweep(server.rpc, BOB, step.rememberedPools);
      }
      expect(found(await sweep(server.rpc, ALICE, true))).toEqual(await fresh(ledger, ALICE));
    }),
    { numRuns: 150 }
  );
});
