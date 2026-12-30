import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { Contract, Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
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
import { externalRefTagKey } from "@/lib/stellar/contract-instance";
import { currentRequestId, runInOwnContext } from "@/common/request-context";
import { fakeRpcServer } from "../support/rpc-server";
import {
  AMM_REGISTRY,
  ammRpc,
  CODE_OWNER,
  CODE_TAG,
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
const poolUserId = (pool: string, account: string) =>
  contractDataKey(pool, variantVal("User", addressVal(account))).toXdr("base64");
const pairIndexId = (i: number) =>
  contractDataKey(FACTORY, variantVal("PairAddressesNIndexed", xdr.ScVal.scvU32(i))).toXdr(
    "base64"
  );
const tokenSetId = (i: number) =>
  contractDataKey(
    ROUTER,
    variantVal("TokensSet", nativeToScVal(BigInt(i), { type: "u128" }))
  ).toXdr("base64");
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

  test("an account whose bytes also occur elsewhere in a key does not spoil the next one's read", async () => {
    const factoryKey = new Contract(FACTORY).getFootprint().toXdr();
    for (const bytes of [Buffer.alloc(32), Buffer.from(factoryKey.subarray(4, 36))]) {
      const odd = StrKey.encodeEd25519PublicKey(bytes);
      const ledger = smallLedger();
      const server = ammRpc(ledger);
      await sweep(server.rpc, odd);
      await sweep(server.rpc, odd, true);
      for (const rememberedPools of [true, false]) {
        server.reset();
        const result = await sweep(server.rpc, BOB, rememberedPools);
        expect(server.waves()).toBe(1);
        expect(found(result)).toEqual(await fresh(ledger, BOB));
      }
    }
  });

  test("what the provider refuses while fetching ahead is asked for again", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    let refusals = 0;
    const rpc = fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        if (refusals-- > 0) throw new Error("boom");
        return server.rpc.getLedgerEntries(...keys);
      },
    });
    await sweep(rpc, BOB);
    refusals = 1;
    expect(found(await sweep(rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
  });

  test("a provider that keeps refusing fails the sweep, and the next one starts clean", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    let refusing = false;
    let refused = 0;
    const rpc = fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        if (!refusing) return server.rpc.getLedgerEntries(...keys);
        refused += 1;
        throw new Error("boom");
      },
    });
    await sweep(rpc, ALICE);
    refusing = true;
    await expect(sweep(rpc, ALICE)).rejects.toThrow("boom");
    // What was fetched ahead, then the first thing the sweep asked for itself.
    expect(refused).toBe(2);
    refusing = false;
    expect(found(await sweep(rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
  });
});

