/**
 * A stand-in for what Soroban token discovery talks to: an RPC that serves contract instances,
 * answers `getEvents` with the credits its ledgers hold, and simulates a token's `balance` /
 * `symbol` / `decimals`. Real XDR throughout, so the decode path is the one under test; the shapes mirror
 * live responses captured from the public RPC.
 */
import {
  Address,
  Contract,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import type { DefiPosition } from "@lumenwipe/types";
import type { AccountReadOptions } from "@/lib/stellar/account-state";
import {
  INDEXER_KINDS,
  type SorobanTokenRpc,
  type SorobanTokensDeps,
} from "@/lib/stellar/soroban-tokens";
import { contractSimulation } from "./fake-exit-adapter";
import { archivedAnswer, type EntryArchival } from "./entry-archival";
import { readLatestLedger, type LatestLedgerRpc } from "@/lib/stellar/rpc";
import { eventsPage, healthAnswer, latestLedger } from "../../support/rpc-fixtures";
import { requestedPatterns, topicsMatch } from "../../support/event-topics";

export interface FakeToken {
  contract: string;
  /** Absent: the contract does not exist on the ledger. */
  exists?: boolean;
  isStellarAsset?: boolean;
  /** null: `balance()` fails (a hostile or broken token). */
  balance: bigint | null;
  symbol?: string | null;
  decimals?: number | null;
  /** The balance call never answers within the probe's timeout. */
  hangs?: boolean;
}

/** An event that credits the account. */
export interface FakeCredit {
  contract: string;
  /** The newest ledger unless given. */
  ledger?: number;
  /** `transfer` unless given; `adminMint` is the older `mint` that names the admin first. */
  shape?: CreditShape;
  /** What a Stellar asset's own contract adds as a last topic: `CODE:ISSUER` or `native`. */
  asset?: string;
}

export type CreditShape = "transfer" | "mint" | "adminMint";

export interface FakeSorobanWorld {
  tokens: FakeToken[];
  /** How the ledger serves the token entries it holds; archived ones simulate with an automatic
   *  restore, as the RPC does since Protocol 23. */
  archival?: EntryArchival;
  latestLedger?: number;
  /** Whom the events credit; ACCOUNT unless given. */
  account?: string;
  events?: FakeCredit[];
  /** The most events of an answer, for an RPC that cuts its pages short of the limit asked for. */
  eventsPerAnswer?: number;
  /** The requests for events that are refused: those of one shape, or all of them. */
  eventsRefused?: { error: string; shape?: CreditShape };
  /** What the indexer answers for each kind of movement, one entry per page in order. A kind left
   *  out has none; without the field the source is off. */
  indexer?: Partial<Record<(typeof INDEXER_KINDS)[number], IndexerAnswer[]>>;
}

export type IndexerAnswer = { status: number; body: unknown } | { throws: string };

export const ACCOUNT = "GBUYBKHUCCAKG4LM76DONHABFRZSZEHK7ARNEEXBZ3CMVIYKZXPLPVRG";

function creditTopics(
  account: string,
  { shape = "transfer", asset }: Omit<FakeCredit, "contract">
) {
  const who = new Address(account).toScVal();
  const other = new Address(Address.contract(new Uint8Array(32).fill(8)).toString()).toScVal();
  const name = xdr.ScVal.scvSymbol(shape === "transfer" ? "transfer" : "mint");
  const topics = shape === "mint" ? [name, who] : [name, other, who];
  return asset === undefined ? topics : [...topics, xdr.ScVal.scvString(asset)];
}

function instanceEntry(contract: string, isStellarAsset: boolean): rpc.Api.LedgerEntryResult {
  const key = new Contract(contract).getFootprint();
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: isStellarAsset
            ? xdr.ContractExecutable.contractExecutableStellarAsset()
            : xdr.ContractExecutable.contractExecutableWasm(new Uint8Array(32).fill(7)),
          storage: null,
        })
      ),
    })
  );
  return { key, val, lastModifiedLedgerSeq: 1, liveUntilLedgerSeq: 100 };
}

/** The contract and function a simulated single-invocation transaction calls. */
export function calledFunction(tx: Transaction): { contract: string; fn: string } | null {
  const envelope = tx.toEnvelope();
  const op = envelope.type === "envelopeTypeTx" ? envelope.v1.tx.operations[0] : undefined;
  if (!op || op.body.type !== "invokeHostFunction") return null;
  const host = op.body.invokeHostFunctionOp.hostFunction;
  if (host.type !== "hostFunctionTypeInvokeContract") return null;
  const call = host.invokeContract;
  return {
    contract: Address.fromScAddress(call.contractAddress).toString(),
    fn: call.functionName.toString(),
  };
}

