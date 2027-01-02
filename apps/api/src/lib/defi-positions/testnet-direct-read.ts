/**
 * The direct-contract-read DeFi-detection path (architecture.md §7.1, issue #148). OctoPos is
 * mainnet only - its own OpenAPI spec claims a testnet host, but that host doesn't resolve (see
 * the note on `OCTOPOS_API_URL_MAINNET` in config/networks.ts) - so testnet positions are read
 * directly over RPC `getLedgerEntries` against the contracts in the versioned contract registry
 * (lib/contract-registry), with the same "halt on unknown wasmHash, never decode against a shape
 * you haven't confirmed" discipline the exit adapters hold to (architecture.md §9.9), even though
 * this path builds nothing signable - it only reads.
 *
 * Network-parameterized rather than testnet-only: issue #149's degraded mode reuses this exact
 * function for a mainnet OctoPos outage, so the same code every testnet CI run already exercises
 * is what actually runs during a real outage, instead of a separate, rarely-exercised stub. On
 * testnet this is the designed primary path (not a fallback); on mainnet it is a best-effort
 * fallback the resolver (`resolve-defi-positions.ts`) only reaches for when OctoPos fails.
 *
 * Deliberately narrower than OctoPos's coverage: every gap below is a stated, sourced limit, not
 * a silently missing feature.
 *  - Blend: pool supply/borrow from the pool's `Positions(user)`, and the account's deposit in
 *    the pool's backstop from `UserBalance(pool, user)` on the registry's backstop contract (shares
 *    plus every queued withdrawal), reported as a supply position with `isBackstop` on the pool it
 *    backs, the way OctoPos reports it on mainnet.
 *  - Soroswap: pairs are enumerated from the factory and their SEP-41 share balances read; see
 *    readSoroswapFactoryPairs.
 *  - Aquarius: pools are enumerated from the router and the account's entry in each one read: its
 *    balance of the pool's separate share token or, in a concentrated-liquidity pool, its own
 *    ranges; see readAquariusRouterPools.
 *  - Phoenix: a registered pool's `CONFIG` names its `share_token`, a separate SEP-41 contract,
 *    and its `stake_contract`. The account's LP shares are that token's `Balance(Address)`, and
 *    its stakes the stake contract's `BondingInfo`, read together; see readPhoenixPosition.
 *
 * ScVal key encoding: a soroban-sdk `#[contracttype]` enum's tuple variant with fields
 * `Variant(A)` encodes as `ScVec[Symbol("Variant"), A]`, and `Variant((A, B))` (a single field
 * whose type is itself the tuple `(A, B)`) encodes as `ScVec[Symbol("Variant"), ScVec[A, B]]` -
 * mechanically derived from each protocol's declared field shape, not assumed. Value decoding
 * uses `scValToNative`, which handles the Map/Vec distinction generically, so the key is the only
 * part this module has to construct by hand.
 *
 * What the ledger holds for the account and this read cannot make sense of is reported in
 * `unrecognizedPositions`. Only an entry that is missing or empty means no position.
 */

import { isDeepStrictEqual } from "node:util";
import { UserBalance } from "@blend-capital/blend-sdk";
import { Logger } from "@nestjs/common";
import {
  Address,
  Contract,
  hash,
  nativeToScVal,
  scValToNative,
  xdr,
  type rpc as stellarRpc,
} from "@stellar/stellar-sdk";
import { SharedReads } from "@/common/shared-reads";
import { getRpcServer } from "@/lib/stellar/rpc";
import { withTimeout } from "@/lib/utils/with-timeout";
import {
  codeRefOf,
  externalRefTagKey,
  ledgerKeyId,
  resolveCodeRefs,
  type CodeIdentity,
  type CodeRef,
  type LedgerBatchReader,
  type LedgerEntriesReader,
} from "@/lib/stellar/contract-instance";
import {
  codeMatchesEntry,
  entriesForNetwork,
  type ContractRegistryEntry,
} from "@/lib/contract-registry";
import type {
  BlendBorrowPosition,
  BlendSupplyPosition,
  DefiPosition,
  DefiPositionsResult,
  AquariusLpPosition,
  AquariusPoolType,
  FxdaoCdpPosition,
  Network,
  PhoenixLpPosition,
  PhoenixStakePosition,
  SoroswapLpPosition,
  UnrecognizedDefiPosition,
} from "@lumenwipe/types";
import { contractDataEntry, instanceOfEntry } from "@/lib/stellar/contract-data";
import { fxdaoCurrencyContract, fxdaoDenominations } from "@/lib/defi-exits/fxdao";
import {
  bondingInfoKey,
  phoenixConfigKey,
  phoenixShareToken,
  phoenixStakeContract,
  stakesFrom,
} from "@/lib/defi-exits/phoenix";
import { AnswerLedgers, idsFor, SweepReads, withoutAccount, type SweptKeys } from "./sweep-reads";

const logger = new Logger("testnet-direct-read");

type RpcServer = ReturnType<typeof getRpcServer>;

// Blend ships its own copy of the Stellar SDK, so its XDR objects only cross over as bytes.
const backstopBalanceKey = (backstop: string, pool: string, user: string): xdr.LedgerKey =>
  xdr.LedgerKey.fromXdr(UserBalance.ledgerKey(backstop, pool, user).toXDR("base64"), "base64");
/** What the reads below need of an RPC server, so the real one and a stub both fit. */
type LedgerReader = LedgerEntriesReader;
type SweepReader = LedgerReader & Pick<RpcServer, "getEvents">;

/**
 * How many `getLedgerEntries` calls this process keeps in flight at once against one RPC
 * server. The sweep is a few thousand keys in chunks, and each round trip to a public RPC costs
 * a few hundred milliseconds regardless of size, so issuing them one after another made this
 * read take ~14 s on mainnet; issuing them together bounds the wall time by the deepest chain
 * of dependent reads instead. The budget is shared by every detection running against the same
 * server (account GET, close/plan and each close/transactions round all detect), not granted per
 * call: N concurrent analyses stay at this many in flight in total, rather than N times it, so
 * one burst cannot push the RPC's rate limit onto another user's request.
 */
export const LEDGER_READ_CONCURRENCY = 6;

/** A counting semaphore that hands out slots in request order. */
class Slots {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly limit: number) {}

  acquire(): Promise<void> {
    return new Promise((resolve) => {
      if (this.active < this.limit) {
        this.active += 1;
        resolve();
      } else {
        this.waiting.push(() => {
          this.active += 1;
          resolve();
        });
      }
    });
  }

  release(): void {
    this.active -= 1;
    this.waiting.shift()?.();
  }
}

/** One slot pool per underlying reader (the memoized rpc.Server in production), so every
 *  detection in the process draws from the same budget. Weak so test doubles are collectable. */
const slotsByReader = new WeakMap<LedgerReader, Slots>();
/** Readers this module already wrapped, so a limited reader handed back in is not limited twice
 *  (a second layer would only add a needless queue, never more parallelism). */
const limitedReaders = new WeakSet<LedgerReader>();

/**
 * A reader that draws on the shared slot pool of `rpc` and, once any of its own reads fails,
 * refuses the rest: a detection whose result is already lost to a rejection has no business
 * holding slots to keep hitting the RPC - least of all when the failure was a rate limit.
 */
function limitReads(rpc: LedgerReader, limit: number): LedgerReader {
  if (limitedReaders.has(rpc)) return rpc;
  let slots = slotsByReader.get(rpc);
  if (!slots) {
    slots = new Slots(limit);
    slotsByReader.set(rpc, slots);
  }
  const pool = slots;
  let failure: unknown = null;
  const reader: LedgerReader = {
    getLedgerEntries: async (...keys) => {
      if (failure !== null) throw failure;
      await pool.acquire();
      try {
        if (failure !== null) throw failure;
        return await rpc.getLedgerEntries(...keys);
      } catch (err) {
        failure ??= err;
        throw err;
      } finally {
        pool.release();
      }
    },
  };
  limitedReaders.add(reader);
  return reader;
}

export interface DirectReadDeps {
  rpc?: RpcServer;
  /** Overridable for tests; defaults to the real registry's entries for the target network. */
  registryEntries?: ContractRegistryEntry[];
}

// ─── ScVal / ledger-key construction ─────────────────────────────────────────

/** Exported for tests, which independently re-derive expected ledger keys with these same
 *  primitives to confirm production key-building matches the documented ScVal shape. */
export function contractDataKey(contractAddress: string, key: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractAddress).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent,
    })
  );
}

