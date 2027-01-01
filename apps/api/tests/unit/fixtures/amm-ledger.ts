import { Keypair, StrKey, xdr, type rpc as rpcTypes } from "@stellar/stellar-sdk";
import type { ContractRegistryEntry } from "@/lib/contract-registry";
import {
  addressVal,
  aquariusTokensHash,
  variantVal,
} from "@/lib/defi-positions/testnet-direct-read";
import { fakeRpcServer } from "../../support/rpc-server";
import {
  codeChangeEvent,
  contractDataEntry,
  contractInstanceEntry,
  eventsAnswer,
  executableTagEntry,
  externalRefInstanceEntry,
  i128Val,
  mockRpc,
  poolUserVal,
  structVal,
} from "./testnet-direct-read-helpers";

/** A Soroswap factory and an Aquarius router whose pools a test can change between two sweeps. */

export const randomContract = (): string =>
  StrKey.encodeContract(StrKey.decodeEd25519PublicKey(Keypair.random().publicKey()));

export const FACTORY = randomContract();
export const ROUTER = randomContract();
/** The mainnet router's code, which is known to raise its counter with every pool it creates. */
const ROUTER_CODE = "b369fb31aea78d4bae7678405b1b46fe6349ea1b9997cf643fb23ffe72865442";
/** One the registry accepts, and that nobody has seen create a pool. */
export const NEXT_ROUTER_CODE = "2".repeat(64);
export const PAIR_CODE = "a".repeat(64);
export const CONSTANT_CODE = "b".repeat(64);
export const STABLE_CODE = "c".repeat(64);
/** Named by the pools through an external reference, as on the network. */
export const CONCENTRATED_CODE = "d".repeat(64);
export const CODE_OWNER = randomContract();
export const CODE_TAG = "amm.concentrated";
/** Another tag of the same owner, for the stable pools that take their code from it. */
export const STABLE_TAG = "amm.stable";
export const TAGGED_STABLE_CODE = "f".repeat(64);
export const UNKNOWN_CODE = "e".repeat(64);

type Shares = Record<string, bigint>;

export interface Pair {
  address: string;
  code: string;
  shares: Shares;
}

export interface Pool {
  address: string;
  code: string;
  /** Null for a concentrated pool, which has none. */
  shareToken: string | null;
  /** In a concentrated pool, the liquidity of each account's one range. */
  shares: Shares;
}

export interface TokenSet {
  tokens: [string, string];
  pools: Pool[];
}

export interface AmmLedger {
  pairs: Pair[];
  tokenSets: TokenSet[];
  /** `ROUTER_CODE` when absent. */
  routerCode?: string;
  /** How many pools the router says it created: the ones listed when absent, nothing when null. */
  poolsCreated?: number | null;
  /** The code `CODE_TAG` names, `CONCENTRATED_CODE` when absent. */
  taggedCode?: string;
  /** The code `STABLE_TAG` names, `TAGGED_STABLE_CODE` when absent. */
  taggedStableCode?: string;
}

export const newPair = (shares: Shares = {}): Pair => ({
  address: randomContract(),
  code: PAIR_CODE,
  shares,
});

export const newPool = (shares: Shares = {}, code = CONSTANT_CODE): Pool => ({
  address: randomContract(),
  code,
  shareToken: code === CONCENTRATED_CODE ? null : randomContract(),
  shares,
});

export const newTokenSet = (...pools: Pool[]): TokenSet => ({
  tokens: [randomContract(), randomContract()],
  pools,
});

const registered = (
  protocol: "soroswap" | "aquarius",
  kind: ContractRegistryEntry["kind"],
  address: string,
  wasmHash: string,
  version: string
): ContractRegistryEntry => ({
  network: "testnet",
  protocol,
  kind,
  address,
  wasmHash,
  version,
  label: "test fixture",
  verifiedLive: true,
});

export const AMM_REGISTRY: ContractRegistryEntry[] = [
  registered("soroswap", "factory", FACTORY, "1".repeat(64), "v1"),
  registered("soroswap", "pair", randomContract(), PAIR_CODE, "v1"),
  {
    ...registered("aquarius", "router", ROUTER, ROUTER_CODE, "v1"),
    announcedWasmHash: NEXT_ROUTER_CODE,
    announcedVerifiedBy: "test fixture",
  },
  registered("aquarius", "pool", randomContract(), CONSTANT_CODE, "constant_product"),
  registered("aquarius", "pool", randomContract(), STABLE_CODE, "stable"),
  {
    ...registered("aquarius", "pool", randomContract(), CONCENTRATED_CODE, "concentrated"),
    executableOwner: CODE_OWNER,
    executableTag: CODE_TAG,
  },
  {
    ...registered("aquarius", "pool", randomContract(), TAGGED_STABLE_CODE, "stable"),
    executableOwner: CODE_OWNER,
    executableTag: STABLE_TAG,
  },
];

