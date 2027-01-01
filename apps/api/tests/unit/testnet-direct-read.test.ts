import { afterEach, describe, test, expect, setSystemTime } from "bun:test";
import { UserBalance } from "@blend-capital/blend-sdk";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  aquariusTokensHash,
  detectDefiPositionsViaDirectRead,
  enumerateAquariusPools,
  addressVal,
  symbolVal,
  variantVal,
  LEDGER_KEYS_PER_CALL,
  LEDGER_READ_CONCURRENCY,
  POOL_CATALOGUE_TTL_MS,
} from "@/lib/defi-positions/testnet-direct-read";
import type { ContractRegistryEntry } from "@/lib/contract-registry";
import type { PhoenixStakePosition } from "@lumenwipe/types";
import {
  addressListVal,
  contractDataEntry,
  contractInstanceEntry,
  executableTagEntry,
  externalRefInstanceEntry,
  i128Val,
  mockRpc,
  poolUserVal,
  structVal,
  u32MapVal,
} from "./fixtures/testnet-direct-read-helpers";
import { fakeRpcServer } from "../support/rpc-server";
import { ARCHIVED, withArchivedEntries } from "./fixtures/entry-archival";

const USER = Keypair.random().publicKey();
const ASSET_A = Keypair.random().publicKey();
const ASSET_B = Keypair.random().publicKey();

const BLEND_POOL = "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF";
const BLEND_WASM_HASH = "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e";
const FXDAO_VAULTS = "CBUZ5NJKA5PRS4TBPHWMN4JGGRVIOQOKI4JUYLA2IXS3BEJKQKEWFW7D";
const FXDAO_WASM_HASH = "1".repeat(64);
const PHOENIX_POOL = "CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD";
const PHOENIX_WASM_HASH = "2".repeat(64);
const PHOENIX_SHARE = "CDZPFQQU6EZVRKC7CJD6I6KIBKTBI76TLC75HA72PWLTCJ446ZNLNRGR";
const FXDAO_STABLE = "CAEGVALLV7CA2SIFEDJNA52RKGUWRQWQXM5YNFUH7TH5G6X6QXMRQM4L";
const PHOENIX_STAKE = StrKey.encodeContract(Buffer.alloc(32, 7));
const PHOENIX_STAKE_WASM_HASH = "3".repeat(64);

/** A Phoenix pool's persistent `CONFIG`, naming its separate share token and stake contract;
 *  a null stake contract leaves the field out. */
const phoenixConfigEntry = (
  shareToken: xdr.ScVal = new Address(PHOENIX_SHARE).toScVal(),
  stakeContract: xdr.ScVal | null = new Address(PHOENIX_STAKE).toScVal()
) =>
  contractDataEntry(
    PHOENIX_POOL,
    xdr.ScVal.scvSymbol("CONFIG"),
    structVal({
      share_token: shareToken,
      ...(stakeContract ? { stake_contract: stakeContract } : {}),
      token_a: new Address(FXDAO_VAULTS).toScVal(),
      token_b: new Address(FXDAO_STABLE).toScVal(),
    })
  );

function registryEntry(overrides: Partial<ContractRegistryEntry> = {}): ContractRegistryEntry {
  return {
    network: "testnet",
    protocol: "blend",
    kind: "pool",
    address: BLEND_POOL,
    wasmHash: BLEND_WASM_HASH,
    version: "v2",
    label: "test fixture",
    verifiedLive: true,
    ...overrides,
  };
}

afterEach(() => {
  setSystemTime();
});

test("no registry entries -> a clean empty result, not an error", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([]),
    registryEntries: [],
  });
  expect(result.address).toBe(USER);
  expect(result.network).toBe("testnet");
  expect(result.source).toBe("testnet-direct-read");
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions).toEqual([]);
});

test("factory/router entries are never probed, even when unresolvable", async () => {
  const entries: ContractRegistryEntry[] = [
    registryEntry({ kind: "factory" }),
    registryEntry({ kind: "router" }),
  ];
  // Empty RPC mock: if these were probed, verifyEntry would flag them as unresolvable.
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([]),
    registryEntries: entries,
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions).toEqual([]);
});

test("a contract the registry expects but the network no longer has is flagged, not silently empty", async () => {
  const entries = [registryEntry({ address: FXDAO_VAULTS, protocol: "fxdao", kind: "vault" })];
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([]),
    registryEntries: entries,
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions).toEqual([
    {
      protocol: "fxdao",
      rawType: "registry-entry-unresolvable",
      reason: expect.stringContaining(FXDAO_VAULTS),
    },
  ]);
});

test("a live wasmHash that doesn't match the registry halts decoding rather than guessing", async () => {
  const entries = [registryEntry()];
  const rpc = mockRpc([contractInstanceEntry(BLEND_POOL, "0".repeat(64))]);
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: entries,
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions).toHaveLength(1);
  expect(result.unrecognizedPositions[0]!.rawType).toBe("wasmhash-mismatch");
});

test("decodes Blend supply and borrow positions, resolving reserve index through ResList", async () => {
  const entries = [registryEntry()];
  const resListKey = symbolVal("ResList");
  const positionsKey = variantVal("Positions", addressVal(USER));

  const positionsValue = structVal({
    // reserve index 0 = ASSET_A, index 1 = ASSET_B
    supply: u32MapVal([[0, 500_0000000n]]),
    collateral: u32MapVal([[0, 100_0000000n]]),
    liabilities: u32MapVal([[1, 250_0000000n]]),
  });

  const rpc = mockRpc([
    contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
    contractDataEntry(BLEND_POOL, resListKey, addressListVal([ASSET_A, ASSET_B])),
    contractDataEntry(BLEND_POOL, positionsKey, positionsValue),
  ]);

  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: entries,
  });
  expect(result.unrecognizedPositions).toEqual([]);

  const supply = result.positions.find((p) => p.positionType === "supply");
  expect(supply).toMatchObject({
    protocol: "blend",
    positionType: "supply",
    assetAddress: ASSET_A,
    bTokenAmount: "6000000000", // 500_0000000 supply + 100_0000000 collateral
  });

  const borrow = result.positions.find((p) => p.positionType === "borrow");
  expect(borrow).toMatchObject({
    protocol: "blend",
    positionType: "borrow",
    assetAddress: ASSET_B,
    dTokenAmount: "2500000000",
  });
});

const BACKSTOP = "CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA";
const BACKSTOP_WASM_HASH = "c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2";
const BACKSTOP_TOKEN = "CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM";

const balanceLedgerKey = (
  backstop = BACKSTOP,
  pool = BLEND_POOL
): Extract<xdr.LedgerKey, { type: "contractData" }> => {
  const key = xdr.LedgerKey.fromXdr(
    UserBalance.ledgerKey(backstop, pool, USER).toXDR("base64"),
    "base64"
  );
  if (key.type !== "contractData") throw new Error("expected a contract data key");
  return key;
};

/** The backstop's `UserBalance(pool, user)` entry: shares not queued plus queued withdrawals. */
function backstopBalanceEntry(
  shares: bigint,
  q4w: Array<[bigint, number]>,
  backstop = BACKSTOP,
  pool = BLEND_POOL
) {
  return contractDataEntry(
    backstop,
    balanceLedgerKey(backstop, pool).contractData.key,
    structVal({
      shares: i128Val(shares),
      q4w: xdr.ScVal.scvVec(
        q4w.map(([amount, exp]) =>
          structVal({ amount: i128Val(amount), exp: nativeToScVal(exp, { type: "u64" }) })
        )
      ),
    })
  );
}
const backstopInstance = (backstop = BACKSTOP, token = BACKSTOP_TOKEN) =>
  contractInstanceEntry(backstop, BACKSTOP_WASM_HASH, [[symbolVal("BToken"), addressVal(token)]]);
const blendEntries = () => [
  registryEntry(),
  registryEntry({ kind: "backstop", address: BACKSTOP, wasmHash: BACKSTOP_WASM_HASH }),
];

test("a backstop deposit is read from the backstop for every registered pool: shares plus every queued withdrawal, on the pool it backs", async () => {
  const rpc = mockRpc([
    contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
    backstopInstance(),
    backstopBalanceEntry(5_0000000n, [
      [1_0000000n, 1_700_000_000],
      [2_0000000n, 4_000_000_000],
    ]),
  ]);
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: blendEntries(),
  });
  expect(result.unrecognizedPositions).toEqual([]);
  expect(result.positions).toEqual([
    {
      protocol: "blend",
      positionType: "supply",
      contractAddress: BLEND_POOL,
      wasmHash: BLEND_WASM_HASH,
      assetAddress: BACKSTOP_TOKEN,
      bTokenAmount: "80000000",
      usdValue: null,
      isBackstop: true,
    },
  ]);
});

test("with two backstops of one version, each deposit is read from the one that holds it, in that one's own token", async () => {
  const [otherPool, other, otherToken] = [20, 21, 22].map((n) =>
    StrKey.encodeContract(Buffer.alloc(32, n))
  );
  const rpc = mockRpc([
    contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
    contractInstanceEntry(otherPool!, BLEND_WASM_HASH),
    backstopInstance(),
    backstopInstance(other, otherToken),
    backstopBalanceEntry(5_0000000n, []),
    backstopBalanceEntry(3_0000000n, [], other, otherPool),
  ]);
  const backstops = [BACKSTOP, other!].map((address) =>
    registryEntry({ kind: "backstop", address, wasmHash: BACKSTOP_WASM_HASH })
  );
  const pools = [registryEntry(), registryEntry({ address: otherPool })];
  for (const registryEntries of [[...pools, ...backstops], [...pools, ...backstops].reverse()]) {
    const { positions, unrecognizedPositions } = await detectDefiPositionsViaDirectRead(
      USER,
      "testnet",
      { rpc, registryEntries }
    );
    expect(unrecognizedPositions).toEqual([]);
    expect(positions).toHaveLength(2);
    for (const [contractAddress, assetAddress, bTokenAmount] of [
      [BLEND_POOL, BACKSTOP_TOKEN, "50000000"],
      [otherPool, otherToken, "30000000"],
    ]) {
      expect(positions).toContainEqual(
        expect.objectContaining({ contractAddress, assetAddress, bTokenAmount, isBackstop: true })
      );
    }
  }
});

test("no backstop entry, or an empty one, is no position; an unreadable one or a backstop without its token is flagged", async () => {
  const none = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH), backstopInstance()]),
    registryEntries: blendEntries(),
  });
  expect(none.positions).toEqual([]);
  expect(none.unrecognizedPositions).toEqual([]);

  const empty = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
      backstopInstance(),
      backstopBalanceEntry(0n, []),
    ]),
    registryEntries: blendEntries(),
  });
  expect(empty.positions).toEqual([]);

  const malformed = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
      backstopInstance(),
      contractDataEntry(BACKSTOP, balanceLedgerKey().contractData.key, i128Val(7n)),
    ]),
    registryEntries: blendEntries(),
  });
  expect(malformed.positions).toEqual([]);
  expect(malformed.unrecognizedPositions.map((u) => u.rawType)).toEqual([
    "backstop-balance-unreadable",
  ]);

  const tokenless = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
      contractInstanceEntry(BACKSTOP, BACKSTOP_WASM_HASH),
      backstopBalanceEntry(5n, []),
    ]),
    registryEntries: blendEntries(),
  });
  expect(tokenless.positions).toEqual([]);
  expect(tokenless.unrecognizedPositions.map((u) => u.rawType)).toEqual(["backstop-token-unknown"]);
});

