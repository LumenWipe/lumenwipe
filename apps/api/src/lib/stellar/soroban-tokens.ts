import type {
  DefiPosition,
  Network,
  PlanBlocker,
  SorobanTokenBalance,
  SorobanTokenCoverage,
  SorobanTokenSource,
  SorobanTokensResult,
} from "@lumenwipe/types";
import { codedMessage, text } from "@/i18n/text";
import type { IgnoredTokenContract } from "@/i18n/messages/account";
import {
  Account,
  Address,
  Contract,
  StrKey,
  TransactionBuilder,
  rpc as stellarRpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASES, STELLARINDEX_API_URLS } from "@/config/networks";
import { countedFetch } from "./upstream-metrics";
import bundledLists from "@/config/soroban-token-lists.json";
import { ahead } from "@/lib/utils/ahead";
import { assetToSdkAsset } from "@/lib/utils/assets";
import { mapConcurrent } from "@/lib/utils/concurrency";
import { describeError } from "@/lib/utils/errors";
import { getRpcServer, recentLedger, requestLedger, type LatestLedger } from "./rpc";

/**
 * Soroban (SEP-41) token balances an account holds directly - the tokens the close must decide
 * about that no classic read shows (architecture.md §10, #161).
 *
 * Soroban keeps every token balance in the token contract's own storage, keyed by holder; there
 * is no per-account index to enumerate, and the public RPC's `getEvents` has a processing cap
 * that makes scanning its seven-day retention infeasible on mainnet (a window past a few thousand
 * ledgers times out). So discovery is a union of candidate sources, and truth is the ledger:
 *
 *  - StellarIndex's account movements, the Soroban-native tokens the account has received, when
 *    a key is configured: the one per-account listing left, a third party that only proposes. Its
 *    transfers and its mints are read a few pages at most, so a busy account's oldest tokens can be
 *    missed;
 *  - the tokens named by the account's detected DeFi positions (what an exit pays out);
 *  - bundled lists of Soroban-native tokens with known liquidity (the only ones convertible);
 *  - the `transfer` and `mint` events that credited the account in the last hours, a freshness
 *    supplement, not the source of record. It is opt-in (`scanEvents`): the analysis asks for it, a
 *    close round does not;
 *  - contracts the user adds by hand.
 *
 * Every candidate is then confirmed by simulating `balance(account)` on the RPC - the
 * layout-agnostic read that works for any SEP-41 token - and its `symbol()` / `decimals()` are
 * read the same way. A Stellar asset's contract is excluded: for an account its balance IS the
 * classic trustline the state already carries. A candidate whose balance cannot be read is
 * reported as unreadable and becomes a warning, never a silent zero. Nothing here builds or signs.
 */

export interface SorobanTokenRpc {
  getLedgerEntries: stellarRpc.Server["getLedgerEntries"];
  simulateTransaction: stellarRpc.Server["simulateTransaction"];
  getEvents: stellarRpc.Server["getEvents"];
}

/** How to reach StellarIndex: shared by token and allowance discovery. */
export interface IndexerClient {
  baseUrl: string;
  apiKey: string | null;
  fetch: typeof fetch;
}

export function indexerHeaders(indexer: IndexerClient): Record<string, string> {
  return indexer.apiKey
    ? { accept: "application/json", authorization: `Bearer ${indexer.apiKey}` }
    : { accept: "application/json" };
}

export interface SorobanTokensDeps {
  rpc: SorobanTokenRpc;
  /** The event scan starts from this one, EVENTS_LEDGERS back. */
  latestLedger: () => Promise<LatestLedger>;
  /** One the network had reached minutes ago, or null. With it the scan does not wait for the
   *  latest. */
  recentLedger: () => number | null;
  /** StellarIndex, or null to leave it out. */
  indexer: IndexerClient | null;
  /** Contracts the bundled lists know for this network. */
  listCandidates: string[];
  /** Contracts the user typed in; read like any other candidate. */
  manualCandidates: string[];
  /** Detected positions: their payout tokens are candidates, their share tokens are excluded. */
  positions: DefiPosition[];
  /** Wall clock, for the time budget. */
  now: () => number;
  /** Total time the discovery may take; what does not fit is reported as skipped. */
  budgetMs: number;
  /** Whether to scan recent events at all. A close round re-reads state several times and only
   *  needs the balances the analysis already named; the scan is for finding new ones. */
  scanEvents?: boolean;
}

