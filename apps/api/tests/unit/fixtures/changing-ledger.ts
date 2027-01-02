/**
 * A ledger that holds one account, answered as Horizon and RPC would on `fetch`, for playing whole
 * close rounds while it changes. What the account can hold is shares of a Phoenix pool, a balance of
 * the contract token that leaving the pool pays out, shares of the one pool of the Aquarius router,
 * and a classic asset.
 */
import {
  Address,
  Asset,
  Keypair,
  nativeToScVal,
  Networks,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
  type rpc,
  type Transaction,
} from "@stellar/stellar-sdk";
import * as contractRegistry from "@/lib/contract-registry";
import {
  addressVal,
  aquariusTokensHash,
  variantVal,
} from "@/lib/defi-positions/testnet-direct-read";
import { accountLedgerEntry, trustlineLedgerEntry } from "./live-ledger";
import {
  addressListVal,
  codeChangeEvent,
  contractDataEntry,
  contractInstanceEntry,
  eventsAnswer,
  executableTagEntry,
  externalRefInstanceEntry,
  i128Val,
  phoenixLpEntries,
  structVal,
  type LedgerEntry,
} from "./testnet-direct-read-helpers";

/** How the Aquarius pool came to run a code that keeps its shares in another token: by changing its
 *  own, or because the contract it takes it from names a new one. */
export type Upgrade = "of the pool" | "of what names its code";

export interface LedgerState {
  readonly number: number;
  readonly sequence: number;
  readonly shares: bigint;
  readonly tokens: bigint;
  /** What the account has in XLM, 50 when absent. */
  readonly xlm?: number;
  /** Shares of the Aquarius pool, none when absent. */
  readonly ammShares?: bigint;
  /** In the ledger numbered `UPGRADED_IN`. */
  readonly ammUpgrade?: Upgrade;
  /** Units of `LINE_ASSET`, whose trustline it does not have when absent. */
  readonly line?: number;
}

export const UPGRADED_IN = 200;
export const HOLDER = Keypair.random().publicKey();
export const LINE_ASSET = new Asset("KEEP", Keypair.random().publicKey());
/** Has a trustline for `LINE_ASSET` too. */
export const RECEIVER = Keypair.random().publicKey();
const contract = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();
export const PAID_TOKEN = contract(3);
const SHARE = contract(4);
const AMM_POOL = contract(5);
const AMM_TOKENS = [contract(6), contract(7)];
const AMM_SHARE = { before: contract(8), after: contract(9) };

const REGISTRY = contractRegistry.entriesForNetwork("testnet").filter((e) => e.wasmHash !== null);
const POOL = REGISTRY.find((e) => e.protocol === "phoenix" && e.kind === "pool")!;
const AMM_ROUTER = REGISTRY.find((e) => e.protocol === "aquarius" && e.kind === "router")!.address;
const AMM_CODE = REGISTRY.find((e) => e.executableOwner && e.version === "constant_product")!;

/** The counters and lists a sweep of the positions needs from each protocol. Only the Aquarius router
 *  has anything in them, one pool. */
function storageOf({ protocol, kind }: (typeof REGISTRY)[number]): Array<[xdr.ScVal, xdr.ScVal]> {
  if (protocol === "soroswap" && kind === "factory") {
    return [[variantVal("TotalPairs"), xdr.ScVal.scvU32(0)]];
  }
  if (protocol === "aquarius" && kind === "router") {
    const one = nativeToScVal(1n, { type: "u128" });
    return [
      [variantVal("TokensSetCounter"), one],
      [variantVal("PoolCounter"), one],
    ];
  }
  if (protocol !== "fxdao") return [];
  return ["EUR", "GBP", "USD"]
    .map((name) => xdr.ScVal.scvSymbol(name))
    .map((name) => [variantVal("Currency", name), name]);
}

const CONTRACTS = [
  trustlineLedgerEntry(RECEIVER, LINE_ASSET, 0n),
  ...REGISTRY.map((e) => contractInstanceEntry(e.address, e.wasmHash!, storageOf(e))),
  contractInstanceEntry(PAID_TOKEN, "07".repeat(32)),
  contractInstanceEntry(SHARE, "08".repeat(32)),
  // The pool's total shares and its two reserves, which the exit reads before the account's part.
  ...[1_000n, 5_000n, 5_000n].map((amount, slot) =>
    contractDataEntry(POOL.address, xdr.ScVal.scvU32(slot), i128Val(amount))
  ),
  contractDataEntry(
    AMM_ROUTER,
    variantVal("TokensSet", nativeToScVal(0n, { type: "u128" })),
    addressListVal(AMM_TOKENS)
  ),
  contractDataEntry(
    AMM_ROUTER,
    variantVal("TokensSetPools", xdr.ScVal.scvBytes(aquariusTokensHash(AMM_TOKENS))),
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvBytes(Buffer.alloc(32, 1)),
        val: structVal({ address: addressVal(AMM_POOL), pool_type: xdr.ScVal.scvU32(1) }),
      }),
    ])
  ),
];