test("a backstop the network no longer has is flagged like any other registered contract", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH)]),
    registryEntries: blendEntries(),
  });
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual([
    "registry-entry-unresolvable",
  ]);
});

test("a zero-balance reserve index produces no position, not a zero-amount entry", async () => {
  const entries = [registryEntry()];
  const resListKey = symbolVal("ResList");
  const positionsKey = variantVal("Positions", addressVal(USER));
  const positionsValue = structVal({
    supply: u32MapVal([[0, 0n]]),
    collateral: u32MapVal([]),
    liabilities: u32MapVal([]),
  });

  const rpc = mockRpc([
    contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
    contractDataEntry(BLEND_POOL, resListKey, addressListVal([ASSET_A])),
    contractDataEntry(BLEND_POOL, positionsKey, positionsValue),
  ]);

  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: entries,
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions).toEqual([]);
});

test("Blend: an entry that does not decode is flagged, never read as no position", async () => {
  const none = u32MapVal([]);
  const noAmount = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvU32(0), val: symbolVal("x") }),
  ]);
  for (const entry of [
    i128Val(7n),
    structVal({ supply: none, collateral: none }),
    structVal({ supply: noAmount, collateral: none, liabilities: none }),
    structVal({ supply: none, collateral: noAmount, liabilities: none }),
    structVal({ supply: none, collateral: none, liabilities: noAmount }),
  ]) {
    const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc([
        contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
        contractDataEntry(BLEND_POOL, symbolVal("ResList"), addressListVal([ASSET_A])),
        contractDataEntry(BLEND_POOL, variantVal("Positions", addressVal(USER)), entry),
      ]),
      registryEntries: [registryEntry()],
    });
    expect(result.positions).toEqual([]);
    expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["positions-unreadable"]);
  }
});

test("Blend: an amount in a reserve whose asset is not known is flagged, an empty one is not", async () => {
  const held = structVal({
    supply: u32MapVal([[0, 5n]]),
    collateral: u32MapVal([[1, 7n]]),
    liabilities: u32MapVal([
      [2, 9n],
      [3, 0n],
    ]),
  });
  const read = (reserveList: xdr.ScVal | null) =>
    detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc([
        contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
        contractDataEntry(BLEND_POOL, variantVal("Positions", addressVal(USER)), held),
        ...(reserveList ? [contractDataEntry(BLEND_POOL, symbolVal("ResList"), reserveList)] : []),
      ]),
      registryEntries: [registryEntry()],
    });
  const flagged = (result: Awaited<ReturnType<typeof read>>) =>
    result.unrecognizedPositions.map((u) => [u.rawType, u.reason.match(/reserve \d/)?.[0]]);

  const short = await read(addressListVal([ASSET_A]));
  expect(short.positions.map((p) => "assetAddress" in p && p.assetAddress)).toEqual([ASSET_A]);
  expect(flagged(short)).toEqual([
    ["reserve-unknown", "reserve 1"],
    ["reserve-unknown", "reserve 2"],
  ]);

  for (const unreadable of [null, i128Val(1n)]) {
    const result = await read(unreadable);
    expect(result.positions).toEqual([]);
    expect(flagged(result)).toEqual([
      ["reserve-unknown", "reserve 0"],
      ["reserve-unknown", "reserve 1"],
      ["reserve-unknown", "reserve 2"],
    ]);
  }
});

/** The registered testnet vault and the instance storage it really carries: one denomination,
 *  the lowercase symbol `usd`, as read from the live instance on 2026-11-08. */
const FXDAO_TESTNET_VAULT = "CBETTPAGB46UYACPNU7MFH4D26TTNCDZXOKJ5N3C7PYKU22AIC4C573N";

const fxdaoEntries = (address = FXDAO_VAULTS) => [
  registryEntry({ address, protocol: "fxdao", kind: "vault", wasmHash: FXDAO_WASM_HASH }),
];

const fxdaoVaultKey = (denomination: string) =>
  variantVal("Vault", xdr.ScVal.scvVec([addressVal(USER), symbolVal(denomination)]));

/** `Currency(denomination)` and `VaultsInfo(denomination)`, the two instance keys a denomination
 *  the vault has registered carries. */
const fxdaoDenominationStorage = (
  denomination: xdr.ScVal,
  stable: xdr.ScVal = new Address(FXDAO_STABLE).toScVal()
): Array<[xdr.ScVal, xdr.ScVal]> => [
  [
    xdr.ScVal.scvVec([symbolVal("Currency"), denomination]),
    structVal({ active: xdr.ScVal.scvBool(true), contract: stable, denomination }),
  ],
  [
    xdr.ScVal.scvVec([symbolVal("VaultsInfo"), denomination]),
    structVal({ denomination, lowest_key: xdr.ScVal.scvVec([symbolVal("None")]) }),
  ],
];

const fxdaoVault = (address: string, denomination: string, collateral: bigint, debt: bigint) =>
  contractDataEntry(
    address,
    fxdaoVaultKey(denomination),
    structVal({ total_collateral: i128Val(collateral), total_debt: i128Val(debt) })
  );

test("FxDAO: the vault is probed under the denomination symbol its instance stores, the real testnet key shape", async () => {
  const instance = contractInstanceEntry(
    FXDAO_TESTNET_VAULT,
    FXDAO_WASM_HASH,
    fxdaoDenominationStorage(symbolVal("usd"))
  );
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([instance, fxdaoVault(FXDAO_TESTNET_VAULT, "usd", 1000_0000000n, 400_0000000n)]),
    registryEntries: fxdaoEntries(FXDAO_TESTNET_VAULT),
  });
  expect(result.unrecognizedPositions).toEqual([]);
  expect(result.positions).toEqual([
    {
      protocol: "fxdao",
      positionType: "cdp",
      contractAddress: FXDAO_TESTNET_VAULT,
      wasmHash: FXDAO_WASM_HASH,
      denomination: "usd",
      collateralAmount: "10000000000",
      debtAmount: "4000000000",
      debtToken: FXDAO_STABLE,
      usdValue: null,
    },
  ]);

  // A vault under the stablecoin's ticker is not one the contract can hold: it is never probed.
  const underTicker = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([instance, fxdaoVault(FXDAO_TESTNET_VAULT, "USDx", 10n, 4n)]),
    registryEntries: fxdaoEntries(FXDAO_TESTNET_VAULT),
  });
  expect(underTicker.positions).toEqual([]);
});

test("FxDAO: every denomination the instance registers is probed, and only the held one is reported", async () => {
  // The mainnet vault's shape: three uppercase denominations.
  const storage = ["USD", "EUR", "GBP"].flatMap((d) => fxdaoDenominationStorage(symbolVal(d)));
  const queried: string[] = [];
  const ledger = mockRpc([
    contractInstanceEntry(FXDAO_VAULTS, FXDAO_WASM_HASH, storage),
    fxdaoVault(FXDAO_VAULTS, "EUR", 10n, 4n),
  ]);
  const rpc = fakeRpcServer({
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      for (const key of keys) queried.push(key.toXdr("base64"));
      return ledger.getLedgerEntries(...keys);
    },
  });
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: fxdaoEntries(),
  });
  expect(result.positions.map((p) => ("denomination" in p ? p.denomination : null))).toEqual([
    "EUR",
  ]);
  for (const denomination of ["USD", "EUR", "GBP"]) {
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(FXDAO_VAULTS).toScAddress(),
        key: fxdaoVaultKey(denomination),
        durability: xdr.ContractDataDurability.persistent,
      })
    );
    expect(queried).toContain(key.toXdr("base64"));
  }
});

test("FxDAO: a contract that names no currency as a symbol is flagged, never read as no vault", async () => {
  for (const storage of [[], fxdaoDenominationStorage(xdr.ScVal.scvString("usd"))]) {
    const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc([
        contractInstanceEntry(FXDAO_VAULTS, FXDAO_WASM_HASH, storage),
        fxdaoVault(FXDAO_VAULTS, "usd", 10n, 4n),
      ]),
      registryEntries: fxdaoEntries(),
    });
    expect(result.positions).toEqual([]);
    expect(result.unrecognizedPositions).toEqual([
      {
        protocol: "fxdao",
        rawType: "vault-denominations-unknown",
        reason: expect.stringContaining(FXDAO_VAULTS),
      },
    ]);
  }
});

test("FxDAO: a vault that does not decode is flagged, never read as no position", async () => {
  for (const vault of [
    i128Val(5n),
    structVal({ total_collateral: i128Val(5n) }),
    structVal({ total_collateral: symbolVal("x"), total_debt: i128Val(5n) }),
  ]) {
    const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc([
        contractInstanceEntry(
          FXDAO_VAULTS,
          FXDAO_WASM_HASH,
          fxdaoDenominationStorage(symbolVal("usd"))
        ),
        contractDataEntry(FXDAO_VAULTS, fxdaoVaultKey("usd"), vault),
      ]),
      registryEntries: fxdaoEntries(),
    });
    expect(result.positions).toEqual([]);
    expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["vault-unreadable"]);
  }
});

const phoenixRegistry = () => [
  registryEntry({
    address: PHOENIX_POOL,
    protocol: "phoenix",
    kind: "pool",
    wasmHash: PHOENIX_WASM_HASH,
  }),
];

test("Phoenix: LP shares are read on the share token the pool's CONFIG names, and the position carries it", async () => {
  const balanceKey = variantVal("Balance", addressVal(USER));
  const rpc = mockRpc([
    contractInstanceEntry(PHOENIX_POOL, PHOENIX_WASM_HASH),
    phoenixConfigEntry(),
    contractDataEntry(PHOENIX_SHARE, balanceKey, i128Val(42_0000000n)),
  ]);

  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: phoenixRegistry(),
  });
  expect(result.unrecognizedPositions).toEqual([]);
  expect(result.positions).toEqual([
    {
      protocol: "phoenix",
      positionType: "lp",
      contractAddress: PHOENIX_POOL,
      wasmHash: PHOENIX_WASM_HASH,
      shareAmount: "420000000",
      shareToken: PHOENIX_SHARE,
      usdValue: null,
    },
  ]);
});

test("Phoenix: a balance on the pool itself is not a position; the pool is not its share token", async () => {
  const balanceKey = variantVal("Balance", addressVal(USER));
  const rpc = mockRpc([
    contractInstanceEntry(PHOENIX_POOL, PHOENIX_WASM_HASH),
    phoenixConfigEntry(),
    contractDataEntry(PHOENIX_POOL, balanceKey, i128Val(42_0000000n)),
  ]);
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: phoenixRegistry(),
  });
  expect(result.positions).toEqual([]);
});

test("Phoenix: a zero balance is no position; a CONFIG without its share token, or a balance that is not an amount, is flagged", async () => {
  const balance = (value: xdr.ScVal) =>
    contractDataEntry(PHOENIX_SHARE, variantVal("Balance", addressVal(USER)), value);
  const held = balance(i128Val(42_0000000n));
  const instance = contractInstanceEntry(PHOENIX_POOL, PHOENIX_WASM_HASH);
  const cases: Array<[ledger: ReturnType<typeof balance>[], flagged: string[]]> = [
    [[instance, phoenixConfigEntry(), balance(i128Val(0n))], []],
    [[instance, held], ["pool-config-unreadable"]],
    [[instance, phoenixConfigEntry(addressVal(USER)), held], ["pool-config-unreadable"]],
    [[instance, phoenixConfigEntry(), balance(symbolVal("x"))], ["share-balance-unreadable"]],
  ];
  for (const [ledger, flagged] of cases) {
    const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc(ledger),
      registryEntries: phoenixRegistry(),
    });
    expect(result.positions).toEqual([]);
    expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(flagged);
  }
});

