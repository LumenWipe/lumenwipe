/**
 * Builds fake `getLedgerEntries` results with real XDR types (not plain-object stand-ins), so the
 * unit tests in testnet-direct-read.test.ts exercise the same `scValToNative` decode path real
 * chain data goes through, not a shortcut that would pass even if the decode logic were wrong.
 *
 * Struct values (Positions, a FxDAO Vault) are encoded as `ScVal::Map` keyed by sorted field-name
 * symbols - the documented soroban-sdk `#[contracttype]` encoding for named-field structs used as
 * a value (as opposed to a storage *key*, which this fixture set doesn't need to fabricate: real
 * lookups always go through the production key builders in testnet-direct-read.ts).
 */
import { Address, Contract, nativeToScVal, xdr, type rpc } from "@stellar/stellar-sdk";
import { ledgerKeyId } from "@/lib/stellar/contract-instance";
import type { getRpcServer } from "@/lib/stellar/rpc";
import { fakeRpcServer } from "../../support/rpc-server";

type RpcServer = ReturnType<typeof getRpcServer>;
export type LedgerEntry = {
  key: xdr.LedgerKey;
  val: xdr.LedgerEntryData;
  /** The first ledger when absent. */
  lastModifiedLedgerSeq?: number;
};

export function contractInstanceEntry(
  contractAddress: string,
  wasmHashHex: string,
  /** Instance storage, as (key, value) ScVal pairs - what `#[contracttype]` instance keys hold. */
  storage: Array<[xdr.ScVal, xdr.ScVal]> = []
): LedgerEntry {
  return instanceEntry(
    contractAddress,
    xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasmHashHex, "hex")),
    storage
  );
}

/** A contract instance that takes its code from a CAP-85 external reference: `owner`'s `tag`. */
export function externalRefInstanceEntry(
  contractAddress: string,
  owner: string,
  tag: string,
  storage: Array<[xdr.ScVal, xdr.ScVal]> = []
): LedgerEntry {
  return instanceEntry(
    contractAddress,
    xdr.ContractExecutable.contractExecutableExternalRef(
      new xdr.ContractExecutableExternalRef({
        executableOwner: new Address(owner).toScAddress(),
        tag,
      })
    ),
    storage
  );
}

function instanceEntry(
  contractAddress: string,
  executable: xdr.ContractExecutable,
  storage: Array<[xdr.ScVal, xdr.ScVal]>
): LedgerEntry {
  const contract = new Contract(contractAddress);
  const instance = new xdr.ScContractInstance({
    executable,
    storage:
      storage.length === 0 ? null : storage.map(([key, val]) => new xdr.ScMapEntry({ key, val })),
  });
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(contractAddress).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(instance),
    })
  );
  return { key: contract.getFootprint(), val };
}

/** The owner's persistent tag entry an external reference resolves through. */
export function executableTagEntry(
  owner: string,
  tag: string,
  value: string | xdr.ScVal
): LedgerEntry {
  return contractDataEntry(
    owner,
    xdr.ScVal.scvExecutableTag(tag),
    typeof value === "string" ? xdr.ScVal.scvBytes(Buffer.from(value, "hex")) : value
  );
}

export function contractDataEntry(
  contractAddress: string,
  key: xdr.ScVal,
  value: xdr.ScVal
): LedgerEntry {
  const ledgerKey = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractAddress).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent,
    })
  );
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(contractAddress).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent,
      val: value,
    })
  );
  return { key: ledgerKey, val };
}

export const i128Val = (amount: bigint): xdr.ScVal => nativeToScVal(amount, { type: "i128" });

export function u32MapVal(entries: Array<[number, bigint]>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    entries.map(([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvU32(k), val: i128Val(v) }))
  );
}

/** The sorted-symbol-key ScMap encoding soroban-sdk uses for a named-field struct value. */
export function structVal(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k]! }))
  );
}