describe("a sweep allowed to remember pools reads only what can have changed", () => {
  test("neither the pair index nor a pool nobody holds is read again; every balance is", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE);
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
    for (const pool of pools) {
      const { address, shareToken } = pool;
      const entry = shareToken ? balanceId(shareToken, ALICE) : poolUserId(address, ALICE);
      expect(asked.has(entry)).toBe(true);
    }
    // What the account holds is judged on the contract as it is now.
    expect(asked.has(instanceId(held!.address))).toBe(true);
    expect(asked.has(instanceId(ledger.pairs[1]!.address))).toBe(true);
    // The router has created no pool since, so no token set can have a new one.
    for (const { tokens } of ledger.tokenSets) expect(asked.has(poolMapId(tokens))).toBe(false);
  });

  test("a pool created in a token set that was already listed is found, by listing every set's pools again", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE);
    const added = newPool({ [ALICE]: 13n });
    ledger.tokenSets[1]!.pools.push(added);
    server.reset();
    const result = await sweep(server.rpc, ALICE, true);
    expect(result.positions).toContainEqual(
      expect.objectContaining({ contractAddress: added.address, shareAmount: "13" })
    );
    expect(found(result)).toEqual(await fresh(ledger, ALICE));
    for (const { tokens } of ledger.tokenSets) {
      expect(server.asked().has(poolMapId(tokens))).toBe(true);
    }
  });

  /** The router's instance and its pool lists are asked for in different calls, as on mainnet. */
  const wideLedger = (): AmmLedger => ({
    ...smallLedger(),
    pairs: Array.from({ length: 210 }, () => newPair()),
  });
  const asks = (keys: xdr.LedgerKey[], id: string): boolean =>
    keys.some((key) => key.toXdr("base64") === id);

  test("a pool created while the lists were being read is found by the next sweep", async () => {
    const ledger = wideLedger();
    const [set] = ledger.tokenSets;
    const added = newPool({ [ALICE]: 23n });
    const server = ammRpc(ledger);
    let racing = false;
    let listed!: () => void;
    const lists = new Promise<void>((resolve) => (listed = resolve));
    const rpc = fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        if (racing && asks(keys, instanceId(ROUTER))) {
          await lists;
          set!.pools.push(added);
          racing = false;
        }
        const answer = await server.rpc.getLedgerEntries(...keys);
        if (racing && asks(keys, poolMapId(set!.tokens))) listed();
        return answer;
      },
    });
    await sweep(rpc, BOB);
    racing = true;
    // It counts the new pool, and has the lists from before it.
    expect((await sweep(rpc, BOB)).unrecognizedPositions).toEqual([]);
    expect(racing).toBe(false);
    const result = await sweep(rpc, ALICE, true);
    expect(result.positions).toContainEqual(
      expect.objectContaining({ contractAddress: added.address, shareAmount: "23" })
    );
    expect(found(result)).toEqual(await fresh(ledger, ALICE));
  });

  test("a pool one node counted before another listed it is found by the next sweep", async () => {
    const behind = smallLedger();
    const [set, other] = behind.tokenSets;
    const added = newPool({ [ALICE]: 29n });
    const ahead = { ...behind, tokenSets: [{ ...set!, pools: [...set!.pools, added] }, other!] };
    const [late, current] = [ammRpc(behind, 7), ammRpc(ahead, 8)];
    let lagging = true;
    const rpc = fakeRpcServer({
      getLedgerEntries: (...keys: xdr.LedgerKey[]) => {
        const node = lagging && asks(keys, poolMapId(set!.tokens)) ? late : current;
        return node.rpc.getLedgerEntries(...keys);
      },
    });
    // Nothing was asked for ahead: the lists came after the count, and from an older ledger.
    expect((await sweep(rpc, BOB)).unrecognizedPositions).toEqual([]);
    lagging = false;
    expect(found(await sweep(rpc, ALICE, true))).toEqual(await fresh(ahead, ALICE));
  });

  test("a count that a late answer from an older ledger seems to confirm is not kept", async () => {
    const behind = wideLedger();
    const [set, other] = behind.tokenSets;
    const added = newPool({ [ALICE]: 31n });
    const ahead = { ...behind, tokenSets: [{ ...set!, pools: [...set!.pools, added] }, other!] };
    const [late, current] = [ammRpc(behind, 7).rpc, ammRpc(ahead, 8).rpc];
    let step: "listing" | "failing" | "asking again" | "level" = "listing";
    let countAgain!: () => void;
    const counted = new Promise<void>((resolve) => (countAgain = resolve));
    const rpc = fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        if (step === "level") return current.getLedgerEntries(...keys);
        const forRouter = asks(keys, instanceId(ROUTER));
        if (step === "failing" && forRouter) {
          // Asked for ahead, and answered only after the sweep has asked for it again.
          await counted;
        } else if (step === "failing" && asks(keys, poolMapId(set!.tokens))) {
          step = "asking again";
          throw new Error("boom");
        } else if (step === "asking again" && forRouter) {
          const answer = await current.getLedgerEntries(...keys);
          setImmediate(countAgain);
          return answer;
        }
        return late.getLedgerEntries(...keys);
      },
    });
    await sweep(rpc, BOB);
    step = "failing";
    expect((await sweep(rpc, BOB)).unrecognizedPositions).toEqual([]);
    expect(step as string).toBe("asking again");
    step = "level";
    const result = await sweep(rpc, ALICE, true);
    expect(result.positions).toContainEqual(
      expect.objectContaining({ contractAddress: added.address, shareAmount: "31" })
    );
    expect(found(result)).toEqual(await fresh(ahead, ALICE));
  });

  test("a count that went back is no reason to trust the lists", async () => {
    const added = newPool({ [ALICE]: 13n });
    const fewerPools = (ledger: AmmLedger) => {
      ledger.tokenSets[0]!.pools = [added];
      ledger.poolsCreated = 2;
    };
    const fewerSets = (ledger: AmmLedger) => {
      ledger.tokenSets = [newTokenSet(added)];
    };
    for (const change of [fewerPools, fewerSets]) {
      const ledger = { ...smallLedger(), poolsCreated: 3 };
      const { rpc } = ammRpc(ledger);
      await sweep(rpc, BOB);
      change(ledger);
      const result = await sweep(rpc, ALICE, true);
      expect(result.positions).toContainEqual(
        expect.objectContaining({ contractAddress: added.address, shareAmount: "13" })
      );
      expect(found(result)).toEqual(await fresh(ledger, ALICE));
    }
  });

  test("a token set listed since is read, whatever the count of pools says", async () => {
    const ledger = { ...smallLedger(), poolsCreated: 3 };
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE);
    const added = newPool({ [ALICE]: 17n });
    ledger.tokenSets.push(newTokenSet(added));
    const result = await sweep(server.rpc, ALICE, true);
    expect(result.positions).toContainEqual(
      expect.objectContaining({ contractAddress: added.address, shareAmount: "17" })
    );
    expect(found(result)).toEqual(await fresh(ledger, ALICE));
  });

  test("a router that does not count its pools has every set's pools listed again", async () => {
    const ledger = { ...smallLedger(), poolsCreated: null };
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE);
    const added = newPool({ [ALICE]: 19n });
    ledger.tokenSets[0]!.pools.push(added);
    server.reset();
    const result = await sweep(server.rpc, ALICE, true);
    expect(result.positions).toContainEqual(
      expect.objectContaining({ contractAddress: added.address, shareAmount: "19" })
    );
    expect(found(result)).toEqual(await fresh(ledger, ALICE));
    for (const { tokens } of ledger.tokenSets) {
      expect(server.asked().has(poolMapId(tokens))).toBe(true);
    }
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
    expect(await askedForPools()).toBe(false);
    setSystemTime(start + POOL_CATALOGUE_TTL_MS - 1);
    expect(await askedForPools()).toBe(false);
    setSystemTime(start + POOL_CATALOGUE_TTL_MS);
    expect(await askedForPools()).toBe(true);
    expect(server.waves()).toBe(1);
    // The full read above is what the next ones remember.
    expect(await askedForPools()).toBe(false);
  });

  test("a position opened in a remembered concentrated pool is found, and gone once withdrawn", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE, true);
    const pool = ledger.tokenSets[1]!.pools[0]!;
    for (const [liquidity, positions] of [
      [9n, [{ contractAddress: pool.address, shareAmount: "9", poolType: "concentrated" }]],
      [0n, []],
    ] as const) {
      pool.shares = { [ALICE]: liquidity };
      const result = await sweep(server.rpc, ALICE, true);
      expect(result.positions.filter((p) => p.contractAddress === pool.address)).toMatchObject([
        ...positions,
      ]);
      expect(found(result)).toEqual(await fresh(ledger, ALICE));
    }
  });

  test("a held pool upgraded to code the registry does not know is flagged at once", async () => {
    for (const set of [0, 1]) {
      const ledger = smallLedger();
      const pool = ledger.tokenSets[set]!.pools[0]!;
      pool.shares = { [ALICE]: 11n };
      const server = ammRpc(ledger);
      await sweep(server.rpc, ALICE, true);
      pool.code = UNKNOWN_CODE;
      const result = await sweep(server.rpc, ALICE, true);
      expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-code-unknown"]);
      expect(found(result)).toEqual(await fresh(ledger, ALICE));
    }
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

  test("a sweep that reads every pool never joins a remembering one that is still running", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE);
    server.reset();
    await Promise.all([sweep(server.rpc, ALICE, true), sweep(server.rpc, ALICE)]);
    expect(server.asked().has(pairIndexId(0))).toBe(true);
  });

  test("a list the ledger answered with a gap is not remembered", async () => {
    const ledger = smallLedger();
    ledger.pairs[0]!.shares = { [BOB]: 3n };
    ledger.tokenSets[0]!.pools[0]!.shares = { [BOB]: 5n };
    const [first] = ledger.tokenSets;
    const gaps: Array<[key: string, rawType: string]> = [
      [pairIndexId(0), "factory-index-gap"],
      [tokenSetId(0), "router-index-gap"],
      [poolMapId(first!.tokens), "router-index-gap"],
      [instanceId(first!.pools[0]!.address), "pool-unreadable"],
      [externalRefTagKey(CODE_OWNER, CODE_TAG).toXdr("base64"), "pool-code-unknown"],
    ];
    for (const [key, rawType] of gaps) {
      const server = ammRpc(ledger);
      server.withheld.add(key);
      const gapped = await sweep(server.rpc, BOB, true);
      expect(gapped.unrecognizedPositions.map((u) => u.rawType)).toEqual([rawType]);
      server.withheld.delete(key);
      const whole = await sweep(server.rpc, BOB, true);
      expect(found(whole)).toEqual(await fresh(ledger, BOB));
      expect(whole.unrecognizedPositions).toEqual([]);
      expect(whole.positions).toHaveLength(2);
    }
  });

  test("a list longer than its index is not trusted", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE, true);
    ledger.pairs = [newPair({ [ALICE]: 5n })];
    ledger.tokenSets = [newTokenSet(newPool({ [ALICE]: 6n }))];
    const result = await sweep(server.rpc, ALICE, true);
    expect(found(result)).toEqual(await fresh(ledger, ALICE));
    expect(result.unrecognizedPositions).toEqual([]);
    expect(result.positions).toHaveLength(2);
  });
});