const phoenixStakeRegistry = (stakeHash: string | null = PHOENIX_STAKE_WASM_HASH) => [
  ...phoenixRegistry(),
  registryEntry({
    address: PHOENIX_STAKE,
    protocol: "phoenix",
    kind: "stake",
    wasmHash: stakeHash,
  }),
];

/** The stake contract's `BondingInfo` for USER, keyed by the bare account address. */
const bondingEntry = (stakes: Array<[bigint, bigint]>, contract: string = PHOENIX_STAKE) =>
  contractDataEntry(
    contract,
    new Address(USER).toScVal(),
    structVal({
      last_reward_time: nativeToScVal(0n, { type: "u64" }),
      reward_debt: nativeToScVal(0n, { type: "u128" }),
      stakes: xdr.ScVal.scvVec(
        stakes.map(([amount, at]) =>
          structVal({
            stake: i128Val(amount),
            stake_timestamp: nativeToScVal(at, { type: "u64" }),
          })
        )
      ),
      total_stake: i128Val(stakes.reduce((sum, [amount]) => sum + amount, 0n)),
    })
  );

/** The bonding key built by hand: persistent, keyed by the account's bare ScAddress. */
const BARE_BONDING_KEY = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: new Address(PHOENIX_STAKE).toScAddress(),
    key: xdr.ScVal.scvAddress(new Address(USER).toScAddress()),
    durability: xdr.ContractDataDurability.persistent,
  })
).toXdr("base64");

const phoenixShares = (amount: bigint) =>
  contractDataEntry(PHOENIX_SHARE, variantVal("Balance", addressVal(USER)), i128Val(amount));

const phoenixLedger = (...extra: ReturnType<typeof contractDataEntry>[]) => [
  contractInstanceEntry(PHOENIX_POOL, PHOENIX_WASM_HASH),
  contractInstanceEntry(PHOENIX_STAKE, PHOENIX_STAKE_WASM_HASH),
  phoenixConfigEntry(),
  ...extra,
];

const phoenixStake = (amount: string, at: string): PhoenixStakePosition => ({
  protocol: "phoenix",
  positionType: "stake",
  contractAddress: PHOENIX_POOL,
  wasmHash: PHOENIX_WASM_HASH,
  stakedAmount: amount,
  stakedAtEpoch: at,
  shareToken: PHOENIX_SHARE,
  usdValue: null,
});

test("Phoenix: an account that bonded every share is reported by its stakes, oldest first, on the pool", async () => {
  for (const shares of [[phoenixShares(0n)], []]) {
    const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc(
        phoenixLedger(
          ...shares,
          bondingEntry([
            [3_0000000n, 1_700_000_200n],
            [2_0000000n, 1_700_000_100n],
          ])
        )
      ),
      registryEntries: phoenixStakeRegistry(),
    });
    expect(result.unrecognizedPositions).toEqual([]);
    expect(result.positions).toEqual([
      phoenixStake("20000000", "1700000100"),
      phoenixStake("30000000", "1700000200"),
    ]);
  }
});

test("Phoenix: a partly staked account reports its LP shares first, then its stake", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc(phoenixLedger(phoenixShares(5n), bondingEntry([[7n, 9n]]))),
    registryEntries: phoenixStakeRegistry(),
  });
  expect(result.unrecognizedPositions).toEqual([]);
  expect(result.positions).toEqual([
    {
      protocol: "phoenix",
      positionType: "lp",
      contractAddress: PHOENIX_POOL,
      wasmHash: PHOENIX_WASM_HASH,
      shareAmount: "5",
      shareToken: PHOENIX_SHARE,
      usdValue: null,
    },
    phoenixStake("7", "9"),
  ]);
});

test("Phoenix: shares that do not decode do not hide the stakes", async () => {
  const shares = contractDataEntry(
    PHOENIX_SHARE,
    variantVal("Balance", addressVal(USER)),
    symbolVal("x")
  );
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc(phoenixLedger(shares, bondingEntry([[7n, 9n]]))),
    registryEntries: phoenixStakeRegistry(),
  });
  expect(result.positions).toEqual([phoenixStake("7", "9")]);
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["share-balance-unreadable"]);
});

test("Phoenix: no bonding entry, an empty one, or a zero stake adds no stake position", async () => {
  for (const bonding of [[], [bondingEntry([])], [bondingEntry([[0n, 9n]])]]) {
    const staked = await detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc(phoenixLedger(phoenixShares(5n), ...bonding)),
      registryEntries: phoenixStakeRegistry(),
    });
    expect(staked.unrecognizedPositions).toEqual([]);
    expect(staked.positions.map((p) => p.positionType)).toEqual(["lp"]);

    const empty = await detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc(phoenixLedger(phoenixShares(0n), ...bonding)),
      registryEntries: phoenixStakeRegistry(),
    });
    expect(empty.unrecognizedPositions).toEqual([]);
    expect(empty.positions).toEqual([]);
  }
});

test("Phoenix: a bonding entry that does not decode is flagged, never read as no stake", async () => {
  const malformed = contractDataEntry(
    PHOENIX_STAKE,
    new Address(USER).toScVal(),
    structVal({ stakes: i128Val(5n) })
  );
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc(phoenixLedger(phoenixShares(0n), malformed)),
    registryEntries: phoenixStakeRegistry(),
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions).toEqual([
    expect.objectContaining({ protocol: "phoenix", rawType: "bonding-info-unreadable" }),
  ]);
});

test("Phoenix: a pool whose CONFIG names no stake contract is flagged, its LP shares still reported", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      contractInstanceEntry(PHOENIX_POOL, PHOENIX_WASM_HASH),
      contractInstanceEntry(PHOENIX_STAKE, PHOENIX_STAKE_WASM_HASH),
      phoenixConfigEntry(undefined, null),
      phoenixShares(5n),
    ]),
    registryEntries: phoenixStakeRegistry(),
  });
  expect(result.positions.map((p) => p.positionType)).toEqual(["lp"]);
  expect(result.unrecognizedPositions).toEqual([
    expect.objectContaining({ protocol: "phoenix", rawType: "stake-contract-unknown" }),
  ]);
});

test("Phoenix: stakes held on a stake contract the registry does not verify are flagged, not decoded", async () => {
  const otherNetwork = phoenixStakeRegistry().map((e) =>
    e.kind === "stake" ? { ...e, network: "mainnet" as const } : e
  );
  for (const registryEntries of [
    phoenixRegistry(),
    otherNetwork,
    phoenixStakeRegistry("4".repeat(64)),
  ]) {
    const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc(phoenixLedger(phoenixShares(0n), bondingEntry([[7n, 9n]]))),
      registryEntries,
    });
    expect(result.positions).toEqual([]);
    expect(result.unrecognizedPositions).toContainEqual(
      expect.objectContaining({ protocol: "phoenix", rawType: "stake-contract-unregistered" })
    );
  }
});

test("Phoenix: the bonding entry is read in the same call as the share balance, under the bare account key", async () => {
  const keysSeen: xdr.LedgerKey[][] = [];
  const inner = mockRpc(phoenixLedger(phoenixShares(0n), bondingEntry([[7n, 9n]])));
  const { rpc, sizes } = tracingRpc(
    fakeRpcServer({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        keysSeen.push(keys);
        return inner.getLedgerEntries(...keys);
      },
    })
  );
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: phoenixStakeRegistry(),
  });
  expect(result.positions).toHaveLength(1);
  // The instance read for pool and stake contract, then the pool's CONFIG, then one batch.
  expect(sizes).toEqual([2, 1, 2]);
  expect(keysSeen[2]!.map((k) => k.toXdr("base64"))).toContain(BARE_BONDING_KEY);
});

test("Phoenix: a failing stake read rejects the account read rather than reporting no stake", async () => {
  const inner = mockRpc(phoenixLedger(phoenixShares(0n), bondingEntry([[7n, 9n]])));
  const rpc = fakeRpcServer({
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      if (keys.some((k) => k.toXdr("base64") === BARE_BONDING_KEY)) throw new Error("boom");
      return inner.getLedgerEntries(...keys);
    },
  });
  await expect(
    detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc,
      registryEntries: phoenixStakeRegistry(),
    })
  ).rejects.toThrow("boom");
});

test("FxDAO: a denomination named only by its VaultsInfo is still probed, and reported without a debt token", async () => {
  const [, vaultsInfo] = fxdaoDenominationStorage(symbolVal("usd"));
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      contractInstanceEntry(FXDAO_VAULTS, FXDAO_WASM_HASH, [vaultsInfo!]),
      fxdaoVault(FXDAO_VAULTS, "usd", 10n, 4n),
    ]),
    registryEntries: fxdaoEntries(),
  });
  expect(result.positions).toHaveLength(1);
  expect(result.positions[0]).toMatchObject({ denomination: "usd", debtAmount: "4" });
  expect(result.positions[0]).not.toHaveProperty("debtToken");
});

test("FxDAO: a vault position carries the stablecoin its vault registers for the denomination", async () => {
  const read = async (stable: xdr.ScVal) =>
    (
      await detectDefiPositionsViaDirectRead(USER, "testnet", {
        rpc: mockRpc([
          contractInstanceEntry(
            FXDAO_VAULTS,
            FXDAO_WASM_HASH,
            fxdaoDenominationStorage(symbolVal("usd"), stable)
          ),
          fxdaoVault(FXDAO_VAULTS, "usd", 10n, 4n),
        ]),
        registryEntries: fxdaoEntries(),
      })
    ).positions;

  expect(await read(new Address(FXDAO_STABLE).toScVal())).toEqual([
    {
      protocol: "fxdao",
      positionType: "cdp",
      contractAddress: FXDAO_VAULTS,
      wasmHash: FXDAO_WASM_HASH,
      denomination: "usd",
      collateralAmount: "10",
      debtAmount: "4",
      debtToken: FXDAO_STABLE,
      usdValue: null,
    },
  ]);
  // An account is never the stablecoin: the position is still reported, without a debt token.
  const [withoutToken] = await read(addressVal(USER));
  expect(withoutToken).toBeDefined();
  expect(withoutToken).not.toHaveProperty("debtToken");
});

test("an entry the registry marks as not live, and that is still absent, is not reported against the account", async () => {
  // Registry-level knowledge (verifiedLive: false) is not a fact about this account. If the
  // still-absent contract were flagged, every account on the network would carry the same
  // "unrecognized position" and the plan gate would block them all on a registry gap.
  const entries = [
    registryEntry({
      address: FXDAO_VAULTS,
      protocol: "fxdao",
      kind: "vault",
      wasmHash: null,
      verifiedLive: false,
    }),
  ];
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([]),
    registryEntries: entries,
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions).toEqual([]);
});

test("an entry the registry marks as not live that has since appeared is flagged - the registry has no hash to read it by", async () => {
  // The skip above is conditional on the network agreeing with the registry. Once the contract
  // resolves, staying silent would be a real fail-open: a position there could exist and the
  // registry records no wasmHash to decode it against.
  const entries = [
    registryEntry({
      address: FXDAO_VAULTS,
      protocol: "fxdao",
      kind: "vault",
      wasmHash: null,
      verifiedLive: false,
    }),
  ];
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([contractInstanceEntry(FXDAO_VAULTS, FXDAO_WASM_HASH)]),
    registryEntries: entries,
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions).toEqual([
    {
      protocol: "fxdao",
      rawType: "registry-entry-unpinned",
      reason: expect.stringContaining(FXDAO_VAULTS),
    },
  ]);
});