/** Discovery never holds an analysis longer than this; sources that do not fit are skipped. */
export const SOROBAN_TOKENS_BUDGET_MS = 20_000;
/** The movements that can name a token contract; the other kinds are of classic assets only. */
export const INDEXER_KINDS = ["transfer", "mint"] as const;
/** Pages read of each kind per analysis. A busier account has more; its oldest tokens may be missed. */
export const INDEXER_MAX_PAGES = 4;
export const INDEXER_PAGE_LIMIT = 200;
/** For the whole indexer source, every page included; pages read before it runs out still count. */
export const INDEXER_TIMEOUT_MS = 4_000;
/** Ledgers the event scan covers, the newest one included: about the last 5.5 hours. The public RPC
 *  refuses a much wider range under its processing cap. */
export const EVENTS_LEDGERS = 4_000;
/** How much earlier the scan starts from a recent ledger: the provider that answers may be a little
 *  behind the one that showed it. */
export const RECENT_LEDGER_MARGIN = 10;
export const EVENTS_PAGE_LIMIT = 1_000;
/** Pages read of each topic shape. The RPC gives the oldest events first, so past this the newest
 *  ones are left unread and the coverage entry says so. */
export const EVENTS_MAX_PAGES = 5;
/** No more candidates than this are read per analysis; the rest are reported as skipped. */
export const MAX_CANDIDATES = 50;
export const BALANCE_CONCURRENCY = 8;
export const BALANCE_TIMEOUT_MS = 5_000;
/** Reserved for the ledger reads after the sources: the event scan may use the budget up to here. */
const LEDGER_READS_RESERVE_MS = 6_000;
const RPC_CALL_TIMEOUT_MS = 12_000;
/** Ledger entries are read in chunks below the RPC's per-call key cap. */
const LEDGER_KEYS_PER_CALL = 100;

const CONTRACT_ID = /^C[A-Z2-7]{55}$/;
const isContract = (id: string): boolean => CONTRACT_ID.test(id) && StrKey.isValidContract(id);

type Bundled = { mainnet: Array<{ contract: string }>; testnet: Array<{ contract: string }> };

export function bundledListCandidates(network: Network): string[] {
  return (bundledLists as Bundled)[network].map((t) => t.contract);
}

export function defaultSorobanTokensDeps(
  network: Network,
  positions: DefiPosition[],
  manualCandidates: string[] = [],
  options: { budgetMs?: number; scanEvents?: boolean; useIndexer?: boolean } = {}
): SorobanTokensDeps {
  return {
    rpc: getRpcServer(network),
    latestLedger: () => requestLedger(network),
    recentLedger: () => recentLedger(network),
    indexer: options.useIndexer === false ? null : defaultIndexerClient(network),
    listCandidates: bundledListCandidates(network),
    manualCandidates,
    positions,
    now: () => Date.now(),
    budgetMs: options.budgetMs ?? SOROBAN_TOKENS_BUDGET_MS,
    // Opt-in, not opt-out: the events scan is the slowest source by far (see the module doc
    // comment above), so a caller must ask for it explicitly rather than pay for it by default.
    scanEvents: options.scanEvents ?? false,
  };
}

/** StellarIndex for this network, or null when no key is configured. StellarIndex issues keys on
 *  mainnet only; its testnet is anonymous and answers 401 to a key, so testnet sends none. */
export function defaultIndexerClient(network: Network): IndexerClient | null {
  const apiKey = process.env.STELLARINDEX_API_KEY?.trim();
  if (!apiKey) return null;
  return {
    baseUrl: STELLARINDEX_API_URLS[network],
    apiKey: network === "mainnet" ? apiKey : null,
    fetch: countedFetch("indexer", network, globalThis.fetch),
  };
}

/** Sources in the order their candidates are kept when the cap bites: the user's own first, the
 *  third party's last, so a flood from it cannot push out what the ledger and the lists name. */
const SOURCE_PRIORITY: SorobanTokenSource[] = ["manual", "positions", "events", "list", "indexer"];

class Candidates {
  private readonly sources = new Map<string, Set<SorobanTokenSource>>();
  constructor(private readonly excluded: Set<string>) {}
  add(contract: string, source: SorobanTokenSource): void {
    if (!isContract(contract)) return;
    if (this.excluded.has(contract)) return;
    let set = this.sources.get(contract);
    if (!set) {
      set = new Set();
      this.sources.set(contract, set);
    }
    set.add(source);
  }
  /** Candidates ordered by their best source, so a cap drops the least trusted first. */
  ordered(): Array<[string, SorobanTokenSource[]]> {
    const rank = (sources: Set<SorobanTokenSource>): number =>
      Math.min(...[...sources].map((s) => SOURCE_PRIORITY.indexOf(s)));
    return [...this.sources.entries()]
      .sort(([, a], [, b]) => rank(a) - rank(b))
      .map(([contract, sources]) => [contract, SOURCE_PRIORITY.filter((s) => sources.has(s))]);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    timer.unref?.();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        // `String(e)` here is what produced "[object Object]" downstream: the RPC client rejects
        // with a plain `{ code, message }`, and wrapping it this way threw its message away.
        reject(e instanceof Error ? e : new Error(describeError(e)));
      }
    );
  });
}

