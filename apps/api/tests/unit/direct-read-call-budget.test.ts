import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import * as contractRegistry from "@/lib/contract-registry";
import { entriesForNetwork, type ContractRegistryEntry } from "@/lib/contract-registry";
import { PHOENIX_BLENDED_VERSION } from "@/lib/defi-exits/phoenix";
import {
  aquariusTokensHash,
  detectDefiPositionsViaDirectRead,
  LEDGER_KEYS_PER_CALL,
  POOL_CATALOGUE_TTL_MS,
  variantVal,
} from "@/lib/defi-positions/testnet-direct-read";
import {
  DEGRADED_SOURCE,
  DEGRADED_SOURCE_CONFIRMED,
  resolveDefiPositions,
} from "@/lib/defi-positions/resolve-defi-positions";
import {
  assessDefiPositionsGate,
  DEFI_POSITIONS_UNAVAILABLE_CODE,
} from "@/lib/defi-positions/positions-gate";
import {
  contractDataEntry,
  contractInstanceEntry,
  mockRpc,
  structVal,
} from "./fixtures/testnet-direct-read-helpers";
import { fakeRpcServer } from "../support/rpc-server";
import { fakeFetch } from "../support/fetch";

const USER = Keypair.random().publicKey();
const SOROSWAP_PAIRS = 221;
const AQUARIUS_SETS = 343;
const AQUARIUS_DOUBLE_SETS = 49;
const FXDAO_CURRENCIES = ["EUR", "GBP", "USD"];

const randomContract = (): string =>
  StrKey.encodeContract(StrKey.decodeEd25519PublicKey(Keypair.random().publicKey()));
const addr = (a: string): xdr.ScVal => new Address(a).toScVal();
const sym = (s: string): xdr.ScVal => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(s)]);
const u128 = (n: number): xdr.ScVal =>
  xdr.ScVal.scvU128(new xdr.Uint128Parts({ hi: 0n, lo: BigInt(n) }));

const MAINNET = entriesForNetwork("mainnet");
const only = (protocol: string, kind: string, version?: string): ContractRegistryEntry[] =>
  MAINNET.filter(
    (e) => e.protocol === protocol && e.kind === kind && (!version || e.version === version)
  );

/**
 * The bundled mainnet registry on a ledger shaped like mainnet's: every probed contract live on
 * its pinned code, every Phoenix pool naming a share token and its stake contract, a Soroswap
 * factory of 221 pairs and an Aquarius router of 343 token sets holding 392 pools. The account
 * holds nothing, so a sweep that completes confirms an empty result.
 */