// ─── Soroswap: pairs enumerated from the factory ─────────────────────────────

const SOROSWAP_FACTORY = "CDP3HMUH6SMS3S7NPGNDJLULCOXXEPSHY4JKUKMBNQMATHDHWXRRJTBY";
const SOROSWAP_FACTORY_HASH = "86285a9234d3f0d687eaf88efe8d5d72172b38c9a86624c9934c0cbf2aff2993";
/** The pair code every factory-deployed pair shares; injected below, never read from the shipped file. */
const SOROSWAP_PAIR_HASH = "8447525edd62f72ffaf52136358034657ea0511a8fec1cd0ebde649f86cca464";
const PAIR_A = "CAAZMNZDUPXEPLLJOGVQYQOJPXFYDZRYX2AMSXFYNP7Q5IKY7WCH2ZV4";
const PAIR_B = "CAPCU57OPEL6LFYCHPZZPHFR42XQHA74YSOFIC7DGSEDLCGKJOCFOJI7";
const TOKEN_0 = "CBRQHWJDLPYVR4BSVUUWJCZGG4N4FF3CUZKDGRVTE36FAWNEJZEMQRME";
const TOKEN_1 = "CCZGLAUBDKJSQK72QOZHVU7CUWKW45OZWYWCLL27AEK74U2OIBK6LXF2";

function soroswapFactoryEntry(): ContractRegistryEntry {
  return registryEntry({
    protocol: "soroswap",
    kind: "factory",
    address: SOROSWAP_FACTORY,
    wasmHash: SOROSWAP_FACTORY_HASH,
    version: "v1",
  });
}

/** The representative pair entry: the code hash every held pair is checked against. */
function soroswapPairEntry(): ContractRegistryEntry {
  return registryEntry({
    protocol: "soroswap",
    kind: "pair",
    address: PAIR_A,
    wasmHash: SOROSWAP_PAIR_HASH,
    version: "v1",
  });
}

const SOROSWAP_REGISTRY = (): ContractRegistryEntry[] => [
  soroswapFactoryEntry(),
  soroswapPairEntry(),
];

/** The factory's instance (`TotalPairs`) and one `PairAddressesNIndexed(i)` entry per pair. */
function factoryEntries(pairs: string[]) {
  return [
    contractInstanceEntry(SOROSWAP_FACTORY, SOROSWAP_FACTORY_HASH, [
      [xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("TotalPairs")]), xdr.ScVal.scvU32(pairs.length)],
    ]),
    ...pairs.map((pair, i) =>
      contractDataEntry(
        SOROSWAP_FACTORY,
        variantVal("PairAddressesNIndexed", xdr.ScVal.scvU32(i)),
        new Address(pair).toScVal()
      )
    ),
  ];
}

/** A pair's instance with its tokens in keys 0 and 1, plus the user's share balance. */
function pairEntries(pair: string, shares: bigint, wasmHash = SOROSWAP_PAIR_HASH) {
  return [
    contractInstanceEntry(pair, wasmHash, [
      [xdr.ScVal.scvU32(0), new Address(TOKEN_0).toScVal()],
      [xdr.ScVal.scvU32(1), new Address(TOKEN_1).toScVal()],
    ]),
    contractDataEntry(pair, variantVal("Balance", addressVal(USER)), i128Val(shares)),
  ];
}

test("Soroswap: pairs are enumerated from the factory and a held pair becomes an LP position with its tokens", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      ...factoryEntries([PAIR_A, PAIR_B]),
      ...pairEntries(PAIR_A, 0n),
      ...pairEntries(PAIR_B, 4_200n),
    ]),
    registryEntries: SOROSWAP_REGISTRY(),
  });
  expect(result.unrecognizedPositions).toEqual([]);
  expect(result.positions).toEqual([
    {
      protocol: "soroswap",
      positionType: "lp",
      contractAddress: PAIR_B,
      wasmHash: SOROSWAP_PAIR_HASH,
      shareAmount: "4200",
      usdValue: null,
      tokens: [TOKEN_0, TOKEN_1],
    },
  ]);
});

test("Soroswap: a held pair running code the registry has not verified is flagged, not decoded", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([...factoryEntries([PAIR_A]), ...pairEntries(PAIR_A, 7n, "9".repeat(64))]),
    registryEntries: SOROSWAP_REGISTRY(),
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions).toEqual([
    { protocol: "soroswap", rawType: "pair-code-unknown", reason: expect.stringContaining(PAIR_A) },
  ]);
});

test("Soroswap: a factory that does not expose its pair count is flagged", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([contractInstanceEntry(SOROSWAP_FACTORY, SOROSWAP_FACTORY_HASH)]),
    registryEntries: SOROSWAP_REGISTRY(),
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["factory-unreadable"]);
});

test("Soroswap: a factory of up to 10,000 pairs is swept, a larger one is flagged", async () => {
  const flagsFor = async (count: number): Promise<string[]> => {
    const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc([
        contractInstanceEntry(SOROSWAP_FACTORY, SOROSWAP_FACTORY_HASH, [
          [xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("TotalPairs")]), xdr.ScVal.scvU32(count)],
        ]),
      ]),
      registryEntries: SOROSWAP_REGISTRY(),
    });
    return result.unrecognizedPositions.map((u) => u.rawType);
  };
  // This ledger holds no index, which only a sweep notices.
  expect(await flagsFor(10_000)).toEqual(["factory-index-gap"]);
  expect(await flagsFor(10_001)).toEqual(["factory-too-large"]);
});

test("Soroswap: shares in the last of thousands of pairs are found, by sweeps that fetch ahead too", async () => {
  const pairs = Array.from({ length: 2_500 }, randomContract);
  const { rpc, sizes } = tracingRpc(
    mockRpc([...factoryEntries(pairs), ...pairEntries(pairs.at(-1)!, 7n)])
  );
  // One registry: what a sweep learns for the next one is kept with it.
  const registryEntries = SOROSWAP_REGISTRY();
  const calls: number[] = [];
  for (const passed of [0, 0, POOL_CATALOGUE_TTL_MS, 0]) {
    setSystemTime(Date.now() + passed);
    sizes.length = 0;
    const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc,
      registryEntries,
    });
    calls.push(sizes.length);
    expect(result.unrecognizedPositions).toEqual([]);
    expect(result.positions.map((p) => p.contractAddress)).toEqual([pairs.at(-1)!]);
  }
  const [first, remembering, again, last] = calls;
  expect(again).toBeLessThan(first!);
  expect(remembering).toBeLessThan(again!);
  expect(last).toBe(remembering!);
});

test("Soroswap: a call refused while a long list is fetched ahead loses no position", async () => {
  const pairs = Array.from({ length: 2_500 }, randomContract);
  const entries = pairEntries(pairs.at(-1)!, 7n);
  const inner = mockRpc([...factoryEntries(pairs), ...entries]);
  const balance = entries[1]!.key.toXdr("base64");
  let refuse = false;
  const rpc = fakeRpcServer({
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      if (refuse && keys.some((key) => key.toXdr("base64") === balance)) {
        refuse = false;
        throw new Error("refused");
      }
      return inner.getLedgerEntries(...keys);
    },
  });
  const deps = { rpc, registryEntries: SOROSWAP_REGISTRY() };
  await detectDefiPositionsViaDirectRead(USER, "testnet", deps);
  refuse = true;
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", deps);
  expect(refuse).toBe(false);
  expect(result.positions.map((p) => p.contractAddress)).toEqual([pairs.at(-1)!]);
});

test("Soroswap: a large factory is read in chunks that stay under the RPC's key limit", async () => {
  const pairs = Array.from({ length: 230 }, () =>
    // Any valid C-address works as a pair id for the sweep.
    StrKey.encodeContract(StrKey.decodeEd25519PublicKey(Keypair.random().publicKey()))
  );
  const inner = mockRpc([...factoryEntries(pairs), ...pairEntries(pairs[229]!, 1n)]);
  const sizes: number[] = [];
  const rpc = fakeRpcServer({
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      sizes.push(keys.length);
      return inner.getLedgerEntries(...keys);
    },
  });
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: SOROSWAP_REGISTRY(),
  });
  expect(result.positions.map((p) => p.contractAddress)).toEqual([pairs[229]]);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(200);
  // 1 registry verification, which reads the factory + 2 index chunks + 2 balance chunks + 1 held pair.
  expect(sizes.length).toBe(6);
});

test("the representative pair entry itself is never probed for balances - pairs come from the factory", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([]),
    registryEntries: [
      registryEntry({
        protocol: "soroswap",
        kind: "pair",
        address: PAIR_A,
        wasmHash: SOROSWAP_PAIR_HASH,
        version: "v1",
      }),
    ],
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions).toEqual([]);
});

test("Soroswap: an index the ledger does not return is reported as a gap, and the rest still resolve", async () => {
  const [factoryInstance, indexA] = factoryEntries([PAIR_A, PAIR_B]);
  // TotalPairs says 2, but only index 0 is on the ledger.
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([factoryInstance!, indexA!, ...pairEntries(PAIR_A, 5n)]),
    registryEntries: SOROSWAP_REGISTRY(),
  });
  expect(result.positions.map((p) => p.contractAddress)).toEqual([PAIR_A]);
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["factory-index-gap"]);
});

test("Soroswap: the same pair listed twice in the index yields one position", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([...factoryEntries([PAIR_A, PAIR_A]), ...pairEntries(PAIR_A, 5n)]),
    registryEntries: SOROSWAP_REGISTRY(),
  });
  expect(result.positions).toHaveLength(1);
  // Two indices, one distinct address: the sweep says so rather than pretending it saw two.
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["factory-index-gap"]);
});

test("Soroswap: a held pair with no instance on the ledger is flagged with that reason", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      ...factoryEntries([PAIR_A]),
      contractDataEntry(PAIR_A, variantVal("Balance", addressVal(USER)), i128Val(3n)),
    ]),
    registryEntries: SOROSWAP_REGISTRY(),
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions[0]!.reason).toContain("no contract instance");
});

test("Soroswap: a balance that is not an amount is flagged, never read as no position", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      ...factoryEntries([PAIR_A]),
      contractDataEntry(PAIR_A, variantVal("Balance", addressVal(USER)), xdr.ScVal.scvSymbol("x")),
    ]),
    registryEntries: SOROSWAP_REGISTRY(),
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions).toEqual([
    {
      protocol: "soroswap",
      rawType: "pair-balance-unreadable",
      reason: expect.stringContaining(PAIR_A),
    },
  ]);
});

test("Soroswap: tokens are omitted when the pair instance lacks them, and odd storage keys are skipped", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      ...factoryEntries([PAIR_A]),
      contractInstanceEntry(PAIR_A, SOROSWAP_PAIR_HASH, [
        // A u64 key: scValToNative yields a bigint, which JSON.stringify cannot encode.
        [xdr.ScVal.scvU64(xdr.Uint64.fromString("7")), xdr.ScVal.scvU32(1)],
        [xdr.ScVal.scvSymbol("METADATA"), xdr.ScVal.scvSymbol("ignored")],
      ]),
      contractDataEntry(PAIR_A, variantVal("Balance", addressVal(USER)), i128Val(9n)),
    ]),
    registryEntries: SOROSWAP_REGISTRY(),
  });
  expect(result.positions).toHaveLength(1);
  expect("tokens" in result.positions[0]!).toBe(false);
  expect(result.unrecognizedPositions).toEqual([]);
});