const reason = describeError;

// ─── candidate sources ───────────────────────────────────────────────────────

/** The contracts that credited the account, each with the last ledger it did. */
type Credits = Map<string, number>;

function credit(credits: Credits, contract: string, ledger: number): void {
  credits.set(contract, Math.max(ledger, credits.get(contract) ?? 0));
}

/** What credited the account, the last to do so first. */
function newestFirst(reads: Array<{ credits: Credits }>): string[] {
  const all: Credits = new Map();
  for (const { credits } of reads) {
    for (const [contract, ledger] of credits) credit(all, contract, ledger);
  }
  return [...all].sort(([, a], [, b]) => b - a).map(([contract]) => contract);
}

/** The rows of a page and the cursor of the next one, absent on the last. */
function movementsPage(body: unknown): { rows: unknown[]; next: string | null } {
  const data = body && typeof body === "object" ? (body as { data?: unknown }).data : undefined;
  const { movements, next_cursor: next } =
    data && typeof data === "object"
      ? (data as { movements?: unknown; next_cursor?: unknown })
      : {};
  if (!Array.isArray(movements)) throw new Error("indexer answered without movements");
  return { rows: movements, next: typeof next === "string" && next !== "" ? next : null };
}

interface MovementsRead {
  credits: Credits;
  /** Set when older movements were left unread. */
  partial: string | null;
}

/** StellarIndex `/accounts/{G}/movements` of one kind, received only and newest first. */
async function readMovements(
  address: string,
  kind: string,
  indexer: IndexerClient,
  signal: AbortSignal
): Promise<MovementsRead> {
  const base = `${indexer.baseUrl.replace(/\/$/, "")}/accounts/${address}/movements`;
  const credits: Credits = new Map();
  let cursor: string | null = null;
  for (let page = 0; page < INDEXER_MAX_PAGES; page++) {
    const params = new URLSearchParams({
      direction: "received",
      kind,
      limit: String(INDEXER_PAGE_LIMIT),
    });
    if (cursor) params.set("cursor", cursor);
    let rows: unknown[];
    try {
      const res = await indexer.fetch(`${base}?${params.toString()}`, {
        signal,
        headers: indexerHeaders(indexer),
      });
      // An account it has never seen.
      if (res.status === 404) return { credits, partial: null };
      if (!res.ok) throw new Error(`indexer responded ${res.status}`);
      ({ rows, next: cursor } = movementsPage(await res.json()));
    } catch (err) {
      if (page === 0) throw err;
      const why = signal.aborted ? "time budget" : reason(err);
      return { credits, partial: `stopped after ${page} page(s): ${why}` };
    }
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const { asset, ledger } = row as { asset?: unknown; ledger?: unknown };
      if (typeof asset === "string" && CONTRACT_ID.test(asset)) {
        credit(credits, asset, typeof ledger === "number" ? ledger : 0);
      }
    }
    if (!cursor) return { credits, partial: null };
    if (credits.size >= MAX_CANDIDATES) return { credits, partial: "candidate cap" };
  }
  return { credits, partial: `${INDEXER_MAX_PAGES} pages read; older movements were not` };
}

interface IndexerScan {
  contracts: string[];
  partial: string | null;
}

/** The Soroban-native tokens in what the account received. Rejects when no kind was answered. */
async function indexerCandidates(address: string, indexer: IndexerClient): Promise<IndexerScan> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INDEXER_TIMEOUT_MS);
  timer.unref?.();
  const settled = await Promise.allSettled(
    INDEXER_KINDS.map((kind) => readMovements(address, kind, indexer, controller.signal))
  );
  clearTimeout(timer);
  const reads: MovementsRead[] = [];
  const gaps: string[] = [];
  settled.forEach((outcome, i) => {
    if (outcome.status === "fulfilled") reads.push(outcome.value);
    const gap = outcome.status === "fulfilled" ? outcome.value.partial : reason(outcome.reason);
    if (gap) gaps.push(`${INDEXER_KINDS[i]}: ${gap}`);
  });
  const partial = gaps.length > 0 ? gaps.join("; ") : null;
  if (reads.length === 0) throw new Error(partial ?? "no answer");
  return { contracts: newestFirst(reads), partial };
}

/** The topic shapes a credit to the account can take: a `transfer` to it, a `mint` to it, and the
 *  older `mint` that names the admin first. `**` is any further topics: a Stellar asset's contract
 *  adds the asset. */