describe("sweeps that read every pool take turns", () => {
  const newAccounts = (count: number) =>
    Array.from({ length: count }, () => Keypair.random().publicKey());
  const asks = (keys: xdr.LedgerKey[], id: string) =>
    keys.some((key) => key.toXdr("base64") === id);

  /** Answers as `server` does, but holds back what names one of `accounts` until it is released. */
  const holding = (server: ReturnType<typeof ammRpc>, accounts: string[]) => {
    const names = accounts.map((account) => StrKey.decodeEd25519PublicKey(account));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const rpc = fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        const answer = await server.rpc.getLedgerEntries(...keys);
        const raw = keys.map((key) => Buffer.from(key.toXdr()));
        if (names.some((name) => raw.some((key) => key.includes(name)))) await released;
        return answer;
      },
    });
    return { rpc, release };
  };

  /** The pool moves to a new share token, so a list read before no longer says what is held. */
  const moveShares = (ledger: AmmLedger, accounts: string[]) => {
    const pool = ledger.tokenSets[0]!.pools[0]!;
    const shares = Object.fromEntries(accounts.map((account) => [account, 11n]));
    ledger.pairs.push({ address: pool.shareToken!, code: UNKNOWN_CODE, shares });
    pool.shareToken = randomContract();
    pool.shares = Object.fromEntries(accounts.map((account) => [account, 99n]));
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  test("two at once, however many arrive", async () => {
    const server = ammRpc(smallLedger());
    let running = 0;
    let most = 0;
    const rpc = fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        // One turn of the event loop, so a sweep that just ended has been counted out.
        await new Promise((resolve) => setImmediate(resolve));
        if (asks(keys, instanceId(FACTORY))) most = Math.max(most, ++running);
        return server.rpc.getLedgerEntries(...keys);
      },
    });
    for (let round = 0; round < 2; round++) {
      await Promise.all(newAccounts(6).map((a) => sweep(rpc, a).then(() => (running -= 1))));
    }
    expect(running).toBe(0);
    expect(most).toBe(2);
  });

  test("of the first ones that may remember, two read the lists and the others use them", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    let listed = 0;
    const rpc = fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        if (asks(keys, pairIndexId(0))) listed += 1;
        return server.rpc.getLedgerEntries(...keys);
      },
    });
    const accounts = [...newAccounts(5), ALICE, BOB];
    const results = await Promise.all(accounts.map((account) => sweep(rpc, account, true)));
    expect(listed).toBe(2);
    for (const [i, account] of accounts.entries()) {
      expect(found(results[i]!)).toEqual(await fresh(ledger, account));
    }
  });

  test("a list with a gap is not kept, so the next ones wait for their turn too", async () => {
    const ledger = smallLedger();
    const [first, second] = ledger.tokenSets[0]!.pools.map((pool) => instanceId(pool.address));
    for (const gap of [pairIndexId(0), first!, instanceId(FACTORY), instanceId(ROUTER)]) {
      const server = ammRpc(ledger);
      const lists = [pairIndexId(1), second!];
      let times = lists.map(() => 0);
      const rpc = fakeRpcServer({
        getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
          times = times.map((count, i) => count + (asks(keys, lists[i]!) ? 1 : 0));
          return server.rpc.getLedgerEntries(...keys);
        },
      });
      server.withheld.add(gap);
      expect((await sweep(rpc, ALICE)).unrecognizedPositions).toHaveLength(1);
      server.withheld.clear();
      times = lists.map(() => 0);
      const results = await Promise.all(newAccounts(6).map((account) => sweep(rpc, account, true)));
      expect(times).toEqual([2, 2]);
      for (const result of results) expect(result.unrecognizedPositions).toEqual([]);
    }
  });

  test("a sweep with a gap leaves the recent list of an earlier one in use", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, ALICE);
    server.withheld.add(tokenSetId(0));
    await sweep(server.rpc, ALICE);
    server.withheld.clear();
    server.reset();
    expect(found(await sweep(server.rpc, ALICE, true))).toEqual(await fresh(ledger, ALICE));
    expect(server.asked().has(pairIndexId(0))).toBe(false);
  });

  test("a list that expired while one waited is not used", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    let refusing = false;
    let refuse!: () => void;
    const held = new Promise<void>((resolve) => (refuse = resolve));
    const rpc = fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        if (!refusing) return server.rpc.getLedgerEntries(...keys);
        await held;
        throw new Error("boom");
      },
    });
    const start = Date.now();
    setSystemTime(start);
    await sweep(rpc, ALICE);
    setSystemTime(start + POOL_CATALOGUE_TTL_MS);
    refusing = true;
    const builds = Promise.allSettled(newAccounts(2).map((account) => sweep(rpc, account)));
    const analysis = sweep(rpc, ALICE, true);
    refusing = false;
    moveShares(ledger, [ALICE]);
    refuse();
    await builds;
    server.reset();
    expect(found(await analysis)).toEqual(await fresh(ledger, ALICE));
  });

  test("each one reads under its own request, however long it waited", async () => {
    const server = ammRpc(smallLedger());
    const accounts = newAccounts(5);
    const names = accounts.map((account) => StrKey.decodeEd25519PublicKey(account));
    const readers = new Map<number, Set<string | undefined>>();
    const rpc = fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        const raw = keys.map((key) => Buffer.from(key.toXdr()));
        const account = names.findIndex((name) => raw.some((key) => key.includes(name)));
        if (account >= 0) {
          readers.set(account, (readers.get(account) ?? new Set()).add(currentRequestId()));
        }
        return server.rpc.getLedgerEntries(...keys);
      },
    });
    const requests: Array<string | undefined> = [];
    await Promise.all(
      accounts.map((account, i) =>
        runInOwnContext(60_000, () => {
          requests[i] = currentRequestId();
          return sweep(rpc, account);
        })
      )
    );
    expect(new Set(requests).size).toBe(accounts.length);
    requests.forEach((request, i) => expect([...readers.get(i)!]).toEqual([request]));
  });

  test("one that fails gives its turn back", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    let refusing = true;
    const rpc = fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        if (refusing) throw new Error("boom");
        return server.rpc.getLedgerEntries(...keys);
      },
    });
    for (const rememberedPools of [false, true]) {
      refusing = true;
      const refused = newAccounts(3).map((account) => sweep(rpc, account, rememberedPools));
      const outcomes = await Promise.allSettled(refused);
      expect(outcomes.map(({ status }) => status)).toEqual(Array(3).fill("rejected"));
      refusing = false;
      expect(found(await sweep(rpc, ALICE, rememberedPools))).toEqual(await fresh(ledger, ALICE));
    }
  });

  test("one that starts over because its list was outdated waits for its turn too", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    const builders = newAccounts(2);
    const { rpc, release } = holding(server, builders);
    await sweep(rpc, ALICE);
    const builds = builders.map((account) => sweep(rpc, account));
    await settle();
    moveShares(ledger, [ALICE]);
    server.reset();
    const analysis = sweep(rpc, ALICE, true);
    await settle();
    expect(server.asked().has(balanceId(ledger.pairs[1]!.address, ALICE))).toBe(true);
    expect(server.asked().has(pairIndexId(0))).toBe(false);
    release();
    await Promise.all(builds);
    expect(found(await analysis)).toEqual(await fresh(ledger, ALICE));
  });

  test("the ones that waited and then start over do not wait for each other", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    const builders = newAccounts(2);
    const { rpc, release } = holding(server, builders);
    const start = Date.now();
    setSystemTime(start);
    await sweep(rpc, ALICE);
    setSystemTime(start + POOL_CATALOGUE_TTL_MS);
    const builds = builders.map((account) => sweep(rpc, account));
    const analyses = [ALICE, BOB].map((account) => sweep(rpc, account, true));
    await settle();
    // The builds have read the pools as they were, and that is the list the analyses will use.
    moveShares(ledger, [ALICE, BOB]);
    release();
    await Promise.all(builds);
    const results = await Promise.all(analyses);
    expect(found(results[0]!)).toEqual(await fresh(ledger, ALICE));
    expect(found(results[1]!)).toEqual(await fresh(ledger, BOB));
  });
});

test("after any mix of new pools, moved balances and upgrades, a remembering sweep reports what a fresh one does", async () => {
  const amount = fc.bigInt({ min: 0n, max: 1_000n });
  const index = fc.nat({ max: 50 });
  const code = fc.constantFrom(STABLE_CODE, UNKNOWN_CODE);
  const newCode = fc.constantFrom(STABLE_CODE, CONCENTRATED_CODE);
  const change = fc.oneof(
    fc.record({ kind: fc.constant("pair" as const), amount }),
    fc.record({ kind: fc.constant("tokenSet" as const), amount }),
    fc.record({ kind: fc.constant("pool" as const), index, amount, code: newCode }),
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
          at(ledger.tokenSets, step.index).pools.push(newPool({ [ALICE]: step.amount }, step.code));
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