test("Soroswap: without a pair entry in the registry, every held pair is unknown code", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([...factoryEntries([PAIR_A]), ...pairEntries(PAIR_A, 5n)]),
    registryEntries: [soroswapFactoryEntry()],
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pair-code-unknown"]);
});

// ─── Aquarius: pools enumerated from the router ──────────────────────────────

const AQ_ROUTER = "CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD";
const AQ_ROUTER_HASH = "820868745cb6e8738ce98e15bea140b3037015ab33a9b4c09561eb0b4df10439";
const AQ_CONSTANT_HASH = "46be48a3a3767b2f3e5fd8e5aba2f89a7f3d83ce6304ab5cf237ffebd5350657";
const AQ_STABLE_HASH = "161f798aedf85a94cb937fcbe6e0c4c2c313cb283035c0cba071ed9af4708312";
const AQ_CONCENTRATED_HASH = "9d0df191ce4e20e511aeec7e9d64f7570ae0220f39db1158857b7de7689173ff";
const AQ_OWNER = "CDD3G6M2JSJLXBYLY4N6WLWVU2LB5UGPSKFO5ZV4M6BMYQY555Q6FA46";
const AQ_OWNER_HASH = "54b9edb520116473fc1b6f33e9775259aae1f4fb4f092c7980fee007a510e24e";
const AQ_TAGS = {
  constant: "amm.constant",
  stable: "amm.stable",
  concentrated: "amm.concentrated",
} as const;
const AQ_POOL_CONSTANT = "CDLYWB5CCSNOEXPGHSKYO4FW3R4XFQVI2HR2QC735YDVCSEQJABQDFXI";
const AQ_POOL_STABLE = "CDDLEQE6CPQGIK3RU4MK5CX2IAWN6CXWNJ2C3VOXV4FOVF3BBQFVZDIC";
const AQ_POOL_CONCENTRATED = "CCS6EFFKPQWG5SKMMYL4UQIXVYVDNIXAPHKHUM7IGJVN7QIAWXD2L7TO";
const AQ_SHARE_CONSTANT = "CAN7DMIQH7FGKNYCUQMWECJJ74EKN5JATVVUOVTXOWLQGZCWAFWANG5P";
const AQ_SHARE_STABLE = "CATORI2GO3MB5S6JJCXCTDHMTNXRYR2YV7GU5EWQQ4KS5ANWVACUKLBE";
const AQ_TOKEN_A = "CAZRY5GSFBFXD7H6GAFBA5YGYQTDXU4QKWKMYFWBAZFUCURN3WKX6LF5";
const AQ_TOKEN_B = "CBL6KD2LFMLAUKFFWNNXWOXFN73GAXLEA4WMJRLQ5L76DMYTM3KWQVJN";

function aquariusRegistry(): ContractRegistryEntry[] {
  const pool = (
    address: string,
    wasmHash: string,
    version: string,
    executableTag: string
  ): ContractRegistryEntry =>
    registryEntry({
      protocol: "aquarius",
      kind: "pool",
      address,
      wasmHash,
      version,
      executableOwner: AQ_OWNER,
      executableTag,
    });
  return [
    registryEntry({
      protocol: "aquarius",
      kind: "router",
      address: AQ_ROUTER,
      wasmHash: AQ_ROUTER_HASH,
      version: "v1",
    }),
    pool(AQ_POOL_CONSTANT, AQ_CONSTANT_HASH, "constant_product", AQ_TAGS.constant),
    pool(AQ_POOL_STABLE, AQ_STABLE_HASH, "stable", AQ_TAGS.stable),
    pool(AQ_POOL_CONCENTRATED, AQ_CONCENTRATED_HASH, "concentrated", AQ_TAGS.concentrated),
  ];
}

const u128 = (n: number): xdr.ScVal =>
  xdr.ScVal.scvU128(new xdr.Uint128Parts({ hi: 0n, lo: BigInt(n) }));
const sym = (s: string): xdr.ScVal => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(s)]);
const addrVal = (a: string): xdr.ScVal => new Address(a).toScVal();

/** The router's instance (`TokensSetCounter`), each `TokensSet(i)`, and each set's pool map. */
function aquariusRouterEntries(sets: Array<{ tokens: string[]; pools: string[] }>) {
  const entries = [
    contractInstanceEntry(AQ_ROUTER, AQ_ROUTER_HASH, [
      [sym("TokensSetCounter"), u128(sets.length)],
    ]),
  ];
  sets.forEach(({ tokens, pools }, i) => {
    entries.push(
      contractDataEntry(
        AQ_ROUTER,
        variantVal("TokensSet", u128(i)),
        xdr.ScVal.scvVec(tokens.map(addrVal))
      ),
      contractDataEntry(
        AQ_ROUTER,
        variantVal("TokensSetPools", xdr.ScVal.scvBytes(aquariusTokensHash(tokens))),
        xdr.ScVal.scvMap(
          pools.map(
            (pool, j) =>
              new xdr.ScMapEntry({
                key: xdr.ScVal.scvBytes(Buffer.alloc(32, j + 1)),
                // The router stores `{ address, pool_type }` per pool; its getter unwraps it.
                val: structVal({ address: addrVal(pool), pool_type: xdr.ScVal.scvU32(j + 1) }),
              })
          )
        )
      )
    );
  });
  return entries;
}

/** A pool as live testnet runs it: its instance names a tag on the release owner, whose entry
 *  holds the code hash. */
function releasePool(
  pool: string,
  tag: string,
  wasmHash: string,
  storage: Array<[xdr.ScVal, xdr.ScVal]>
) {
  return [
    externalRefInstanceEntry(pool, AQ_OWNER, tag, storage),
    executableTagEntry(AQ_OWNER, tag, wasmHash),
  ];
}

function constantPool(
  pool: string,
  share: string,
  shares: bigint | null,
  wasmHash = AQ_CONSTANT_HASH
) {
  const out = [
    ...releasePool(pool, AQ_TAGS.constant, wasmHash, [
      [sym("TokenA"), addrVal(AQ_TOKEN_A)],
      [sym("TokenB"), addrVal(AQ_TOKEN_B)],
      [sym("TokenShare"), addrVal(share)],
    ]),
  ];
  if (shares !== null)
    out.push(contractDataEntry(share, variantVal("Balance", addressVal(USER)), i128Val(shares)));
  return out;
}

function stablePool(pool: string, share: string, shares: bigint | null) {
  const out = [
    ...releasePool(pool, AQ_TAGS.stable, AQ_STABLE_HASH, [
      [sym("Tokens"), xdr.ScVal.scvVec([addrVal(AQ_TOKEN_A), addrVal(AQ_TOKEN_B)])],
      [sym("TokenShare"), addrVal(share)],
    ]),
  ];
  if (shares !== null)
    out.push(contractDataEntry(share, variantVal("Balance", addressVal(USER)), i128Val(shares)));
  return out;
}

test("Aquarius: pools are enumerated from the router; held constant-product and stableswap pools become LP positions with tokens, share token, and pool type", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      ...aquariusRouterEntries([
        { tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_CONSTANT, AQ_POOL_STABLE] },
      ]),
      ...constantPool(AQ_POOL_CONSTANT, AQ_SHARE_CONSTANT, 700n),
      ...stablePool(AQ_POOL_STABLE, AQ_SHARE_STABLE, 0n),
    ]),
    registryEntries: aquariusRegistry(),
  });
  expect(result.unrecognizedPositions).toEqual([]);
  expect(result.positions).toEqual([
    {
      protocol: "aquarius",
      positionType: "lp",
      contractAddress: AQ_POOL_CONSTANT,
      wasmHash: AQ_CONSTANT_HASH,
      shareAmount: "700",
      usdValue: null,
      tokens: [AQ_TOKEN_A, AQ_TOKEN_B],
      shareToken: AQ_SHARE_CONSTANT,
      poolType: "constant_product",
    },
  ]);
});

test("Aquarius: a stableswap pool reads its token list; a concentrated pool is read by its ranges, never by shares", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      ...aquariusRouterEntries([
        { tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_STABLE, AQ_POOL_CONCENTRATED] },
      ]),
      ...stablePool(AQ_POOL_STABLE, AQ_SHARE_STABLE, 5n),
      // Given a share token and a balance on purpose: only the registry's pool code tells them apart.
      ...releasePool(AQ_POOL_CONCENTRATED, AQ_TAGS.concentrated, AQ_CONCENTRATED_HASH, [
        [sym("TokenShare"), addrVal(AQ_SHARE_STABLE)],
      ]),
      contractDataEntry(AQ_SHARE_STABLE, variantVal("Balance", addressVal(USER)), i128Val(5n)),
      contractDataEntry(
        AQ_POOL_CONCENTRATED,
        variantVal("User", addressVal(USER)),
        poolUserVal(7n, [[-60, 60]])
      ),
    ]),
    registryEntries: aquariusRegistry(),
  });
  expect(result.unrecognizedPositions).toEqual([]);
  expect(result.positions).toMatchObject([
    { contractAddress: AQ_POOL_STABLE, poolType: "stable", shareAmount: "5" },
    { contractAddress: AQ_POOL_CONCENTRATED, poolType: "concentrated", shareAmount: "7" },
  ]);
});

/** A concentrated pool and what it keeps for USER; null when it keeps nothing. */
const concentratedPool = (user: xdr.ScVal | null) => [
  ...aquariusRouterEntries([{ tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_CONCENTRATED] }]),
  ...releasePool(AQ_POOL_CONCENTRATED, AQ_TAGS.concentrated, AQ_CONCENTRATED_HASH, [
    [sym("Token0"), addrVal(AQ_TOKEN_A)],
    [sym("Token1"), addrVal(AQ_TOKEN_B)],
  ]),
  ...(user
    ? [contractDataEntry(AQ_POOL_CONCENTRATED, variantVal("User", addressVal(USER)), user)]
    : []),
];

const readAquarius = (entries: ReturnType<typeof contractDataEntry>[]) =>
  detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc(entries),
    registryEntries: aquariusRegistry(),
  });

test("Aquarius: a position in a concentrated pool is read from what the pool keeps for the account", async () => {
  const user = poolUserVal(1_469_601_558n, [
    [26_760, 40_680],
    [-60, 60],
  ]);
  const result = await readAquarius(concentratedPool(user));
  expect(result.unrecognizedPositions).toEqual([]);
  // Neither tokens nor a share token: an exit would pay one out and burn the other, and there is none.
  expect(result.positions).toEqual([
    {
      protocol: "aquarius",
      positionType: "lp",
      contractAddress: AQ_POOL_CONCENTRATED,
      wasmHash: AQ_CONCENTRATED_HASH,
      shareAmount: "1469601558",
      usdValue: null,
      poolType: "concentrated",
    },
  ]);
});

test("Aquarius: an emptied concentrated position is none; a range or liquidity alone is one", async () => {
  const emptied = await readAquarius(concentratedPool(poolUserVal(0n, [])));
  expect(emptied.positions).toEqual([]);
  expect(emptied.unrecognizedPositions).toEqual([]);
  for (const user of [poolUserVal(0n, [[-60, 60]]), poolUserVal(7n, [])]) {
    const result = await readAquarius(concentratedPool(user));
    expect(result.positions.map((p) => p.contractAddress)).toEqual([AQ_POOL_CONCENTRATED]);
  }
});