export function creditTopics(address: string): string[][] {
  const who = new Address(address).toScVal().toXDR("base64");
  const transfer = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
  const mint = xdr.ScVal.scvSymbol("mint").toXDR("base64");
  return [
    [transfer, "*", who, "**"],
    [mint, who, "**"],
    [mint, "*", who, "**"],
  ];
}

/**
 * Whether an event comes from a classic asset's own contract, whose balance is the trustline. Its
 * last topic names the asset, and that asset has one contract address per network, so a contract
 * that only claims to be an asset's does not pass.
 */
function isAssetContract(event: stellarRpc.Api.EventResponse, network: Network): boolean {
  const name = event.topic.at(-1);
  if (name?.type !== "scvString") return false;
  try {
    const asset = assetToSdkAsset(String(scValToNative(name)));
    return asset.contractId(NETWORK_PASSPHRASES[network]) === event.contractId?.contractId();
  } catch {
    return false;
  }
}

/** What the event scan reads with: no positions, no lists. */
type TokenEventScanDeps = Pick<
  SorobanTokensDeps,
  "rpc" | "latestLedger" | "recentLedger" | "now" | "budgetMs" | "scanEvents"
>;

interface EventsRead {
  credits: Credits;
  /** The newest ledger read to its end. */
  through: number;
  stopped: { failed: boolean; detail: string } | null;
}

/** The events of one topic shape from a ledger on, oldest first as the RPC gives them. Never
 *  rejects: what came before a failure (the processing cap, a timeout) still counts. */
async function readEvents(
  topics: string[],
  fromLedger: number,
  network: Network,
  deps: TokenEventScanDeps,
  deadline: number
): Promise<EventsRead> {
  const filters: stellarRpc.Api.EventFilter[] = [{ type: "contract", topics: [topics] }];
  const credits: Credits = new Map();
  let through = fromLedger - 1;
  let cursor: string | undefined;
  try {
    for (let page = 0; page < EVENTS_MAX_PAGES; page++) {
      const left = deadline - deps.now();
      if (left <= 0) throw new Error("time budget");
      const answer = await withTimeout(
        deps.rpc.getEvents(
          cursor === undefined
            ? { startLedger: fromLedger, filters, limit: EVENTS_PAGE_LIMIT }
            : { cursor, filters, limit: EVENTS_PAGE_LIMIT }
        ),
        left,
        "getEvents"
      );
      for (const event of answer.events) {
        if (!event.contractId || isAssetContract(event, network)) continue;
        credit(credits, event.contractId.contractId(), event.ledger);
      }
      const last = answer.events.at(-1);
      // An RPC may cut a page short of the limit. Its cursor then stays at the page's last event,
      // where the cursor of the last page is the end of what there was to read.
      const full = answer.events.length >= EVENTS_PAGE_LIMIT;
      if (!last || (!full && answer.cursor !== last.id)) {
        return { credits, through: answer.latestLedger, stopped: null };
      }
      through = last.ledger - 1;
      cursor = answer.cursor;
    }
  } catch (err) {
    return { credits, through, stopped: { failed: true, detail: reason(err) } };
  }
  const detail = `${EVENTS_MAX_PAGES} pages read; newer events were not`;
  return { credits, through, stopped: { failed: false, detail } };
}

interface EventScan {
  contracts: string[];
  /** Null when part of the scan failed. */
  scanned: { fromLedger: number; toLedger: number } | null;
  /** Set when the scan did not reach the newest ledger. */
  stoppedEarly: string | null;
}

/** Who credited the account in the last EVENTS_LEDGERS ledgers, one request per topic shape: the
 *  RPC's time grows with the shapes of a request, and side by side they cost the slowest one. */