const sym = (name: string): xdr.ScVal => variantVal(name);
const u128 = (n: number): xdr.ScVal =>
  xdr.ScVal.scvU128(new xdr.Uint128Parts({ hi: 0n, lo: BigInt(n) }));

const balancesOf = (token: string, shares: Shares) =>
  Object.entries(shares).map(([account, amount]) =>
    contractDataEntry(token, variantVal("Balance", addressVal(account)), i128Val(amount))
  );

/** An account that withdrew everything from a concentrated pool keeps an empty entry there. */
const rangesOf = (pool: string, liquidity: Shares) =>
  Object.entries(liquidity).map(([account, amount]) =>
    contractDataEntry(
      pool,
      variantVal("User", addressVal(account)),
      poolUserVal(amount, amount === 0n ? [] : [[-600, 600]])
    )
  );

function poolInstance({ address, code, shareToken }: Pool, tokens: [string, string]) {
  if (code === CONCENTRATED_CODE) {
    return externalRefInstanceEntry(address, CODE_OWNER, CODE_TAG, [
      [sym("Token0"), addressVal(tokens[0])],
      [sym("Token1"), addressVal(tokens[1])],
    ]);
  }
  const storage: Array<[xdr.ScVal, xdr.ScVal]> = [
    [sym("TokenA"), addressVal(tokens[0])],
    [sym("TokenB"), addressVal(tokens[1])],
  ];
  if (shareToken !== null) storage.push([sym("TokenShare"), addressVal(shareToken)]);
  return code === TAGGED_STABLE_CODE
    ? externalRefInstanceEntry(address, CODE_OWNER, STABLE_TAG, storage)
    : contractInstanceEntry(address, code, storage);
}

function poolsCreatedIn({ tokenSets, poolsCreated }: AmmLedger): number | null {
  const listed = tokenSets.reduce((total, { pools }) => total + pools.length, 0);
  return poolsCreated === undefined ? listed : poolsCreated;
}

/** The ledgers that last wrote the router's counts and each of the tags. */
interface Written {
  counts: number;
  tag: number;
  stableTag: number;
}

function entriesOf(ledger: AmmLedger, written: Written) {
  const { pairs, tokenSets, taggedCode = CONCENTRATED_CODE, routerCode = ROUTER_CODE } = ledger;
  const created = poolsCreatedIn(ledger);
  const router = contractInstanceEntry(ROUTER, routerCode, [
    [sym("TokensSetCounter"), u128(tokenSets.length)],
    ...(created === null ? [] : [[sym("PoolCounter"), u128(created)] as [xdr.ScVal, xdr.ScVal]]),
  ]);
  return [
    {
      ...executableTagEntry(CODE_OWNER, CODE_TAG, taggedCode),
      lastModifiedLedgerSeq: written.tag,
    },
    {
      ...executableTagEntry(CODE_OWNER, STABLE_TAG, ledger.taggedStableCode ?? TAGGED_STABLE_CODE),
      lastModifiedLedgerSeq: written.stableTag,
    },
    contractInstanceEntry(FACTORY, "1".repeat(64), [
      [sym("TotalPairs"), xdr.ScVal.scvU32(pairs.length)],
    ]),
    { ...router, lastModifiedLedgerSeq: written.counts },
    ...pairs.flatMap((pair, i) => [
      contractDataEntry(
        FACTORY,
        variantVal("PairAddressesNIndexed", xdr.ScVal.scvU32(i)),
        addressVal(pair.address)
      ),
      contractInstanceEntry(pair.address, pair.code),
      ...balancesOf(pair.address, pair.shares),
    ]),
    ...tokenSets.flatMap(({ tokens, pools }, i) => [
      contractDataEntry(
        ROUTER,
        variantVal("TokensSet", u128(i)),
        xdr.ScVal.scvVec(tokens.map(addressVal))
      ),
      contractDataEntry(
        ROUTER,
        variantVal("TokensSetPools", xdr.ScVal.scvBytes(aquariusTokensHash(tokens))),
        xdr.ScVal.scvMap(
          pools.map(
            (pool, j) =>
              new xdr.ScMapEntry({
                key: xdr.ScVal.scvBytes(Buffer.alloc(32, j + 1)),
                val: structVal({
                  address: addressVal(pool.address),
                  pool_type: xdr.ScVal.scvU32(1),
                }),
              })
          )
        )
      ),
      ...pools.flatMap((pool) => [
        poolInstance(pool, tokens),
        ...(pool.shareToken === null
          ? rangesOf(pool.address, pool.shares)
          : balancesOf(pool.shareToken, pool.shares)),
      ]),
    ]),
  ];
}

