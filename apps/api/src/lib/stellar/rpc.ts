import { Logger } from "@nestjs/common";
import { rpc } from "@stellar/stellar-sdk";
import type { Network } from "@/config/networks";
import { rpcProviders, RPC_URLS, RPC_HEADERS, type ProviderEndpoint } from "@/config/networks";
import {
  MAX_PROVIDER_GAP_LEDGERS,
  RPC_BEHIND_RETRY_MS,
  RPC_BEHIND_WAIT_MS,
  RPC_MAX_LEDGER_AGE_SECONDS,
  RPC_PROVIDER_COOLDOWN_MS,
  RPC_READ_TIMEOUT_MS,
  RPC_REFUSED_RETRY_MS,
  RPC_SIMULATE_TIMEOUT_MS,
} from "@/config/constants";
import { rpcRateLimit } from "@/config/rpc-limits";
import { untilOver } from "@/common/deadline";
import {
  currentDeadline,
  currentProviderPins,
  isBuildingNothing,
  isRequestOver,
} from "@/common/request-context";
import { SharedReads } from "@/common/shared-reads";
import { ahead } from "@/lib/utils/ahead";
import { Pacer, type RateLimit } from "@/lib/utils/pacer";
import { newConnection, takesDispatchers } from "@/lib/utils/provider-connections";
import { parseLedgerCloseTime } from "./claim-predicates";
import { recordProviderFailover } from "./provider-failover";
import {
  againIfCut,
  parseRetryAfter,
  pause,
  UpstreamError,
  type UpstreamErrorKind,
} from "./upstream-client";
import { recordUpstream, rpcTimingKey, startUpstreamTimer, timed } from "./upstream-metrics";

const logger = new Logger("rpc");

// Memoized per-network singletons. A switch rather than a map keyed by the caller's string, so a
// value that is not one of the two networks can never name a property.
let mainnetServer: rpc.Server | undefined;
let testnetServer: rpc.Server | undefined;

export function getRpcServer(network: Network): rpc.Server {
  switch (network) {
    case "mainnet":
      return (mainnetServer ??= withRequestDeadline("mainnet"));
    case "testnet":
      return (testnetServer ??= withRequestDeadline("testnet"));
  }
}

const SIMULATION_METHODS = new Set<PropertyKey>(["simulateTransaction", "prepareTransaction"]);

// The SDK defaults to CAP-71 v2 address credentials. Every close authorizes with the source
// account's own credentials, so the legacy format is requested explicitly to keep the built
// transactions identical to what the web verifier was written against.
function withLegacyAuth(prop: PropertyKey, args: unknown[]): unknown[] {
  if (prop === "simulateTransaction") return [args[0], args[1], args[2], args[3] ?? false];
  if (prop === "prepareTransaction") return [args[0], args[1] ?? false];
  return args;
}

// Allowlist, not denylist: a method added to the SDK later is passed through untouched until
// someone decides it is safe to race. Submission is deliberately absent: abandoning a submit
// mid-flight would leave a transaction that may still land with no one watching it.
const READ_METHODS = new Set<PropertyKey>([
  // The unparsed getLedgerEntries, read only for the `extXdr` the parsed one drops.
  "_getLedgerEntries",
  "getAccount",
  "getAccountEntry",
  "getAssetBalance",
  "getClaimableBalance",
  "getContractData",
  "getEvents",
  "getFeeStats",
  "getHealth",
  "getLatestLedger",
  "getLedgerEntries",
  "getLedgerEntry",
  "getNetwork",
  "getTransaction",
  "getTrustline",
]);

/** The JSON-RPC methods whose answers say what the ledger holds. */
const STATE_METHODS = new Set<unknown>(["getLedgerEntries", "simulateTransaction"]);

export interface RpcPin {
  endpoint: ProviderEndpoint;
  /** The newest ledger the probe saw; null when no probe ran. */
  latest: LatestLedger | null;
}

/** How far the probes of a request have got. */
interface Probing {
  /** The provider being asked; null once they have ended, well or not. */
  asking: ProviderEndpoint | null;
  settled: RpcPin | null;
}

interface PinEntry {
  pin: Promise<RpcPin>;
  probing: Probing;
}

interface ProviderServers {
  reads: rpc.Server;
  simulation: rpc.Server;
}

const providerServers = new Map<string, ProviderServers>();

function serversFor(network: Network, provider: ProviderEndpoint): ProviderServers {
  const key = `${network}\n${provider.url}\n${JSON.stringify(provider.headers)}`;
  let servers = providerServers.get(key);
  if (!servers) {
    servers = {
      reads: pacedServer(network, { timeout: RPC_READ_TIMEOUT_MS, provider }),
      simulation: pacedServer(network, { timeout: RPC_SIMULATE_TIMEOUT_MS, provider }),
    };
    providerServers.set(key, servers);
  }
  return servers;
}