async function eventCandidates(
  address: string,
  network: Network,
  deps: TokenEventScanDeps,
  deadline: number
): Promise<EventScan> {
  const latest = ahead(
    withTimeout(
      deps.latestLedger(),
      Math.max(1, Math.min(deadline - deps.now(), RPC_CALL_TIMEOUT_MS)),
      "latest ledger"
    )
  );
  const searchFrom = (ledger: number): Promise<EventsRead[]> =>
    Promise.all(
      creditTopics(address).map((topics) => readEvents(topics, ledger, network, deps, deadline))
    );
  const firstFor = (ledger: number): number => Math.max(1, ledger - EVENTS_LEDGERS + 1);

  const recent = deps.recentLedger();
  const start = recent === null ? (await latest).sequence : recent - RECENT_LEDGER_MARGIN;
  let fromLedger = firstFor(start);
  let reads = await searchFrom(fromLedger);
  const { sequence } = await latest;
  // Started from a ledger the provider had not reached, the search covered too little or nothing.
  if (sequence < start) {
    fromLedger = firstFor(sequence);
    reads = await searchFrom(fromLedger);
  }
  let toLedger = Math.min(...reads.map(({ through }) => through));
  // The provider can be a little behind at first, and nobody looks later for what the search
  // missed at its end. It goes on from the last ledger it had, and what was found stays found.
  if (toLedger < sequence && reads.every(({ stopped }) => !stopped)) {
    const rest = await searchFrom(toLedger);
    reads = [...reads, ...rest];
    toLedger = Math.min(...rest.map(({ through }) => through));
  }
  const stops = reads.flatMap(({ stopped }) => stopped ?? []);
  const failure = stops.find(({ failed }) => failed);
  return {
    contracts: newestFirst(reads),
    scanned: failure ? null : { fromLedger, toLedger },
    stoppedEarly: (failure ?? stops[0])?.detail ?? null,
  };
}

// ─── ledger truth ────────────────────────────────────────────────────────────

type Instances = ReadonlyMap<string, { isStellarAsset: boolean }>;

/** Instances of the given contracts: which exist, and which are Stellar Asset Contracts. */
async function readInstances(contracts: string[], rpc: SorobanTokenRpc): Promise<Instances> {
  const out = new Map<string, { isStellarAsset: boolean }>();
  for (let i = 0; i < contracts.length; i += LEDGER_KEYS_PER_CALL) {
    const slice = contracts.slice(i, i + LEDGER_KEYS_PER_CALL);
    const response = await rpc.getLedgerEntries(
      ...slice.map((c) => new Contract(c).getFootprint())
    );
    for (const entry of response.entries ?? []) {
      try {
        if (entry.key.type !== "contractData") continue;
        if (entry.val.type !== "contractData") continue;
        const instanceVal = entry.val.contractData.val;
        if (instanceVal.type !== "scvContractInstance") continue;
        const contract = Address.fromScAddress(entry.key.contractData.contract).toString();
        out.set(contract, {
          isStellarAsset: instanceVal.instance.executable.type === "contractExecutableStellarAsset",
        });
      } catch {
        continue;
      }
    }
  }
  return out;
}

/** A read-only call on a token, by simulation; null when the token does not answer it. */
async function simulateRead(
  rpc: SorobanTokenRpc,
  network: Network,
  account: string,
  token: string,
  fn: string,
  ...args: xdr.ScVal[]
): Promise<xdr.ScVal | null> {
  const tx = new TransactionBuilder(new Account(account, "0"), {
    fee: "100",
    networkPassphrase: NETWORK_PASSPHRASES[network],
  })
    .addOperation(new Contract(token).call(fn, ...args))
    .setTimeout(30)
    .build();
  const simulation = await rpc.simulateTransaction(tx);
  if (!stellarRpc.Api.isSimulationSuccess(simulation)) return null;
  return simulation.result?.retval ?? null;
}

const asBigInt = (val: xdr.ScVal | null): bigint | null => {
  if (!val) return null;
  const native: unknown = scValToNative(val);
  if (typeof native === "bigint") return native;
  if (typeof native === "number" && Number.isInteger(native)) return BigInt(native);
  return null;
};

type Probe =
  | { status: "held"; balance: bigint; symbol: string | null; decimals: number | null }
  | { status: "empty"; symbol: string | null; decimals: number | null }
  | { status: "unreadable"; detail: string };

/** A symbol is presentation: only plain printable text is shown, anything else reads as none. */
function printableSymbol(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 32 && /^[\x20-\x7e]+$/.test(trimmed)
    ? trimmed
    : null;
}