test("Aquarius: what a pool keeps for the account and does not decode is flagged, never read as no position", async () => {
  const noRanges = xdr.ScVal.scvVec([]);
  const ledgers = [
    concentratedPool(i128Val(5n)),
    concentratedPool(structVal({ raw_liquidity: u128(0) })),
    concentratedPool(structVal({ positions: noRanges })),
    concentratedPool(structVal({ positions: noRanges, raw_liquidity: symbolVal("x") })),
    [
      ...aquariusRouterEntries([{ tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_CONSTANT] }]),
      ...constantPool(AQ_POOL_CONSTANT, AQ_SHARE_CONSTANT, null),
      contractDataEntry(AQ_SHARE_CONSTANT, variantVal("Balance", addressVal(USER)), symbolVal("x")),
    ],
  ];
  for (const ledger of ledgers) {
    const result = await readAquarius(ledger);
    expect(result.positions).toEqual([]);
    expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-balance-unreadable"]);
  }
});

test("Aquarius: a pool of a known share-based code that names no share token is flagged", async () => {
  const result = await readAquarius([
    ...aquariusRouterEntries([{ tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_CONSTANT] }]),
    ...releasePool(AQ_POOL_CONSTANT, AQ_TAGS.constant, AQ_CONSTANT_HASH, [
      [sym("TokenA"), addrVal(AQ_TOKEN_A)],
      [sym("TokenB"), addrVal(AQ_TOKEN_B)],
    ]),
  ]);
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-share-token-unknown"]);
});

test("Aquarius: shares in a pool whose code the registry has not verified are flagged, not decoded", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      ...aquariusRouterEntries([{ tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_CONSTANT] }]),
      ...constantPool(AQ_POOL_CONSTANT, AQ_SHARE_CONSTANT, 9n, "7".repeat(64)),
    ]),
    registryEntries: aquariusRegistry(),
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-code-unknown"]);
});

test("Aquarius: a router that does not expose its count, or a token set the ledger does not return, is reported", async () => {
  const unreadable = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([contractInstanceEntry(AQ_ROUTER, AQ_ROUTER_HASH)]),
    registryEntries: aquariusRegistry(),
  });
  expect(unreadable.unrecognizedPositions.map((u) => u.rawType)).toEqual(["router-unreadable"]);

  const [routerInstance] = aquariusRouterEntries([{ tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [] }]);
  const gap = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([routerInstance!]),
    registryEntries: aquariusRegistry(),
  });
  expect(gap.unrecognizedPositions.map((u) => u.rawType)).toEqual(["router-index-gap"]);
});

test("Aquarius: a router of up to 2,000 token sets and pools is swept, a larger one is flagged", async () => {
  const flagsFor = async (ledger: ReturnType<typeof aquariusRouterEntries>): Promise<string[]> =>
    (await readAquarius(ledger)).unrecognizedPositions.map((u) => u.rawType);
  const sets = (count: number) => [
    contractInstanceEntry(AQ_ROUTER, AQ_ROUTER_HASH, [[sym("TokensSetCounter"), u128(count)]]),
  ];
  const pools = (count: number) =>
    aquariusRouterEntries([
      { tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: Array.from({ length: count }, randomContract) },
    ]);
  // These ledgers hold no token set, or no pool, which only a sweep notices.
  expect(await flagsFor(sets(2_000))).toEqual(["router-index-gap"]);
  expect(await flagsFor(sets(2_001))).toEqual(["router-too-large"]);
  expect(await flagsFor(pools(2_000))).toEqual(["pool-unreadable"]);
  expect(await flagsFor(pools(2_001))).toEqual(["router-too-large"]);
});

test("Aquarius: the pool entries in the registry are never read for balances themselves", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([]),
    registryEntries: aquariusRegistry().filter((e) => e.kind === "pool"),
  });
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions).toEqual([]);
});

test("aquariusTokensHash matches the router's key for a live token set", () => {
  // Observed in the footprint of router.get_pools([token_a, token_b]) on testnet.
  expect(aquariusTokensHash([AQ_TOKEN_A, AQ_TOKEN_B]).toString("hex")).toBe(
    "f5c621268ea00802f00c31f0914abe205a0db21c4e5fe4869f960b781a0d32f8"
  );
});

test("Aquarius: a pool listed by the router whose instance the ledger does not return is reported", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      ...aquariusRouterEntries([{ tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_CONSTANT] }]),
    ]),
    registryEntries: aquariusRegistry(),
  });
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-unreadable"]);
});

test("Aquarius: a token set whose pool map is missing, or a pool entry that does not decode, counts as a gap", async () => {
  const [routerInstance, setEntry] = aquariusRouterEntries([
    { tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_CONSTANT] },
  ]);
  const missingMap = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([routerInstance!, setEntry!]),
    registryEntries: aquariusRegistry(),
  });
  expect(missingMap.unrecognizedPositions.map((u) => u.rawType)).toEqual(["router-index-gap"]);

  const oddEntry = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      routerInstance!,
      setEntry!,
      contractDataEntry(
        AQ_ROUTER,
        variantVal(
          "TokensSetPools",
          xdr.ScVal.scvBytes(aquariusTokensHash([AQ_TOKEN_A, AQ_TOKEN_B]))
        ),
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvBytes(Buffer.alloc(32, 1)),
            val: xdr.ScVal.scvU32(7),
          }),
        ])
      ),
    ]),
    registryEntries: aquariusRegistry(),
  });
  expect(oddEntry.unrecognizedPositions.map((u) => u.rawType)).toEqual(["router-index-gap"]);
});

test("Aquarius: a pool of unverified code with no share token is flagged - its position, if any, cannot be read", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      ...aquariusRouterEntries([{ tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_CONSTANT] }]),
      contractInstanceEntry(AQ_POOL_CONSTANT, "8".repeat(64), [[sym("Liquidity"), i128Val(1n)]]),
    ]),
    registryEntries: aquariusRegistry(),
  });
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-code-unknown"]);
});

test("Aquarius: a registry pool entry with a version this read does not know is reported against the registry", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([...aquariusRouterEntries([])]),
    registryEntries: [
      ...aquariusRegistry(),
      registryEntry({
        protocol: "aquarius",
        kind: "pool",
        address: PHOENIX_POOL,
        wasmHash: "9".repeat(64),
        version: "stableswap",
      }),
    ],
  });
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["registry-version-unknown"]);
});

test("Aquarius: tokens are omitted when the pool instance does not list every one, and a bare-address pool entry still decodes", async () => {
  const [routerInstance, setEntry] = aquariusRouterEntries([
    { tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [] },
  ]);
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      routerInstance!,
      setEntry!,
      contractDataEntry(
        AQ_ROUTER,
        variantVal(
          "TokensSetPools",
          xdr.ScVal.scvBytes(aquariusTokensHash([AQ_TOKEN_A, AQ_TOKEN_B]))
        ),
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvBytes(Buffer.alloc(32, 1)),
            val: addrVal(AQ_POOL_CONSTANT),
          }),
        ])
      ),
      ...releasePool(AQ_POOL_CONSTANT, AQ_TAGS.constant, AQ_CONSTANT_HASH, [
        [sym("TokenA"), addrVal(AQ_TOKEN_A)],
        [sym("TokenShare"), addrVal(AQ_SHARE_CONSTANT)],
      ]),
      contractDataEntry(AQ_SHARE_CONSTANT, variantVal("Balance", addressVal(USER)), i128Val(3n)),
    ]),
    registryEntries: aquariusRegistry(),
  });
  expect(result.unrecognizedPositions).toEqual([]);
  expect(result.positions).toHaveLength(1);
  expect("tokens" in result.positions[0]!).toBe(false);
});

// ─── CAP-85 shared releases: owner and tag are part of a pool's code ─────────

/** Shares in the constant-product pool whose code comes from `entries`, as the read flags them. */
async function heldPoolRead(poolEntries: ReturnType<typeof contractInstanceEntry>[]) {
  return detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      ...aquariusRouterEntries([{ tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_CONSTANT] }]),
      ...poolEntries,
      contractDataEntry(AQ_SHARE_CONSTANT, variantVal("Balance", addressVal(USER)), i128Val(9n)),
    ]),
    registryEntries: aquariusRegistry(),
  });
}

const constantStorage = (): Array<[xdr.ScVal, xdr.ScVal]> => [
  [sym("TokenA"), addrVal(AQ_TOKEN_A)],
  [sym("TokenB"), addrVal(AQ_TOKEN_B)],
  [sym("TokenShare"), addrVal(AQ_SHARE_CONSTANT)],
];

test("Aquarius: a pool on the pinned owner's pinned tag naming the pinned hash is read", async () => {
  const result = await heldPoolRead(
    releasePool(AQ_POOL_CONSTANT, AQ_TAGS.constant, AQ_CONSTANT_HASH, constantStorage())
  );
  expect(result.unrecognizedPositions).toEqual([]);
  expect(result.positions.map((p) => p.wasmHash)).toEqual([AQ_CONSTANT_HASH]);
});

test("Aquarius: a pool whose code comes from another owner, another tag, or a missing tag entry is flagged, not decoded", async () => {
  const otherOwner = Address.contract(Buffer.alloc(32, 0x44)).toString();
  const cases = [
    [
      externalRefInstanceEntry(AQ_POOL_CONSTANT, otherOwner, AQ_TAGS.constant, constantStorage()),
      executableTagEntry(otherOwner, AQ_TAGS.constant, AQ_CONSTANT_HASH),
    ],
    [
      externalRefInstanceEntry(AQ_POOL_CONSTANT, AQ_OWNER, AQ_TAGS.stable, constantStorage()),
      executableTagEntry(AQ_OWNER, AQ_TAGS.stable, AQ_CONSTANT_HASH),
    ],
    [externalRefInstanceEntry(AQ_POOL_CONSTANT, AQ_OWNER, AQ_TAGS.constant, constantStorage())],
    releasePool(AQ_POOL_CONSTANT, AQ_TAGS.constant, "7".repeat(64), constantStorage()),
  ];
  for (const entries of cases) {
    const result = await heldPoolRead(entries);
    expect(result.positions).toEqual([]);
    expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-code-unknown"]);
  }
});

test("Aquarius: the pinned hash carried by a plain Wasm pool is not the pinned release, and is flagged", async () => {
  const result = await heldPoolRead([
    contractInstanceEntry(AQ_POOL_CONSTANT, AQ_CONSTANT_HASH, constantStorage()),
  ]);
  expect(result.positions).toEqual([]);
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-code-unknown"]);
});