const base64 = (key: xdr.LedgerKey): string => key.toXdr("base64");

/**
 * Answers from `ledger` as it is when each call arrives, and records what was asked. A wave is a
 * run of calls that overlap: the round trips a caller waits for one after another. A new ledger
 * closes, after the one numbered `sequence`, each time the router's counts or the code of a contract
 * are found changed. What a pool names as its share token is part of its code here: only an upgrade
 * moves it. Each call is answered by a node that is `behind()` ledgers late.
 */
export function ammRpc(ledger: AmmLedger, sequence = 1, behind: () => number = () => 0) {
  /** Base64 keys the server leaves out of its answers, as if the ledger did not hold them. */
  const withheld = new Set<string>();
  let calls: string[][] = [];
  let ledgers = new Map<string, number>();
  let inFlight = 0;
  let waves = 0;
  let latest = sequence;
  const written: Written = { counts: sequence, tag: sequence, stableTag: sequence };
  const codeChanges: rpcTypes.Api.EventResponse[] = [];
  const stateOf = () => ({
    counts: `${ledger.tokenSets.length} ${poolsCreatedIn(ledger)}`,
    tag: ledger.taggedCode,
    stableTag: ledger.taggedStableCode,
    codes: new Map([
      [ROUTER, `${ledger.routerCode}`],
      ...ledger.tokenSets.flatMap(({ pools }) =>
        pools.map((pool) => [pool.address, `${pool.code} ${pool.shareToken}`] as const)
      ),
    ]),
  });
  let seen = stateOf();
  /** What the ledger has held, and since when. */
  const held = [{ since: sequence, entries: entriesOf(ledger, written) }];
  /** Closes the ledger that holds what the test has changed since the last answer. Balances alone move
   *  in the ledger that is open, unless they get one of their own. */
  const catchUp = (always = false): void => {
    const now = stateOf();
    const upgraded = [...now.codes].filter(
      ([contract, code]) => (seen.codes.get(contract) ?? code) !== code
    );
    const moved = (["counts", "tag", "stableTag"] as const).filter((of) => now[of] !== seen[of]);
    seen = now;
    if (always || moved.length > 0 || upgraded.length > 0) {
      latest += 1;
      for (const of of moved) written[of] = latest;
      codeChanges.push(...upgraded.map(([contract]) => codeChangeEvent(contract, latest)));
      held.push({ since: latest, entries: [] });
    }
    held.at(-1)!.entries = entriesOf(ledger, written);
  };
  const answer = async <T>(given: (node: number) => T | Promise<T>): Promise<T> => {
    if (inFlight === 0) waves += 1;
    inFlight += 1;
    try {
      await new Promise((resolve) => setImmediate(resolve));
      catchUp();
      return await given(Math.max(sequence, latest - behind()));
    } finally {
      inFlight -= 1;
    }
  };
  const rpc = fakeRpcServer({
    getLedgerEntries: (...keys: xdr.LedgerKey[]) => {
      calls.push(keys.map(base64));
      const given = keys.filter((key) => !withheld.has(base64(key)));
      return answer((node) => {
        for (const id of keys.map(base64)) ledgers.set(id, Math.max(ledgers.get(id) ?? 0, node));
        const { entries } = held.filter(({ since }) => since <= node).at(-1)!;
        return mockRpc(entries, node).getLedgerEntries(...given);
      });
    },
    getEvents: (ask) => answer((node) => eventsAnswer(codeChanges, node, ask)),
  });
  return {
    rpc,
    withheld,
    /** Closes a ledger with whatever the test has changed since the last one, and gives its number. */
    close: () => {
      catchUp(true);
      return latest;
    },
    /** An upgrade that leaves the pool as it was: to the same code, say. */
    upgrade: (contract: string) => codeChanges.push(codeChangeEvent(contract, (latest += 1))),
    /** Lets that many ledgers close with nothing in them. */
    pass: (ledgers: number) => (latest += ledgers),
    waves: () => waves,
    calls: () => calls.length,
    asked: () => new Set(calls.flat()),
    /** The newest ledger an answer about each key came from. */
    ledgers: () => ledgers,
    /** Starts the counts again, for the next sweep on the same server. */
    reset: () => {
      calls = [];
      ledgers = new Map();
      waves = 0;
    },
  };
}
