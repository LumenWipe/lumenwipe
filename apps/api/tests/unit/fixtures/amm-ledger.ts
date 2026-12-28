import { Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import type { ContractRegistryEntry } from "@/lib/contract-registry";
import {
  addressVal,
  aquariusTokensHash,
  variantVal,
} from "@/lib/defi-positions/testnet-direct-read";
import { fakeRpcServer } from "../../support/rpc-server";
import {
  contractDataEntry,
  contractInstanceEntry,
  i128Val,
  mockRpc,
  structVal,
} from "./testnet-direct-read-helpers";

/** A Soroswap factory and an Aquarius router whose pools a test can change between two sweeps. */

export const randomContract = (): string =>
  StrKey.encodeContract(StrKey.decodeEd25519PublicKey(Keypair.random().publicKey()));

export const FACTORY = randomContract();
export const ROUTER = randomContract();
export const PAIR_CODE = "a".repeat(64);
export const CONSTANT_CODE = "b".repeat(64);
export const STABLE_CODE = "c".repeat(64);
export const CONCENTRATED_CODE = "d".repeat(64);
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
  shares: Shares;
}

export interface TokenSet {
  tokens: [string, string];
  pools: Pool[];
}

export interface AmmLedger {
  pairs: Pair[];
  tokenSets: TokenSet[];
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
  registered("aquarius", "router", ROUTER, "2".repeat(64), "v1"),
  registered("aquarius", "pool", randomContract(), CONSTANT_CODE, "constant_product"),
  registered("aquarius", "pool", randomContract(), STABLE_CODE, "stable"),
  registered("aquarius", "pool", randomContract(), CONCENTRATED_CODE, "concentrated"),
];

const sym = (name: string): xdr.ScVal => variantVal(name);
const u128 = (n: number): xdr.ScVal =>
  xdr.ScVal.scvU128(new xdr.Uint128Parts({ hi: 0n, lo: BigInt(n) }));

const balancesOf = (token: string, shares: Shares) =>
  Object.entries(shares).map(([account, amount]) =>
    contractDataEntry(token, variantVal("Balance", addressVal(account)), i128Val(amount))
  );

function entriesOf({ pairs, tokenSets }: AmmLedger) {
  return [
    contractInstanceEntry(FACTORY, "1".repeat(64), [
      [sym("TotalPairs"), xdr.ScVal.scvU32(pairs.length)],
    ]),
    contractInstanceEntry(ROUTER, "2".repeat(64), [
      [sym("TokensSetCounter"), u128(tokenSets.length)],
    ]),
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
        contractInstanceEntry(pool.address, pool.code, [
          [sym("TokenA"), addressVal(tokens[0])],
          [sym("TokenB"), addressVal(tokens[1])],
          ...(pool.shareToken === null
            ? []
            : [[sym("TokenShare"), addressVal(pool.shareToken)] as [xdr.ScVal, xdr.ScVal]]),
        ]),
        ...(pool.shareToken === null ? [] : balancesOf(pool.shareToken, pool.shares)),
      ]),
    ]),
  ];
}

const base64 = (key: xdr.LedgerKey): string => key.toXdr("base64");

/**
 * Answers from `ledger` as it is when each call arrives, and records what was asked. A wave is a
 * run of calls that overlap: the round trips a caller waits for one after another.
 */
export function ammRpc(ledger: AmmLedger) {
  let calls: string[][] = [];
  let inFlight = 0;
  let waves = 0;
  const rpc = fakeRpcServer({
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      if (inFlight === 0) waves += 1;
      inFlight += 1;
      calls.push(keys.map(base64));
      try {
        await new Promise((resolve) => setImmediate(resolve));
        return await mockRpc(entriesOf(ledger)).getLedgerEntries(...keys);
      } finally {
        inFlight -= 1;
      }
    },
  });
  return {
    rpc,
    waves: () => waves,
    calls: () => calls.length,
    asked: () => new Set(calls.flat()),
    /** Starts the counts again, for the next sweep on the same server. */
    reset: () => {
      calls = [];
      waves = 0;
    },
  };
}