function withinMs<T>(call: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new UpstreamError("timeout", "rpc")), ms);
    call.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export interface LatestLedger {
  sequence: number;
  /** Unix seconds, as the provider sent it. */
  closeTime: string;
}

export type LatestLedgerRpc = Pick<rpc.Server, "getHealth" | "getLatestLedger">;

/** What `getHealth` sends, wider than the SDK's type: the close time and other statuses. */
interface HealthAnswer {
  status?: unknown;
  latestLedger?: unknown;
  latestLedgerCloseTime?: unknown;
}

/**
 * The provider's newest ledger, from `getHealth`: a few hundred bytes, where `getLatestLedger`
 * carries the ledger's header and close meta (megabytes on mainnet). A health answer without the
 * ledger or its close time is asked again the long way. A status other than healthy is a failed
 * read, never a ledger to trust.
 */
export async function readLatestLedger(server: LatestLedgerRpc): Promise<LatestLedger> {
  const health = (await server.getHealth()) as HealthAnswer;
  if (health.status !== "healthy") throw new UpstreamError("unavailable", "rpc");
  const { latestLedger: sequence, latestLedgerCloseTime: closeTime } = health;
  if (
    typeof sequence === "number" &&
    Number.isSafeInteger(sequence) &&
    sequence > 0 &&
    typeof closeTime === "string" &&
    parseLedgerCloseTime(closeTime) !== null
  ) {
    return { sequence, closeTime };
  }
  const latest = await server.getLatestLedger();
  return { sequence: latest.sequence, closeTime: latest.closeTime };
}

/** Whether a provider's newest ledger closed so lately that the provider is up to date. */
function isFresh({ closeTime }: LatestLedger): boolean {
  const closedAt = parseLedgerCloseTime(closeTime);
  return closedAt !== null && Date.now() / 1000 - closedAt <= RPC_MAX_LEDGER_AGE_SECONDS;
}

const RECENT_LEDGER_MS = 10 * 60_000;

// Process-local: the last fresh ledger read from each network, and when.
const lastLedgers = new Map<Network, { sequence: number; at: number }>();

function noteLedger(network: Network, latest: LatestLedger): void {
  if (isFresh(latest)) lastLedgers.set(network, { sequence: latest.sequence, at: Date.now() });
}

/** A ledger the network had reached within the last ten minutes, for a read that starts far behind
 *  the newest one and can as well start a little earlier. Null when no request read one since. */
export function recentLedger(network: Network): number | null {
  const last = lastLedgers.get(network);
  return last && Date.now() - last.at <= RECENT_LEDGER_MS ? last.sequence : null;
}

async function latestFreshLedger(
  network: Network,
  provider: ProviderEndpoint,
  capMs: number
): Promise<LatestLedger> {
  const latest = await withinMs(readLatestLedger(serversFor(network, provider).reads), capMs);
  if (!isFresh(latest)) throw new UpstreamError("unavailable", "rpc");
  noteLedger(network, latest);
  return latest;
}

// Process-local: when each provider that had an outage on a read may be probed again.
const coolingUntil = new Map<string, number>();

// Process-local: the providers that passed their last probe and have had no outage on a read since.
const sound = new Set<string>();

// Process-local: the reads other requests may wait for, by provider and by what they ask.
const sharedReads = new SharedReads();

// Process-local: the ledger each provider was waited for in vain, and when its cooldown ends.
const overdue = new Map<string, { ledger: number; until: number }>();

const providerKey = (network: Network, provider: ProviderEndpoint): string =>
  `${network}\n${provider.url}`;

function isCooling(network: Network, provider: ProviderEndpoint): boolean {
  return (coolingUntil.get(providerKey(network, provider)) ?? 0) > Date.now();
}

/** Test-only: forgets what earlier requests found out about the providers, so one test's failures
 *  don't leak into another. */
export function resetRpcProviders(): void {
  coolingUntil.clear();
  sound.clear();
  overdue.clear();
  sharedReads.clear();
  lastLedgers.clear();
  transactionLedgers.clear();
}

/** The providers to probe: the ones not cooling down first, the cooling ones only after them. */
function probeOrder(network: Network, providers: ProviderEndpoint[]): ProviderEndpoint[] {
  const ready = providers.filter((p) => !isCooling(network, p));
  if (ready.length === 0) return providers;
  const cooling = providers.filter((p) => !ready.includes(p));
  for (const skipped of cooling) {
    recordProviderFailover("rpc", network, skipped.url, ready[0]!.url, "cooling_down");
  }
  return [...ready, ...cooling];
}

/** The first provider that answers with a recent ledger, spending at most an even share of what
 *  is left of the request on each so a dead provider cannot starve a live one further down. */