export const symbolVal = (name: string): xdr.ScVal => xdr.ScVal.scvSymbol(name);
export const addressVal = (address: string): xdr.ScVal => new Address(address).toScVal();
export const variantVal = (variant: string, ...fields: xdr.ScVal[]): xdr.ScVal =>
  xdr.ScVal.scvVec([symbolVal(variant), ...fields]);

// ─── batched reads ────────────────────────────────────────────────────────────

/** The most keys Stellar RPC takes in one getLedgerEntries. A full call takes about as long as a
 *  half-empty one and counts the same against a provider's rate limit. */
export const LEDGER_KEYS_PER_CALL = 200;

interface PendingRead {
  keys: xdr.LedgerKey[];
  resolve: (found: Map<string, xdr.LedgerEntryData>) => void;
  reject: (error: unknown) => void;
}

/**
 * Every read requested before the event loop turns goes out together, keys deduplicated and split
 * into calls of at most LEDGER_KEYS_PER_CALL, so the protocols' independent reads share calls
 * instead of costing a round trip each. Each read gets back only its own keys, keyed by base64
 * XDR since `getLedgerEntries` doesn't promise result order; a failed call fails every read in it.
 */
function mergedReads(rpc: LedgerReader): LedgerBatchReader {
  let queue: PendingRead[] = [];
  const flush = (): void => {
    const batch = queue;
    queue = [];
    const unique = new Map<string, xdr.LedgerKey>();
    for (const read of batch) for (const key of read.keys) unique.set(ledgerKeyId(key), key);
    const keys = [...unique.values()];
    const calls = [];
    for (let i = 0; i < keys.length; i += LEDGER_KEYS_PER_CALL) {
      calls.push(rpc.getLedgerEntries(...keys.slice(i, i + LEDGER_KEYS_PER_CALL)));
    }
    Promise.all(calls).then(
      (answers) => {
        const found = new Map<string, xdr.LedgerEntryData>();
        for (const answer of answers) {
          for (const entry of answer.entries ?? []) found.set(ledgerKeyId(entry.key), entry.val);
        }
        for (const read of batch) {
          const own = new Map<string, xdr.LedgerEntryData>();
          for (const key of read.keys) {
            const id = ledgerKeyId(key);
            const val = found.get(id);
            if (val) own.set(id, val);
          }
          read.resolve(own);
        }
      },
      (error: unknown) => {
        for (const read of batch) read.reject(error);
      }
    );
  };
  return (keys) => {
    if (keys.length === 0) return Promise.resolve(new Map());
    return new Promise((resolve, reject) => {
      if (queue.length === 0) setTimeout(flush, 0);
      queue.push({ keys, resolve, reject });
    });
  };
}

/**
 * Reads keys known by their `ledgerKeyId`. Each call's keys are rebuilt when its turn comes: as
 * objects, the keys of a long list take many times the memory of their text. Other sweeps' calls
 * take turns with these. The calls are dealt the keys in turns: the few that have an entry come side
 * by side, and an answer with all of them is so large that it ends a round trip after the others.
 */
async function readByIds(
  rpc: LedgerReader,
  ids: string[]
): Promise<Map<string, xdr.LedgerEntryData>> {
  const found = new Map<string, xdr.LedgerEntryData>();
  const calls = Math.ceil(ids.length / LEDGER_KEYS_PER_CALL);
  let next = 0;
  const readOn = async (): Promise<void> => {
    while (next < calls) {
      const keys: xdr.LedgerKey[] = [];
      for (let at = next++; at < ids.length; at += calls) {
        keys.push(xdr.LedgerKey.fromXdr(ids[at]!, "base64"));
      }
      const answer = await rpc.getLedgerEntries(...keys);
      for (const entry of answer.entries ?? []) found.set(ledgerKeyId(entry.key), entry.val);
    }
  };
  await Promise.all(Array.from({ length: LEDGER_READ_CONCURRENCY }, readOn));
  return found;
}

const entryVal = (entry: xdr.LedgerEntryData | undefined): xdr.ScVal | undefined =>
  entry ? contractDataEntry(entry).val : undefined;

function contractDataScVal(entry: xdr.LedgerEntryData | undefined): unknown {
  const val = entryVal(entry);
  return val && scValToNative(val);
}

/** A Rust `Map<K,V>` may decode to a JS `Map` or a plain object depending on key type -
 *  `scValToNative`'s own behavior isn't assumed here, both are handled. */