/** The Aquarius pool, what the account holds of it, and the entry that names its code. */
function ammEntriesOf({ ammShares = 0n, ammUpgrade }: LedgerState) {
  const share = ammUpgrade ? AMM_SHARE.after : AMM_SHARE.before;
  const { executableOwner: owner, executableTag: tag, wasmHash } = AMM_CODE;
  return [
    externalRefInstanceEntry(AMM_POOL, owner!, tag!, [
      [variantVal("TokenA"), addressVal(AMM_TOKENS[0]!)],
      [variantVal("TokenB"), addressVal(AMM_TOKENS[1]!)],
      [variantVal("TokenShare"), addressVal(share)],
    ]),
    contractDataEntry(share, variantVal("Balance", addressVal(HOLDER)), i128Val(ammShares)),
    {
      ...executableTagEntry(owner!, tag!, wasmHash!),
      lastModifiedLedgerSeq: ammUpgrade === "of what names its code" ? UPGRADED_IN : 100,
    },
  ];
}

type Entries = Map<string, LedgerEntry>;

const entriesByLedger = new WeakMap<LedgerState, Entries>();

function entriesOf(ledger: LedgerState): Entries {
  const known = entriesByLedger.get(ledger);
  if (known) return known;
  const { sequence, shares, xlm = 50, line } = ledger;
  const entries: LedgerEntry[] = [
    ...CONTRACTS,
    // Leaving a pool whole leaves a share balance of zero on the ledger, not none.
    ...phoenixLpEntries(POOL.address, POOL.wasmHash!, SHARE, HOLDER, shares),
    ...ammEntriesOf(ledger),
    accountLedgerEntry(HOLDER, {
      sequence: String(sequence),
      numSubEntries: line === undefined ? 0 : 1,
      balance: BigInt(xlm) * 10_000_000n,
    }),
    ...(line === undefined
      ? []
      : [trustlineLedgerEntry(HOLDER, LINE_ASSET, BigInt(line) * 10_000_000n)]),
  ];
  const byKey = new Map(entries.map((e) => [e.key.toXDR("base64"), e]));
  entriesByLedger.set(ledger, byKey);
  return byKey;
}

/** The trustline of `LINE_ASSET` with `line` units, as Horizon lists it. */
const lineRecord = (line: number) => ({
  asset_type: "credit_alphanum4",
  asset_code: LINE_ASSET.getCode(),
  asset_issuer: LINE_ASSET.getIssuer(),
  balance: `${line}.0000000`,
  limit: "922337203685.4775807",
  is_authorized: true,
  is_authorized_to_maintain_liabilities: true,
});

/** One route for whatever is sold, which brings as much XLM. */
function routesFor(path: string): Array<{ destination_amount: string; path: [] }> {
  const [what, query] = path.split("?");
  const sold = new URLSearchParams(query).get("source_amount");
  return what === "/paths/strict-send" && sold ? [{ destination_amount: sold, path: [] }] : [];
}

export function horizonAnswer(path: string, ledger: LedgerState): Response {
  const { number, sequence, xlm = 50, line: held } = ledger;
  const account = /^\/accounts\/(G[A-Z0-9]{55})$/.exec(path)?.[1];
  const line = account === HOLDER ? held : account === RECEIVER ? 0 : undefined;
  const lines = line === undefined ? [] : [lineRecord(line)];
  const body = account
    ? {
        sequence: account === HOLDER ? String(sequence) : "7",
        subentry_count: lines.length,
        thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
        signers: [{ key: account, weight: 1, type: "ed25519_public_key" }],
        balances: [...lines, { asset_type: "native", balance: `${xlm}.0000000` }],
        data: {},
        flags: { auth_immutable: false },
        num_sponsoring: 0,
      }
    : { _embedded: { records: routesFor(path) } };
  return Response.json(body, { headers: { "Latest-Ledger": String(number) } });
}

const RESOURCES = new SorobanDataBuilder().build().toXDR("base64");

/** What a token asks its holder to authorize: the call itself, under the source account's signature. */
function ownAuthorization(call: xdr.InvokeContractArgs): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
      subInvocations: [],
    }),
  });
}