async function probeProviders(
  network: Network,
  all: ProviderEndpoint[],
  probing: Probing
): Promise<RpcPin> {
  const providers = probeOrder(network, all);
  const deadline = currentDeadline();
  for (const [i, endpoint] of providers.entries()) {
    const share = Math.floor((deadline?.remainingMs() ?? Infinity) / (providers.length - i));
    const key = providerKey(network, endpoint);
    probing.asking = endpoint;
    try {
      const capMs = Math.min(share, RPC_READ_TIMEOUT_MS);
      const latest = await latestFreshLedger(network, endpoint, capMs);
      sound.add(key);
      probing.settled = { endpoint, latest };
      return probing.settled;
    } catch {
      sound.delete(key);
      const next = providers[i + 1];
      if (next) recordProviderFailover("rpc", network, endpoint.url, next.url, "probe_failed");
    } finally {
      probing.asking = null;
    }
  }
  recordUpstream(network, "rpc", "unavailable");
  throw new UpstreamError("unavailable", "rpc");
}

const pinKey = (network: Network): string => `rpc:${network}`;

/**
 * Settles the RPC provider for the current request, once: every later call stays on it, so one
 * request never reads two providers. A one-entry list probes nothing, and neither does a call
 * outside a request, which stays on the primary.
 */
export function pinRpcProvider(network: Network): Promise<RpcPin> {
  const providers = rpcProviders(network);
  const primary: RpcPin = { endpoint: providers[0]!, latest: null };
  const pins = currentProviderPins();
  if (providers.length === 1 || !pins) return Promise.resolve(primary);

  const existing = pins.get(pinKey(network)) as PinEntry | undefined;
  if (existing) return existing.pin;
  const probing: Probing = { asking: null, settled: null };
  const pin = ahead(probeProviders(network, providers, probing));
  pins.set(pinKey(network), { pin, probing } satisfies PinEntry);
  return pin;
}

/** The pinned provider once its probe has settled, the primary until then. */
export function pinnedRpcProvider(network: Network): ProviderEndpoint {
  const entry = currentProviderPins()?.get(pinKey(network)) as PinEntry | undefined;
  return entry?.probing.settled?.endpoint ?? rpcProviders(network)[0]!;
}

const newestLedgerKey = (network: Network): string => `newest-ledger:${network}`;

/** The newest ledger any RPC answer has shown this request. Infinity when nothing says, so that no
 *  answer is taken for the newest. */
export function newestLedgerShown(network: Network): number {
  const newest = currentProviderPins()?.get(newestLedgerKey(network)) as number | undefined;
  return newest ?? Infinity;
}

const ledgerKey = (network: Network): string => `ledger:${network}`;

/**
 * The newest ledger this request knows of: the one its probe saw, or one read that every caller in
 * the request shares. A read that failed is dropped, so the next caller asks again. It can be as old
 * as the request, which is fine for a bound or a date in a plan. What builds a transaction reads its
 * own.
 */
export async function requestLedger(network: Network): Promise<LatestLedger> {
  const { latest } = await pinRpcProvider(network);
  if (latest) return latest;
  const pins = currentProviderPins();
  const key = ledgerKey(network);
  const shared = pins?.get(key) as Promise<LatestLedger> | undefined;
  if (shared) return shared;
  const read = readLatestLedger(getRpcServer(network));
  pins?.set(key, read);
  read.then(
    (ledger) => noteLedger(network, ledger),
    () => pins?.delete(key)
  );
  return read;
}

const accountLedgerKey = (network: Network): string => `account-ledger:${network}`;

/**
 * Tells the request which ledger its account was read at, each time it reads it. From then on a round
 * that builds takes no answer about the ledger from before it. What the account had done by then shows
 * in its body, so an RPC node that has not got there yet would miss a deposit the account just made,
 * and nothing after would tell.
 */
export function noteAccountLedger(network: Network, ledger: number): void {
  currentProviderPins()?.set(accountLedgerKey(network), ledger);
}

/** How long the ledger of a transaction is remembered. A close asks for its next round as soon as one
 *  is on the ledger, and a provider that does not show that ledger a minute later has an outage. */
const TRANSACTION_LEDGER_TTL_MS = 60_000;

// Process-local: the ledger of each account's last transaction, and until when it counts.
const transactionLedgers = new Map<string, { ledger: number; until: number }>();

const transactionKey = (network: Network, account: string): string => `${network}\n${account}`;

/** Remembers for a minute which ledger took a transaction of `account`. */
export function noteTransactionLedger(network: Network, account: string, ledger: number): void {
  const isNewer = ledger > lastTransactionLedger(network, account);
  if (!isNewer) return;
  const now = Date.now();
  for (const [key, { until }] of transactionLedgers) {
    if (until <= now) transactionLedgers.delete(key);
  }
  transactionLedgers.set(transactionKey(network, account), {
    ledger,
    until: now + TRANSACTION_LEDGER_TTL_MS,
  });
}

