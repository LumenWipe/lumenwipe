/**
 * A ledger that holds one account, answered as Horizon and RPC would on `fetch`, for playing whole
 * close rounds while it changes. What the account can hold is shares of a Phoenix pool and a balance
 * of the contract token that leaving the pool pays out.
 */
import {
  Address,
  Keypair,
  nativeToScVal,
  Networks,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import * as contractRegistry from "@/lib/contract-registry";
import { variantVal } from "@/lib/defi-positions/testnet-direct-read";
import { accountLedgerEntry } from "./live-ledger";
import {
  contractDataEntry,
  contractInstanceEntry,
  eventsAnswer,
  i128Val,
  phoenixLpEntries,
} from "./testnet-direct-read-helpers";

export interface LedgerState {
  number: number;
  sequence: number;
  shares: bigint;
  tokens: bigint;
}

export const HOLDER = Keypair.random().publicKey();
const contract = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();
export const PAID_TOKEN = contract(3);
const SHARE = contract(4);

const REGISTRY = contractRegistry.entriesForNetwork("testnet").filter((e) => e.wasmHash !== null);
const POOL = REGISTRY.find((e) => e.protocol === "phoenix" && e.kind === "pool")!;

/** The counters and lists a sweep of the positions needs from each protocol, all empty. */
function emptyStorageOf({
  protocol,
  kind,
}: (typeof REGISTRY)[number]): Array<[xdr.ScVal, xdr.ScVal]> {
  const none = nativeToScVal(0n, { type: "u128" });
  if (protocol === "soroswap" && kind === "factory") {
    return [[variantVal("TotalPairs"), xdr.ScVal.scvU32(0)]];
  }
  if (protocol === "aquarius" && kind === "router") {
    return [
      [variantVal("TokensSetCounter"), none],
      [variantVal("PoolCounter"), none],
    ];
  }
  if (protocol !== "fxdao") return [];
  return ["EUR", "GBP", "USD"]
    .map((name) => xdr.ScVal.scvSymbol(name))
    .map((name) => [variantVal("Currency", name), name]);
}

const CONTRACTS = [
  ...REGISTRY.map((e) => contractInstanceEntry(e.address, e.wasmHash!, emptyStorageOf(e))),
  contractInstanceEntry(PAID_TOKEN, "07".repeat(32)),
  contractInstanceEntry(SHARE, "08".repeat(32)),
  // The pool's total shares and its two reserves, which the exit reads before the account's part.
  ...[1_000n, 5_000n, 5_000n].map((amount, slot) =>
    contractDataEntry(POOL.address, xdr.ScVal.scvU32(slot), i128Val(amount))
  ),
];

function entriesOf({ sequence, shares }: LedgerState): Map<string, xdr.LedgerEntryData> {
  const entries = [
    ...CONTRACTS,
    // Leaving a pool whole leaves a share balance of zero on the ledger, not none.
    ...phoenixLpEntries(POOL.address, POOL.wasmHash!, SHARE, HOLDER, shares),
    accountLedgerEntry(HOLDER, { sequence: String(sequence), numSubEntries: 0 }),
  ];
  return new Map(entries.map((e) => [e.key.toXDR("base64"), e.val]));
}

export function horizonAnswer(path: string, { number, sequence }: LedgerState): Response {
  const account = /^\/accounts\/(G[A-Z0-9]{55})$/.exec(path)?.[1];
  const body = account
    ? {
        sequence: account === HOLDER ? String(sequence) : "7",
        subentry_count: 0,
        thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
        signers: [{ key: account, weight: 1, type: "ed25519_public_key" }],
        balances: [{ asset_type: "native", balance: "50.0000000" }],
        data: {},
        flags: { auth_immutable: false },
        num_sponsoring: 0,
      }
    : { _embedded: { records: [] } };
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
  params?: { keys?: string[]; transaction?: string };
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
        const val = held.get(key);
        return val ? [{ key, xdr: val.toXDR("base64"), lastModifiedLedgerSeq: 100 }] : [];
      }),
    };
  },
  // No contract ever changes its code here.
  getEvents: (_params, { number }) => ({
    events: [],
    cursor: eventsAnswer([], number).cursor,
    oldestLedger: 1,
  }),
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
