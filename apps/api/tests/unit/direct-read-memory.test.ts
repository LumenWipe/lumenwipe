import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { Logger } from "@nestjs/common";
import { Contract, Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import * as fc from "fast-check";
import type { DefiPositionsResult } from "@lumenwipe/types";
import {
  addressVal,
  aquariusTokensHash,
  CODE_CHECK_TIMEOUT_MS,
  contractDataKey,
  detectDefiPositionsViaDirectRead,
  MAX_CODE_CHANGES,
  POOL_CATALOGUE_TTL_MS,
  variantVal,
} from "@/lib/defi-positions/testnet-direct-read";
import { externalRefTagKey, ledgerKeyId } from "@/lib/stellar/contract-instance";
import { currentRequestId, runInOwnContext } from "@/common/request-context";
import { showing } from "../support/request-context";
import { fakeRpcServer } from "../support/rpc-server";
import {
  codeChangeEvent,
  eventsAnswer,
  LEDGERS_PER_EVENTS_CALL,
} from "./fixtures/testnet-direct-read-helpers";
import { virtualTime } from "./fixtures/virtual-time";
import {
  AMM_REGISTRY,
  ammRpc,
  CODE_OWNER,
  CODE_TAG,
  CONCENTRATED_CODE,
  CONSTANT_CODE,
  FACTORY,
  newPair,
  newPool,
  newTokenSet,
  NEXT_ROUTER_CODE,
  randomContract,
  ROUTER,
  STABLE_CODE,
  TAGGED_STABLE_CODE,
  UNKNOWN_CODE,
  type AmmLedger,
  type Pool,
} from "./fixtures/amm-ledger";

const ALICE = Keypair.random().publicKey();
const BOB = Keypair.random().publicKey();

type Rpc = ReturnType<typeof fakeRpcServer>;

/** A sweep for a round that builds, unless it is for an analysis or a plan, which build nothing. */
const sweep = (rpc: Rpc, account: string, buildsNothing = false) => {
  const run = () =>
    detectDefiPositionsViaDirectRead(account, "testnet", { rpc, registryEntries: AMM_REGISTRY });
  return buildsNothing ? showing(run) : run();
};

/** Answers as `server` does, but for its ledger entries. */
const answering = (server: { rpc: Rpc }, getLedgerEntries: Rpc["getLedgerEntries"]): Rpc =>
  fakeRpcServer({ getLedgerEntries, getEvents: (ask) => server.rpc.getEvents(ask) });

/** A provider in front of `server`, whose answers a test can replace, and what it is asked about
 *  events. */
const replaceable = (server: { rpc: Rpc }) => {
  const { getLedgerEntries, getEvents } = server.rpc;
  const now = { getLedgerEntries, getEvents };
  const asks: unknown[] = [];
  const rpc = fakeRpcServer({
    getLedgerEntries: (...keys) => now.getLedgerEntries(...keys),
    getEvents: (ask) => {
      asks.push(ask);
      return now.getEvents(ask);
    },
  });
  return { rpc, now, asks };
};

/** Moves the clock to where every list read so far has expired. */
const expireLists = (): void => {
  setSystemTime(Date.now() + POOL_CATALOGUE_TTL_MS);
};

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

const CODE_TAG_KEY = externalRefTagKey(CODE_OWNER, CODE_TAG);

const smallLedger = (): AmmLedger => ({
  pairs: [newPair(), newPair({ [ALICE]: 7n }), newPair()],
  tokenSets: [
    newTokenSet(newPool({ [ALICE]: 11n }), newPool({}, STABLE_CODE)),
    newTokenSet(newPool({}, CONCENTRATED_CODE)),
  ],
});

/** Why each list that was set aside was. */
const setAside: string[] = [];

beforeEach(() => {
  setAside.length = 0;
  spyOn(Logger.prototype, "warn").mockImplementation((line: string) => void setAside.push(line));
});

afterEach(() => {
  setSystemTime();
  mock.restore();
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
    const counting = answering(server, (...keys) => {
      sizes.push(keys.length);
      return server.rpc.getLedgerEntries(...keys);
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
      for (const again of [() => undefined, expireLists]) {
        again();
        server.reset();
        const result = await sweep(server.rpc, BOB);
        expect(server.waves()).toBe(1);
        expect(found(result)).toEqual(await fresh(ledger, BOB));
      }
    }
  });

  test("what the provider refuses while fetching ahead is asked for again", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    let refusals = 0;
    const rpc = answering(server, async (...keys) => {
      if (refusals-- > 0) throw new Error("boom");
      return server.rpc.getLedgerEntries(...keys);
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
    const rpc = answering(server, async (...keys) => {
      if (!refusing) return server.rpc.getLedgerEntries(...keys);
      refused += 1;
      throw new Error("boom");
    });
    await sweep(rpc, ALICE);
    refusing = true;
    await expect(sweep(rpc, ALICE)).rejects.toThrow("boom");
    // What names the pools' codes, what was fetched ahead, then the first thing it asked for itself.
    expect(refused).toBe(3);
    refusing = false;
    expect(found(await sweep(rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
  });
});

describe("a sweep that remembers pools reads only what can have changed", () => {
  test.each([
    ["a round that builds", false],
    ["an analysis or a plan", true],
  ])(
    "neither the pair index nor a pool nobody holds is read again for %s; every balance is",
    async (_whose, buildsNothing) => {
      const ledger = smallLedger();
      const server = ammRpc(ledger);
      await sweep(server.rpc, ALICE);
      server.reset();
      const result = await sweep(server.rpc, ALICE, buildsNothing);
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
    }
  );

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

  /** With this many pairs the router's instance and its pool lists are asked for in different calls,
   *  as on mainnet. */
  const wideLedger = (): AmmLedger => ({
    ...smallLedger(),
    pairs: Array.from({ length: 211 }, () => newPair()),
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
    const rpc = answering(server, async (...keys) => {
      if (racing && asks(keys, instanceId(ROUTER))) {
        await lists;
        set!.pools.push(added);
        racing = false;
      }
      const answer = await server.rpc.getLedgerEntries(...keys);
      if (racing && asks(keys, poolMapId(set!.tokens))) listed();
      return answer;
    });
    await sweep(rpc, BOB);
    expireLists();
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
    const rpc = answering(current, (...keys) => {
      const node = lagging && asks(keys, poolMapId(set!.tokens)) ? late : current;
      return node.rpc.getLedgerEntries(...keys);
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
    const [late, node] = [ammRpc(behind, 7).rpc, ammRpc(ahead, 8)];
    const current = node.rpc;
    let step: "listing" | "failing" | "asking again" | "level" = "listing";
    let countAgain!: () => void;
    const counted = new Promise<void>((resolve) => (countAgain = resolve));
    const rpc = answering(node, async (...keys) => {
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
    });
    await sweep(rpc, BOB);
    expireLists();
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

  test.each<[string, Partial<AmmLedger>]>([
    ["that keeps no count of its pools", { poolsCreated: null }],
    [
      "whose code may create one it does not count",
      { routerCode: NEXT_ROUTER_CODE, poolsCreated: 3 },
    ],
  ])("a router %s has every set's pools listed again", async (_, router) => {
    const ledger = { ...smallLedger(), ...router };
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

  test("the first sweep of a process reads every pool", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    expect(found(await sweep(server.rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
    const asked = server.asked();
    ledger.pairs.forEach((_, i) => expect(asked.has(pairIndexId(i))).toBe(true));
    for (const { pools } of ledger.tokenSets) {
      for (const pool of pools) expect(asked.has(instanceId(pool.address))).toBe(true);
    }
  });

  test("a pool that moved to a new share token is found, though its old one holds nothing", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, BOB);
    const pool = ledger.tokenSets[0]!.pools[1]!;
    pool.shareToken = randomContract();
    pool.shares = { [ALICE]: 99n };
    const result = await sweep(server.rpc, ALICE);
    expect(result.positions).toContainEqual(
      expect.objectContaining({ contractAddress: pool.address, shareAmount: "99" })
    );
    expect(found(result)).toEqual(await fresh(ledger, ALICE));
    expect(setAside).toEqual(["remembered pools read again on testnet: a code changed"]);
    // What it read is what the next ones remember.
    server.reset();
    await sweep(server.rpc, ALICE);
    expect(server.asked().has(pairIndexId(0))).toBe(false);
    expect(setAside).toHaveLength(1);
  });

  test("pools whose code another contract names are read again when it names a new one", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, BOB);
    ledger.taggedCode = UNKNOWN_CODE;
    const result = await sweep(server.rpc, ALICE);
    expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-code-unknown"]);
    expect(found(result)).toEqual(await fresh(ledger, ALICE));
  });

  test.each(["taggedCode", "taggedStableCode"] as const)(
    "every entry that names the code of a listed pool is looked at, held or not: %s",
    async (named) => {
      const ledger = smallLedger();
      ledger.tokenSets.push(newTokenSet(newPool({}, TAGGED_STABLE_CODE)));
      const server = ammRpc(ledger);
      await sweep(server.rpc, BOB);
      server.reset();
      await sweep(server.rpc, BOB);
      expect(server.asked().has(pairIndexId(0))).toBe(false);
      ledger[named] = UNKNOWN_CODE;
      await sweep(server.rpc, BOB);
      expect(server.asked().has(pairIndexId(0))).toBe(true);
    }
  );

  const isAboutTheTag = (keys: xdr.LedgerKey[]): boolean =>
    keys.some((key) => ledgerKeyId(key) === ledgerKeyId(CODE_TAG_KEY));
  const flagged = ({ unrecognizedPositions }: DefiPositionsResult) =>
    unrecognizedPositions.map(({ rawType }) => rawType);

  test.each(["is from an older ledger", "does not say its ledger", "is refused"])(
    "an answer about a tag that %s does not speak for the ledger of the balances",
    async (answer) => {
      const ledger = smallLedger();
      const server = ammRpc(ledger);
      const { rpc, now } = replaceable(server);
      await sweep(rpc, BOB);
      const older = await server.rpc.getLedgerEntries(CODE_TAG_KEY);
      const undated = { ...older, latestLedger: undefined } as unknown as typeof older;
      ledger.taggedCode = UNKNOWN_CODE;
      server.close();
      let asked = 0;
      now.getLedgerEntries = async (...keys) => {
        // The check asks for the tag alone.
        if (keys.length > 1 || !isAboutTheTag(keys)) return server.rpc.getLedgerEntries(...keys);
        asked += 1;
        if (answer === "is refused") throw new Error("boom");
        return answer === "does not say its ledger" ? undated : older;
      };
      expect(flagged(await sweep(rpc, ALICE))).toEqual(["pool-code-unknown"]);
      expect(asked).toBe(answer === "is from an older ledger" ? 2 : 1);
    }
  );

  test("a tag that changed while the list was being read is a change too", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    const rpc = answering(server, async (...keys) => {
      const answer = await server.rpc.getLedgerEntries(...keys);
      if (isAboutTheTag(keys)) ledger.taggedCode = UNKNOWN_CODE;
      return answer;
    });
    await sweep(rpc, BOB);
    expect(ledger.taggedCode).toBe(UNKNOWN_CODE);
    expect(flagged(await sweep(rpc, ALICE))).toEqual(["pool-code-unknown"]);
  });

  test("a new code named and taken back in between is a change too", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, BOB);
    const readsEveryPool = async (): Promise<boolean> => {
      server.reset();
      await sweep(server.rpc, ALICE);
      return server.asked().has(pairIndexId(0));
    };
    expect(await readsEveryPool()).toBe(false);
    ledger.taggedCode = UNKNOWN_CODE;
    await server.rpc.getLedgerEntries(CODE_TAG_KEY);
    ledger.taggedCode = undefined;
    expect(await readsEveryPool()).toBe(true);
    expect(await readsEveryPool()).toBe(false);
  });

  test("a tag is a change too when nobody says which ledger wrote it last", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    const { rpc, now } = replaceable(server);
    await sweep(rpc, BOB);
    now.getLedgerEntries = async (...keys) => {
      const answer = await server.rpc.getLedgerEntries(...keys);
      const entries = answer.entries.map(({ key, val }) => ({ key, val }));
      return { ...answer, entries };
    };
    server.reset();
    expect(found(await sweep(rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
    expect(server.asked().has(pairIndexId(0))).toBe(true);
  });

  test("a tag that is no longer there is a change too", async () => {
    const server = ammRpc(smallLedger());
    await sweep(server.rpc, BOB);
    server.withheld.add(CODE_TAG_KEY.toXdr("base64"));
    const { unrecognizedPositions } = await sweep(server.rpc, ALICE);
    expect(unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-code-unknown"]);
  });

  test("an upgrade counts when it is of a listed pool, or of what lists them, and came after the list", async () => {
    const ledger = smallLedger();
    const [set] = ledger.tokenSets;
    for (const [contract, isListed] of [
      [set!.pools[1]!.address, true],
      [ROUTER, true],
      [FACTORY, true],
      [ledger.pairs[0]!.address, false],
      [randomContract(), false],
    ] as const) {
      const server = ammRpc(ledger);
      server.upgrade(contract);
      await sweep(server.rpc, ALICE);
      const readsEveryPool = async (): Promise<boolean> => {
        server.reset();
        expect(found(await sweep(server.rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
        return server.asked().has(pairIndexId(0));
      };
      expect(await readsEveryPool()).toBe(false);
      server.upgrade(contract);
      expect(await readsEveryPool()).toBe(isListed);
      expect(await readsEveryPool()).toBe(false);
    }
  });

  test("a list read partly before an upgrade is not taken as read after it", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    const pool = ledger.tokenSets[0]!.pools[1]!;
    let upgraded = false;
    const rpc = answering(server, async (...keys) => {
      const answer = await server.rpc.getLedgerEntries(...keys);
      if (!upgraded && keys.some((key) => key.toXdr("base64") === instanceId(pool.address))) {
        upgraded = true;
        pool.shareToken = randomContract();
        pool.shares = { [ALICE]: 21n };
      }
      return answer;
    });
    await sweep(rpc, BOB);
    expect(upgraded).toBe(true);
    const result = await sweep(rpc, ALICE);
    expect(result.positions).toContainEqual(
      expect.objectContaining({ contractAddress: pool.address, shareAmount: "21" })
    );
  });

  const upgradesOfOthers = (count: number, ledger: number) =>
    Array.from({ length: count }, () => codeChangeEvent(randomContract(), ledger));

  test("when the provider does not say what was upgraded, every pool is read, and the list is kept", async () => {
    const silences: Record<string, Rpc["getEvents"]> = {
      "it refuses": () => Promise.reject(new Error("boom")),
      "its page ends in the last ledger": async (ask) =>
        eventsAnswer(upgradesOfOthers(MAX_CODE_CHANGES, 3), 3, ask),
      "its node is behind": async (ask) => eventsAnswer([], 2, ask),
    };
    for (const [why, getEvents] of Object.entries(silences)) {
      const ledger = smallLedger();
      const server = ammRpc(ledger);
      const { rpc, now } = replaceable(server);
      await sweep(rpc, ALICE);
      server.pass(2);
      const readsEveryPool = async (): Promise<boolean> => {
        server.reset();
        await sweep(rpc, ALICE);
        return server.asked().has(pairIndexId(0));
      };
      // The read of every pool finds a gap, so it cannot replace the list.
      server.withheld.add(tokenSetId(0));
      now.getEvents = getEvents;
      expect({ why, all: await readsEveryPool() }).toEqual({ why, all: true });
      expect(setAside.at(-1)).toBe(
        "remembered pools read again on testnet: the provider did not say"
      );
      server.withheld.clear();
      now.getEvents = server.rpc.getEvents;
      expect({ why, all: await readsEveryPool() }).toEqual({ why, all: false });
    }
  });

  test.each(["contractId", "ledger"])(
    "a change that does not say its %s can be of any pool",
    async (field) => {
      const ledger = smallLedger();
      const server = ammRpc(ledger);
      const { rpc, now } = replaceable(server);
      await sweep(rpc, BOB);
      const pool = ledger.tokenSets[0]!.pools[1]!;
      Object.assign(pool, { shareToken: randomContract(), shares: { [ALICE]: 51n } });
      now.getEvents = async (ask) => {
        const answer = await server.rpc.getEvents(ask);
        const events = answer.events.map((event): typeof event => ({
          ...event,
          [field]: undefined,
        }));
        return { ...answer, events };
      };
      const result = await sweep(rpc, ALICE);
      expect(result.positions).toContainEqual(
        expect.objectContaining({ contractAddress: pool.address, shareAmount: "51" })
      );
      expect(found(result)).toEqual(await fresh(ledger, ALICE));
    }
  );

  test("a full page of changes counts for the ledgers before its last one", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    const { rpc, now } = replaceable(server);
    await sweep(rpc, ALICE);
    server.pass(2);
    const half = MAX_CODE_CHANGES / 2;
    const others = [...upgradesOfOthers(half, 2), ...upgradesOfOthers(half, 4)];
    now.getEvents = async (ask) => eventsAnswer(others, 5, ask);
    server.reset();
    expect(found(await sweep(rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
    expect(server.asked().has(pairIndexId(0))).toBe(false);
  });

  test("a list is used for as long as one call looks back over all of it", async () => {
    for (const [ledgersSince, isTooOld] of [
      [LEDGERS_PER_EVENTS_CALL - 1, false],
      [LEDGERS_PER_EVENTS_CALL, true],
    ] as const) {
      const ledger = smallLedger();
      const server = ammRpc(ledger, 700);
      const readsEveryPool = async (): Promise<boolean> => {
        server.reset();
        expect(found(await sweep(server.rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
        return server.asked().has(pairIndexId(0));
      };
      await sweep(server.rpc, BOB);
      server.pass(ledgersSince);
      expect(await readsEveryPool()).toBe(isTooOld);
      // Whoever used it found that it stands in the ledgers of today too.
      server.pass(ledgersSince);
      expect(await readsEveryPool()).toBe(isTooOld);
      const pool = ledger.tokenSets[0]!.pools[1]!;
      pool.shareToken = randomContract();
      pool.shares = { [ALICE]: 41n };
      expect(await readsEveryPool()).toBe(true);
    }
  });

  test("a provider that never says what was upgraded holds a sweep for a moment, not until its time is up", async () => {
    const ledger = smallLedger();
    const { rpc, now } = replaceable(ammRpc(ledger));
    const expected = await fresh(ledger, ALICE);
    await sweep(rpc, BOB);
    now.getEvents = () => new Promise(() => undefined);
    const clock = virtualTime();
    try {
      expect(found(await sweep(rpc, ALICE))).toEqual(expected);
      expect(clock.elapsed()).toBe(CODE_CHECK_TIMEOUT_MS);
    } finally {
      clock.restore();
    }
  });

  test("a ledger that closes before the balances are read is asked about too", async () => {
    for (const isUpgrade of [false, true]) {
      const ledger = smallLedger();
      const server = ammRpc(ledger);
      const { rpc, now, asks } = replaceable(server);
      await sweep(rpc, BOB);
      let close!: () => void;
      const closed = new Promise<void>((resolve) => (close = resolve));
      now.getEvents = async (ask) => {
        const before = await server.rpc.getEvents(ask);
        now.getEvents = server.rpc.getEvents;
        const pool = ledger.tokenSets[0]!.pools[1]!;
        if (isUpgrade)
          Object.assign(pool, { shareToken: randomContract(), shares: { [ALICE]: 61n } });
        server.close();
        close();
        return before;
      };
      now.getLedgerEntries = (...keys) => closed.then(() => server.rpc.getLedgerEntries(...keys));
      server.reset();
      expect(found(await sweep(rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
      expect(asks).toHaveLength(2);
      expect(server.asked().has(pairIndexId(0))).toBe(isUpgrade);
    }
  });

  test("a list does not stand when nobody says what that ledger changed", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    const { rpc, now, asks } = replaceable(server);
    await sweep(rpc, BOB);
    const pool = ledger.tokenSets[0]!.pools[1]!;
    let close!: () => void;
    const closed = new Promise<void>((resolve) => (close = resolve));
    now.getEvents = async (ask) => {
      const before = await server.rpc.getEvents(ask);
      now.getEvents = () => Promise.reject(new Error("boom"));
      Object.assign(pool, { shareToken: randomContract(), shares: { [ALICE]: 61n } });
      server.close();
      close();
      return before;
    };
    now.getLedgerEntries = (...keys) => closed.then(() => server.rpc.getLedgerEntries(...keys));
    const { positions } = await sweep(rpc, ALICE);
    expect(positions).toContainEqual(
      expect.objectContaining({ contractAddress: pool.address, shareAmount: "61" })
    );
    expect(asks).toHaveLength(2);
  });

  test("a change that was seen stays seen, whatever the next node leaves out", async () => {
    const server = ammRpc(smallLedger());
    const { rpc, now, asks } = replaceable(server);
    await sweep(rpc, BOB);
    server.upgrade(ROUTER);
    let close!: () => void;
    const closed = new Promise<void>((resolve) => (close = resolve));
    now.getEvents = async (ask) => {
      const changes = await server.rpc.getEvents(ask);
      now.getEvents = async (next) => ({ ...(await server.rpc.getEvents(next)), events: [] });
      server.close();
      close();
      return changes;
    };
    now.getLedgerEntries = (...keys) => closed.then(() => server.rpc.getLedgerEntries(...keys));
    server.reset();
    await sweep(rpc, BOB);
    expect(asks).toHaveLength(1);
    expect(server.asked().has(pairIndexId(0))).toBe(true);
  });

  /** The pool moves its shares to a new share token in the ledger after the one numbered 7. */
  const movedAtEight = () => {
    const ledger = smallLedger();
    const pool = ledger.tokenSets[0]!.pools[1]!;
    pool.shares = { [ALICE]: 71n };
    let behind = 0;
    const server = ammRpc(ledger, 7, () => behind);
    pool.shareToken = randomContract();
    server.close();
    const lag = (ledgers: number) => (behind = ledgers);
    return { ledger, pool, server, lag };
  };
  const held71 = (pool: Pool) =>
    expect.objectContaining({ contractAddress: pool.address, shareAmount: "71" });

  test("a list newer than the balances is not used for them", async () => {
    const { pool, server, lag } = movedAtEight();
    const { rpc, now } = replaceable(server);
    await sweep(rpc, BOB);
    // The node that says what was upgraded is not the one that lags.
    const tag = await server.rpc.getLedgerEntries(CODE_TAG_KEY);
    now.getEvents = async (ask) => eventsAnswer([codeChangeEvent(pool.address, 8)], 8, ask);
    now.getLedgerEntries = async (...keys) => {
      const isCheck = keys.length === 1 && ledgerKeyId(keys[0]!) === ledgerKeyId(CODE_TAG_KEY);
      return isCheck ? tag : server.rpc.getLedgerEntries(...keys);
    };
    lag(1);
    expect((await sweep(rpc, ALICE)).positions).toContainEqual(held71(pool));
  });

  test("nor when other answers are as new as it is", async () => {
    const { pool, server, lag } = movedAtEight();
    const { rpc, now } = replaceable(server);
    await sweep(rpc, BOB);
    let late = 0;
    now.getLedgerEntries = async (...keys) => {
      const ids = keys.map(ledgerKeyId);
      const isBalance = ids.includes(balanceId(pool.shareToken!, ALICE));
      // With nothing fetched ahead, the balances come in a call of their own.
      if (isBalance && ids.includes(instanceId(FACTORY))) throw new Error("boom");
      lag(isBalance && late++ === 0 ? 1 : 0);
      return server.rpc.getLedgerEntries(...keys);
    };
    expect((await sweep(rpc, ALICE)).positions).toContainEqual(held71(pool));
    expect(late).toBeGreaterThan(0);
  });

  test("nor is one with parts newer than the balances", async () => {
    const { pool, server, lag } = movedAtEight();
    const { rpc, now } = replaceable(server);
    // The list is of ledger 7 but for that pool, which it has as it is in ledger 8.
    now.getLedgerEntries = (...keys) => {
      lag(keys.some((key) => key.toXdr("base64") === instanceId(pool.address)) ? 0 : 1);
      return server.rpc.getLedgerEntries(...keys);
    };
    await sweep(rpc, BOB);
    expect(new Set(server.ledgers().values())).toEqual(new Set([7, 8]));
    now.getLedgerEntries = server.rpc.getLedgerEntries;
    lag(1);
    expect((await sweep(rpc, ALICE)).positions).toContainEqual(held71(pool));
  });

  test.each(["the provider says it", "only the pool the account holds shows it"])(
    "an outdated list is not tried again, though the read that followed could not replace it: %s",
    async (sign) => {
      const ledger = smallLedger();
      const server = ammRpc(ledger);
      const { rpc, now, asks } = replaceable(server);
      await sweep(rpc, ALICE);
      if (sign === "the provider says it") {
        server.upgrade(ROUTER);
      } else {
        ledger.tokenSets[0]!.pools[0]!.code = UNKNOWN_CODE;
        now.getEvents = async (ask) => ({ ...(await server.rpc.getEvents(ask)), events: [] });
      }
      server.withheld.add(pairIndexId(0));
      await sweep(rpc, ALICE);
      expect(asks.length).toBeGreaterThan(0);
      asks.length = 0;
      await sweep(rpc, ALICE);
      expect(asks).toEqual([]);
    }
  );

  test("it asks for the changes of code the network recorded since the list, and for no other event", async () => {
    const { rpc, asks } = replaceable(ammRpc(smallLedger(), 41));
    await sweep(rpc, ALICE);
    expect(asks).toEqual([]);
    await sweep(rpc, ALICE);
    const topic = xdr.ScVal.scvSymbol("executable_update").toXdr("base64");
    expect(asks).toEqual([
      { startLedger: 41, filters: [{ type: "system", topics: [[topic, "**"]] }], limit: 1_000 },
    ]);
  });

  test("pools found since the list was read are remembered with it, and only until it expires", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    const start = Date.now();
    setSystemTime(start);
    await sweep(server.rpc, ALICE);
    ledger.pairs.push(newPair({ [ALICE]: 3n }));
    ledger.tokenSets[1]!.pools.push(newPool({ [ALICE]: 13n }));
    setSystemTime(start + POOL_CATALOGUE_TTL_MS - 1);
    expect((await sweep(server.rpc, ALICE)).positions).toHaveLength(4);
    // The next one still asks ahead for what this one had to.
    await sweep(server.rpc, ALICE);
    server.reset();
    const result = await sweep(server.rpc, ALICE);
    expect(found(result)).toEqual(await fresh(ledger, ALICE));
    expect(server.asked().has(poolMapId(ledger.tokenSets[0]!.tokens))).toBe(false);
    setSystemTime(start + POOL_CATALOGUE_TTL_MS);
    server.reset();
    await sweep(server.rpc, ALICE);
    expect(server.asked().has(pairIndexId(0))).toBe(true);
  });

  test("an upgrade in the ledger the list was read in, or later, is seen after new pools were added to it", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    await sweep(server.rpc, BOB);
    ledger.tokenSets[1]!.pools.push(newPool());
    await sweep(server.rpc, BOB);
    const pool = ledger.tokenSets[0]!.pools[1]!;
    pool.shareToken = randomContract();
    pool.shares = { [ALICE]: 8n };
    expect(found(await sweep(server.rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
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

  /** A provider that says there was no upgrade when there was. */
  const unaware = (server: ReturnType<typeof ammRpc>): Rpc =>
    fakeRpcServer({
      getLedgerEntries: (...keys) => server.rpc.getLedgerEntries(...keys),
      getEvents: async (ask) => ({ ...(await server.rpc.getEvents(ask)), events: [] }),
    });

  test("a held pool upgraded to code the registry does not know is flagged at once", async () => {
    for (const set of [0, 1]) {
      const ledger = smallLedger();
      const pool = ledger.tokenSets[set]!.pools[0]!;
      pool.shares = { [ALICE]: 11n };
      for (const rpcOf of [unaware, (server: ReturnType<typeof ammRpc>) => server.rpc]) {
        const code = pool.code;
        const rpc = rpcOf(ammRpc(ledger));
        await sweep(rpc, ALICE);
        pool.code = UNKNOWN_CODE;
        const result = await sweep(rpc, ALICE);
        expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-code-unknown"]);
        expect(found(result)).toEqual(await fresh(ledger, ALICE));
        pool.code = code;
      }
    }
  });

  test.each([
    ["one that named its share token", randomContract()],
    ["one that named none", null],
  ])(
    "a pool whose code the registry does not know is read again every time: %s",
    async (_, named) => {
      const ledger = smallLedger();
      const pool = ledger.tokenSets[0]!.pools[1]!;
      pool.code = UNKNOWN_CODE;
      pool.shareToken = named;
      const rpc = unaware(ammRpc(ledger));
      await sweep(rpc, ALICE);
      // Code nobody has checked may move its shares with no upgrade.
      pool.shareToken = randomContract();
      pool.shares = { [ALICE]: 77n };
      const result = await sweep(rpc, ALICE);
      expect(result.unrecognizedPositions.map((u) => u.reason)).toEqual([
        expect.stringContaining("holds 77 shares"),
      ]);
      expect(found(result)).toEqual(await fresh(ledger, ALICE));
    }
  );

  test("a held pool that no longer names the remembered share token is swept again in full", async () => {
    const ledger = smallLedger();
    const rpc = unaware(ammRpc(ledger));
    await sweep(rpc, ALICE);
    const pool = ledger.tokenSets[0]!.pools[0]!;
    const before = pool.shareToken!;
    pool.shareToken = randomContract();
    pool.shares = { [ALICE]: 99n };
    // The old token still holds a balance, so the remembered pool still looks held.
    ledger.pairs.push({ address: before, code: UNKNOWN_CODE, shares: { [ALICE]: 11n } });
    const result = await sweep(rpc, ALICE);
    expect(found(result)).toEqual(await fresh(ledger, ALICE));
    expect(result.positions).toContainEqual(
      expect.objectContaining({ contractAddress: pool.address, shareAmount: "99" })
    );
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
      [CODE_TAG_KEY.toXdr("base64"), "pool-code-unknown"],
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
    const rpc = answering(server, async (...keys) => {
      const answer = await server.rpc.getLedgerEntries(...keys);
      const raw = keys.map((key) => Buffer.from(key.toXdr()));
      if (names.some((name) => raw.some((key) => key.includes(name)))) await released;
      return answer;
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
    // A list with a gap is not kept, so every one of these has to read all the pools.
    server.withheld.add(tokenSetId(0));
    let running = 0;
    let most = 0;
    const rpc = answering(server, async (...keys) => {
      // One turn of the event loop, so a sweep that just ended has been counted out.
      await new Promise((resolve) => setImmediate(resolve));
      if (asks(keys, instanceId(FACTORY))) most = Math.max(most, ++running);
      return server.rpc.getLedgerEntries(...keys);
    });
    for (let round = 0; round < 2; round++) {
      await Promise.all(newAccounts(6).map((a) => sweep(rpc, a).then(() => (running -= 1))));
    }
    expect(running).toBe(0);
    expect(most).toBe(2);
  });

  test("of the first ones, two read the lists and the others use them", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    let listed = 0;
    const rpc = answering(server, async (...keys) => {
      if (asks(keys, pairIndexId(0))) listed += 1;
      return server.rpc.getLedgerEntries(...keys);
    });
    const accounts = [...newAccounts(5), ALICE, BOB];
    const results = await Promise.all(accounts.map((account, i) => sweep(rpc, account, i > 3)));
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
      const rpc = answering(server, async (...keys) => {
        times = times.map((count, i) => count + (asks(keys, lists[i]!) ? 1 : 0));
        return server.rpc.getLedgerEntries(...keys);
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

  test("a sweep with a gap leaves the list another one read meanwhile in use", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    let times = 0;
    const rpc = answering(server, (...keys) => {
      const gap = asks(keys, tokenSetId(0)) && ++times === 2 ? tokenSetId(0) : null;
      return server.rpc.getLedgerEntries(...keys.filter((key) => key.toXdr("base64") !== gap));
    });
    const [whole, gapped] = await Promise.all([sweep(rpc, ALICE), sweep(rpc, BOB)]);
    expect(whole.unrecognizedPositions).toEqual([]);
    expect(gapped.unrecognizedPositions).toHaveLength(1);
    server.reset();
    expect(found(await sweep(rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
    expect(server.asked().has(pairIndexId(0))).toBe(false);
  });

  test("one whose list turned out to be outdated leaves in use the one another has read since", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    const [slow] = newAccounts(1);
    const { rpc, release } = holding(server, [slow!]);
    await sweep(rpc, ALICE);
    server.upgrade(ledger.tokenSets[0]!.pools[0]!.address);
    const late = sweep(rpc, slow!);
    await settle();
    await sweep(rpc, ALICE);
    server.withheld.add(tokenSetId(0));
    release();
    expect((await late).unrecognizedPositions).toHaveLength(1);
    server.withheld.clear();
    server.reset();
    await sweep(rpc, ALICE);
    expect(server.asked().has(pairIndexId(0))).toBe(false);
  });

  test("a list that expired while one waited is not used", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    let refusing = false;
    let refuse!: () => void;
    const held = new Promise<void>((resolve) => (refuse = resolve));
    const rpc = answering(server, async (...keys) => {
      if (!refusing) return server.rpc.getLedgerEntries(...keys);
      await held;
      throw new Error("boom");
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
    const rpc = answering(server, async (...keys) => {
      const raw = keys.map((key) => Buffer.from(key.toXdr()));
      const account = names.findIndex((name) => raw.some((key) => key.includes(name)));
      if (account >= 0) {
        readers.set(account, (readers.get(account) ?? new Set()).add(currentRequestId()));
      }
      return server.rpc.getLedgerEntries(...keys);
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
    const rpc = answering(server, async (...keys) => {
      if (refusing) throw new Error("boom");
      return server.rpc.getLedgerEntries(...keys);
    });
    for (const buildsNothing of [false, true]) {
      expireLists();
      refusing = true;
      const refused = newAccounts(3).map((account) => sweep(rpc, account, buildsNothing));
      const outcomes = await Promise.allSettled(refused);
      expect(outcomes.map(({ status }) => status)).toEqual(Array(3).fill("rejected"));
      refusing = false;
      expect(found(await sweep(rpc, ALICE, buildsNothing))).toEqual(await fresh(ledger, ALICE));
    }
  });

  test("one that starts over because its list was outdated waits for its turn too", async () => {
    const ledger = smallLedger();
    const server = ammRpc(ledger);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let listed = 0;
    let says = true;
    const rpc = fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        if (asks(keys, pairIndexId(0)) && ++listed > 1) await released;
        return server.rpc.getLedgerEntries(...keys);
      },
      getEvents: (ask) => (says ? server.rpc.getEvents(ask) : Promise.reject(new Error("boom"))),
    });
    await sweep(rpc, ALICE);
    // Told nothing of upgrades, these two read every pool, and the list stays for the others.
    says = false;
    const others = newAccounts(2).map((account) => sweep(rpc, account));
    await settle();
    expect(listed).toBe(3);
    says = true;
    moveShares(ledger, [ALICE]);
    server.reset();
    const late = sweep(rpc, ALICE);
    await settle();
    expect(server.asked().has(balanceId(ledger.pairs[1]!.address, ALICE))).toBe(true);
    expect(listed).toBe(3);
    release();
    await Promise.all(others);
    expect(found(await late)).toEqual(await fresh(ledger, ALICE));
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
    fc.record({ kind: fc.constant("poolShareToken" as const), index, amount }),
    fc.record({ kind: fc.constant("taggedCode" as const), code }),
    fc.record({ kind: fc.constant("sweep" as const), buildsNothing: fc.boolean() })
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
        else if (step.kind === "poolShareToken") {
          const pool = at(
            pools().filter((pool) => pool.shareToken !== null),
            step.index
          );
          pool.shareToken = randomContract();
          pool.shares = { [ALICE]: step.amount };
        } else if (step.kind === "taggedCode") ledger.taggedCode = step.code;
        else await sweep(server.rpc, BOB, step.buildsNothing);
      }
      expect(found(await sweep(server.rpc, ALICE))).toEqual(await fresh(ledger, ALICE));
    }),
    { numRuns: 200 }
  );
});

test("however far apart its nodes are, what a provider answers under a remembered list is what one ledger held", async () => {
  const index = fc.nat({ max: 50 });
  const code = fc.constantFrom(CONSTANT_CODE, STABLE_CODE, UNKNOWN_CODE);
  const change = fc.oneof(
    fc.record({ kind: fc.constant("nothing" as const) }),
    fc.record({ kind: fc.constant("poolCode" as const), index, code }),
    fc.record({ kind: fc.constant("poolShareToken" as const), index }),
    fc.record({ kind: fc.constant("taggedCode" as const), code })
  );
  const lags = fc.array(fc.nat({ max: 2 }), { minLength: 1, maxLength: 5 });
  const tag = externalRefTagKey(CODE_OWNER, CODE_TAG).toXdr("base64");
  let compared = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.record({ change, lags }), { minLength: 2, maxLength: 8 }),
      async (steps) => {
        const ledger = smallLedger();
        const pools = ledger.tokenSets.flatMap((set) => set.pools);
        pools.forEach((pool, i) => (pool.shares = { [ALICE]: BigInt(i + 1) }));
        const movable = pools.filter((pool) => pool.shareToken !== null);
        let late = [0];
        let answered = 0;
        const server = ammRpc(ledger, 1, () => late[answered++ % late.length]!);
        const heldIn = new Map([[1, structuredClone(ledger)]]);
        for (const step of steps) {
          const { change } = step;
          // Every account keeps its amounts, so only where they are kept tells two ledgers apart.
          if (change.kind === "taggedCode") ledger.taggedCode = change.code;
          else if (change.kind !== "nothing") {
            const pool = movable[change.index % movable.length]!;
            if (change.kind === "poolCode") pool.code = change.code;
            else pool.shareToken = randomContract();
          }
          heldIn.set(server.close(), structuredClone(ledger));
          late = step.lags;
          server.reset();
          const result = await sweep(server.rpc, ALICE);
          if (server.asked().has(pairIndexId(0))) continue;
          // What names the codes is only looked at to tell whether the list stands.
          const answers = [...server.ledgers()].filter(([id]) => id !== tag);
          const newest = heldIn.get(Math.max(...answers.map(([, ledger]) => ledger)))!;
          expect(found(result)).toEqual(await fresh(newest, ALICE));
          compared += 1;
        }
      }
    ),
    { numRuns: 200 }
  );
  expect(compared).toBeGreaterThan(100);
});