function mainnetShapedLedger() {
  const entries = MAINNET.filter((e) => e.wasmHash !== null).map((e) => {
    if (e.protocol === "soroswap" && e.kind === "factory") {
      return contractInstanceEntry(e.address, e.wasmHash!, [
        [sym("TotalPairs"), xdr.ScVal.scvU32(SOROSWAP_PAIRS)],
      ]);
    }
    if (e.protocol === "aquarius" && e.kind === "router") {
      return contractInstanceEntry(e.address, e.wasmHash!, [
        [sym("TokensSetCounter"), u128(AQUARIUS_SETS)],
        [sym("PoolCounter"), u128(AQUARIUS_SETS + AQUARIUS_DOUBLE_SETS)],
      ]);
    }
    if (e.protocol === "fxdao") {
      const names = FXDAO_CURRENCIES.map((name) => xdr.ScVal.scvSymbol(name));
      return contractInstanceEntry(
        e.address,
        e.wasmHash!,
        names.map((name) => [variantVal("Currency", name), name])
      );
    }
    return contractInstanceEntry(e.address, e.wasmHash!);
  });
  const stakes = only("phoenix", "stake");
  only("phoenix", "pool").forEach((pool, i) => {
    entries.push(
      contractDataEntry(
        pool.address,
        xdr.ScVal.scvSymbol("CONFIG"),
        structVal({
          share_token: addr(randomContract()),
          // The blended pool code has no staking and names itself as its stake contract.
          stake_contract: addr(
            pool.version === PHOENIX_BLENDED_VERSION
              ? pool.address
              : stakes[i % stakes.length]!.address
          ),
          token_a: addr(randomContract()),
          token_b: addr(randomContract()),
        })
      )
    );
  });
  const factory = only("soroswap", "factory")[0]!.address;
  for (let i = 0; i < SOROSWAP_PAIRS; i++) {
    entries.push(
      contractDataEntry(
        factory,
        variantVal("PairAddressesNIndexed", xdr.ScVal.scvU32(i)),
        addr(randomContract())
      )
    );
  }
  const router = only("aquarius", "router")[0]!.address;
  const poolHash = only("aquarius", "pool", "constant_product")[0]!.wasmHash!;
  for (let i = 0; i < AQUARIUS_SETS; i++) {
    const tokens = [randomContract(), randomContract()];
    const pools = Array.from({ length: i < AQUARIUS_DOUBLE_SETS ? 2 : 1 }, randomContract);
    entries.push(
      contractDataEntry(
        router,
        variantVal("TokensSet", u128(i)),
        xdr.ScVal.scvVec(tokens.map(addr))
      ),
      contractDataEntry(
        router,
        variantVal("TokensSetPools", xdr.ScVal.scvBytes(aquariusTokensHash(tokens))),
        xdr.ScVal.scvMap(
          pools.map(
            (pool, j) =>
              new xdr.ScMapEntry({
                key: xdr.ScVal.scvBytes(Buffer.alloc(32, j + 1)),
                val: structVal({ address: addr(pool), pool_type: xdr.ScVal.scvU32(1) }),
              })
          )
        )
      ),
      ...pools.map((pool) =>
        contractInstanceEntry(pool, poolHash, [
          [sym("TokenA"), addr(tokens[0]!)],
          [sym("TokenB"), addr(tokens[1]!)],
          [sym("TokenShare"), addr(randomContract())],
        ])
      )
    );
  }
  return mockRpc(entries);
}

const rateLimited = (): Error =>
  Object.assign(new Error("Request failed with status code 429"), { response: { status: 429 } });

/** Answers until `budget` calls have been made in this window, then refuses like a 429. Notes the
 *  keys each call asks for and the entries its answer brings. */
function budgetedRpc(budget: number) {
  const inner = mainnetShapedLedger();
  const sizes: number[] = [];
  const brought: number[] = [];
  const rpc = fakeRpcServer({
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      sizes.push(keys.length);
      if (sizes.length > budget) throw rateLimited();
      const answer = await inner.getLedgerEntries(...keys);
      brought.push(answer.entries.length);
      return answer;
    },
    getEvents: (ask) => inner.getEvents(ask),
  });
  return { rpc, sizes, brought };
}

const NOT_TRACKED = { positions: [], source: "not-tracked", timestamp: null, queryKeys: {} };

function resolveOnMainnet(rpc: ReturnType<typeof fakeRpcServer>) {
  return resolveDefiPositions(USER, "mainnet", {
    octopos: {
      baseUrl: "https://octopos.example",
      fetch: fakeFetch(() => new Response(JSON.stringify(NOT_TRACKED), { status: 200 })),
    },
    directRead: { rpc },
  });
}

beforeEach(() => {
  spyOn(contractRegistry, "isRegistryFresh").mockReturnValue(true);
});

afterEach(() => {
  mock.restore();
  setSystemTime();
});

test("a first mainnet-shaped sweep merges its reads into 12 calls, none above the key cap", async () => {
  const { rpc, sizes } = budgetedRpc(Infinity);
  const result = await detectDefiPositionsViaDirectRead(USER, "mainnet", { rpc });
  expect(result.unrecognizedPositions).toEqual([]);
  expect(result.positions).toEqual([]);
  expect(sizes).toHaveLength(12);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(LEDGER_KEYS_PER_CALL);
  const pools = AQUARIUS_SETS + AQUARIUS_DOUBLE_SETS;
  const phoenix = only("phoenix", "pool").length;
  const blendPools = only("blend", "pool");
  // A backstop is asked about every registered pool of its version.
  const deposits = only("blend", "backstop").flatMap((backstop) =>
    blendPools.filter((pool) => pool.version === backstop.version)
  ).length;
  const probed = MAINNET.filter(
    (e) =>
      !(e.kind === "pair" || (e.protocol === "aquarius" && e.kind === "pool")) &&
      !(
        (e.kind === "factory" || e.kind === "router") &&
        !(e.protocol === "soroswap" && e.kind === "factory") &&
        !(e.protocol === "aquarius" && e.kind === "router")
      )
  ).length;
  const keys =
    probed +
    (2 * blendPools.length + deposits + phoenix + FXDAO_CURRENCIES.length) +
    (2 * phoenix + SOROSWAP_PAIRS + AQUARIUS_SETS) +
    (SOROSWAP_PAIRS + AQUARIUS_SETS) +
    pools +
    pools;
  expect(sizes.reduce((a, b) => a + b, 0)).toBe(keys);
});