async function probe(
  token: string,
  account: string,
  network: Network,
  rpc: SorobanTokenRpc,
  now: () => number,
  deadline: number,
  /** Read symbol/decimals even for an empty balance (a payout token the close must ask about). */
  describeEmpty = false
): Promise<Probe> {
  const who = new Address(account).toScVal();
  // Each read gets its own timeout, never past the overall budget: a token that is never probed
  // because time ran out is unreadable for that reason, not silently absent.
  const readTimeout = (): number => Math.min(BALANCE_TIMEOUT_MS, deadline - now());
  if (readTimeout() <= 0) return { status: "unreadable", detail: "time budget" };
  try {
    const balance = asBigInt(
      await withTimeout(
        simulateRead(rpc, network, account, token, "balance", who),
        readTimeout(),
        `balance(${token.slice(0, 4)}…)`
      )
    );
    if (balance === null) return { status: "unreadable", detail: "balance() did not answer" };
    if (balance < 0n) return { status: "unreadable", detail: "balance() is negative" };
    if (balance === 0n && !describeEmpty) return { status: "empty", symbol: null, decimals: null };
    // Metadata is presentation: a token that hides or garbles its symbol is still held, and a
    // value the decoder cannot make sense of reads as none rather than failing the balance.
    if (readTimeout() <= 0) {
      return balance === 0n
        ? { status: "empty", symbol: null, decimals: null }
        : { status: "held", balance, symbol: null, decimals: null };
    }
    const decodeOr = (val: xdr.ScVal | null): unknown => {
      try {
        return val ? scValToNative(val) : null;
      } catch {
        return null;
      }
    };
    const [symbolVal, decimalsVal] = await Promise.all([
      withTimeout(
        simulateRead(rpc, network, account, token, "symbol"),
        readTimeout(),
        "symbol"
      ).catch(() => null),
      withTimeout(
        simulateRead(rpc, network, account, token, "decimals"),
        readTimeout(),
        "decimals"
      ).catch(() => null),
    ]);
    const symbol = printableSymbol(decodeOr(symbolVal));
    const decimalsNative = decodeOr(decimalsVal);
    const decimals =
      typeof decimalsNative === "number" &&
      Number.isInteger(decimalsNative) &&
      decimalsNative >= 0 &&
      decimalsNative <= 38
        ? decimalsNative
        : typeof decimalsNative === "bigint" && decimalsNative >= 0n && decimalsNative <= 38n
          ? Number(decimalsNative)
          : null;
    return balance === 0n
      ? { status: "empty", symbol, decimals }
      : { status: "held", balance, symbol, decimals };
  } catch (err) {
    return { status: "unreadable", detail: reason(err) };
  }
}

// ─── the read ────────────────────────────────────────────────────────────────

function shortContract(contract: string): string {
  return `${contract.slice(0, 4)}…${contract.slice(-4)}`;
}

interface TokenEventScan {
  contracts: string[];
  scanned: EventScan["scanned"];
  coverage: SorobanTokenCoverage;
}

/**
 * The recent-events source: it finds a token that no list and no detected position names, also while
 * the indexer is out. It ends `LEDGER_READS_RESERVE_MS` before the budget counted from here, leaving
 * room for the ledger reads. Never rejects: a scan that fails is a `failed` coverage entry.
 *
 * It covers the case that actually happens: someone received a token and came here to close the
 * account. A token received before its window is what the manual "add a contract address" path is
 * for.
 */
function startTokenEventScan(
  address: string,
  network: Network,
  deps: TokenEventScanDeps
): Promise<TokenEventScan> {
  if (deps.scanEvents === false) {
    return Promise.resolve({
      contracts: [],
      scanned: null,
      coverage: { source: "events", status: "skipped", detail: "not requested" },
    });
  }
  const deadline = deps.now() + deps.budgetMs - LEDGER_READS_RESERVE_MS;
  return eventCandidates(address, network, deps, deadline).then(
    (scan): TokenEventScan => ({
      contracts: scan.contracts,
      scanned: scan.scanned,
      coverage: {
        source: "events",
        status: scan.scanned ? "ok" : "failed",
        ...(scan.stoppedEarly ? { detail: scan.stoppedEarly } : {}),
      },
    }),
    (err: unknown): TokenEventScan => ({
      contracts: [],
      scanned: null,
      coverage: { source: "events", status: "failed", detail: reason(err) },
    })
  );
}

interface TokenIndexerScan {
  contracts: string[];
  coverage: SorobanTokenCoverage;
}

/** The StellarIndex source. Never rejects: a scan that fails is a `failed` coverage entry. */
function startTokenIndexerScan(
  address: string,
  indexer: IndexerClient | null
): Promise<TokenIndexerScan> {
  if (!indexer) {
    return Promise.resolve({
      contracts: [],
      coverage: { source: "indexer", status: "skipped", detail: "not configured" },
    });
  }
  return indexerCandidates(address, indexer).then(
    (scan): TokenIndexerScan => ({
      contracts: scan.contracts,
      coverage: {
        source: "indexer",
        status: "ok",
        ...(scan.partial ? { detail: scan.partial } : {}),
      },
    }),
    (err: unknown): TokenIndexerScan => ({
      contracts: [],
      coverage: { source: "indexer", status: "failed", detail: reason(err) },
    })
  );
}

/** What the account received, and what it holds of the contracts asked about. */
interface Holdings {
  events: Promise<TokenEventScan>;
  indexer: Promise<TokenIndexerScan>;
  probes: Promise<ReadonlyMap<string, Probe>>;
}