/** What a concentrated Aquarius pool keeps for an account under `User(account)`. */
export function poolUserVal(
  liquidity: bigint,
  ranges: Array<[lower: number, upper: number]>
): xdr.ScVal {
  const tick = (n: number): xdr.ScVal => nativeToScVal(n, { type: "i32" });
  return structVal({
    positions: xdr.ScVal.scvVec(
      ranges.map(([lower, upper]) =>
        structVal({ tick_lower: tick(lower), tick_upper: tick(upper) })
      )
    ),
    raw_liquidity: nativeToScVal(liquidity, { type: "u128" }),
    weighted_liquidity: nativeToScVal(0n, { type: "u128" }),
  });
}

export const addressListVal = (addresses: string[]): xdr.ScVal =>
  xdr.ScVal.scvVec(addresses.map((a) => new Address(a).toScVal()));

/** The event the network records when a contract changes its code, as the SDK parses it. */
export const codeChangeEvent = (contract: string, ledger: number): rpc.Api.EventResponse => ({
  id: `${BigInt(ledger) << 32n}-${contract}`,
  type: "system",
  ledger,
  ledgerClosedAt: "2026-12-30T00:00:00Z",
  transactionIndex: 1,
  operationIndex: 0,
  inSuccessfulContractCall: true,
  txHash: "0".repeat(64),
  contractId: new Contract(contract),
  topic: [xdr.ScVal.scvSymbol("executable_update")],
  value: xdr.ScVal.scvVec([]),
});

/** How many ledgers a node looks at in one events call. */
export const LEDGERS_PER_EVENTS_CALL = 10_000;

/** The events answer of a node whose newest ledger is `latestLedger`. What it did not look at only
 *  shows in the cursor: the last event of a full page, or else the end of the last ledger. */
export function eventsAnswer(
  recorded: rpc.Api.EventResponse[],
  latestLedger: number,
  { startLedger = 1, limit = Infinity }: { startLedger?: number; limit?: number } = {}
): rpc.Api.GetEventsResponse {
  if (startLedger > latestLedger) throw new Error("startLedger must be within the ledger range");
  const last = Math.min(latestLedger, startLedger + LEDGERS_PER_EVENTS_CALL - 1);
  const events = recorded
    .filter(({ ledger }) => ledger >= startLedger && ledger <= last)
    .slice(0, limit);
  return {
    events,
    cursor:
      events.length === limit ? events.at(-1)!.id : `${(BigInt(last + 1) << 32n) - 1n}-4294967295`,
    latestLedger,
    oldestLedger: 1,
    latestLedgerCloseTime: "0",
    oldestLedgerCloseTime: "0",
  };
}

export function mockRpc(entries: LedgerEntry[], latestLedger = 1): RpcServer {
  const getLedgerEntries = async (...keys: xdr.LedgerKey[]) => {
    const wanted = new Set(keys.map((k) => k.toXdr("base64")));
    return {
      entries: entries
        .filter((e) => wanted.has(ledgerKeyId(e.key)))
        .map((e) => ({ lastModifiedLedgerSeq: 1, ...e })),
      latestLedger,
    };
  };
  return fakeRpcServer({
    getLedgerEntries,
    getEvents: async (ask) => eventsAnswer([], latestLedger, ask),
  });
}

/** A Phoenix LP holding as the ledger keeps it: the pool's persistent `CONFIG` naming its share
 *  token, a separate contract, and the account's shares as that token's `Balance(account)`. */
export function phoenixLpEntries(
  pool: string,
  wasmHashHex: string,
  shareToken: string,
  account: string,
  shares: bigint
): LedgerEntry[] {
  const config = structVal({
    share_token: new Address(shareToken).toScVal(),
    stake_contract: new Address(pool).toScVal(),
    token_a: new Address(shareToken).toScVal(),
    token_b: new Address(pool).toScVal(),
  });
  const balance = xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Balance"),
    new Address(account).toScVal(),
  ]);
  return [
    contractInstanceEntry(pool, wasmHashHex),
    contractDataEntry(pool, xdr.ScVal.scvSymbol("CONFIG"), config),
    contractDataEntry(shareToken, balance, i128Val(shares)),
  ];
}