function mapEntries(native: unknown): Array<[string, unknown]> {
  if (native instanceof Map) return [...native.entries()].map(([k, v]) => [String(k), v]);
  if (native && typeof native === "object")
    return Object.entries(native as Record<string, unknown>);
  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** i128 amounts decode to `bigint` via scValToNative; anything else doesn't parse as an amount. */
function asBigInt(value: unknown): bigint | null {
  return typeof value === "bigint" ? value : null;
}

// ─── wasmHash verification ────────────────────────────────────────────────────

/**
 * Confirms a registry entry's contract still exists on-chain with the recorded wasmHash before
 * anything is decoded against it. Returns false (and pushes an `unrecognizedPositions` entry) on
 * either "contract not found" (a registry-integrity gap, not "this account has no position") or
 * a wasmHash mismatch (halt-on-unknown, same
 * invariant the exit adapters hold to).
 *
 * `live` is the code the ledger returned for the entry's instance - null when the contract does
 * not exist, is not Wasm-backed, or names code that cannot be resolved, the same reading
 * `readLiveCodeIdentity` gives - fetched for every entry in one batched read of the instances and
 * one of the external-reference tags, so verifying the registry costs two round trips at most
 * rather than one per contract.
 */
function verifyEntry(
  entry: ContractRegistryEntry,
  live: CodeIdentity | null,
  unrecognized: UnrecognizedDefiPosition[]
): boolean {
  if (live === null) {
    // The registry already records this entry as absent from the network (verifiedLive: false:
    // documented by the protocol but not deployed). Still absent is the registry's fact, not
    // this account's, and flagging it would block every account on the network - so it is
    // skipped only while the network agrees with the registry. The moment it resolves, the
    // branch below reports it, because a contract the registry has no hash for cannot be read.
    if (!entry.verifiedLive) return false;
    unrecognized.push({
      protocol: entry.protocol,
      rawType: "registry-entry-unresolvable",
      reason: `registered ${entry.kind} contract ${entry.address} could not be resolved on ${entry.network}`,
    });
    return false;
  }
  if (entry.wasmHash === null) {
    unrecognized.push({
      protocol: entry.protocol,
      rawType: "registry-entry-unpinned",
      reason: `registered ${entry.kind} contract ${entry.address} resolves on ${entry.network} (wasmHash ${live.wasmHash}) but the registry records no wasmHash to verify it against`,
    });
    return false;
  }
  if (codeMatchesEntry(entry, live)) return true;
  const liveReference = live.kind === "wasm" ? "its own Wasm" : `${live.owner} tag ${live.tag}`;
  const pinnedReference =
    entry.executableOwner === undefined
      ? "its own Wasm"
      : `${entry.executableOwner} tag ${entry.executableTag}`;
  if (liveReference !== pinnedReference) {
    unrecognized.push({
      protocol: entry.protocol,
      rawType: "executable-reference-mismatch",
      reason: `registered ${entry.kind} contract ${entry.address} takes its code from ${liveReference}, not the registry's recorded ${pinnedReference}`,
    });
    return false;
  }
  unrecognized.push({
    protocol: entry.protocol,
    rawType: "wasmhash-mismatch",
    reason: `registered ${entry.kind} contract ${entry.address} is running wasmHash ${live.wasmHash}, not the registry's recorded ${entry.wasmHash}`,
  });
  return false;
}

// ─── Blend pool: supply/borrow ────────────────────────────────────────────────

/** One side of an account's entry in a Blend pool, as amounts by reserve index; null when it is not
 *  that. */
function reserveAmounts(side: unknown): Array<[string, bigint]> | null {
  if (!isRecord(side)) return null;
  const amounts: Array<[string, bigint]> = [];
  for (const [index, amount] of mapEntries(side)) {
    const value = asBigInt(amount);
    if (value === null) return null;
    amounts.push([index, value]);
  }
  return amounts;
}

async function readBlendPoolPositions(
  read: LedgerBatchReader,
  entry: ContractRegistryEntry,
  address: string,
  unrecognized: UnrecognizedDefiPosition[]
): Promise<DefiPosition[]> {
  const flag = (rawType: string, reason: string): void => {
    unrecognized.push({ protocol: "blend", rawType, reason });
  };
  const resListKey = contractDataKey(entry.address, symbolVal("ResList"));
  const positionsKey = contractDataKey(entry.address, variantVal("Positions", addressVal(address)));
  const results = await read([resListKey, positionsKey]);

  const held = results.get(ledgerKeyId(positionsKey));
  if (!held) return [];
  const sides = contractDataScVal(held);
  const supply = isRecord(sides) ? reserveAmounts(sides.supply) : null;
  const collateral = isRecord(sides) ? reserveAmounts(sides.collateral) : null;
  const liabilities = isRecord(sides) ? reserveAmounts(sides.liabilities) : null;
  if (!supply || !collateral || !liabilities) {
    flag(
      "positions-unreadable",
      `pool ${entry.address} holds an entry for this account that could not be decoded`
    );
    return [];
  }

  const reserveList = contractDataScVal(results.get(ledgerKeyId(resListKey)));
  const assetFor = (index: string, amount: bigint): string | null => {
    const asset: unknown = Array.isArray(reserveList) ? reserveList[Number(index)] : undefined;
    if (typeof asset === "string") return asset;
    flag(
      "reserve-unknown",
      `pool ${entry.address} holds ${amount} for this account in reserve ${index}, whose asset could not be read`
    );
    return null;
  };

  const supplyTotals = new Map<string, bigint>();
  for (const [index, amount] of [...supply, ...collateral]) {
    supplyTotals.set(index, (supplyTotals.get(index) ?? 0n) + amount);
  }

  const positions: DefiPosition[] = [];
  for (const [index, total] of supplyTotals) {
    const assetAddress = total === 0n ? null : assetFor(index, total);
    if (!assetAddress) continue;
    const position: BlendSupplyPosition = {
      protocol: "blend",
      positionType: "supply",
      contractAddress: entry.address,
      wasmHash: entry.wasmHash ?? undefined,
      assetAddress,
      bTokenAmount: total.toString(),
      usdValue: null,
    };
    positions.push(position);
  }

  for (const [index, debt] of liabilities) {
    const assetAddress = debt === 0n ? null : assetFor(index, debt);
    if (!assetAddress) continue;
    const position: BlendBorrowPosition = {
      protocol: "blend",
      positionType: "borrow",
      contractAddress: entry.address,
      wasmHash: entry.wasmHash ?? undefined,
      assetAddress,
      dTokenAmount: debt.toString(),
      usdValue: null,
    };
    positions.push(position);
  }

  return positions;
}

// ─── Blend backstop: the account's deposit per pool ──────────────────────────

/**
 * Backstop deposits live in the backstop contract, keyed by (pool, user), not in the pool: one
 * read per registered pool of the same version. The deposit token is the backstop's own (the
 * BLND:USDC LP share), read from its instance. A deposit is reported whole - shares not queued
 * plus every queued withdrawal - because all of it is the account's to take out or wait for; the
 * exit adapter reads the queue itself to decide which.
 */
async function readBlendBackstopPositions(
  read: LedgerBatchReader,
  backstop: ContractRegistryEntry,
  entries: ContractRegistryEntry[],
  address: string,
  unrecognized: UnrecognizedDefiPosition[]
): Promise<DefiPosition[]> {
  const pools = entries.filter(
    (e) =>
      e.network === backstop.network &&
      e.protocol === "blend" &&
      e.kind === "pool" &&
      e.version === backstop.version &&
      e.verifiedLive
  );
  if (pools.length === 0) return [];
  const keys = pools.map((pool) => backstopBalanceKey(backstop.address, pool.address, address));
  const backstopKey = instanceKey(backstop.address);
  const results = await read([backstopKey, ...keys]);
  const instance = results.get(ledgerKeyId(backstopKey));
  // The backstop keeps its config under bare symbols (`BToken` is the deposit token).
  const backstopToken = instance
    ? asAddress(parseInstance(instance).storage.get('"BToken"'))
    : null;

  const positions: DefiPosition[] = [];
  for (let i = 0; i < pools.length; i++) {
    const val = results.get(ledgerKeyId(keys[i]!));
    if (!val) continue;
    let balance: UserBalance;
    try {
      balance = UserBalance.fromLedgerEntryData(val.toXdr("base64"), Math.floor(Date.now() / 1000));
    } catch {
      unrecognized.push({
        protocol: "blend",
        rawType: "backstop-balance-unreadable",
        reason: `backstop ${backstop.address} holds an entry for this account and pool ${pools[i]!.address} that could not be decoded`,
      });
      continue;
    }
    const total = balance.shares + balance.totalQ4W;
    if (total <= 0n) continue;
    if (!backstopToken) {
      unrecognized.push({
        protocol: "blend",
        rawType: "backstop-token-unknown",
        reason: `backstop ${backstop.address} holds ${total} shares for this account in pool ${pools[i]!.address} but its deposit token could not be read`,
      });
      continue;
    }
    const position: BlendSupplyPosition = {
      protocol: "blend",
      positionType: "supply",
      contractAddress: pools[i]!.address,
      wasmHash: pools[i]!.wasmHash ?? undefined,
      assetAddress: backstopToken,
      bTokenAmount: total.toString(),
      usdValue: null,
      isBackstop: true,
    };
    positions.push(position);
  }
  return positions;
}

// ─── the lists of pools ──────────────────────────────────────────────────────

/** How long a full sweep's lists of pools may stand in for reading every pool again. */
export const POOL_CATALOGUE_TTL_MS = 60 * 60_000;

/**
 * The pools a full sweep found, kept only when it read every factory and router without a gap: a
 * sweep that finds a list missing here reads all of it, and would do so out of its turn. Whoever uses
 * the lists checks them against the ledger in the same round of reads:
 *
 * - The indexes behind them only grow (the factory's `PairAddressesNIndexed`, the router's
 *   `TokensSet`), so entries past a remembered list are the new ones. A pool created in a token set
 *   already listed moves the router's `PoolCounter`, and which pools the sets have is then read again.
 * - Where a pool keeps the account's share, its share token or its own storage, is written once, at
 *   creation. Only another code could change it, and `codesStand` sees whether one has run there
 *   since. That holds for the codes the registry knows. A pool that runs any other is read again.
 *
 * A pool the router took out since moves nothing, and is reported until this expires.
 */
interface PoolCatalogue {
  readAt: number;
  /** The oldest and the newest ledger behind it. A code that changed after the oldest may be in it or
   *  not. */
  ledgers: { oldest: number; newest: number };
  /** A Soroswap factory's pairs, in index order. */
  pairs: Map<string, string[]>;
  /** An Aquarius router's token sets and pools. */
  routers: Map<string, RouterPools>;
}

interface PoolLists {
  /** What this sweep may take as read; null when it reads every pool itself. */
  known: PoolCatalogue | null;
  /** What this sweep found. */
  learned: Pick<PoolCatalogue, "pairs" | "routers">;
  /** Set when a pool is no longer what `known` says. */
  outdated: boolean;
  /** Reads what a list needs and nothing else does. */
  read: LedgerBatchReader;
  answers: AnswerLedgers;
}

/** The events the network records when a contract changes its code. They are `system` events, which no
 *  contract can send. */
export const CODE_CHANGES: stellarRpc.Api.EventFilter = {
  type: "system",
  topics: [[xdr.ScVal.scvSymbol("executable_update").toXdr("base64"), "**"]],
};

/** How many of them one answer may hold. */
export const MAX_CODE_CHANGES = 1_000;

/** How long the provider may take to say what changed. After that, reading every pool is sooner. */
export const CODE_CHECK_TIMEOUT_MS = 3_000;

/** The last ledger whose events an answer holds whole. One call looks at 10,000 ledgers at most and
 *  a full page ends at its last event, and neither says so: the cursor is where it stopped. */
export function eventsThrough({ events, cursor }: stellarRpc.Api.GetEventsResponse): number {
  const ledger = Number(BigInt(cursor.split("-")[0]!) >> 32n);
  return cursor === events.at(-1)?.id ? ledger - 1 : ledger;
}

/** The entries that name the code of the pools that take theirs from another contract. That contract
 *  can write another one there, and the pool records no event. */
function codeTags(pools: Iterable<AquariusPoolView>): xdr.LedgerKey[] {
  const keys = new Map<string, xdr.LedgerKey>();
  for (const { code } of pools) {
    if (code?.kind !== "external-ref") continue;
    const name = `${code.owner}\n${code.tag}`;
    if (!keys.has(name)) keys.set(name, externalRefTagKey(code.owner, code.tag));
  }
  return [...keys.values()];
}

/** What the provider says of the codes behind a remembered list. */
interface CodeCheck {
  /** Whether a listed pool, or what lists it, got another code after the list was read. */
  changed: boolean;
  /** The last ledger it looked at. */
  through: number;
}

/** Null when the provider does not say. */
async function checkCodes(
  rpc: SweepReader,
  { ledgers, pairs, routers }: PoolCatalogue
): Promise<CodeCheck | null> {
  const pools = [...routers.values()].flatMap((router) => [...router.pools.values()]);
  const listed = new Set([...pairs.keys(), ...routers.keys(), ...pools.map(({ pool }) => pool)]);
  if (listed.size === 0) return { changed: false, through: Infinity };
  const tags = codeTags(pools);
  const readIn = ledgers.oldest;
  try {
    const [changes, named] = await withTimeout(
      Promise.all([
        rpc.getEvents({ startLedger: readIn, filters: [CODE_CHANGES], limit: MAX_CODE_CHANGES }),
        tags.length > 0 ? rpc.getLedgerEntries(...tags) : null,
      ]),
      CODE_CHECK_TIMEOUT_MS,
      "the provider did not say which codes changed"
    );
    const upgraded = changes.events.some(({ ledger, contractId }) => {
      const contract = contractId?.contractId();
      // One that leaves out its contract or its ledger can be about any of them.
      return !(ledger <= readIn) && (contract === undefined || listed.has(contract));
    });
    const unmoved = (named?.entries ?? []).filter(
      ({ lastModifiedLedgerSeq = Infinity }) => lastModifiedLedgerSeq <= readIn
    );
    return {
      changed: upgraded || unmoved.length < tags.length,
      through: Math.min(eventsThrough(changes), named ? named.latestLedger : Infinity),
    };
  } catch {
    return null;
  }
}

/**
 * Whether every pool a sweep took from a remembered list ran one code in all the ledgers the list and
 * the sweep's own answers came from. Null when that cannot be told: the provider does not say, or an
 * answer is older than the list, which may name a share token that did not hold the shares yet.
 */
async function codesStand(
  rpc: SweepReader,
  known: PoolCatalogue,
  answers: AnswerLedgers,
  asked: Promise<CodeCheck | null>
): Promise<boolean | null> {
  let check = await asked;
  const newest = Math.max(answers.newest, known.ledgers.newest);
  // A ledger that closed meanwhile can be in the balances and not in this answer.
  if (check && !check.changed && check.through < newest) check = await checkCodes(rpc, known);
  if (check?.changed) return false;
  const isWhole = check !== null && check.through >= newest;
  return isWhole && answers.oldest >= known.ledgers.oldest ? true : null;
}

/** The start of an append-only index that need not be read again. An index shorter than what was
 *  remembered is not the one that was remembered. */
const knownStart = <T>(remembered: T[] | undefined, count: number): T[] =>
  remembered && remembered.length <= count ? remembered : [];

const indexesFrom = (start: number, count: number): number[] =>
  Array.from({ length: count - start }, (_, i) => start + i);

// ─── Soroswap: every pair the factory deployed ───────────────────────────────

/** A factory that lists more pairs than this is flagged, not enumerated. Reading a list this long
 *  takes 100 calls: 50 for the index and 50 for the balances. */
const MAX_FACTORY_PAIRS = 10_000;

interface ParsedInstance {
  /** The code the instance names, before an external reference is followed. */
  ref: CodeRef | null;
  /** Instance storage by its key's native JSON form, e.g. '["TotalPairs"]' or '0'. */
  storage: Map<string, xdr.ScVal>;
}

/** A contract instance entry as its code hash and storage. Pure: one entry in, no network. */
function parseInstance(val: xdr.LedgerEntryData): ParsedInstance {
  const instance = instanceOfEntry(val);
  const storage = new Map<string, xdr.ScVal>();
  for (const entry of instance.storage ?? []) {
    let name: unknown;
    try {
      name = JSON.stringify(scValToNative(entry.key));
    } catch {
      continue;
    }
    if (typeof name !== "string") continue;
    storage.set(name, entry.val);
  }
  return { ref: codeRefOf(instance), storage };
}

const instanceKey = (contractAddress: string): xdr.LedgerKey =>
  new Contract(contractAddress).getFootprint();

const asAddress = (val: xdr.ScVal | undefined): string | null => {
  if (!val || val.type !== "scvAddress") return null;
  return Address.fromScAddress(val.address).toString();
};

/**
 * Soroswap pairs are deployed by the factory and share one code hash, so the registry lists the
 * factory and one representative pair, and the pairs themselves are enumerated here: the factory
 * keeps `TotalPairs` in its instance and `PairAddressesNIndexed(i)` per pair (soroswap/core,
 * contracts/factory). Every pair's SEP-41 `Balance(user)` is read in one chunked sweep; the pairs
 * the account holds shares of are then read in one more chunked sweep, verified against the
 * registry's pair code (halt-on-unknown, same as any other contract), and their two tokens taken
 * from instance keys 0 and 1 (Token0, Token1). Every sweep is chunked and bounded by the pair
 * cap, so a stranger gifting one share of every pair to an account cannot inflate its analysis
 * beyond a fixed number of reads.
 */
async function readSoroswapFactoryPairs(
  read: LedgerBatchReader,
  factory: ContractRegistryEntry,
  entries: ContractRegistryEntry[],
  address: string,
  unrecognized: UnrecognizedDefiPosition[],
  lists: PoolLists
): Promise<DefiPosition[]> {
  const flag = (rawType: string, reason: string): void => {
    unrecognized.push({ protocol: "soroswap", rawType, reason });
  };

  const factoryKey = instanceKey(factory.address);
  const factoryVal = (await read([factoryKey])).get(ledgerKeyId(factoryKey));
  const total = factoryVal
    ? scValToNative(parseInstance(factoryVal).storage.get('["TotalPairs"]') ?? xdr.ScVal.scvVoid())
    : null;
  const count = typeof total === "number" ? total : null;
  if (count === null) {
    flag("factory-unreadable", `Soroswap factory ${factory.address} did not expose its pair count`);
    return [];
  }
  if (count > MAX_FACTORY_PAIRS) {
    flag(
      "factory-too-large",
      `Soroswap factory ${factory.address} lists ${count} pairs, above the ${MAX_FACTORY_PAIRS} this read enumerates`
    );
    return [];
  }

  const known = knownStart(lists.known?.pairs.get(factory.address), count);
  const indexKeys = indexesFrom(known.length, count).map((i) =>
    contractDataKey(factory.address, variantVal("PairAddressesNIndexed", xdr.ScVal.scvU32(i)))
  );
  const indexed = await lists.read(indexKeys);
  const pairs = new Set<string>(known);
  for (const key of indexKeys) {
    const pair = asAddress(entryVal(indexed.get(ledgerKeyId(key))));
    if (pair) pairs.add(pair);
  }
  if (pairs.size !== count) {
    // An index the factory counts but the ledger does not return (an entry it does not hold,
    // or a partial response) could hide a pair the account holds; say so instead of pretending
    // the sweep was complete, and still report what did resolve.
    flag(
      "factory-index-gap",
      `Soroswap factory ${factory.address} lists ${count} pairs but only ${pairs.size} resolved to a distinct address`
    );
  }
  const pairList = [...pairs];
  if (pairList.length === count) lists.learned.pairs.set(factory.address, pairList);

  const balanceOfAccount = variantVal("Balance", addressVal(address));
  const balanceKeys = pairList.map((pair) => contractDataKey(pair, balanceOfAccount));
  const balances = await read(balanceKeys);
  const held: Array<{ pair: string; shares: bigint }> = [];
  for (let i = 0; i < pairList.length; i++) {
    const balance = balances.get(ledgerKeyId(balanceKeys[i]!));
    if (!balance) continue;
    const pair = pairList[i]!;
    const shares = asBigInt(contractDataScVal(balance));
    if (shares === null) {
      flag(
        "pair-balance-unreadable",
        `Soroswap pair ${pair} holds an entry for this account that could not be decoded`
      );
    } else if (shares !== 0n) {
      held.push({ pair, shares });
    }
  }
  if (held.length === 0) return [];

  const heldKeys = held.map(({ pair }) => instanceKey(pair));
  const instances = await read(heldKeys);
  const pairEntries = entries.filter(
    (e) => e.network === factory.network && e.protocol === "soroswap" && e.kind === "pair"
  );
  const parsed = heldKeys.map((key) => {
    const val = instances.get(ledgerKeyId(key));
    return val ? parseInstance(val) : null;
  });
  const codes = await resolveCodeRefs(
    read,
    parsed.map((p) => p?.ref ?? null)
  );

  const positions: DefiPosition[] = [];
  for (let i = 0; i < held.length; i++) {
    const { pair, shares } = held[i]!;
    const instance = parsed[i];
    if (!instance) {
      flag(
        "pair-code-unknown",
        `Soroswap pair ${pair} holds ${shares} shares for this account but has no contract instance on the ledger`
      );
      continue;
    }
    const code = codes[i] ?? null;
    if (code === null || !pairEntries.some((e) => codeMatchesEntry(e, code))) {
      flag(
        "pair-code-unknown",
        `Soroswap pair ${pair} holds ${shares} shares for this account but runs code the registry has not verified as a Soroswap pair`
      );
      continue;
    }
    const token0 = asAddress(instance.storage.get("0"));
    const token1 = asAddress(instance.storage.get("1"));
    const position: SoroswapLpPosition = {
      protocol: "soroswap",
      positionType: "lp",
      contractAddress: pair,
      wasmHash: code.wasmHash,
      shareAmount: shares.toString(),
      usdValue: null,
      ...(token0 && token1 ? { tokens: [token0, token1] as [string, string] } : {}),
    };
    positions.push(position);
  }
  return positions;
}

// ─── Aquarius: every pool the router knows ───────────────────────────────────

/** A router that lists more token sets than this, or more pools, is flagged, not enumerated. Lower
 *  than for pairs: a pool's instance takes about twenty times the memory of a pair's index entry. */
const MAX_ROUTER_POOLS = 2_000;

const AQUARIUS_POOL_TYPES: readonly AquariusPoolType[] = [
  "constant_product",
  "stable",
  "concentrated",
];

function aquariusPoolType(version: string): AquariusPoolType | null {
  return (AQUARIUS_POOL_TYPES as readonly string[]).includes(version)
    ? (version as AquariusPoolType)
    : null;
}

/** The router keys a token set's pools by sha256 over the tokens' ScVal XDR, concatenated. */
export function aquariusTokensHash(tokens: string[]): Buffer {
  return Buffer.from(hash(Buffer.concat(tokens.map((t) => new Address(t).toScVal().toXdr()))));
}

const asU128 = (val: xdr.ScVal | undefined): bigint | null => {
  if (!val) return null;
  const native: unknown = scValToNative(val);
  if (typeof native === "bigint") return native;
  if (typeof native === "number" && Number.isInteger(native)) return BigInt(native);
  return null;
};

/** Every address in an ScVec of addresses; null when the value is not exactly that. */
function asAddressList(val: xdr.ScVal | undefined): string[] | null {
  if (!val || val.type !== "scvVec") return null;
  const out: string[] = [];
  for (const item of val.vec ?? []) {
    const address = asAddress(item);
    if (address === null) return null;
    out.push(address);
  }
  return out;
}

/**
 * A `TokensSetPools` map value. The router stores each pool as a struct `{ address, pool_type }`
 * (its `get_pools` getter unwraps it to the address, which is why a simulated call shows a plain
 * map of addresses); a bare address is accepted too so an older router build still decodes.
 */
function aquariusPoolAddress(val: xdr.ScVal): string | null {
  if (val.type === "scvAddress") return asAddress(val);
  if (val.type !== "scvMap") return null;
  for (const entry of val.map ?? []) {
    const key = entry.key;
    if (key.type === "scvSymbol" && key.sym.toString() === "address") {
      return asAddress(entry.val);
    }
  }
  return null;
}

export interface AquariusPoolView {
  pool: string;
  /** The pool's live code; null when it cannot be resolved. */
  code: CodeIdentity | null;
  /** The pool's tokens in the pool's own order; null when the instance does not list them whole. */
  tokens: string[] | null;
  shareToken: string | null;
}

interface RouterPools {
  /** The router's `PoolCounter`, which every pool it creates raises. Null when it cannot be trusted
   *  to have counted no pool these lists lack. */
  created: bigint | null;
  /** In index order. */
  tokenSets: string[][];
  pools: Map<string, AquariusPoolView>;
  /** False when the ledger withheld or this read could not decode something the router lists. */
  complete: boolean;
}

/** What each pool's instance says. A pool whose instance the ledger does not return has no view. */
async function readPoolViews(
  read: LedgerBatchReader,
  pools: string[]
): Promise<Map<string, AquariusPoolView>> {
  const keys = pools.map(instanceKey);
  const instances = await read(keys);
  const parsed = keys.map((key) => {
    const val = instances.get(ledgerKeyId(key));
    return val ? parseInstance(val) : null;
  });
  const codes = await resolveCodeRefs(
    read,
    parsed.map((p) => p?.ref ?? null)
  );
  const views = new Map<string, AquariusPoolView>();
  parsed.forEach((instance, i) => {
    if (!instance) return;
    const tokens = instance.storage.has('["Tokens"]')
      ? asAddressList(instance.storage.get('["Tokens"]'))
      : (() => {
          const a = asAddress(instance.storage.get('["TokenA"]'));
          const b = asAddress(instance.storage.get('["TokenB"]'));
          return a && b ? [a, b] : null;
        })();
    views.set(pools[i]!, {
      pool: pools[i]!,
      code: codes[i] ?? null,
      tokens,
      shareToken: asAddress(instance.storage.get('["TokenShare"]')),
    });
  });
  return views;
}

/**
 * Every pool the Aquarius router knows, with what its instance says about it. Exported so the
 * live integration test can assert the sweep enumerates real pools - a change in the router's
 * storage shape must fail loudly there, never read as "this account holds nothing".
 */
export function enumerateAquariusPools(
  reader: LedgerReader,
  router: ContractRegistryEntry,
  flag: (rawType: string, reason: string) => void
): Promise<AquariusPoolView[] | null> {
  return enumerateRouterPools(
    mergedReads(limitReads(reader, LEDGER_READ_CONCURRENCY)),
    router,
    flag
  ).then((list) => (list === null ? null : [...list.pools.values()]));
}

/** The router codes known to raise `PoolCounter` with every pool they create: each of the three ways
 *  to create one was run with them on the ledger's state. */
const COUNTS_EVERY_POOL: ReadonlySet<string> = new Set([
  "b369fb31aea78d4bae7678405b1b46fe6349ea1b9997cf643fb23ffe72865442",
  "279e70c6e54208ba7b0825d0f3658dda5488a1d606133d7caa2178d146b42993",
  "820868745cb6e8738ce98e15bea140b3037015ab33a9b4c09561eb0b4df10439",
]);

async function enumerateRouterPools(
  read: LedgerBatchReader,
  router: ContractRegistryEntry,
  flag: (rawType: string, reason: string) => void,
  lists?: PoolLists
): Promise<RouterPools | null> {
  const known = lists?.known?.routers.get(router.address);
  const readForList = lists?.read ?? read;
  const routerKey = instanceKey(router.address);
  const routerVal = (await read([routerKey])).get(ledgerKeyId(routerKey));
  const { ref, storage: counters } = routerVal ? parseInstance(routerVal) : {};
  const count = asU128(counters?.get('["TokensSetCounter"]'));
  if (count === null) {
    flag(
      "router-unreadable",
      `Aquarius router ${router.address} did not expose its token-set count`
    );
    return null;
  }
  if (count > BigInt(MAX_ROUTER_POOLS)) {
    flag(
      "router-too-large",
      `Aquarius router ${router.address} lists ${count} token sets, above the ${MAX_ROUTER_POOLS} this read enumerates`
    );
    return null;
  }

  const countsEveryPool = ref?.kind === "wasm" && COUNTS_EVERY_POOL.has(ref.wasmHash);
  const created = countsEveryPool ? asU128(counters?.get('["PoolCounter"]')) : null;
  if (
    known &&
    created !== null &&
    created === known.created &&
    known.tokenSets.length === Number(count)
  ) {
    return known;
  }

  const knownSets = knownStart(known?.tokenSets, Number(count));
  const setKeys = indexesFrom(knownSets.length, Number(count)).map((i) =>
    contractDataKey(
      router.address,
      variantVal("TokensSet", nativeToScVal(BigInt(i), { type: "u128" }))
    )
  );
  const sets = await readForList(setKeys);
  const tokenSets: string[][] = [...knownSets];
  for (const key of setKeys) {
    const val = sets.get(ledgerKeyId(key));
    const tokens = val ? asAddressList(contractDataEntry(val).val) : null;
    if (tokens) tokenSets.push(tokens);
  }
  const poolKeys = tokenSets.map((tokens) =>
    contractDataKey(
      router.address,
      variantVal("TokensSetPools", xdr.ScVal.scvBytes(aquariusTokensHash(tokens)))
    )
  );
  const poolMaps = await readForList(poolKeys);
  const pools = new Set<string>();
  let poolMapsMissing = 0;
  let poolEntriesUnrecognized = 0;
  for (const key of poolKeys) {
    const val = poolMaps.get(ledgerKeyId(key));
    if (!val) {
      poolMapsMissing += 1;
      continue;
    }
    const map = contractDataEntry(val).val;
    if (map.type !== "scvMap") {
      poolEntriesUnrecognized += 1;
      continue;
    }
    for (const entry of map.map ?? []) {
      const pool = aquariusPoolAddress(entry.val);
      if (pool) pools.add(pool);
      else poolEntriesUnrecognized += 1;
    }
  }
  // Whatever the ledger did not return or this read could not decode may hide a pool the
  // account holds shares in; say so rather than narrowing the sweep in silence.
  const indexGap =
    tokenSets.length !== Number(count) || poolMapsMissing > 0 || poolEntriesUnrecognized > 0;
  if (indexGap) {
    flag(
      "router-index-gap",
      `Aquarius router ${router.address}: ${count} token sets listed, ${tokenSets.length} resolved; ` +
        `${poolMapsMissing} pool maps missing; ${poolEntriesUnrecognized} pool entries not decodable`
    );
  }
  if (pools.size > MAX_ROUTER_POOLS) {
    flag(
      "router-too-large",
      `Aquarius router ${router.address} lists ${pools.size} pools, above the ${MAX_ROUTER_POOLS} this read enumerates`
    );
    return null;
  }

  const unseen = await readPoolViews(
    readForList,
    [...pools].filter((pool) => !known?.pools.has(pool))
  );
  const views = new Map<string, AquariusPoolView>();
  for (const pool of pools) {
    const view = known?.pools.get(pool) ?? unseen.get(pool);
    if (view) views.set(pool, view);
  }
  const missing = pools.size - views.size;
  const codeUnresolved = [...views.values()].some((view) => view.code === null);
  if (missing > 0) {
    flag(
      "pool-unreadable",
      `Aquarius router ${router.address} lists ${missing} pool${missing === 1 ? "" : "s"} whose instance the ledger did not return`
    );
  }
  return {
    // A list read from an older ledger than the count can lack a pool the count includes.
    created: lists?.answers.allSince(routerKey) ? created : null,
    tokenSets,
    pools: views,
    complete: !indexGap && missing === 0 && !codeUnresolved,
  };
}

interface AquariusHolding {
  amount: bigint;
  /** Whether the account has something there. */
  open: boolean;
}

function sharesHeld(balance: unknown): AquariusHolding | null {
  const amount = asBigInt(balance);
  return amount === null ? null : { amount, open: amount !== 0n };
}

/** What a concentrated pool keeps for an account: its tick ranges and their liquidity. The entry
 *  stays, empty, once everything is withdrawn. */
function rangesHeld(user: unknown): AquariusHolding | null {
  if (!isRecord(user) || !Array.isArray(user.positions)) return null;
  const amount = asBigInt(user.raw_liquidity);
  return amount === null ? null : { amount, open: amount !== 0n || user.positions.length > 0 };
}

/**
 * Aquarius pools are deployed by the router and come in three codes. The LP shares of a
 * constant-product or stableswap pool live in a separate share-token contract; a concentrated pool
 * has no shares and keeps each account's ranges itself. The registry lists the router and one
 * representative pool per code, and the pools are enumerated here from the router's storage
 * (`TokensSetCounter`, `TokensSet(i)`, `TokensSetPools(hash)`; aquarius liquidity_pool_router).
 * The account's entry in each one, the share token's SEP-41 `Balance(account)` or the concentrated
 * pool's `User(account)`, is read in one chunked sweep, so a stranger gifting shares in many pools
 * adds no reads. A held pool is matched against the registry's pool codes; a code the registry has
 * not verified is flagged, never decoded.
 *
 * A concentrated position is reported with the liquidity of its ranges as `shareAmount` and without
 * `tokens`, the assets an exit pays into the account: LumenWipe has no exit for these pools.
 */
async function readAquariusRouterPools(
  read: LedgerBatchReader,
  router: ContractRegistryEntry,
  entries: ContractRegistryEntry[],
  address: string,
  unrecognized: UnrecognizedDefiPosition[],
  lists: PoolLists
): Promise<DefiPosition[]> {
  const flag = (rawType: string, reason: string): void => {
    unrecognized.push({ protocol: "aquarius", rawType, reason });
  };
  const knownCodes: Array<{ entry: ContractRegistryEntry; type: AquariusPoolType }> = [];
  for (const e of entries) {
    if (e.network !== router.network || e.protocol !== "aquarius" || e.kind !== "pool") continue;
    const type = aquariusPoolType(e.version);
    if (!type) {
      flag(
        "registry-version-unknown",
        `registry entry ${e.address} names Aquarius pool code version "${e.version}", which this read does not know`
      );
      continue;
    }
    knownCodes.push({ entry: e, type });
  }

  const list = await enumerateRouterPools(read, router, flag, lists);
  if (list === null) return [];
  if (list.complete) lists.learned.routers.set(router.address, list);

  const sharesOfAccount = variantVal("Balance", addressVal(address));
  const rangesOfAccount = variantVal("User", addressVal(address));

  const readable: Array<{
    view: AquariusPoolView;
    type: AquariusPoolType | undefined;
    /** The entry that says what the account has in the pool. */
    key: xdr.LedgerKey;
  }> = [];
  /** The pools whose instance is read again: what the list says of them is not enough. */
  const doubted = new Set<AquariusPoolView>();
  for (const view of list.pools.values()) {
    const code = view.code;
    const type = code
      ? knownCodes.find(({ entry }) => codeMatchesEntry(entry, code))?.type
      : undefined;
    if (!type) doubted.add(view);
    if (type === "concentrated") {
      const key = contractDataKey(view.pool, rangesOfAccount);
      readable.push({ view, type, key });
    } else if (view.shareToken) {
      const key = contractDataKey(view.shareToken, sharesOfAccount);
      readable.push({ view, type, key });
    } else {
      // A share-based pool always names its share token. Without one the account may hold a
      // position there that cannot be read: in a pool code the registry does not know yet, or in
      // one it does whose instance is not what that code writes.
      flag(
        type ? "pool-share-token-unknown" : "pool-code-unknown",
        type
          ? `Aquarius pool ${view.pool} names no share token, so this account's position in it, if any, cannot be read`
          : `Aquarius pool ${view.pool} runs code the registry has not verified and names no share token, so this account's position in it, if any, cannot be read`
      );
    }
  }

  const entriesHeld = await read(readable.map(({ key }) => key));
  const held: Array<(typeof readable)[number] & { amount: bigint }> = [];
  for (const pool of readable) {
    const entry = entriesHeld.get(ledgerKeyId(pool.key));
    if (!entry) continue;
    const native = contractDataScVal(entry);
    const holding = pool.type === "concentrated" ? rangesHeld(native) : sharesHeld(native);
    if (!holding) {
      flag(
        "pool-balance-unreadable",
        `Aquarius pool ${pool.view.pool} holds an entry for this account that could not be decoded`
      );
    } else if (holding.open) {
      held.push({ ...pool, amount: holding.amount });
      doubted.add(pool.view);
    }
  }
  // Answered from the list's own read when this sweep made it, so only a remembered pool can differ.
  const live = await readPoolViews(
    read,
    Array.from(doubted, ({ pool }) => pool)
  );
  if (lists.known && [...doubted].some((view) => !isDeepStrictEqual(live.get(view.pool), view))) {
    lists.outdated = true;
  }

  const positions: DefiPosition[] = [];
  for (const { view, type, amount } of held) {
    if (!type) {
      flag(
        "pool-code-unknown",
        `Aquarius pool ${view.pool} holds ${amount} shares for this account but runs code the registry has not verified as an Aquarius pool`
      );
      continue;
    }
    const position: AquariusLpPosition = {
      protocol: "aquarius",
      positionType: "lp",
      contractAddress: view.pool,
      wasmHash: view.code?.wasmHash,
      shareAmount: amount.toString(),
      usdValue: null,
      ...(view.shareToken ? { shareToken: view.shareToken } : {}),
      poolType: type,
      // Omitted rather than empty when the instance did not list every token: an exit would read
      // an empty list as "no minimums to set".
      ...(view.tokens ? { tokens: view.tokens } : {}),
    };
    positions.push(position);
  }
  return positions;
}

// ─── Phoenix LP shares and stakes ──────────────────────────────────────────────

/**
 * A Phoenix pool is not its own share token: its `CONFIG` names `share_token`, a separate SEP-41
 * contract, and `stake_contract`, where bonded shares live. Both of the account's entries are read
 * in one call: shares bonded in full leave a zero share balance, so the stake is the only trace of
 * the position. Each stake is reported on the pool with the share token, so the exit groups it
 * with the LP and its verifier knows the token the withdrawal returns.
 */
async function readPhoenixPosition(
  read: LedgerBatchReader,
  entry: ContractRegistryEntry,
  address: string,
  verifiedStakes: ReadonlySet<string>,
  unrecognized: UnrecognizedDefiPosition[]
): Promise<DefiPosition[]> {
  const flag = (rawType: string, reason: string): void => {
    unrecognized.push({ protocol: "phoenix", rawType, reason });
  };
  const configKey = phoenixConfigKey(entry.address);
  const config = (await read([configKey])).get(ledgerKeyId(configKey));
  const shareToken = config ? phoenixShareToken(config) : null;
  if (!config || !shareToken) {
    flag(
      "pool-config-unreadable",
      `pool ${entry.address} does not say which share token it uses, so this account's shares and stakes in it, if any, cannot be read`
    );
    return [];
  }
  const stakeContract = phoenixStakeContract(config);

  const balanceKey = contractDataKey(shareToken, variantVal("Balance", addressVal(address)));
  const bondingKey = stakeContract ? bondingInfoKey(stakeContract, address) : null;
  const results = await read(bondingKey ? [balanceKey, bondingKey] : [balanceKey]);

  const positions: DefiPosition[] = [];
  const balance = results.get(ledgerKeyId(balanceKey));
  const shareAmount = balance ? asBigInt(contractDataScVal(balance)) : 0n;
  if (shareAmount === null) {
    flag(
      "share-balance-unreadable",
      `share token ${shareToken} of pool ${entry.address} holds an entry for this account that could not be decoded`
    );
  } else if (shareAmount > 0n) {
    const lp: PhoenixLpPosition = {
      protocol: "phoenix",
      positionType: "lp",
      contractAddress: entry.address,
      wasmHash: entry.wasmHash ?? undefined,
      shareAmount: shareAmount.toString(),
      shareToken,
      usdValue: null,
    };
    positions.push(lp);
  }

  if (!stakeContract || !bondingKey) {
    flag(
      "stake-contract-unknown",
      `pool ${entry.address} names share token ${shareToken} but no stake contract, so its stakes cannot be read`
    );
    return positions;
  }
  const bonding = results.get(ledgerKeyId(bondingKey));
  if (!bonding) return positions;
  if (!verifiedStakes.has(stakeContract)) {
    flag(
      "stake-contract-unregistered",
      `pool ${entry.address} names stake contract ${stakeContract}, which holds an entry for this account but is not a verified registry stake contract on ${entry.network}`
    );
    return positions;
  }
  let stakes: ReturnType<typeof stakesFrom>;
  try {
    stakes = stakesFrom(contractDataEntry(bonding).val);
  } catch {
    stakes = null;
  }
  if (stakes === null) {
    flag(
      "bonding-info-unreadable",
      `stake contract ${stakeContract} holds an entry for this account that could not be decoded`
    );
    return positions;
  }
  for (const stake of stakes) {
    if (stake.amount <= 0n) continue;
    const position: PhoenixStakePosition = {
      protocol: "phoenix",
      positionType: "stake",
      contractAddress: entry.address,
      wasmHash: entry.wasmHash ?? undefined,
      stakedAmount: stake.amount.toString(),
      stakedAtEpoch: stake.timestamp.toString(),
      shareToken,
      usdValue: null,
    };
    positions.push(position);
  }
  return positions;
}

// ─── FxDAO vault ───────────────────────────────────────────────────────────────

/**
 * The vault's own instance (already read once to verify its code) names the denominations it
 * keys vaults by and, per denomination, `Currency(denomination)`: the stablecoin a repay burns.
 */
async function readFxdaoVaults(
  read: LedgerBatchReader,
  entry: ContractRegistryEntry,
  instance: xdr.LedgerEntryData,
  address: string,
  unrecognized: UnrecognizedDefiPosition[]
): Promise<DefiPosition[]> {
  const denominations = fxdaoDenominations(instance);
  if (denominations.length === 0) {
    unrecognized.push({
      protocol: "fxdao",
      rawType: "vault-denominations-unknown",
      reason: `FxDAO contract ${entry.address} names no currency, so this account's vaults, if any, cannot be read`,
    });
    return [];
  }
  const keys = denominations.map((denom) =>
    contractDataKey(
      entry.address,
      variantVal("Vault", xdr.ScVal.scvVec([addressVal(address), symbolVal(denom)]))
    )
  );
  const results = await read(keys);

  const positions: DefiPosition[] = [];
  denominations.forEach((denomination, i) => {
    const vault = results.get(ledgerKeyId(keys[i]!));
    if (!vault) return;
    const native = contractDataScVal(vault);
    const collateral = isRecord(native) ? asBigInt(native.total_collateral) : null;
    const debt = isRecord(native) ? asBigInt(native.total_debt) : null;
    if (collateral === null || debt === null) {
      unrecognized.push({
        protocol: "fxdao",
        rawType: "vault-unreadable",
        reason: `${entry.address} holds a ${denomination} vault for this account that could not be decoded`,
      });
      return;
    }
    const debtToken = fxdaoCurrencyContract(instance, denomination);
    const position: FxdaoCdpPosition = {
      protocol: "fxdao",
      positionType: "cdp",
      contractAddress: entry.address,
      wasmHash: entry.wasmHash ?? undefined,
      denomination,
      collateralAmount: collateral.toString(),
      debtAmount: debt.toString(),
      // Omitted when the vault does not name it: the verifier then refuses the repay, safely.
      ...(debtToken ? { debtToken } : {}),
      usdValue: null,
    };
    positions.push(position);
  });
  return positions;
}

// ─── entry point ────────────────────────────────────────────────────────────

/** What one registry entry's sweep contributes; concatenated in registry order by the caller. */
interface EntryOutcome {
  positions: DefiPosition[];
  unrecognized: UnrecognizedDefiPosition[];
}

async function readEntry(
  read: LedgerBatchReader,
  entry: ContractRegistryEntry,
  instance: xdr.LedgerEntryData | undefined,
  liveCode: CodeIdentity | null,
  entries: ContractRegistryEntry[],
  address: string,
  verifiedStakes: ReadonlySet<string>,
  lists: PoolLists
): Promise<EntryOutcome> {
  const positions: DefiPosition[] = [];
  const unrecognized: UnrecognizedDefiPosition[] = [];
  if (!verifyEntry(entry, liveCode, unrecognized) || !instance) {
    return { positions, unrecognized };
  }

  if (entry.protocol === "blend" && entry.kind === "backstop") {
    positions.push(
      ...(await readBlendBackstopPositions(read, entry, entries, address, unrecognized))
    );
  } else if (entry.kind === "backstop") {
    // Only Blend's backstop has a documented read.
  } else if (entry.protocol === "soroswap" && entry.kind === "factory") {
    positions.push(
      ...(await readSoroswapFactoryPairs(read, entry, entries, address, unrecognized, lists))
    );
  } else if (entry.protocol === "aquarius" && entry.kind === "router") {
    positions.push(
      ...(await readAquariusRouterPools(read, entry, entries, address, unrecognized, lists))
    );
  } else if (entry.protocol === "blend" && entry.kind === "pool") {
    positions.push(...(await readBlendPoolPositions(read, entry, address, unrecognized)));
  } else if (entry.protocol === "fxdao" && entry.kind === "vault") {
    positions.push(...(await readFxdaoVaults(read, entry, instance, address, unrecognized)));
  } else if (entry.protocol === "phoenix" && entry.kind === "pool") {
    positions.push(
      ...(await readPhoenixPosition(read, entry, address, verifiedStakes, unrecognized))
    );
  }
  return { positions, unrecognized };
}

/**
 * Which registry entries this read probes. Two reference contracts ARE probed, because they
 * enumerate the positions' contracts: the Soroswap factory (pairs) and the Aquarius router
 * (pools). Every other factory/router is skipped, and so are pair and Aquarius pool entries:
 * those stand for their code and are never read for balances themselves. An `executable-owner`
 * is probed only to verify its code: it decides what code every pool referencing it runs, so a
 * change to it halts the read like a router change does.
 */
function probedEntries(entries: ContractRegistryEntry[]): ContractRegistryEntry[] {
  return entries.filter((entry) => {
    const soroswapFactory = entry.protocol === "soroswap" && entry.kind === "factory";
    const aquariusRouter = entry.protocol === "aquarius" && entry.kind === "router";
    const aquariusPool = entry.protocol === "aquarius" && entry.kind === "pool";
    if (
      !soroswapFactory &&
      !aquariusRouter &&
      (entry.kind === "factory" || entry.kind === "router")
    )
      return false;
    if (entry.kind === "pair" || aquariusPool) return false;
    return true;
  });
}

/** What the sweeps against one reader and registry share. Once a sweep ends, nothing here names the
 *  account it read, though the keys kept can include a pool that account held. */
interface SweepMemory {
  /** The sweeps other requests may join, by network and address. */
  inFlight: SharedReads;
  /** What the last sweep of each network and kind asked for, so the next one asks at once. */
  swept: Map<string, SweptKeys>;
  catalogues: Map<Network, PoolCatalogue>;
  /** Held by a sweep while it reads every pool. */
  fullSweeps: Slots;
}

/** How many sweeps of one network read every pool at once. Each keeps the instances of all of them in
 *  memory until it ends, and more would hardly end sooner: they share LEDGER_READ_CONCURRENCY calls. */
const FULL_SWEEPS_AT_ONCE = 2;

const memories = new WeakMap<LedgerReader, WeakMap<object, SweepMemory>>();
const BUNDLED_REGISTRY = {};

function memoryFor(rpc: LedgerReader, registry: object): SweepMemory {
  let byRegistry = memories.get(rpc);
  if (!byRegistry) memories.set(rpc, (byRegistry = new WeakMap()));
  let memory = byRegistry.get(registry);
  if (!memory) {
    memory = {
      inFlight: new SharedReads(),
      swept: new Map(),
      catalogues: new Map(),
      fullSweeps: new Slots(FULL_SWEEPS_AT_ONCE),
    };
    byRegistry.set(registry, memory);
  }
  return memory;
}

/**
 * Detections of one account on one network against the same reader and registry share a single sweep,
 * as `SharedReads` says, so an analysis and a plan read together cost one. A round that builds shares
 * nothing: a sweep already on its way can hold answers older than the account read that round started
 * from.
 */
export function detectDefiPositionsViaDirectRead(
  address: string,
  network: Network = "testnet",
  deps: DirectReadDeps = {}
): Promise<DefiPositionsResult> {
  const rpc = deps.rpc ?? getRpcServer(network);
  const memory = memoryFor(rpc, deps.registryEntries ?? BUNDLED_REGISTRY);
  const entries = deps.registryEntries ?? entriesForNetwork(network);
  const target: SweepTarget = { address, network, rpc, entries, memory };
  return memory.inFlight.read(`${network}\n${address}`, () => {
    const known = recentCatalogue(target);
    return known ? sweep(target, known) : sweepInTurn(target, true);
  });
}

interface SweepTarget {
  address: string;
  network: Network;
  rpc: SweepReader;
  entries: ContractRegistryEntry[];
  memory: SweepMemory;
}

function recentCatalogue({ network, memory }: SweepTarget): PoolCatalogue | null {
  const last = memory.catalogues.get(network);
  return last && Date.now() - last.readAt < POOL_CATALOGUE_TTL_MS ? last : null;
}

const namesEveryList = (
  { pairs, routers }: PoolLists["learned"],
  probed: ContractRegistryEntry[]
): boolean =>
  probed
    .filter(({ kind }) => kind === "factory" || kind === "router")
    .every(({ address }) => pairs.has(address) || routers.has(address));

/**
 * Reads every pool once there is a slot. One that may use remembered pools first looks whether
 * another sweep has read them meanwhile, and then leaves the slot before it uses them: it may have
 * to start over, which takes a slot again.
 */
async function sweepInTurn(
  target: SweepTarget,
  rememberedPools: boolean
): Promise<DefiPositionsResult> {
  const { fullSweeps } = target.memory;
  await fullSweeps.acquire();
  let known: PoolCatalogue | null;
  try {
    known = rememberedPools ? recentCatalogue(target) : null;
    if (!known) return await sweep(target, null);
  } finally {
    fullSweeps.release();
  }
  return sweep(target, known);
}

async function sweep(
  target: SweepTarget,
  known: PoolCatalogue | null
): Promise<DefiPositionsResult> {
  const { address, network, rpc, entries, memory } = target;
  const answers = new AnswerLedgers();
  const limited = (): LedgerReader => answers.watch(limitReads(rpc, LEDGER_READ_CONCURRENCY));
  const reads = new SweepReads(mergedReads(limited()));
  const { read } = reads;
  const probed = probedEntries(entries);
  const lists: PoolLists = {
    known,
    learned: { pairs: new Map(), routers: new Map() },
    outdated: false,
    read: reads.readForList,
    answers,
  };
  const check = known && checkCodes(rpc, known);
  const everyPool = `${network}\nevery pool`;
  const rememberedPools = `${network}\nremembered pools`;
  const kind = known ? rememberedPools : everyPool;
  const last = memory.swept.get(kind);
  if (last) reads.expect(idsFor(address, last), (ids) => readByIds(limited(), ids));

  // One read verifies every registered contract's live code, then every entry's sweep runs at
  // once. Outcomes are joined in registry order so the result does not depend on which RPC call
  // happened to return first.
  const instanceKeys = probed.map((entry) => instanceKey(entry.address));
  const instances = await read(instanceKeys);
  const instanceOf = (i: number): xdr.LedgerEntryData | undefined =>
    instances.get(ledgerKeyId(instanceKeys[i]!));
  const liveCodes = await resolveCodeRefs(
    read,
    probed.map((_, i) => {
      const val = instanceOf(i);
      return val ? parseInstance(val).ref : null;
    })
  );
  const liveCodeOf = (i: number): CodeIdentity | null => liveCodes[i] ?? null;
  const verifiedStakes = new Set(
    probed
      .filter((entry, i) => {
        const code = liveCodeOf(i);
        return (
          entry.network === network &&
          entry.protocol === "phoenix" &&
          entry.kind === "stake" &&
          code !== null &&
          codeMatchesEntry(entry, code)
        );
      })
      .map((entry) => entry.address)
  );
  const outcomes = await Promise.all(
    probed.map((entry, i) =>
      readEntry(read, entry, instanceOf(i), liveCodeOf(i), entries, address, verifiedStakes, lists)
    )
  );
  const stands = known && check && (await codesStand(rpc, known, answers, check));
  const isLatest = known === null || memory.catalogues.get(network) === known;
  if (known && (lists.outdated || !stands)) {
    const why = lists.outdated || stands === false ? "a code changed" : "the provider did not say";
    logger.warn(`remembered pools read again on ${network}: ${why}`);
    // Not being able to tell is no reason for the others to read every pool too.
    if (isLatest && (lists.outdated || stands === false)) memory.catalogues.delete(network);
    return sweepInTurn(target, false);
  }
  memory.swept.set(kind, withoutAccount(address, reads.asked));
  if (!known) memory.swept.set(rememberedPools, withoutAccount(address, reads.askedEveryTime));
  if (isLatest && namesEveryList(lists.learned, probed)) {
    // What this sweep took from the list before stands in its own ledgers too.
    const { oldest, newest } = answers;
    const readAt = known?.readAt ?? Date.now();
    memory.catalogues.set(network, { readAt, ledgers: { oldest, newest }, ...lists.learned });
  }
  const positions = outcomes.flatMap((o) => o.positions);
  const unrecognized = outcomes.flatMap((o) => o.unrecognized);

  return {
    address,
    network,
    positions,
    unrecognizedPositions: unrecognized,
    enrichment: {},
    source: `${network}-direct-read`,
    timestamp: new Date().toISOString(),
    queryKeys: {
      rpcEndpoints: [],
      rpcPolicy: { maxKeysPerCall: 0, recommendedConcurrency: 0, backoffOn429Ms: [], timeoutMs: 0 },
      slices: {},
    },
  };
}