function readHoldings(
  address: string,
  network: Network,
  deps: SorobanTokensDeps,
  contracts: string[]
): Holdings {
  const deadline = deps.now() + deps.budgetMs;
  const probes = mapConcurrent(
    contracts,
    BALANCE_CONCURRENCY,
    async (contract): Promise<[string, Probe]> => [
      contract,
      await probe(contract, address, network, deps.rpc, deps.now, deadline),
    ]
  );
  return {
    events: startTokenEventScan(address, network, deps),
    indexer: startTokenIndexerScan(address, deps.indexer),
    probes: ahead(probes.then((all) => new Map(all))),
  };
}

/** What discovery can read before any position is known. */
export interface TokenReads {
  /** The contracts the user and the bundled lists name. */
  named: { contracts: ReadonlySet<string>; instances: Promise<Instances> };
  /** Null when they have to wait for the positions. */
  holdings: Holdings | null;
}

/**
 * Starts the reads that need only the address, so an account read can run them beside the detection
 * of its positions. A named contract's balance is asked for along with its instance: a list holds
 * tokens only, and a wrong guess about one the user typed costs a call.
 *
 * A round that builds has to see the positions before it sees the holdings, for the reason
 * `readAccountStateFrom` gives. Without `withHoldings` those are left to `discoverSorobanTokens`.
 */
export function startTokenReads(
  address: string,
  network: Network,
  deps: SorobanTokensDeps,
  withHoldings = true
): TokenReads {
  const contracts = [...new Set([...deps.manualCandidates, ...deps.listCandidates])]
    .filter(isContract)
    .slice(0, MAX_CANDIDATES);
  return {
    named: {
      contracts: new Set(contracts),
      instances: ahead(
        withTimeout(readInstances(contracts, deps.rpc), deps.budgetMs, "instance read")
      ),
    },
    holdings: withHoldings ? readHoldings(address, network, deps, contracts) : null,
  };
}

/**
 * The account's Soroban token balances, best effort, with what was and was not consulted. Never
 * throws: a source that fails is reported in `coverage` and as a warning, and the ledger reads
 * that did succeed still count.
 *
 * `reads` are the ones the caller started earlier; without them they start here. What the positions
 * and the scans add to them has the whole budget, counted from this call.
 */