function simulationWith(
  retval: xdr.ScVal,
  archival: EntryArchival = "live"
): rpc.Api.SimulateTransactionResponse {
  return contractSimulation(archival === "live" ? "ok" : "autoRestore", [], "1000", retval);
}

/** An event's place on the chain, which is its id and the cursor that goes on after it. */
const eventId = (ledger: number, index: number): string =>
  `${String(ledger).padStart(19, "0")}-${String(index).padStart(10, "0")}`;
const END_OF_LEDGER = 4_294_967_295;

export interface FakeEventRequest {
  startLedger?: number;
  endLedger?: number;
  cursor?: string;
  topics?: string[][];
}

export function fakeSorobanRpc(world: FakeSorobanWorld): SorobanTokenRpc &
  LatestLedgerRpc & {
    eventRequests: FakeEventRequest[];
  } {
  const tokens = new Map(world.tokens.map((t) => [t.contract, t]));
  const eventRequests: FakeEventRequest[] = [];
  const never = new Promise<never>(() => {});
  return {
    eventRequests,
    async getHealth() {
      return healthAnswer(world.latestLedger ?? 1_000_000);
    },
    async getLatestLedger() {
      return latestLedger(world.latestLedger ?? 1_000_000);
    },
    async getLedgerEntries(...keys: xdr.LedgerKey[]) {
      const entries: rpc.Api.LedgerEntryResult[] = [];
      for (const key of keys) {
        if (key.type !== "contractData") throw new Error("not stubbed");
        const contract = Address.fromScAddress(key.contractData.contract).toString();
        const token = tokens.get(contract);
        if (!token || token.exists === false) continue;
        entries.push(instanceEntry(contract, token.isStellarAsset ?? false));
      }
      return archivedAnswer({ latestLedger: 1, entries }, world.archival ?? "live");
    },
    // Like the real RPC: oldest first, an end ledger that is not part of the range, a start that
    // has to be a ledger it knows, and a cursor that takes the place of the ledgers. A page that may
    // leave events unread ends at the id of its last one, and the page that read them all ends at the
    // end of the newest ledger.
    async getEvents(request) {
      const r = request as {
        startLedger?: number;
        endLedger?: number;
        cursor?: string;
        limit?: number;
        filters?: rpc.Api.EventFilter[];
      };
      const topics = requestedPatterns(r.filters);
      const { startLedger, endLedger, cursor } = r;
      eventRequests.push({ startLedger, endLedger, cursor, topics });
      const account = world.account ?? ACCOUNT;
      const refused = world.eventsRefused;
      if (refused && (!refused.shape || topicsMatch(topics, creditTopics(account, refused)))) {
        throw new Error(refused.error);
      }
      if (cursor !== undefined && (startLedger !== undefined || endLedger !== undefined)) {
        throw new Error("[-32602] ledger ranges and cursor cannot both be set");
      }
      const newest = world.latestLedger ?? 1_000_000;
      if (startLedger !== undefined && startLedger > newest) {
        throw new Error(`[-32600] startLedger must be within the ledger range: 1 - ${newest}`);
      }
      const start = cursor ?? eventId(startLedger ?? 0, 0);
      const most = Math.min(r.limit ?? 100, world.eventsPerAnswer ?? Infinity);
      const page = (world.events ?? [])
        .map((credit) => ({ ...credit, ledger: credit.ledger ?? newest }))
        .sort((a, b) => a.ledger - b.ledger)
        .map((credit, i) => ({ ...credit, id: eventId(credit.ledger, i + 1) }))
        .filter(({ id, ledger }) => id > start && ledger < (endLedger ?? newest + 1))
        .filter((credit) => topicsMatch(topics, creditTopics(account, credit)))
        .slice(0, most);
      const events = page.map((credit): rpc.Api.EventResponse => ({
        type: "contract",
        ledger: credit.ledger,
        ledgerClosedAt: "2026-01-01T00:00:00Z",
        contractId: new Contract(credit.contract),
        id: credit.id,
        inSuccessfulContractCall: true,
        txHash: "00".repeat(32),
        topic: creditTopics(account, credit),
        value: xdr.ScVal.scvVoid(),
        operationIndex: 0,
        transactionIndex: 0,
      }));
      const end = page.length < most ? eventId(newest, END_OF_LEDGER) : page.at(-1)!.id;
      return eventsPage(events, end, newest);
    },
    async simulateTransaction(tx) {
      const call = calledFunction(tx as Transaction);
      if (!call) return contractSimulation("error", [], "0");
      const token = tokens.get(call.contract);
      if (!token || token.exists === false) return contractSimulation("error", [], "0");
      if (call.fn === "balance") {
        if (token.hangs) return never as never;
        if (token.balance === null) return contractSimulation("error", [], "0");
        return simulationWith(nativeToScVal(token.balance, { type: "i128" }), world.archival);
      }
      if (call.fn === "symbol") {
        if (token.symbol === null) return contractSimulation("error", [], "0");
        return simulationWith(
          nativeToScVal(token.symbol ?? "TKN", { type: "string" }),
          world.archival
        );
      }
      if (call.fn === "decimals") {
        if (token.decimals === null) return contractSimulation("error", [], "0");
        return simulationWith(nativeToScVal(token.decimals ?? 7, { type: "u32" }), world.archival);
      }
      return contractSimulation("error", [], "0");
    },
  };
}