/** The ledger of the last transaction this process saw through for `account`, 0 when there was none
 *  in the last minute. */
export function lastTransactionLedger(network: Network, account: string): number {
  const last = transactionLedgers.get(transactionKey(network, account));
  return last && last.until > Date.now() ? last.ledger : 0;
}

/** The ledger a Horizon-compatible snapshot is judged against. */
export async function rpcReferenceLedger(network: Network): Promise<number> {
  try {
    return (await requestLedger(network)).sequence;
  } catch {
    throw new UpstreamError("unavailable", "rpc");
  }
}

/**
 * One simulation server per configured provider, in failover order, for a check that must hold on
 * every provider rather than on whichever one the request pinned.
 */
export function everyRpcSimulationServer(network: Network): rpc.Server[] {
  return rpcProviders(network).map((provider) => serversFor(network, provider).simulation);
}

/** The provider after the pinned one, for a by-hash check; null on a one-entry list. */
export function nextRpcServer(network: Network): rpc.Server | null {
  const providers = rpcProviders(network);
  if (providers.length === 1) return null;
  const pinned = pinnedRpcProvider(network);
  const index = providers.findIndex((p) => p.url === pinned.url);
  return serversFor(network, providers[(index + 1) % providers.length]!).reads;
}

function raceDeadline<T>(call: Promise<T>): Promise<T> {
  const deadline = currentDeadline();
  if (!deadline) return call;
  return untilOver(call, deadline, () => {
    throw new UpstreamError("timeout", "rpc");
  });
}

/** An HTTP status the provider answered with; undefined when no response came back. */
function httpStatusOf(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return typeof status === "number" ? status : undefined;
}

// Read from the error's type and code, never its message: an SDK not-found message embeds the
// caller's address or key, which may spell "TIMEOUT".
const TIMEOUT_CODES = new Set<unknown>(["ECONNABORTED", "ETIMEDOUT"]);

function isTransportTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "TimeoutError" || TIMEOUT_CODES.has((error as { code?: unknown }).code);
}

/**
 * True when a request ended with no answer at all: its connection broke, or was never made. The SDK's
 * HTTP client then rejects with neither a response nor a code.
 */
function gotNoAnswer(error: unknown): boolean {
  if (!isRecord(error) || error.isAxiosError !== true) return false;
  return error.response === undefined && error.code === undefined;
}

/** Asks for a provider's health, and once more when the connection it was asked over had gone: that
 *  says nothing about the provider. */
export function askHealth(server: rpc.Server): Promise<rpc.Api.GetHealthResponse> {
  return againIfCut(() => server.getHealth(), gotNoAnswer);
}

/**
 * A 200 whose body is not a JSON-RPC envelope. The SDK's HTTP client swallows a body that fails
 * to arrive (a read timeout or a reset after the headers) and hands back no data at all.
 */
class MalformedRpcAnswer extends Error {
  constructor() {
    super("The data provider sent an incomplete answer.");
    this.name = "MalformedRpcAnswer";
  }
}

/** An answer from a ledger older than one the request had already been shown. */
class OlderRpcAnswer extends Error {
  constructor() {
    super("The data provider answered from an older ledger.");
    this.name = "OlderRpcAnswer";
  }
}

/**
 * The JSON-RPC codes stellar-rpc answers, on a 200, for a request it did not finish for lack of
 * room or time: a full simulation queue (-32004) and its own processing limit (-32001). Nothing
 * was judged, so neither is an answer about the request.
 */
const UNSERVED_CODES = new Map<unknown, UpstreamErrorKind>([
  [-32004, "rate_limited"],
  [-32001, "timeout"],
]);

/** A JSON-RPC error that says the provider did not get to the request. */
class UnservedRpcRequest extends Error {
  constructor(readonly kind: UpstreamErrorKind) {
    super("The data provider was too busy to answer.");
    this.name = "UnservedRpcRequest";
  }
}

/**
 * How stellar-rpc says, on a 200 and in the field of a contract's refusal, that the node can run no
 * simulation: its release does not know the network's protocol, or it has no usable record of the
 * newest ledger. It finds out before the contract runs, so no contract can bring these about. "could
 * not read the ledger state" is not one of them: a contract chooses what its simulation reads.
 */
const CANNOT_SIMULATE =
  /^(?:cannot simulate transaction: the network is on protocol |missing meta for latest ledger |latest ledger \(\d+\) meta has unexpected version )/;