function calledIn(envelope: string): xdr.InvokeContractArgs {
  const [op] = (TransactionBuilder.fromXDR(envelope, Networks.TESTNET) as Transaction).operations;
  if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") {
    throw new Error("only contract calls are simulated on this ledger");
  }
  return op.func.invokeContract;
}

function simulated(envelope: string, { shares, tokens }: LedgerState): Record<string, unknown> {
  const call = calledIn(envelope);
  const held = new Map([
    [PAID_TOKEN, tokens],
    [SHARE, shares],
  ]).get(Address.fromScAddress(call.contractAddress).toString());
  const fn = call.functionName.toString();
  const returned = {
    balance: () => i128Val(held ?? 0n),
    symbol: () => nativeToScVal("TOK"),
    decimals: () => xdr.ScVal.scvU32(7),
    transfer: () => xdr.ScVal.scvVoid(),
  }[fn];
  // A listed token whose contract this ledger does not hold: its call fails as on the network.
  if (held === undefined || !returned) {
    return { error: "HostError: Error(Storage, MissingValue)", events: [] };
  }
  const auth = fn === "transfer" ? [ownAuthorization(call).toXDR("base64")] : [];
  return {
    minResourceFee: "1000",
    transactionData: RESOURCES,
    events: [],
    results: [{ auth, xdr: returned().toXDR("base64") }],
  };
}

interface RpcRequest {
  id: number;
  method: string;
  params?: { keys?: string[]; transaction?: string; startLedger?: number };
}

/** An event as the provider sends it, before the SDK reads it. */
const rawEvent = ({ topic, value, contractId, ...rest }: rpc.Api.EventResponse) => ({
  ...rest,
  contractId: contractId!.contractId(),
  topic: topic.map((part) => part.toXDR("base64")),
  value: value.toXDR("base64"),
});

const ACCOUNT_KEY = accountLedgerEntry(HOLDER, { sequence: "1", numSubEntries: 0 }).key.toXDR(
  "base64"
);

/** Whether an RPC request asks for the account's own entry. */
export function asksForTheAccount(body: string): boolean {
  const { method, params = {} } = JSON.parse(body) as RpcRequest;
  return method === "getLedgerEntries" && (params.keys ?? []).includes(ACCOUNT_KEY);
}

/** Whether an RPC request asks how much of the token the account holds. */
export function asksForTheToken(body: string): boolean {
  const { method, params = {} } = JSON.parse(body) as RpcRequest;
  if (method !== "simulateTransaction") return false;
  const { contractAddress, functionName } = calledIn(params.transaction!);
  return (
    functionName.toString() === "balance" &&
    Address.fromScAddress(contractAddress).toString() === PAID_TOKEN
  );
}

const FEES = Object.fromEntries(
  ["max", "min", "mode", ...[10, 20, 30, 40, 50, 60, 70, 80, 90, 95, 99].map((p) => `p${p}`)].map(
    (step) => [step, "100"]
  )
);

const RPC_ANSWERS: Record<
  string,
  (params: NonNullable<RpcRequest["params"]>, ledger: LedgerState) => Record<string, unknown>
> = {
  getHealth: () => ({
    status: "healthy",
    latestLedgerCloseTime: String(Math.floor(Date.now() / 1000) - 1),
  }),
  getLedgerEntries: ({ keys = [] }, ledger) => {
    const held = entriesOf(ledger);
    return {
      entries: keys.flatMap((key) => {
        const entry = held.get(key);
        if (!entry) return [];
        const { val, lastModifiedLedgerSeq = 100 } = entry;
        return [{ key, xdr: val.toXDR("base64"), lastModifiedLedgerSeq }];
      }),
    };
  },
  getEvents: ({ startLedger }, { number, ammUpgrade }) => {
    const upgrades = ammUpgrade === "of the pool" ? [codeChangeEvent(AMM_POOL, UPGRADED_IN)] : [];
    const { events, cursor } = eventsAnswer(upgrades, number, { startLedger });
    return { events: events.map(rawEvent), cursor, oldestLedger: 1 };
  },
  simulateTransaction: ({ transaction }, ledger) => simulated(transaction!, ledger),
  getFeeStats: () => ({ sorobanInclusionFee: FEES, inclusionFee: FEES }),
};

export function rpcAnswer(body: string, ledger: LedgerState): Response {
  const { id, method, params = {} } = JSON.parse(body) as RpcRequest;
  const answer = RPC_ANSWERS[method];
  if (!answer) throw new Error(`${method} is not part of this ledger`);
  const result = { latestLedger: ledger.number, ...answer(params, ledger) };
  return Response.json({ jsonrpc: "2.0", id, result });
}