test("the sweeps after it ask for everything at once: 4 calls, 11 once the pools are read again", async () => {
  const { rpc, sizes } = budgetedRpc(Infinity);
  const callsOf = async (): Promise<number> => {
    sizes.length = 0;
    const account = Keypair.random().publicKey();
    const result = await detectDefiPositionsViaDirectRead(account, "mainnet", { rpc });
    expect(result.positions).toEqual([]);
    expect(result.unrecognizedPositions).toEqual([]);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(LEDGER_KEYS_PER_CALL);
    return sizes.length;
  };
  await callsOf();
  expect(await callsOf()).toBe(4);
  expect(await callsOf()).toBe(4);
  setSystemTime(Date.now() + POOL_CATALOGUE_TTL_MS);
  expect(await callsOf()).toBe(11);
  expect(await callsOf()).toBe(4);
});

test("the contracts every sweep finds are spread over those 4 calls", async () => {
  const { rpc, brought } = budgetedRpc(Infinity);
  const sweep = () =>
    detectDefiPositionsViaDirectRead(Keypair.random().publicKey(), "mainnet", { rpc });
  await sweep();
  brought.length = 0;
  await sweep();
  expect(brought).toHaveLength(4);
  expect(Math.min(...brought)).toBeGreaterThan(10);
  expect(Math.max(...brought) - Math.min(...brought)).toBeLessThanOrEqual(3);
});

test("a sweep that fetches ahead turns no key into text twice", async () => {
  const { rpc } = budgetedRpc(Infinity);
  const sweep = () =>
    detectDefiPositionsViaDirectRead(Keypair.random().publicKey(), "mainnet", { rpc });
  await sweep();
  const toText = spyOn(xdr.LedgerKey.prototype, "toXdr");
  for (const passed of [0, POOL_CATALOGUE_TTL_MS]) {
    setSystemTime(Date.now() + passed);
    toText.mockClear();
    await sweep();
    const times = new Map<unknown, number>();
    for (const key of toText.mock.contexts) times.set(key, (times.get(key) ?? 0) + 1);
    expect(times.size).toBeGreaterThan(1_000);
    expect(Math.max(...times.values())).toBe(1);
  }
});

test("under a call budget the merged sweep completes and confirms the account", async () => {
  const { rpc, sizes } = budgetedRpc(20);
  const result = await resolveOnMainnet(rpc);
  expect(sizes.length).toBeLessThanOrEqual(20);
  expect(result.source).toBe(DEGRADED_SOURCE_CONFIRMED);
  expect(result.unrecognizedPositions).toEqual([]);
});

test("a sweep refused partway degrades, and the positions gate still blocks", async () => {
  const { rpc, sizes } = budgetedRpc(8);
  const result = await resolveOnMainnet(rpc);
  expect(sizes.length).toBeGreaterThan(8);
  expect(result.source).toBe(DEGRADED_SOURCE);
  expect(result.positions).toEqual([]);
  expect(result.timestamp).toBeNull();
  const blockers = assessDefiPositionsGate(result, new Date(), 0);
  expect(blockers.map((b) => b.code)).toContain(DEFI_POSITIONS_UNAVAILABLE_CODE);
});

test("a sweep whose first call is refused degrades without reporting anything", async () => {
  const { rpc, sizes } = budgetedRpc(0);
  const result = await resolveOnMainnet(rpc);
  expect(sizes).toHaveLength(1);
  expect(result.source).toBe(DEGRADED_SOURCE);
  expect(result.positions).toEqual([]);
  expect(assessDefiPositionsGate(result, new Date(), 0).map((b) => b.code)).toContain(
    DEFI_POSITIONS_UNAVAILABLE_CODE
  );
});