describe("Aquarius: pools that move to a shared release their protocol announced", () => {
  const NEW_HASH = { constant: "1".repeat(64), concentrated: "2".repeat(64) };
  /** The registry before the move: pools carry their code, with the next one and its tag announced. */
  const announcing = aquariusRegistry().map((e): ContractRegistryEntry => {
    if (e.kind !== "pool") return e;
    const { executableOwner, executableTag, ...rest } = e;
    const next = e.version === "concentrated" ? NEW_HASH.concentrated : NEW_HASH.constant;
    return e.version === "stable"
      ? rest
      : {
          ...rest,
          announcedWasmHash: next,
          announcedExecutableOwner: executableOwner,
          announcedExecutableTag: executableTag,
        };
  });
  const read = (pools: ReturnType<typeof contractInstanceEntry>[]) =>
    detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc([
        ...aquariusRouterEntries([
          { tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_CONSTANT, AQ_POOL_CONCENTRATED] },
        ]),
        ...pools,
        contractDataEntry(AQ_SHARE_CONSTANT, variantVal("Balance", addressVal(USER)), i128Val(9n)),
        contractDataEntry(
          AQ_POOL_CONCENTRATED,
          variantVal("User", addressVal(USER)),
          poolUserVal(7n, [[-60, 60]])
        ),
      ]),
      registryEntries: announcing,
    });

  test("are read the same before the upgrade, after it, and once they take their code from the release", async () => {
    const steps = [
      [
        contractInstanceEntry(AQ_POOL_CONSTANT, AQ_CONSTANT_HASH, constantStorage()),
        contractInstanceEntry(AQ_POOL_CONCENTRATED, AQ_CONCENTRATED_HASH),
      ],
      [
        contractInstanceEntry(AQ_POOL_CONSTANT, NEW_HASH.constant, constantStorage()),
        contractInstanceEntry(AQ_POOL_CONCENTRATED, NEW_HASH.concentrated),
      ],
      [
        ...releasePool(AQ_POOL_CONSTANT, AQ_TAGS.constant, NEW_HASH.constant, constantStorage()),
        ...releasePool(AQ_POOL_CONCENTRATED, AQ_TAGS.concentrated, NEW_HASH.concentrated, []),
      ],
      // The release can name the older code too: the one they run today, or later the current one.
      [
        ...releasePool(AQ_POOL_CONSTANT, AQ_TAGS.constant, AQ_CONSTANT_HASH, constantStorage()),
        ...releasePool(AQ_POOL_CONCENTRATED, AQ_TAGS.concentrated, AQ_CONCENTRATED_HASH, []),
      ],
      // They move one by one, so a read can find them halfway.
      [
        contractInstanceEntry(AQ_POOL_CONSTANT, AQ_CONSTANT_HASH, constantStorage()),
        ...releasePool(AQ_POOL_CONCENTRATED, AQ_TAGS.concentrated, NEW_HASH.concentrated, []),
      ],
    ];
    for (const pools of steps) {
      const result = await read(pools);
      expect(result.unrecognizedPositions).toEqual([]);
      expect(result.positions).toMatchObject([
        { contractAddress: AQ_POOL_CONSTANT, poolType: "constant_product", shareAmount: "9" },
        { contractAddress: AQ_POOL_CONCENTRATED, poolType: "concentrated", shareAmount: "7" },
      ]);
    }
  });

  test("are flagged when the release names any other code, or another contract or tag names theirs", async () => {
    const otherOwner = Address.contract(Buffer.alloc(32, 0x44)).toString();
    const constant = contractInstanceEntry(AQ_POOL_CONSTANT, AQ_CONSTANT_HASH, constantStorage());
    const cases = [
      releasePool(AQ_POOL_CONCENTRATED, AQ_TAGS.concentrated, "7".repeat(64), []),
      releasePool(AQ_POOL_CONCENTRATED, AQ_TAGS.constant, NEW_HASH.concentrated, []),
      [
        externalRefInstanceEntry(AQ_POOL_CONCENTRATED, otherOwner, AQ_TAGS.concentrated),
        executableTagEntry(otherOwner, AQ_TAGS.concentrated, NEW_HASH.concentrated),
      ],
      [externalRefInstanceEntry(AQ_POOL_CONCENTRATED, AQ_OWNER, AQ_TAGS.concentrated)],
    ];
    for (const concentrated of cases) {
      const result = await read([constant, ...concentrated]);
      expect(result.positions.map((p) => p.contractAddress)).toEqual([AQ_POOL_CONSTANT]);
      expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual(["pool-code-unknown"]);
    }
  });
});

test("Aquarius: every pool's tag is resolved in one batched read, deduplicated across pools", async () => {
  const calls: string[][] = [];
  const inner = mockRpc([
    ...aquariusRouterEntries([
      {
        tokens: [AQ_TOKEN_A, AQ_TOKEN_B],
        pools: [AQ_POOL_CONSTANT, AQ_POOL_STABLE, AQ_POOL_CONCENTRATED],
      },
    ]),
    ...constantPool(AQ_POOL_CONSTANT, AQ_SHARE_CONSTANT, 0n),
    ...releasePool(AQ_POOL_STABLE, AQ_TAGS.constant, AQ_CONSTANT_HASH, constantStorage()),
    ...releasePool(AQ_POOL_CONCENTRATED, AQ_TAGS.concentrated, AQ_CONCENTRATED_HASH, []),
  ]);
  const rpc = fakeRpcServer({
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      calls.push(keys.map((k) => k.toXdr("base64")));
      return inner.getLedgerEntries(...keys);
    },
  });
  await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: aquariusRegistry(),
  });
  const tagKey = (tag: string) =>
    executableTagEntry(AQ_OWNER, tag, AQ_CONSTANT_HASH).key.toXdr("base64");
  const tagCalls = calls.filter((c) => c.includes(tagKey(AQ_TAGS.constant)));
  expect(tagCalls).toHaveLength(1);
  expect([...tagCalls[0]!].sort()).toEqual(
    [tagKey(AQ_TAGS.constant), tagKey(AQ_TAGS.concentrated)].sort()
  );
});

// ─── registry verification of code identity ──────────────────────────────────

function ownerEntry(over: Partial<ContractRegistryEntry> = {}): ContractRegistryEntry {
  return registryEntry({
    protocol: "aquarius",
    kind: "executable-owner",
    address: AQ_OWNER,
    wasmHash: AQ_OWNER_HASH,
    version: "v1",
    ...over,
  });
}

test("the release owner is verified on every read and adds no positions of its own", async () => {
  const ok = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([contractInstanceEntry(AQ_OWNER, AQ_OWNER_HASH)]),
    registryEntries: [ownerEntry()],
  });
  expect(ok.positions).toEqual([]);
  expect(ok.unrecognizedPositions).toEqual([]);

  const upgraded = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([contractInstanceEntry(AQ_OWNER, "5".repeat(64))]),
    registryEntries: [ownerEntry()],
  });
  expect(upgraded.unrecognizedPositions.map((u) => u.rawType)).toEqual(["wasmhash-mismatch"]);

  const gone = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([]),
    registryEntries: [ownerEntry()],
  });
  expect(gone.unrecognizedPositions.map((u) => u.rawType)).toEqual(["registry-entry-unresolvable"]);
});

test("a probed entry pinned to a reference refuses Wasm, another reference, or the reference naming other code", async () => {
  const pinned = ownerEntry({ executableOwner: AQ_OWNER, executableTag: "release.self" });
  const otherOwner = Address.contract(Buffer.alloc(32, 0x55)).toString();
  const read = (entries: ReturnType<typeof contractInstanceEntry>[]) =>
    detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc(entries),
      registryEntries: [pinned],
    }).then((r) => r.unrecognizedPositions.map((u) => u.rawType));

  expect(
    await read([
      externalRefInstanceEntry(AQ_OWNER, AQ_OWNER, "release.self"),
      executableTagEntry(AQ_OWNER, "release.self", AQ_OWNER_HASH),
    ])
  ).toEqual([]);
  expect(await read([contractInstanceEntry(AQ_OWNER, AQ_OWNER_HASH)])).toEqual([
    "executable-reference-mismatch",
  ]);
  expect(
    await read([
      externalRefInstanceEntry(AQ_OWNER, otherOwner, "release.self"),
      executableTagEntry(otherOwner, "release.self", AQ_OWNER_HASH),
    ])
  ).toEqual(["executable-reference-mismatch"]);
  expect(
    await read([
      externalRefInstanceEntry(AQ_OWNER, AQ_OWNER, "release.other"),
      executableTagEntry(AQ_OWNER, "release.other", AQ_OWNER_HASH),
    ])
  ).toEqual(["executable-reference-mismatch"]);
  expect(
    await read([
      externalRefInstanceEntry(AQ_OWNER, AQ_OWNER, "release.self"),
      executableTagEntry(AQ_OWNER, "release.self", "6".repeat(64)),
    ])
  ).toEqual(["wasmhash-mismatch"]);
  expect(await read([externalRefInstanceEntry(AQ_OWNER, AQ_OWNER, "release.self")])).toEqual([
    "registry-entry-unresolvable",
  ]);
});

test("a probed entry that pins no reference refuses an instance that takes its code from one", async () => {
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc: mockRpc([
      externalRefInstanceEntry(AQ_OWNER, AQ_OWNER, "release.self"),
      executableTagEntry(AQ_OWNER, "release.self", AQ_OWNER_HASH),
    ]),
    registryEntries: [ownerEntry()],
  });
  expect(result.unrecognizedPositions.map((u) => u.rawType)).toEqual([
    "executable-reference-mismatch",
  ]);
});

test("a probed entry with an announced reference takes its code from there or carries it, and nothing else", async () => {
  const moving = ownerEntry({
    announcedExecutableOwner: AQ_OWNER,
    announcedExecutableTag: "release.self",
  });
  const flags = (entries: ReturnType<typeof contractInstanceEntry>[]) =>
    detectDefiPositionsViaDirectRead(USER, "testnet", {
      rpc: mockRpc(entries),
      registryEntries: [moving],
    }).then((r) => r.unrecognizedPositions.map((u) => u.rawType));
  const through = (tag: string, wasmHash: string) => [
    externalRefInstanceEntry(AQ_OWNER, AQ_OWNER, tag),
    executableTagEntry(AQ_OWNER, tag, wasmHash),
  ];
  expect(await flags([contractInstanceEntry(AQ_OWNER, AQ_OWNER_HASH)])).toEqual([]);
  expect(await flags(through("release.self", AQ_OWNER_HASH))).toEqual([]);
  const refused = ["executable-reference-mismatch"];
  expect(await flags(through("release.other", AQ_OWNER_HASH))).toEqual(refused);
  expect(await flags(through("release.self", "6".repeat(64)))).toEqual(refused);
  expect(await flags([contractInstanceEntry(AQ_OWNER, "6".repeat(64))])).toEqual([
    "wasmhash-mismatch",
  ]);
});

// ─── read shape: one verification read, concurrent sweeps ────────────────────

type TracedRpc = ReturnType<typeof mockRpc>;

/** Wraps a mock rpc to record each call's key count and the most calls ever in flight at once,
 *  holding every call open for `delayMs` so concurrency is observable rather than a race. */
function tracingRpc(
  inner: TracedRpc,
  delayMs: (keys: xdr.LedgerKey[]) => number = () => 1
): { rpc: TracedRpc; sizes: number[]; maxInFlight: () => number } {
  const sizes: number[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const rpc = fakeRpcServer({
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      sizes.push(keys.length);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, delayMs(keys)));
        return await inner.getLedgerEntries(...keys);
      } finally {
        inFlight -= 1;
      }
    },
    getEvents: (ask) => inner.getEvents(ask),
  });
  return { rpc, sizes, maxInFlight: () => maxInFlight };
}

test("every registered contract is verified in one ledger read, and their own reads share the next", async () => {
  const entries = [
    registryEntry(),
    registryEntry({
      address: FXDAO_VAULTS,
      protocol: "fxdao",
      kind: "vault",
      wasmHash: FXDAO_WASM_HASH,
    }),
    registryEntry({
      address: PHOENIX_POOL,
      protocol: "phoenix",
      kind: "pool",
      wasmHash: PHOENIX_WASM_HASH,
    }),
  ];
  const { rpc, sizes } = tracingRpc(
    mockRpc([
      contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
      contractInstanceEntry(
        FXDAO_VAULTS,
        FXDAO_WASM_HASH,
        fxdaoDenominationStorage(symbolVal("usd"))
      ),
      contractInstanceEntry(PHOENIX_POOL, PHOENIX_WASM_HASH),
      phoenixConfigEntry(),
    ])
  );
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: entries,
  });
  expect(result.unrecognizedPositions).toEqual([]);
  // The last one is Phoenix's shares and stakes, in the contracts its CONFIG names.
  expect(sizes).toEqual([3, 4, 2]);
});