/** A simulation the node failed to run, which says nothing about the transaction. */
class SimulationUnavailable extends Error {
  constructor() {
    super("The data provider could not run the simulation.");
    this.name = "SimulationUnavailable";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isJsonRpcRequest = (body: unknown): boolean => isRecord(body) && body.jsonrpc === "2.0";

const methodOf = (body: unknown): unknown => (isRecord(body) ? body.method : undefined);

const isJsonRpcEnvelope = (data: unknown): boolean =>
  isRecord(data) && (Object.hasOwn(data, "result") || Object.hasOwn(data, "error"));

function unservedKind(data: unknown): UpstreamErrorKind | undefined {
  return isRecord(data) && isRecord(data.error) ? UNSERVED_CODES.get(data.error.code) : undefined;
}

function couldNotSimulate(data: unknown): boolean {
  const error = isRecord(data) && isRecord(data.result) ? data.result.error : undefined;
  return typeof error === "string" && CANNOT_SIMULATE.test(error);
}

/** Rejects a JSON-RPC answer with no envelope, one that says it went unserved, or a simulation the
 *  node could not run, before the SDK parses it. */
function rejectNonAnswers(server: rpc.Server): rpc.Server {
  const client = server.httpClient;
  const post = client.post.bind(client) as (...args: unknown[]) => Promise<{ data: unknown }>;
  client.post = ((...args: unknown[]) =>
    post(...args).then((response) => {
      if (isJsonRpcRequest(args[1]) && !isJsonRpcEnvelope(response.data)) {
        throw new MalformedRpcAnswer();
      }
      const unserved = unservedKind(response.data);
      if (unserved) throw new UnservedRpcRequest(unserved);
      if (couldNotSimulate(response.data)) throw new SimulationUnavailable();
      return response;
    })) as typeof client.post;
  return server;
}

/**
 * What a failed RPC request means. Only the HTTP status, a transport timeout, no answer at all, one
 * with no JSON-RPC envelope or from too old a ledger, a code in `UNSERVED_CODES` or a simulation the
 * node could not run counts: any other JSON-RPC error, a missing entry or a 4xx is the provider's
 * answer, never an outage, so it maps to null.
 */
function rpcFailureKind(error: unknown): UpstreamErrorKind | null {
  if (
    error instanceof MalformedRpcAnswer ||
    error instanceof OlderRpcAnswer ||
    error instanceof SimulationUnavailable ||
    gotNoAnswer(error)
  ) {
    return "unavailable";
  }
  if (error instanceof UnservedRpcRequest) return error.kind;
  const status = httpStatusOf(error);
  if (status === 429) return "rate_limited";
  if (status !== undefined) return status >= 500 ? "unavailable" : null;
  return isTransportTimeout(error) ? "timeout" : null;
}

/** True when the provider did answer, with a failure of its own. */
const answeredWithFailure = (error: unknown): boolean =>
  httpStatusOf(error) !== undefined || error instanceof SimulationUnavailable;

/**
 * Types a read's outage as an `UpstreamError`, which every route answers as a 503. A provider that
 * refused (429), failed (5xx), did not answer, sent no envelope or could not run a simulation cools
 * down, so the next requests pin another one; the current request stays on its pin. A timeout already
 * spent its share of the budget and cools nothing, and neither does a full simulation queue: the
 * provider still serves every other read.
 */
function typedRead(network: Network, provider: ProviderEndpoint, call: unknown): Promise<unknown> {
  return Promise.resolve(call).catch((error: unknown) => {
    const kind = rpcFailureKind(error);
    if (kind === null) throw error;
    // Once the request is over the process may sleep, and that breaks connections and lets time
    // limits pass. Only a failure the provider sent then says something about it, and a refusal is
    // one of those only the second time, which nobody asks for any more.
    const isAboutProvider =
      !isRequestOver() || (answeredWithFailure(error) && kind !== "rate_limited");
    if (isAboutProvider && !(error instanceof UnservedRpcRequest)) {
      const key = providerKey(network, provider);
      sound.delete(key);
      if (kind !== "timeout") coolingUntil.set(key, Date.now() + RPC_PROVIDER_COOLDOWN_MS);
    }
    throw new UpstreamError(kind, "rpc");
  });
}

const RPC_MAX_RETRY_AFTER_MS = 5_000;

function retryAfterMsOf(error: unknown): number | null {
  const headers = (error as { response?: { headers?: unknown } } | null)?.response?.headers;
  if (!(headers instanceof Headers)) return null;
  return parseRetryAfter(headers.get("Retry-After"), Date.now(), RPC_MAX_RETRY_AFTER_MS);
}

/**
 * True when the provider turned the call away without running it: a 429, or a full simulation
 * queue. The Blend SDK's own client rejects with the JSON-RPC error itself.
 */
function wasTurnedAway(error: unknown): boolean {
  if (error instanceof UnservedRpcRequest) return error.kind === "rate_limited";
  if (isRecord(error) && UNSERVED_CODES.get(error.code) === "rate_limited") return true;
  return httpStatusOf(error) === 429;
}

/** Waits inside the current request. False when it has no time for that, or once nobody waits for it. */
async function waited(ms: number): Promise<boolean> {
  const deadline = currentDeadline();
  if (!deadline || ms >= deadline.remainingMs()) return false;
  await pause(ms, deadline.signal);
  return !deadline.signal.aborted && !isRequestOver();
}

/**
 * Sends a read or a simulation once more when the provider turned it away, after the `Retry-After`
 * it gave or a second without one. Once only, and only inside a request: a second refusal, or a
 * wait past the deadline, is the outage it was. `first` takes the place of the first try.
 */
async function sendWithOneRetry<T>(
  send: () => T | Promise<T>,
  first: () => T | Promise<T> = send
): Promise<T> {
  try {
    return await first();
  } catch (error) {
    if (!wasTurnedAway(error)) throw error;
    if (!(await waited(retryAfterMsOf(error) ?? RPC_REFUSED_RETRY_MS))) throw error;
    return send();
  }
}

const isRead = (prop: PropertyKey): boolean =>
  SIMULATION_METHODS.has(prop) || READ_METHODS.has(prop);

/**
 * The provider a read may be sent to while its probe is still out, or null when the read waits for
 * the pin: one that is expected to pass, with no line of calls before it.
 */
function providerAheadOfPin(network: Network): ProviderEndpoint | null {
  const entry = currentProviderPins()?.get(pinKey(network)) as PinEntry | undefined;
  const asking = entry?.probing.asking;
  if (!asking || !sound.has(providerKey(network, asking))) return null;
  return pacerFor(new URL(asking.url))?.hasRoom === false ? null : asking;
}

/** The ledgers that close in the time a probe allows, at one every five seconds. */
const MAX_LEDGERS_BEHIND = RPC_MAX_LEDGER_AGE_SECONDS / 5;

/** The ledger an answer says it comes from, or null. */
function ledgerOf(answer: unknown): number | null {
  const ledger = isRecord(answer) ? answer.latestLedger : undefined;
  return typeof ledger === "number" ? ledger : null;
}

/** Whether an answer says it comes from a ledger close enough to the one the probe saw. What a
 *  transaction rests on comes from no earlier than that, as if its read had waited for the probe. */
function isRecentAnswer(answer: unknown, latest: LatestLedger | null): boolean {
  const ledger = ledgerOf(answer);
  const behind = isBuildingNothing() ? MAX_LEDGERS_BEHIND : 0;
  return ledger !== null && latest !== null && ledger >= latest.sequence - behind;
}

/**
 * Makes a call on the provider the request is pinned to. The answer to a read sent ahead of the pin
 * counts only if the request is pinned to the provider that gave it and it is a recent one. If not,
 * the read is made again, as if it had waited. So is one that failed before the pin was known, since
 * nobody had said yet that the provider was well, unless the provider turned it away: that one had
 * its first try. A submit always waits, and is sent once.
 */
function callPinned(network: Network, prop: PropertyKey, args: unknown[]): Promise<unknown> {
  const sendTo = async (endpoint: ProviderEndpoint): Promise<unknown> => {
    const servers = serversFor(network, endpoint);
    const owner = SIMULATION_METHODS.has(prop) ? servers.simulation : servers.reads;
    const method = Reflect.get(owner, prop, owner) as (...args: unknown[]) => unknown;
    return method.apply(owner, withLegacyAuth(prop, args));
  };
  const pinned = pinRpcProvider(network);
  if (!isRead(prop)) return pinned.then(({ endpoint }) => sendTo(endpoint));

  const asked = providerAheadOfPin(network);
  let pinIsKnown = false;
  const early =
    asked &&
    ahead(
      sendTo(asked).catch((error: unknown) => {
        if (pinIsKnown || wasTurnedAway(error)) throw error;
        return null;
      })
    );
  const call = pinned.then(({ endpoint, latest }) => {
    pinIsKnown = true;
    const send = (): Promise<unknown> => sendTo(endpoint);
    const first = async (): Promise<unknown> => {
      const answer = endpoint === asked ? await early : null;
      return isRecentAnswer(answer, latest) ? answer : send();
    };
    return typedRead(network, endpoint, sendWithOneRetry(send, first));
  });
  return raceDeadline(call);
}

/**
 * The shared server: reads and simulation run on separately bounded instances, and the
 * promise-returning reads stop waiting when the current request's deadline passes. Everything
 * else, `sendTransaction` included, is the read instance's own method, called once with no
 * retry and never abandoned by the deadline. With more than one provider configured, every
 * method resolves against the request's pinned provider first, which keeps this synchronous for
 * its callers.
 */
function withRequestDeadline(network: Network): rpc.Server {
  const reads = pacedServer(network, { timeout: RPC_READ_TIMEOUT_MS });
  const simulation = pacedServer(network, { timeout: RPC_SIMULATE_TIMEOUT_MS });
  return new Proxy(reads, {
    get(target, prop) {
      const owner = SIMULATION_METHODS.has(prop) ? simulation : target;
      const value: unknown = Reflect.get(owner, prop, owner);
      if (typeof value !== "function") return value;
      if (rpcProviders(network).length > 1) {
        return (...args: unknown[]) => callPinned(network, prop, args);
      }
      const bound = (value as (...args: unknown[]) => unknown).bind(owner);
      if (!isRead(prop)) return bound;
      return (...args: unknown[]) =>
        raceDeadline(
          typedRead(
            network,
            rpcProviders(network)[0]!,
            sendWithOneRetry(() => bound(...withLegacyAuth(prop, args)))
          )
        );
    },
  });
}

function recordRpcFailure(network: Network, error: unknown): void {
  const kind = rpcFailureKind(error);
  if (kind === "rate_limited") recordUpstream(network, "rpc", "rate_limited");
  else if (kind === "timeout") recordUpstream(network, "rpc", "timeouts");
  else if (!answeredWithFailure(error)) recordUpstream(network, "rpc", "unavailable");
  else if (kind === "unavailable") recordUpstream(network, "rpc", "server_errors");
}

/**
 * Counts below the SDK's methods, on its HTTP client: `pollTransaction` is many requests behind
 * one method, while a missing account or a JSON-RPC error is a successful response that a method
 * turns into a throw. A rejection here is a transport failure, an error status, a body with no
 * envelope or a request the provider says it did not serve or could not run, never an answer. The
 * caller gets the same promise, so a send is still one call and is never retried.
 */
function countRequests(network: Network, server: rpc.Server): rpc.Server {
  const client = server.httpClient;
  const post = client.post.bind(client) as (...args: unknown[]) => Promise<unknown>;
  client.post = ((...args: unknown[]) => {
    recordUpstream(network, "rpc", "requests");
    const stopTimer = startUpstreamTimer(rpcTimingKey(methodOf(args[1])));
    const response = post(...args);
    void response.then(stopTimer, (error: unknown) => {
      stopTimer();
      recordRpcFailure(network, error);
    });
    return response;
  }) as typeof client.post;
  return server;
}

const pacers = new Map<RateLimit, Pacer>();

/** The one pacer every server of a provider shares; null when it publishes no rate limit. */
function pacerFor(url: URL): Pacer | null {
  const limit = rpcRateLimit(url.hostname);
  if (!limit) return null;
  let pacer = pacers.get(limit);
  if (!pacer) pacers.set(limit, (pacer = new Pacer(limit)));
  return pacer;
}

function inTurn<T>(pacer: Pacer | null, calls: number, send: () => Promise<T>): Promise<T> {
  if (!pacer) return send();
  const stopTimer = startUpstreamTimer("rpc.paced");
  const sendNow = (): Promise<T> => {
    stopTimer();
    return send();
  };
  return pacer.run(calls, sendNow, currentDeadline()?.signal);
}

/** Whether a read's connection broke while its request was still waiting for the answer. */
const wasCut = (error: unknown): boolean => gotNoAnswer(error) && !isRequestOver();

type RpcResponse = { data: unknown };

const ledgerOfResponse = ({ data }: RpcResponse): number | null =>
  ledgerOf(isRecord(data) ? data.result : undefined);

/**
 * Asks the provider at `url` until its answer comes from ledger `oldest` or a later one: another node
 * may answer the next try, and the one that is behind gets there. `RPC_BEHIND_WAIT_MS` after the first
 * older answer, which `behind` hears of, it is an outage. A read that waits keeps its place, and other
 * reads may need it. So once one has waited in vain, no other does, not even one that had begun to:
 * an older answer is an outage at once until the provider gets there or its cooldown ends.
 */
async function noOlderThan(
  oldest: number,
  url: string,
  ask: () => Promise<RpcResponse>,
  behind: (ledgers: number) => void
): Promise<RpcResponse> {
  let giveUpAt: number | undefined;
  for (;;) {
    const response = await ask();
    const ledger = ledgerOfResponse(response);
    if (ledger === null) return response;
    if (ledger >= (overdue.get(url)?.ledger ?? Infinity)) overdue.delete(url);
    if (ledger >= oldest) return response;
    if (giveUpAt === undefined) {
      giveUpAt = Date.now() + RPC_BEHIND_WAIT_MS;
      behind(oldest - ledger);
    }
    if (Date.now() >= giveUpAt && !isRequestOver()) {
      overdue.set(url, { ledger: oldest, until: Date.now() + RPC_PROVIDER_COOLDOWN_MS });
    }
    const isOverdue = (overdue.get(url)?.until ?? 0) > Date.now();
    if (isOverdue || !(await waited(RPC_BEHIND_RETRY_MS))) throw new OlderRpcAnswer();
  }
}

/**
 * Makes every request of a server wait for its turn, before it is counted, timed or bounded by the
 * client's timeout. A submit never waits: a signed transaction is only good for so long.
 *
 * A read whose connection breaks is made again. A submit never is, because it may have arrived, so
 * it does not go out on a connection kept from an earlier request.
 *
 * The provider may answer each call from another node, and one can be a ledger behind. What a
 * transaction is built on must not go back in time: after a position is seen gone, a balance from
 * before the exit would leave out what it paid. So an answer about the ledger counts only if it is
 * no older than any the request had from this provider when it asked, nor than its account.
 */
function pacedServer(network: Network, opts: Parameters<typeof buildRpcServer>[1]): rpc.Server {
  const server = buildRpcServer(network, opts);
  const client = server.httpClient;
  const post = client.post.bind(client) as (...args: unknown[]) => Promise<RpcResponse>;
  const url = String(server.serverURL);
  const newestKey = `newest-ledger:${url}`;
  const provider = `${url}\n${JSON.stringify(opts?.provider?.headers)}`;
  client.post = ((...args: unknown[]) => {
    const method = methodOf(args[1]);
    if (method === "sendTransaction") {
      const fetchOptions = takesDispatchers() ? { dispatcher: newConnection } : {};
      return post(args[0], args[1], { fetchOptions });
    }
    const readSoFar = currentProviderPins();
    const shown = (key: string): number => (readSoFar?.get(key) as number | undefined) ?? 0;
    const accountLedger = shown(accountLedgerKey(network));
    const oldest = isBuildingNothing() ? 0 : Math.max(shown(newestKey), accountLedger);
    const send = (leaves?: () => void): Promise<RpcResponse> =>
      inTurn(pacerFor(server.serverURL), 1, () => {
        leaves?.();
        return post(...args);
      });
    const isRepeatable = typeof method === "string" && isRead(method);
    const read = async (): Promise<RpcResponse> => {
      const { data } = await againIfCut(send, wasCut);
      return { data };
    };
    const ask = (): Promise<RpcResponse> =>
      isRepeatable
        ? sharedReads.read(`${provider}\n${JSON.stringify(args[1])}`, read, (answer) =>
            timed(rpcTimingKey(method), answer)
          )
        : send();
    const onOlder = (behind: number): void => {
      logger.warn({ message: "older rpc answer", from: server.serverURL.hostname, method, behind });
      // This far apart there is nothing to wait for. An RPC with others to take its place has passed
      // its health check, so it is Horizon that is wrong about the network.
      const newest = Math.max(shown(newestKey), oldest - behind);
      if (accountLedger - newest > MAX_PROVIDER_GAP_LEDGERS) {
        throw new UpstreamError("unavailable", "horizon");
      }
    };
    const answer = STATE_METHODS.has(method) ? noOlderThan(oldest, url, ask, onOlder) : ask();
    return answer.then((response) => {
      const ledger = ledgerOfResponse(response) ?? 0;
      for (const key of [newestKey, newestLedgerKey(network)]) {
        readSoFar?.set(key, Math.max(shown(key), ledger));
      }
      return response;
    });
  }) as typeof client.post;
  return server;
}

/**
 * Runs a read that reaches the request's provider with an RPC client of its own, as the Blend SDK
 * does. The `calls` requests it makes wait for their turn with the rest. It is run once more when the
 * provider turned it away, or when a connection broke: nothing of the first run is used then.
 */
export function readWithOwnClient<T>(
  network: Network,
  calls: number,
  read: () => Promise<T>
): Promise<T> {
  const pacer = pacerFor(new URL(pinnedRpcProvider(network).url));
  const run = (leaves: () => void): Promise<T> =>
    inTurn(pacer, calls, () => {
      leaves();
      return read();
    });
  return sendWithOneRetry(() => againIfCut(run, wasCut));
}

/**
 * A fresh, non-memoized server for a call that must not share the transaction-building
 * singleton's lifetime or defaults - a health check, specifically, which wants a short
 * `timeout` (aborting the actual in-flight HTTP request, not just racing it and leaving it
 * running - the SDK wires `timeout` into a real `AbortSignal`) that `getRpcServer`'s shared
 * instance must never carry, since every other caller needs however long a real simulate/submit
 * legitimately takes.
 */
export function buildRpcServer(
  network: Network,
  opts: { timeout?: number; provider?: ProviderEndpoint } = {}
): rpc.Server {
  const { url, headers } = opts.provider ?? {
    url: RPC_URLS[network],
    headers: RPC_HEADERS[network],
  };
  return countRequests(
    network,
    rejectNonAnswers(
      new rpc.Server(url, {
        allowHttp: false,
        ...(Object.keys(headers).length > 0 && { headers }),
        ...(opts.timeout !== undefined && { timeout: opts.timeout }),
      })
    )
  );
}