export async function discoverSorobanTokens(
  address: string,
  network: Network,
  deps: SorobanTokensDeps,
  reads: TokenReads = startTokenReads(address, network, deps)
): Promise<SorobanTokensResult> {
  const deadline = deps.now() + deps.budgetMs;
  const holdings = reads.holdings ?? readHoldings(address, network, deps, []);
  const coverage: SorobanTokenCoverage[] = [];
  const warnings: PlanBlocker[] = [];

  // Share tokens of detected positions are the positions themselves, exited by their adapters;
  // listing them here would offer the same value twice.
  const excluded = new Set<string>();
  const positionTokens = new Set<string>();
  for (const position of deps.positions) {
    // The position's own contract is a pool, pair, market, or vault. A Soroswap pair is also its
    // own share token. Aquarius and Phoenix keep shares in a separate contract (the pool's
    // `TokenShare` and `CONFIG.share_token`), carried on the position as `shareToken` and
    // excluded below.
    excluded.add(position.contractAddress);
    if ("shareToken" in position && position.shareToken) excluded.add(position.shareToken);
    if ("tokens" in position && position.tokens)
      for (const t of position.tokens) positionTokens.add(t);
    // A Blend reserve (paid out or repaid) and the stablecoin an FxDAO repay burns are candidates
    // too, so their balances are confirmed on the ledger without an indexer.
    if (position.protocol === "blend" && "assetAddress" in position)
      positionTokens.add(position.assetAddress);
    if (position.protocol === "fxdao" && position.debtToken) positionTokens.add(position.debtToken);
  }
  const candidates = new Candidates(excluded);
  for (const c of deps.manualCandidates) candidates.add(c, "manual");
  for (const c of positionTokens) candidates.add(c, "positions");
  for (const c of deps.listCandidates) candidates.add(c, "list");
  coverage.push({ source: "manual", status: deps.manualCandidates.length > 0 ? "ok" : "skipped" });
  coverage.push({ source: "positions", status: "ok" });
  coverage.push({ source: "list", status: deps.listCandidates.length > 0 ? "ok" : "skipped" });

  const [events, indexer] = await Promise.all([holdings.events, holdings.indexer]);
  for (const c of events.contracts) candidates.add(c, "events");
  coverage.push(events.coverage);
  const eventsScanned = events.scanned;
  for (const c of indexer.contracts) candidates.add(c, "indexer");
  coverage.push(indexer.coverage);

  const ordered = candidates.ordered();
  const kept = ordered.slice(0, MAX_CANDIDATES);
  if (ordered.length > kept.length) {
    warnings.push(
      codedMessage(
        "soroban_tokens_capped",
        text("account.tokens.capped", {
          skipped: ordered.length - kept.length,
          max: MAX_CANDIDATES,
        })
      )
    );
  }

  const tokens: SorobanTokenBalance[] = [];
  const unreadable: string[] = [];
  if (kept.length > 0) {
    let instances: Instances;
    try {
      const others = kept.map(([c]) => c).filter((c) => !reads.named.contracts.has(c));
      const read = (contracts: string[]): Promise<Instances> =>
        withTimeout(
          readInstances(contracts, deps.rpc),
          Math.max(1_000, deadline - deps.now()),
          "instance read"
        );
      const [named, found] = await Promise.all([
        // An early read that failed is asked again, as a balance is below: the provider may be back.
        reads.named.instances.catch(() => read([...reads.named.contracts])),
        read(others),
      ]);
      instances = new Map([...named, ...found]);
    } catch (err) {
      // Without the instances nothing below can be trusted; say so rather than guess.
      warnings.push(
        codedMessage(
          "soroban_tokens_unreadable",
          text("account.tokens.instancesUnreadable", {
            candidates: kept.length,
            reason: reason(err),
          })
        )
      );
      return {
        tokens,
        unreadable: kept.map(([c]) => c),
        coverage,
        eventsScanned,
        warnings,
      };
    }
    // Absent: not a contract on this network (a candidate from a stale list). Stellar asset: its
    // balance for an account is the trustline. Neither is a Soroban token balance to decide about.
    const readable = kept.filter(([c]) => {
      const instance = instances.get(c);
      return instance !== undefined && !instance.isStellarAsset;
    });
    // A contract the user typed in that is not a Soroban token here is told back, not dropped:
    // a typo, the wrong network, or a classic asset's contract (that balance is the trustline).
    const manualIgnored = kept
      .filter(([c, sources]) => sources.includes("manual") && !readable.some(([r]) => r === c))
      .map(([c]): IgnoredTokenContract => ({
        contract: shortContract(c),
        reason: instances.get(c) === undefined ? "not_a_contract" : "stellar_asset",
      }));
    if (manualIgnored.length > 0) {
      warnings.push(
        codedMessage(
          "soroban_tokens_manual_ignored",
          text("account.tokens.manualIgnored", { ignored: manualIgnored, network })
        )
      );
    }
    // Awaited before any other is asked, so BALANCE_CONCURRENCY bounds both together.
    const named = await holdings.probes;
    const probes = await mapConcurrent(
      readable,
      BALANCE_CONCURRENCY,
      async ([contract, sources]) => {
        const describeEmpty = sources.includes("positions");
        const known = named.get(contract);
        const again =
          known?.status === "unreadable" || (describeEmpty && known?.status === "empty");
        if (known && !again) return known;
        return probe(contract, address, network, deps.rpc, deps.now, deadline, describeEmpty);
      }
    );
    readable.forEach(([contract, sources], i) => {
      const result = probes[i]!;
      if (result.status === "held") {
        tokens.push({
          contract,
          balance: result.balance.toString(),
          symbol: result.symbol,
          decimals: result.decimals,
          sources,
        });
      } else if (result.status === "empty" && sources.includes("positions")) {
        // Not held yet, but a detected position's exit pays it out: listed with a zero balance so
        // the close can ask what to do with it before the exit runs, not stall afterwards.
        tokens.push({
          contract,
          balance: "0",
          symbol: result.symbol,
          decimals: result.decimals,
          sources,
        });
      } else if (result.status === "unreadable") {
        unreadable.push(contract);
      }
    });
  }

  if (unreadable.length > 0) {
    warnings.push(
      codedMessage(
        "soroban_tokens_unreadable",
        text("account.tokens.balanceUnreadable", {
          unreadable: unreadable.length,
          contracts: unreadable.map(shortContract).join(", "),
        })
      )
    );
  }
  // The indexer only adds to what the other sources find, so its outage leaves the read as it was
  // without it rather than marking it short, which would block a close round.
  const failed = coverage.filter((c) => c.status === "failed" && c.source !== "indexer");
  if (failed.length > 0) {
    warnings.push(
      codedMessage(
        "soroban_tokens_partial",
        text("account.tokens.sourcesFailed", { sources: failed.map((c) => c.source).join(", ") })
      )
    );
  }
  tokens.sort((a, b) => a.contract.localeCompare(b.contract));
  return { tokens, unreadable: unreadable.sort(), coverage, eventsScanned, warnings };
}