test("a key two reads ask for in the same tick goes out once, and both get its entry", async () => {
  const { rpc, sizes } = tracingRpc(
    mockRpc([
      contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
      contractDataEntry(BLEND_POOL, symbolVal("ResList"), addressListVal([ASSET_A])),
      contractDataEntry(
        BLEND_POOL,
        variantVal("Positions", addressVal(USER)),
        structVal({
          supply: u32MapVal([[0, 5_0000000n]]),
          collateral: u32MapVal([]),
          liabilities: u32MapVal([]),
        })
      ),
    ])
  );
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: [registryEntry(), registryEntry()],
  });
  expect(sizes).toEqual([1, 2]);
  expect(result.positions).toHaveLength(2);
});

test("protocol reads share calls, and positions still come back in registry order", async () => {
  const entries = [
    registryEntry({
      address: PHOENIX_POOL,
      protocol: "phoenix",
      kind: "pool",
      wasmHash: PHOENIX_WASM_HASH,
    }),
    registryEntry(),
  ];
  const inner = mockRpc([
    contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
    contractDataEntry(BLEND_POOL, symbolVal("ResList"), addressListVal([ASSET_A])),
    contractDataEntry(
      BLEND_POOL,
      variantVal("Positions", addressVal(USER)),
      structVal({
        supply: u32MapVal([[0, 5_0000000n]]),
        collateral: u32MapVal([]),
        liabilities: u32MapVal([]),
      })
    ),
    contractInstanceEntry(PHOENIX_POOL, PHOENIX_WASM_HASH),
    phoenixConfigEntry(),
    contractDataEntry(PHOENIX_SHARE, variantVal("Balance", addressVal(USER)), i128Val(7_0000000n)),
  ]);
  // Blend completes a round before Phoenix, the reverse of registry order.
  const { rpc, sizes } = tracingRpc(inner);
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: entries,
  });
  expect(result.unrecognizedPositions).toEqual([]);
  expect(result.positions.map((p) => p.protocol)).toEqual(["phoenix", "blend"]);
  expect(sizes).toEqual([2, 3, 2]);
});

const randomContract = (): string =>
  StrKey.encodeContract(StrKey.decodeEd25519PublicKey(Keypair.random().publicKey()));

/** More chunks than the concurrency limit, so the upper bound below is exercised, not vacuous. */
const MANY_PAIRS = LEDGER_KEYS_PER_CALL * (LEDGER_READ_CONCURRENCY + 2);

test("a chunked sweep issues its chunks together, bounded by the read concurrency and the RPC's 200-key cap", async () => {
  const pairs = Array.from({ length: MANY_PAIRS }, randomContract);
  const held = pairs[MANY_PAIRS - 1]!;
  const inner = mockRpc([...factoryEntries(pairs), ...pairEntries(held, 1n)]);
  const { rpc, sizes, maxInFlight } = tracingRpc(inner, () => 5);
  const result = await detectDefiPositionsViaDirectRead(USER, "testnet", {
    rpc,
    registryEntries: SOROSWAP_REGISTRY(),
  });
  expect(result.positions.map((p) => p.contractAddress)).toEqual([held]);
  expect(LEDGER_KEYS_PER_CALL).toBeLessThanOrEqual(200);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(LEDGER_KEYS_PER_CALL);
  expect(maxInFlight()).toBeGreaterThanOrEqual(2);
  expect(maxInFlight()).toBeLessThanOrEqual(LEDGER_READ_CONCURRENCY);
});

test("two detections against the same RPC server share one concurrency budget", async () => {
  const pairs = Array.from({ length: MANY_PAIRS }, randomContract);
  const inner = mockRpc([...factoryEntries(pairs), ...pairEntries(pairs[0]!, 1n)]);
  const { rpc, maxInFlight } = tracingRpc(inner, () => 5);
  const deps = { rpc, registryEntries: SOROSWAP_REGISTRY() };
  const run = (account: string) => detectDefiPositionsViaDirectRead(account, "testnet", deps);
  // The second time, both fetch ahead what the first ones asked for.
  for (let time = 0; time < 2; time++) {
    const [a, b] = await Promise.all([run(USER), run(Keypair.random().publicKey())]);
    expect(a.positions).toHaveLength(1);
    expect(b.positions).toHaveLength(0);
  }
  expect(maxInFlight()).toBeGreaterThanOrEqual(2);
  expect(maxInFlight()).toBeLessThanOrEqual(LEDGER_READ_CONCURRENCY);
});

test("a detection reading a long list ahead takes turns with another one", async () => {
  const pairs = Array.from({ length: MANY_PAIRS }, randomContract);
  const accounts = [Keypair.random().publicKey(), Keypair.random().publicKey()];
  const inner = mockRpc(factoryEntries(pairs));
  const order: number[] = [];
  const rpc = fakeRpcServer({
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      const last = Buffer.from(keys.at(-1)!.toXdr());
      order.push(accounts.findIndex((a) => last.includes(StrKey.decodeEd25519PublicKey(a))));
      return inner.getLedgerEntries(...keys);
    },
    getEvents: (ask) => inner.getEvents(ask),
  });
  const deps = { rpc, registryEntries: SOROSWAP_REGISTRY() };
  await detectDefiPositionsViaDirectRead(USER, "testnet", deps);
  order.length = 0;
  await Promise.all(accounts.map((a) => detectDefiPositionsViaDirectRead(a, "testnet", deps)));
  expect(order).toHaveLength(2 * (MANY_PAIRS / LEDGER_KEYS_PER_CALL + 1));
  expect(order.indexOf(1)).toBe(LEDGER_READ_CONCURRENCY);
});

test("once one read fails, the detection rejects and its queued reads never reach the RPC", async () => {
  const pairs = Array.from({ length: MANY_PAIRS }, randomContract);
  const inner = mockRpc([...factoryEntries(pairs), ...pairEntries(pairs[0]!, 1n)]);
  let thrown = false;
  const failingOnce = fakeRpcServer({
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      // The first full-size chunk (an index chunk of the factory sweep) fails, like a 429 would.
      if (!thrown && keys.length === LEDGER_KEYS_PER_CALL) {
        thrown = true;
        throw new Error("boom");
      }
      return inner.getLedgerEntries(...keys);
    },
  });
  const { rpc, sizes } = tracingRpc(failingOnce, () => 5);
  await expect(
    detectDefiPositionsViaDirectRead(USER, "testnet", { rpc, registryEntries: SOROSWAP_REGISTRY() })
  ).rejects.toThrow("boom");
  // 1 registry verification, which reads the factory + the chunks already in flight when one failed.
  // The chunks still queued behind the limit were dropped, not sent.
  expect(sizes.length).toBeLessThanOrEqual(1 + LEDGER_READ_CONCURRENCY);
});

test("enumerateAquariusPools bounds its own concurrency when handed a raw reader", async () => {
  const setCount = LEDGER_KEYS_PER_CALL * (LEDGER_READ_CONCURRENCY + 2);
  const sets = Array.from({ length: setCount }, () => ({
    tokens: [randomContract(), randomContract()],
    pools: [randomContract()],
  }));
  const { rpc, maxInFlight } = tracingRpc(mockRpc(aquariusRouterEntries(sets)), () => 5);
  const flags: string[] = [];
  const views = await enumerateAquariusPools(rpc, aquariusRegistry()[0]!, (rawType) => {
    flags.push(rawType);
  });
  // Every pool lacks an instance here; the sweep still completes and says so.
  expect(views).toEqual([]);
  expect(flags).toEqual(["pool-unreadable"]);
  expect(maxInFlight()).toBeGreaterThanOrEqual(2);
  expect(maxInFlight()).toBeLessThanOrEqual(LEDGER_READ_CONCURRENCY);
});

describe("archived position entries are read as held; only an absent one is no position", () => {
  const fxdaoInstance = () =>
    contractInstanceEntry(
      FXDAO_TESTNET_VAULT,
      FXDAO_WASM_HASH,
      fxdaoDenominationStorage(symbolVal("usd"))
    );
  const cases = [
    {
      name: "Blend pool Positions",
      registry: () => [registryEntry()],
      held: () => [
        contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
        contractDataEntry(BLEND_POOL, symbolVal("ResList"), addressListVal([ASSET_A, ASSET_B])),
        contractDataEntry(
          BLEND_POOL,
          variantVal("Positions", addressVal(USER)),
          structVal({
            supply: u32MapVal([[0, 500_0000000n]]),
            collateral: u32MapVal([]),
            liabilities: u32MapVal([[1, 250_0000000n]]),
          })
        ),
      ],
      absent: () => [
        contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
        contractDataEntry(BLEND_POOL, symbolVal("ResList"), addressListVal([ASSET_A, ASSET_B])),
      ],
    },
    {
      name: "Blend backstop UserBalance",
      registry: blendEntries,
      held: () => [
        contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH),
        backstopInstance(),
        backstopBalanceEntry(5_0000000n, []),
      ],
      absent: () => [contractInstanceEntry(BLEND_POOL, BLEND_WASM_HASH), backstopInstance()],
    },
    {
      name: "Soroswap pair Balance",
      registry: SOROSWAP_REGISTRY,
      held: () => [...factoryEntries([PAIR_B]), ...pairEntries(PAIR_B, 4_200n)],
      absent: () => [...factoryEntries([PAIR_B]), pairEntries(PAIR_B, 4_200n)[0]!],
    },
    {
      name: "Aquarius share-token Balance",
      registry: aquariusRegistry,
      held: () => [
        ...aquariusRouterEntries([{ tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_CONSTANT] }]),
        ...constantPool(AQ_POOL_CONSTANT, AQ_SHARE_CONSTANT, 700n),
      ],
      absent: () => [
        ...aquariusRouterEntries([{ tokens: [AQ_TOKEN_A, AQ_TOKEN_B], pools: [AQ_POOL_CONSTANT] }]),
        ...constantPool(AQ_POOL_CONSTANT, AQ_SHARE_CONSTANT, null),
      ],
    },
    {
      name: "Aquarius concentrated pool User",
      registry: aquariusRegistry,
      held: () => concentratedPool(poolUserVal(7n, [[-60, 60]])),
      absent: () => concentratedPool(null),
    },
    {
      name: "Phoenix share Balance and BondingInfo",
      registry: () => phoenixStakeRegistry(),
      held: () => phoenixLedger(phoenixShares(5n), bondingEntry([[7n, 9n]])),
      absent: () => phoenixLedger(),
    },
    {
      name: "FxDAO Vault",
      registry: () => fxdaoEntries(FXDAO_TESTNET_VAULT),
      held: () => [
        fxdaoInstance(),
        fxdaoVault(FXDAO_TESTNET_VAULT, "usd", 1000_0000000n, 400_0000000n),
      ],
      absent: () => [fxdaoInstance()],
    },
  ];

  for (const c of cases) {
    test(`${c.name}: evicted and expired read like live; absent is no position`, async () => {
      const read = (rpc: ReturnType<typeof mockRpc>) =>
        detectDefiPositionsViaDirectRead(USER, "testnet", { rpc, registryEntries: c.registry() });
      const live = await read(mockRpc(c.held()));
      expect(live.positions.length).toBeGreaterThan(0);
      for (const archival of ARCHIVED) {
        const archived = await read(withArchivedEntries(mockRpc(c.held()), archival));
        expect(archived.positions).toEqual(live.positions);
        expect(archived.unrecognizedPositions).toEqual(live.unrecognizedPositions);
      }
      const absent = await read(mockRpc(c.absent()));
      expect(absent.positions).toEqual([]);
      expect(absent.unrecognizedPositions).toEqual([]);
    });
  }
});
