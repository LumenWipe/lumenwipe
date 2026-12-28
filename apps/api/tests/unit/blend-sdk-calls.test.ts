/**
 * The Blend SDK opens its own connections, so the API paces its calls by the number each read says
 * it makes, and nothing but the timeout it is handed ends one that hangs.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { Version } from "@blend-capital/blend-sdk";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { loadBlendPool } from "@/lib/blend-sdk";
import { defaultBlendDeps } from "@/lib/defi-exits/blend";
import { defaultAquariusEnrichDeps } from "@/lib/defi-positions/enrich/aquarius";
import { defaultBlendEnrichDeps } from "@/lib/defi-positions/enrich/blend";
import { defaultSoroswapEnrichDeps } from "@/lib/defi-positions/enrich/soroswap";
import * as rpcModule from "@/lib/stellar/rpc";
import { fakeFetch } from "../support/fetch";
import {
  contractDataEntry,
  contractInstanceEntry,
  i128Val,
  structVal,
} from "./fixtures/testnet-direct-read-helpers";

const POOL = "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF";
const OTHER = "CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA";
const USER = Keypair.random().publicKey();

/** A pool with no reserves: enough for its metadata to parse, so the reserves are asked for. */
const POOL_ENTRIES = [
  contractInstanceEntry(POOL, "ab".repeat(32), [
    [xdr.ScVal.scvSymbol("Admin"), new Address(OTHER).toScVal()],
    [xdr.ScVal.scvSymbol("Backstop"), new Address(OTHER).toScVal()],
    [xdr.ScVal.scvSymbol("Name"), xdr.ScVal.scvString("Fixed")],
    [
      xdr.ScVal.scvSymbol("Config"),
      structVal({
        bstop_rate: xdr.ScVal.scvU32(1),
        max_positions: xdr.ScVal.scvU32(4),
        min_collateral: i128Val(0n),
        oracle: new Address(OTHER).toScVal(),
        status: xdr.ScVal.scvU32(0),
      }),
    ],
  ]),
  contractDataEntry(POOL, xdr.ScVal.scvSymbol("ResList"), xdr.ScVal.scvVec([])),
].map(({ key, val }) => ({
  key: key.toXdr("base64"),
  xdr: val.toXdr("base64"),
  lastModifiedLedgerSeq: 1,
}));

/** Serves the pool's entries, refuses every simulation, and keeps what each call came with. */
function fakeProvider(): Array<{ signal: AbortSignal | null | undefined }> {
  const calls: Array<{ signal: AbortSignal | null | undefined }> = [];
  globalThis.fetch = fakeFetch(async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push({ signal: init?.signal });
    const { method, params } = JSON.parse(String(init?.body)) as {
      method: string;
      params: { keys?: string[] };
    };
    const result =
      method === "simulateTransaction"
        ? { latestLedger: 1, error: "refused" }
        : { latestLedger: 1, entries: POOL_ENTRIES.filter((e) => params.keys?.includes(e.key)) };
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  return calls;
}

const realFetch = globalThis.fetch;
const { readOverOwnConnection } = rpcModule;

afterEach(() => {
  globalThis.fetch = realFetch;
  spyOn(rpcModule, "readOverOwnConnection").mockRestore();
});

const READS: Array<[name: string, calls: number, read: () => Promise<unknown>]> = [
  ["a V1 pool", 2, () => loadBlendPool("testnet", Version.V1, POOL)],
  ["a V2 pool", 2, () => loadBlendPool("testnet", Version.V2, POOL)],
  ["a pool to exit", 2, () => defaultBlendDeps.loadPool("testnet", POOL, Version.V2)],
  ["a pool to describe", 2, () => defaultBlendEnrichDeps.loadPool("testnet", POOL, Version.V2)],
  ["two prices", 3, () => defaultBlendDeps.loadOracle("testnet", OTHER, [POOL, OTHER])],
  [
    "a V1 backstop",
    3,
    () => defaultBlendDeps.loadBackstop("testnet", Version.V1, OTHER, POOL, USER, 0),
  ],
  [
    "a V2 backstop",
    3,
    () => defaultBlendDeps.loadBackstop("testnet", Version.V2, OTHER, POOL, USER, 0),
  ],
  ["a Blend asset", 1, () => defaultBlendEnrichDeps.tokenMetadata("testnet", OTHER)],
  ["an Aquarius token", 1, () => defaultAquariusEnrichDeps.tokenMetadata("testnet", OTHER)],
  ["a Soroswap token", 1, () => defaultSoroswapEnrichDeps.tokenMetadata("testnet", OTHER)],
];

for (const [name, expected, read] of READS) {
  test(`${name}: every call is declared and has a timeout`, async () => {
    const calls = fakeProvider();
    let declared = 0;
    spyOn(rpcModule, "readOverOwnConnection").mockImplementation((network, count, send) => {
      declared += count;
      return readOverOwnConnection(network, count, send);
    });
    await read().catch(() => undefined);
    expect(calls).toHaveLength(expected);
    expect(declared).toBe(expected);
    expect(calls.every(({ signal }) => signal instanceof AbortSignal)).toBe(true);
  });
}