export interface IndexerCall {
  url: string;
  kind: string;
  authorization: string | null;
}

function fakeIndexerFetch(
  answers: NonNullable<FakeSorobanWorld["indexer"]>,
  calls: IndexerCall[]
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const kind = new URL(url).searchParams.get("kind") as (typeof INDEXER_KINDS)[number];
    calls.push({ url, kind, authorization: new Headers(init?.headers).get("authorization") });
    const pages = answers[kind] ?? [{ status: 200, body: indexerMovementsBody([], null) }];
    const answer = pages[calls.filter((call) => call.kind === kind).length - 1] ?? {
      status: 500,
      body: {},
    };
    if ("throws" in answer) throw new Error(answer.throws);
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

/** One page of the indexer's `/accounts/{G}/movements`, received rows only, as it answers. */
export function indexerMovementsBody(assets: string[], nextCursor: string | null): unknown {
  return {
    data: {
      account: ACCOUNT,
      movements: assets.map((asset, i) => ({
        ledger: 65_000_000 - i,
        movement_kind: "transfer",
        direction: "received",
        asset,
        amount: "1",
        provenance: "cap67_event",
      })),
      next_cursor: nextCursor,
      coverage_note: "all assets through ledger 65000000",
    },
    as_of: "2026-11-17T00:00:00Z",
  };
}

export interface FakeDepsOptions {
  world: FakeSorobanWorld;
  listCandidates?: string[];
  manualCandidates?: string[];
  positions?: DefiPosition[];
  budgetMs?: number;
  /** A controllable clock, in ms; advanced by the tests that exercise the budget. */
  clock?: { now: number };
  indexerApiKey?: string | null;
}

export function fakeSorobanDeps(options: FakeDepsOptions): SorobanTokensDeps & {
  rpc: ReturnType<typeof fakeSorobanRpc>;
  indexerCalls: IndexerCall[];
} {
  const rpcStub = fakeSorobanRpc(options.world);
  const clock = options.clock ?? { now: 1_700_000_000_000 };
  const indexerCalls: IndexerCall[] = [];
  return {
    rpc: rpcStub,
    latestLedger: () => readLatestLedger(rpcStub),
    recentLedger: () => null,
    indexerCalls,
    indexer: options.world.indexer
      ? {
          baseUrl: "https://indexer.test/v1",
          apiKey: options.indexerApiKey === undefined ? "sip_test" : options.indexerApiKey,
          fetch: fakeIndexerFetch(options.world.indexer, indexerCalls),
        }
      : null,
    listCandidates: options.listCandidates ?? [],
    manualCandidates: options.manualCandidates ?? [],
    positions: options.positions ?? [],
    now: () => clock.now,
    budgetMs: options.budgetMs ?? 20_000,
  };
}

/** No network at all: the account-state tests are about the Horizon read, not token discovery. */
export const OFFLINE_SOROBAN_TOKENS: AccountReadOptions = {
  ledgerCloseTime: () => Promise.resolve(null),
  sorobanTokensDeps: () => fakeSorobanDeps({ world: { tokens: [] }, listCandidates: [] }),
};

export { scValToNative };
