import {
  HORIZON_BEHIND_RETRY_MS,
  HORIZON_CATCH_UP_MS,
  HORIZON_CATCH_UP_RETRY_MS,
  MAX_PROVIDER_GAP_LEDGERS,
} from "@/config/constants";
import {
  type Network,
  OCTOPOS_API_URL_MAINNET,
  PATH_ROUTING_API_HEADERS,
  PATH_ROUTING_API_URLS,
} from "@/config/networks";
import {
  AccountNotFoundError,
  AccountStateChangedError,
  UnusableProviderResponseError,
} from "@/lib/utils/errors";
import { fetchOffersFromAdapter, fetchClaimableBalancesForClaimant } from "./horizon-adapter";
import { detectSubEntryMismatch } from "./scan-fallback";
import { ahead } from "@/lib/utils/ahead";
import { horizonAssetToString } from "@/lib/utils/assets";
import { enumerateSponsoredEntries } from "@/lib/stellar/sponsorship";
import { horizonGet, type HorizonDeps } from "./horizon-http";
import { readRecentCloseActivity } from "./recent-close-activity";
import {
  horizonFallbacksFor,
  isRetryableProviderFailure,
  pinHorizonSource,
  recordProviderFailover,
  withHorizonFailover,
} from "./provider-failover";
import { createDeadline, type Deadline } from "@/common/deadline";
import { runBuildingNothing } from "@/common/request-context";
import { ACCOUNT_INDEX_RESERVE_MS, readIndexedAccount, type AccountIndex } from "./indexed-account";
import { pause, resolveDeadline, UpstreamError } from "./upstream-client";
import {
  defaultSorobanTokensDeps,
  discoverSorobanTokens,
  startTokenReads,
  type SorobanTokensDeps,
  type TokenReads,
} from "./soroban-tokens";
import {
  resolveDefiPositions,
  type ResolveDefiPositionsDeps,
} from "@/lib/defi-positions/resolve-defi-positions";
import { fetchOctoPosPortfolio } from "@/lib/defi-positions/octopos-http";
import { enrichDefiPositions, knownTokensFor } from "@/lib/defi-positions/enrich";
import { assessDefiPositionsGate } from "@/lib/defi-positions/positions-gate";
import { parseLedgerCloseTime } from "./claim-predicates";
import {
  getRpcServer,
  lastTransactionLedger,
  noteAccountLedger,
  pinRpcProvider,
  requestLedger,
  rpcReferenceLedger,
} from "./rpc";
import type { AccountEntries } from "./live-ledger";
import { MEMO_REQUIRED_DATA_NAME } from "./memo-required";
import { readLiquidityPools } from "./liquidity-pools";
import { Logger } from "@nestjs/common";
import { codedMessage, text } from "@/i18n/text";

// Nest's logger, not console: these lines are how an operator learns the reader silently
// degraded, and console output does not carry the context prefix or respect log levels.
const logger = new Logger("account-state");
import type {
  AccountState,
  AccountSigner,
  ClaimableBalance,
  DataEntry,
  DefiPosition,
  DefiPositionsResult,
  OpenOffer,
  Trustline,
  TrustlineAuthorization,
  LiquidityPoolState,
  PoolShareEntry,
  SorobanTokensResult,
} from "@lumenwipe/types";

/**
 * Reads full account state from one Horizon-compatible provider.
 *
 * Why Horizon and not Stellar RPC: `getAccount` returns only the sequence number and base
 * reserve, and `getLedgerEntries` can fetch a ledger entry whose key you already know but
 * cannot *enumerate* an account's trustlines or offers. Closing an account requires
 * enumerating every sub-entry and proving the enumeration is complete, which structurally
 * needs an indexer. Horizon's deprecation does not change this: its named successor cannot do
 * this job.
 *
 * Why one call and not a per-asset loop: `/accounts/{id}` returns balances, data entries,
 * signers, thresholds, flags and subentry_count together. The previous implementation
 * enumerated asset codes from an indexer that did not carry balances and then issued one RPC
 * read per trustline, so a single inbound request fanned out to hundreds of upstream calls.
 *
 * Swapping providers is a `baseUrl` change - SDF, Blockdaemon, Validation Cloud, a
 * self-hosted instance - which is why the seam is configuration plus an injectable transport
 * rather than a provider interface.
 */

// Horizon returns signer types with different naming conventions than the SDK.
// Validate explicitly rather than casting to catch unknown types early.
const HORIZON_SIGNER_TYPE_MAP: Record<string, AccountSigner["type"]> = {
  ed25519_public_key: "ed25519_public_key",
  sha256_hash: "hash_x",
  preauth_tx: "preauth_tx",
  ed25519_signed_payload: "ed25519_signed_payload",
};

function parseHorizonSignerType(raw: string, address: string): AccountSigner["type"] | null {
  const mapped = HORIZON_SIGNER_TYPE_MAP[raw];
  if (!mapped) {
    if (process.env.NODE_ENV !== "production") {
      logger.warn(`unknown signer type "${raw}" on ${address}, skipping`);
    }
    return null;
  }
  return mapped;
}

export interface ApiBalance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  liquidity_pool_id?: string;
  balance: string;
  limit?: string;
  buying_liabilities?: string;
  is_authorized?: boolean;
  is_authorized_to_maintain_liabilities?: boolean;
  is_clawback_enabled?: boolean;
}

export interface ApiAccount {
  sequence: string;
  subentry_count: number;
  thresholds: { low_threshold: number; med_threshold: number; high_threshold: number };
  signers: Array<{ key: string; weight: number; type: string }>;
  balances: ApiBalance[];
  data: Record<string, string>;
  flags?: { auth_immutable: boolean };
  sponsor?: string;
  num_sponsoring?: number;
  num_sponsored?: number;
}

/**
 * Rejects a response we cannot build a safe plan from.
 *
 * The endpoint is Horizon-*compatible*, not Horizon, so field presence is a trust signal
 * rather than an assumption. `subentry_count` matters most: the completeness check is
 * `enumerated < numSubEntries`, and JavaScript evaluates `7 < undefined` as false, so a
 * provider that omits the field would turn the one guard this design rests on into a
 * permanent, silent "everything is fine". `flags` matters for the same reason in the other
 * direction - a missing AUTH_IMMUTABLE would let the tool walk a user through selling assets
 * and removing trustlines for an account that can never be merged.
 *
 * Everything here fails the read rather than defaulting, because there is no safe default for
 * "we could not tell".
 */
function assertUsableAccountBody(account: ApiAccount, address: string): void {
  const missing: string[] = [];
  if (typeof account.subentry_count !== "number") missing.push("subentry_count");
  if (!Array.isArray(account.balances)) missing.push("balances");
  if (!Array.isArray(account.signers)) missing.push("signers");
  const t = account.thresholds;
  // All three, not just `high`: `med` gates signer normalization
  // (`thresholds.med > 1` in the plan builder), and an undefined there compares false, so an
  // account needing normalization would skip it.
  if (
    !t ||
    typeof t.low_threshold !== "number" ||
    typeof t.med_threshold !== "number" ||
    typeof t.high_threshold !== "number"
  ) {
    missing.push("thresholds");
  }
  if (typeof account.flags?.auth_immutable !== "boolean") missing.push("flags.auth_immutable");
  if (typeof account.sequence !== "string") missing.push("sequence");
  if (Array.isArray(account.balances))
    missing.push(...unusableAuthorizationFields(account.balances));

  if (missing.length > 0) {
    throw new UnusableProviderResponseError(address, missing);
  }
}

function unusableAuthorizationFields(balances: ApiBalance[]): string[] {
  const missing: string[] = [];
  for (const b of balances.filter(isCreditBalance)) {
    const label = `balances[${horizonAssetToString(b)}]`;
    if (typeof b.is_authorized !== "boolean") missing.push(`${label}.is_authorized`);
    else if (!b.is_authorized && typeof b.is_authorized_to_maintain_liabilities !== "boolean") {
      missing.push(`${label}.is_authorized_to_maintain_liabilities`);
    }
    if (b.is_clawback_enabled !== undefined && typeof b.is_clawback_enabled !== "boolean") {
      missing.push(`${label}.is_clawback_enabled`);
    }
  }
  return missing;
}

function isCreditBalance(b: ApiBalance): boolean {
  return b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12";
}

function authorizationOf(b: ApiBalance): TrustlineAuthorization {
  if (b.is_authorized) return "authorized";
  return b.is_authorized_to_maintain_liabilities ? "maintain_liabilities" : "unauthorized";
}

/**
 * Maps one credit balance. The authorization fields must already have passed
 * `assertUsableAccountBody`: there is no default for an issuer's state we could not read.
 * Horizon omits `is_clawback_enabled` when it is false, so an absent flag means not enabled.
 */
function toTrustline(b: ApiBalance): Trustline {
  const authorization = authorizationOf(b);
  return {
    asset: horizonAssetToString(b),
    balance: b.balance,
    // Left undefined when the provider omits it, never defaulted to "0". A fabricated zero
    // is indistinguishable from a trustline with no room at all, which would make every
    // transfer into that line look impossible (see hasRoomFor in close-api/transfer-destinations).
    limit: b.limit,
    ...(b.buying_liabilities === undefined ? {} : { buyingLiabilities: b.buying_liabilities }),
    authorized: authorization === "authorized",
    authorization,
    clawbackEnabled: b.is_clawback_enabled === true,
    issuer: b.asset_issuer!,
    code: b.asset_code!,
  };
}

/** Resolves the configured provider for a network. Throws rather than reading from nowhere. */
export function horizonDepsFor(network: Network, fetchImpl?: typeof globalThis.fetch): HorizonDeps {
  const baseUrl = PATH_ROUTING_API_URLS[network];
  if (!baseUrl) {
    throw new Error(`PATH_ROUTING_API_${network.toUpperCase()} is not configured`);
  }
  const headers = PATH_ROUTING_API_HEADERS[network];
  return {
    baseUrl,
    network,
    fetch: fetchImpl,
    ...(Object.keys(headers).length > 0 && { headers }),
  };
}

/** Resolves the configured OctoPos provider. Unlike `horizonDepsFor`, never throws when
 *  unconfigured - `resolveDefiPositions` treats an empty `baseUrl` as a fully supported
 *  degraded state (architecture.md §7.1), not a missing essential dependency. Not
 *  network-keyed: OctoPos itself is mainnet-only, and `resolveDefiPositions` already routes
 *  testnet to the direct-read path regardless of this config. */
export function defiPositionsDepsFor(): ResolveDefiPositionsDeps {
  return { octopos: { baseUrl: OCTOPOS_API_URL_MAINNET, apiKey: process.env.OCTOPOS_API_KEY } };
}

/** What a round has read of its account when it asks for the last of it. */
export type RoundEntries = AccountEntries &
  Pick<AccountState, "claimableBalances" | "defiPositions" | "ledgerCloseTime">;

export interface AccountReadOptions {
  /** Soroban token contracts the user asked to be checked besides what discovery finds. */
  manualTokenCandidates?: string[];
  /** Time the token discovery may take; the module's default when absent. */
  sorobanTokensBudgetMs?: number;
  /** Whether discovery scans recent events (the slow, find-new-tokens source). Default true. */
  scanTokenEvents?: boolean;
  /** Whether discovery asks the indexer, when one is configured. Default true. */
  useTokenIndexer?: boolean;
  /** Injectable for tests; defaults to the live sources for the network. The read fills in the
   *  detected positions. */
  sorobanTokensDeps?: () => SorobanTokensDeps;
  /** Close time of the latest ledger in epoch seconds, null when it cannot be read. */
  ledgerCloseTime?: () => Promise<number | null>;
  /** Further providers, in order. With any, a snapshot must also keep up with `referenceLedger`. */
  fallbacks?: HorizonDeps[];
  /** The ledger a snapshot is judged against; the pinned RPC's when absent. */
  referenceLedger?: () => Promise<number>;
  /** The ledger entries of the pools the account holds shares in; read over RPC when absent. */
  liquidityPools?: (poolIds: string[]) => Promise<Map<string, LiquidityPoolState>>;
  /** Whether to read the account's latest transactions for close-shaped ones (one Horizon read,
   *  alongside the rest). The analysis asks for it; a close round's re-read does not. */
  recentCloseActivity?: boolean;
  /** The caller shows what it reads and builds nothing from it. Positions and tokens are then read
   *  beside the account instead of after it, an RPC answer may be a few ledgers older than what the
   *  provider's health check saw, and a detection that failed is an unconfirmed result instead of a
   *  failed read. Default false; see `readAccountStateFrom`. */
  buildsNothing?: boolean;
  /** Where the account is read from when every Horizon-compatible provider is down. Used only with
   *  `buildsNothing`: that read cannot say what claimable balances there are, so no close may rest
   *  on it. */
  accountIndex?: AccountIndex | null;
  /** Hears of the account as the last of its reads leave. */
  onEntries?: (entries: RoundEntries) => void;
}

/** A pool that could not be read is left out, and the plan refuses to withdraw from it. */
async function readPoolsOrNone(
  poolIds: string[],
  network: Network,
  read?: (poolIds: string[]) => Promise<Map<string, LiquidityPoolState>>
): Promise<Map<string, LiquidityPoolState>> {
  if (poolIds.length === 0) return new Map();
  try {
    if (read) return await read(poolIds);
    await pinRpcProvider(network);
    return await readLiquidityPools(getRpcServer(network), poolIds);
  } catch {
    return new Map();
  }
}

async function readLedgerCloseTime(network: Network): Promise<number | null> {
  try {
    return parseLedgerCloseTime((await requestLedger(network)).closeTime);
  } catch {
    return null;
  }
}

/**
 * The most ledgers the reads behind one `AccountState` may span. The account body, its offers and
 * its claimable balances come from separate, paginated requests; a provider that moved on between
 * them can pair one ledger's sub-entry count with another's offers.
 */
export const MAX_SNAPSHOT_LEDGER_SPAN = 2;

/** Within the span, or unknown: a provider that reports no ledger leaves the RPC cross-check at
 *  build time as the guard. */
function withinLedgerSpan(ledgers: number[]): boolean {
  if (ledgers.length === 0) return true;
  return Math.max(...ledgers) - Math.min(...ledgers) <= MAX_SNAPSHOT_LEDGER_SPAN;
}

async function readAccountBody(address: string, deps: HorizonDeps): Promise<ApiAccount> {
  const account = await horizonGet<ApiAccount>(`/accounts/${address}`, deps);
  if (!account) throw new AccountNotFoundError(address);
  assertUsableAccountBody(account, address);
  return account;
}

async function readCollections(
  address: string,
  deps: HorizonDeps
): Promise<{
  openOffers: OpenOffer[];
  claimableRead: { balances: ClaimableBalance[]; more: boolean };
}> {
  const [openOffers, claimableRead] = await Promise.all([
    fetchOffersFromAdapter(address, deps),
    fetchClaimableBalancesForClaimant(address, deps),
  ]);
  return { openOffers, claimableRead };
}

type Detection = Promise<[DefiPositionsResult, number | null]>;

/** How the reads around an account body are ordered; `readAccountStateFrom` says why. */
interface ReadOrder {
  /** Its collections are asked for along with it, not after it. */
  atOnce: boolean;
  /** The positions that go with a body just read. */
  positions: () => Detection;
  /** The ledger of the account's last transaction, 0 when nothing says. */
  lastTransactionIn: number;
  /** When a round stops asking again for what is from before that ledger, or before the account. */
  until: number;
  /** Whether another provider of the list is left to ask. */
  hasNext: boolean;
}

const pauseIn = ({ client, deadline }: HorizonDeps, ms: number): Promise<void> =>
  (client?.sleep ?? pause)(ms, resolveDeadline(deadline).signal);

/**
 * Whether an account's body comes from just before its last transaction. The RPC has that one, and
 * Horizon shows a ledger a moment after it. One further behind than a snapshot may span is not about
 * to get there, and is judged as in any other round.
 */
function isToCatchUp(bodyLedger: number | null, lastTransactionIn: number): boolean {
  const behind = lastTransactionIn - (bodyLedger ?? lastTransactionIn);
  return behind > 0 && behind <= MAX_SNAPSHOT_LEDGER_SPAN;
}

/** The body is asked for first: later reads wait for it, and over new connections the first request
 *  is answered soonest. It is also judged first: when it says there is no such account, that is the
 *  answer, whatever happened to the collections. */
async function readAccount(
  address: string,
  network: Network,
  { deps, ledgers }: LedgerRecord,
  { atOnce, positions, lastTransactionIn, until, hasNext }: ReadOrder
) {
  let accountLedger = null as number | null;
  const readBody = (): Promise<ApiAccount> =>
    readAccountBody(address, {
      ...deps,
      onLedger: (ledger) => {
        accountLedger = ledger;
        if (!atOnce) noteAccountLedger(network, Math.max(ledger, lastTransactionIn));
        deps.onLedger?.(ledger);
      },
    });
  const body = readBody();
  const early = atOnce ? ahead(readCollections(address, deps)) : null;
  let account = await body;
  while (isToCatchUp(accountLedger, lastTransactionIn)) {
    if (Date.now() >= until) {
      // The next provider may have the transaction. Without one, the client asks again.
      if (hasNext) throw new UpstreamError("unavailable", "horizon");
      throw new AccountStateChangedError(
        `account read from ledger ${accountLedger}, before its transaction in ${lastTransactionIn}`
      );
    }
    await pauseIn(deps, HORIZON_CATCH_UP_RETRY_MS);
    ledgers.length = 0;
    account = await readBody();
  }
  const detection = positions();
  return {
    account,
    accountLedger,
    detection,
    ...(await (early ?? readCollections(address, deps))),
  };
}

interface LedgerRecord {
  deps: HorizonDeps;
  ledgers: number[];
  isMissing: () => boolean;
}

function recordLedgers(deps: HorizonDeps): LedgerRecord {
  const ledgers: number[] = [];
  let missing = false;
  return {
    ledgers,
    isMissing: () => missing,
    deps: {
      ...deps,
      onLedger: (ledger) => ledgers.push(ledger),
      onLedgerMissing: () => {
        missing = true;
      },
    },
  };
}

/** Whether the lists asked for after the account's body come from no earlier than it. A provider's
 *  nodes are not all on one ledger, and one that is behind misses what the account did last. */
function inOrder(
  { atOnce }: ReadOrder,
  { ledgers }: LedgerRecord,
  accountLedger: number | null
): boolean {
  return atOnce || accountLedger === null || Math.min(...ledgers) >= accountLedger;
}

/** Judged on the oldest read. For a round that builds, on the newest too: no answer of the RPC would
 *  count for an account far ahead of it, and the next provider may be right about the network. */
function keepsUp({ atOnce }: ReadOrder, read: LedgerRecord, reference: number | null): boolean {
  if (reference === null) return true;
  if (read.isMissing() || read.ledgers.length === 0) return false;
  const isFarAhead = Math.max(...read.ledgers) - reference > MAX_PROVIDER_GAP_LEDGERS;
  return (
    (atOnce || !isFarAhead) && reference - Math.min(...read.ledgers) <= MAX_SNAPSHOT_LEDGER_SPAN
  );
}

/**
 * Reads the Horizon part again, and refuses when it still does not settle on one ledger. A provider
 * behind the network, or whose lists are behind the account it gave, is judged first and ends as an
 * outage: left to the span check, its old state would read as the account having changed. Lists that
 * are behind are asked for while there is time, because their node gets there in a moment.
 */
async function rereadSnapshot(
  address: string,
  network: Network,
  deps: HorizonDeps,
  reference: number | null,
  order: ReadOrder
) {
  let recorded = recordLedgers(deps);
  let read = await readAccount(address, network, recorded, order);
  while (!inOrder(order, recorded, read.accountLedger) && Date.now() < order.until) {
    await pauseIn(deps, HORIZON_BEHIND_RETRY_MS);
    recorded = recordLedgers(deps);
    read = await readAccount(address, network, recorded, order);
  }
  if (!keepsUp(order, recorded, reference) || !inOrder(order, recorded, read.accountLedger)) {
    throw new UpstreamError("unavailable", "horizon");
  }
  const { ledgers } = recorded;
  if (!withinLedgerSpan(ledgers)) {
    throw new AccountStateChangedError(
      `account reads spanned ledgers ${Math.min(...ledgers)} to ${Math.max(...ledgers)}`
    );
  }
  return { ...read, ledgers };
}

/** The part of the request the Horizon-compatible providers may spend when an index stands behind
 *  them, so one that hangs does not leave it without time. */
function beforeTheIndex(deps: HorizonDeps): Deadline {
  const whole = resolveDeadline(deps.deadline);
  const own = createDeadline(Math.max(0, whole.remainingMs() - ACCOUNT_INDEX_RESERVE_MS));
  return { ...own, signal: AbortSignal.any([whole.signal, own.signal]) };
}

/** The account as the index lists it and the ledger proves it. No Horizon-compatible provider
 *  stands behind it, and what claimable balances it can claim is not known. */
async function readIndexedSnapshot(address: string, index: AccountIndex, detection: Detection) {
  const { account, openOffers, ledger } = await readIndexedAccount(address, index);
  return {
    account,
    openOffers,
    detection,
    claimableRead: { balances: [] as ClaimableBalance[], more: false },
    ledgers: [ledger],
    source: null,
  };
}

/** One provider's whole snapshot. The ledger record is per attempt: a span measured across two
 *  providers would mean nothing. */
async function readSnapshot(
  address: string,
  network: Network,
  deps: HorizonDeps,
  referenceRead: Promise<number | null>,
  order: ReadOrder
) {
  const first = recordLedgers(deps);
  const read = await readAccount(address, network, first, order);
  const reference = await referenceRead;
  const ordered = inOrder(order, first, read.accountLedger);
  if (ordered && keepsUp(order, first, reference) && withinLedgerSpan(first.ledgers)) {
    return { ...read, ledgers: first.ledgers, source: deps };
  }
  // A list from before the account is one its node gets past in a moment. At once, the second read
  // could meet the two nodes the same way.
  if (!ordered) await pauseIn(deps, HORIZON_BEHIND_RETRY_MS);
  // The reference can be newer than reads that did not wait for it, so a provider that looks late
  // is asked again before it counts as one.
  return { ...(await rereadSnapshot(address, network, deps, reference, order)), source: deps };
}

/** Async, so that dependencies which cannot even be built fail the token read and nothing else. */
async function beginTokenReads(
  address: string,
  network: Network,
  options: AccountReadOptions
): Promise<{ deps: SorobanTokensDeps; reads: TokenReads }> {
  const deps =
    options.sorobanTokensDeps?.() ??
    defaultSorobanTokensDeps(network, [], options.manualTokenCandidates ?? [], {
      budgetMs: options.sorobanTokensBudgetMs,
      scanEvents: options.scanTokenEvents,
      useIndexer: options.useTokenIndexer,
    });
  return { deps, reads: startTokenReads(address, network, deps, options.buildsNothing === true) };
}

async function finishTokenReads(
  address: string,
  network: Network,
  started: ReturnType<typeof beginTokenReads>,
  positions: DefiPosition[],
  options: AccountReadOptions
): Promise<SorobanTokensResult> {
  const mustFinish = !options.buildsNothing;
  try {
    const { deps, reads } = await started;
    return await discoverSorobanTokens(address, network, { ...deps, positions, mustFinish }, reads);
  } catch (err) {
    // No balance of a token stops a merge, so a round is not built on tokens nobody read.
    if (mustFinish) throw err;
    // What the caller asked about was not read, and must not pass for a token the account does not
    // hold.
    return {
      tokens: [],
      unreadable: options.manualTokenCandidates ?? [],
      coverage: [],
      eventsScanned: null,
      warnings: [
        codedMessage(
          "soroban_tokens_partial",
          text("account.tokens.scanFailed", {
            reason: err instanceof Error ? err.message : String(err),
          })
        ),
      ],
    };
  }
}

/** How long before a round's positions OctoPos may have been asked about them. */
const OCTOPOS_AHEAD_FOR_MS = 1_000;

/**
 * With `buildsNothing`, every read that needs only the address starts at once. A round that builds
 * reads in order: the account's body, then its collections and its positions, then its tokens.
 * - A transaction the account sends after its body was read moves its sequence number, and nothing
 *   built on the old one can be sent. Anything read before the body has no such guard, so a body
 *   that is read again gets its positions read again too.
 * - An exit turns a position into a token. With the balance read last, an RPC that reaches the exit
 *   halfway still shows the value as one or the other. The other way around it could show it as
 *   neither, and the merge would leave it behind.
 *
 * Either way the snapshot is awaited first, so an account that does not exist is that answer even
 * when the RPC fails too, and only a Horizon read can move the snapshot to another provider.
 */
export async function readAccountStateFrom(
  address: string,
  network: Network,
  configured: HorizonDeps,
  defiDeps: ResolveDefiPositionsDeps,
  options: AccountReadOptions = {}
): Promise<AccountState> {
  const fallbacks = options.fallbacks ?? [];
  const index = (options.buildsNothing && options.accountIndex) || null;
  const deps = index ? { ...configured, deadline: beforeTheIndex(configured) } : configured;
  // A hint beside the plan, never an input to it: started at once, and it never fails the read.
  const closeActivity = options.recentCloseActivity
    ? readRecentCloseActivity(address, network, deps)
    : null;
  const reference = ahead(
    fallbacks.length > 0
      ? (options.referenceLedger ?? (() => rpcReferenceLedger(network)))()
      : Promise.resolve(null)
  );
  // OctoPos's snapshot is older than the account whenever it is asked for, so a round asks for it
  // before the body. A body that took long gets a newer one.
  const octoPos =
    options.buildsNothing || network === "testnet"
      ? null
      : { askedAt: Date.now(), answer: fetchOctoPosPortfolio(address, defiDeps.octopos) };
  const octoPosAnswer = (): ReturnType<typeof fetchOctoPosPortfolio> | undefined =>
    octoPos && Date.now() - octoPos.askedAt < OCTOPOS_AHEAD_FOR_MS ? octoPos.answer : undefined;
  const detectPositions = (): Detection =>
    ahead(
      Promise.all([
        resolveDefiPositions(address, network, {
          ...defiDeps,
          octoPosAnswer: octoPosAnswer(),
          mustFinish: !options.buildsNothing,
        }),
        (options.ledgerCloseTime ?? (() => readLedgerCloseTime(network)))(),
      ])
    );
  // Outside the snapshot, so one that starts over on another provider does not repeat it.
  const early = options.buildsNothing ? detectPositions() : null;
  const lastTransactionIn = options.buildsNothing ? 0 : lastTransactionLedger(network, address);
  // An RPC node from before that transaction would agree with an account body from before it.
  if (lastTransactionIn > 0) noteAccountLedger(network, lastTransactionIn);
  const order: Omit<ReadOrder, "hasNext"> = {
    atOnce: early !== null,
    positions: () => early ?? detectPositions(),
    lastTransactionIn,
    until: Date.now() + HORIZON_CATCH_UP_MS,
  };
  const tokenReads = ahead(beginTokenReads(address, network, options));

  // A reference that failed is the RPC's outage, reported below. It is no verdict on Horizon.
  const judgedAgainst = reference.catch(() => null);
  const last = fallbacks.at(-1) ?? deps;
  const snapshot = await withHorizonFailover(network, deps, fallbacks, (attempt) =>
    readSnapshot(address, network, attempt, judgedAgainst, {
      ...order,
      hasNext: attempt.baseUrl !== last.baseUrl,
    })
  ).catch((error: unknown) => {
    if (!index || !isRetryableProviderFailure(error)) throw error;
    recordProviderFailover("horizon", network, last.baseUrl, index.indexer.baseUrl, "all_down");
    return readIndexedSnapshot(address, index, order.positions());
  });
  const { source } = snapshot;
  if (fallbacks.length > 0 && source) pinHorizonSource(network, source);
  const { account, detection, openOffers, claimableRead } = snapshot;

  const nativeBalance = account.balances.find((b) => b.asset_type === "native");

  const trustlines: Trustline[] = account.balances.filter(isCreditBalance).map(toTrustline);

  const heldShares = account.balances.filter(
    (b) => b.asset_type === "liquidity_pool_shares" && b.liquidity_pool_id
  );
  const numSubEntries = account.subentry_count;

  // `?? 0` would turn a missing field into a confident "sponsors nothing". The endpoint is
  // only Horizon-compatible, not Horizon, so presence is the trust signal: an absent
  // num_sponsoring means we do not know, and enumerateSponsoredEntries is told so.
  const numSponsoringKnown = typeof account.num_sponsoring === "number";
  const numSponsoring = account.num_sponsoring ?? 0;
  const rest = ahead(
    Promise.all([
      readPoolsOrNone(
        heldShares.map((b) => b.liquidity_pool_id!),
        network,
        options.liquidityPools
      ),
      source
        ? enumerateSponsoredEntries(
            address,
            network,
            numSponsoring,
            numSponsoringKnown,
            source,
            !options.buildsNothing
          )
        : { sponsoredEntries: [], sponsorshipEnumerationIncomplete: numSponsoring > 0 },
    ])
  );

  const dataEntries: DataEntry[] = Object.entries(account.data ?? {}).map(([key, value]) => ({
    key,
    value,
  }));

  const signers: AccountSigner[] = account.signers
    .map((s) => {
      const type = parseHorizonSignerType(s.type, address);
      if (!type) return null;
      return { key: s.key, weight: s.weight, type };
    })
    .filter((s): s is AccountSigner => s !== null);

  const entries: AccountEntries = {
    address,
    sequence: account.sequence,
    nativeBalanceLumens: nativeBalance?.balance ?? "0",
    numSubEntries,
    numSponsoring,
    // All that is known by now: without the count no enumeration can be whole.
    sponsorshipEnumerationIncomplete: !numSponsoringKnown,
    thresholds: {
      low: account.thresholds.low_threshold,
      med: account.thresholds.med_threshold,
      high: account.thresholds.high_threshold,
    },
    signers,
    trustlines,
    openOffers,
    dataEntries,
    poolShares: heldShares.map((b) => ({ poolId: b.liquidity_pool_id!, balance: b.balance })),
    ...(snapshot.ledgers.length > 0 ? { snapshotLedger: Math.max(...snapshot.ledgers) } : {}),
  };

  const { balances: claimableBalances, more: claimableBalancesMore } = claimableRead;
  await reference;
  const [detectedPositions, ledgerCloseTime] = await detection;
  // The gate judges the detection result as returned, before the enrichment below spends time
  // on pool reads - otherwise a snapshot near the staleness threshold could age past it here.
  const defiPositionsWarnings = assessDefiPositionsGate(
    detectedPositions,
    undefined,
    trustlines.length
  );
  // Presentation for what detection found (pool name, symbol, underlying amount, yield). Never
  // changes positions or blockers.
  // The enrichers read the provider's URL synchronously, so the pin has to have settled. A pin that
  // failed leaves them on the primary: they are presentation, and never fail the read.
  await pinRpcProvider(network).catch(() => undefined);
  options.onEntries?.({
    ...entries,
    claimableBalances,
    defiPositions: detectedPositions,
    ledgerCloseTime: ledgerCloseTime ?? undefined,
  });
  const [[pools, { sponsoredEntries, sponsorshipEnumerationIncomplete }], defiPositions, tokens] =
    await Promise.all([
      rest,
      enrichDefiPositions(detectedPositions, {
        network,
        account: address,
        knownTokens: knownTokensFor(trustlines, network),
      }),
      finishTokenReads(address, network, tokenReads, detectedPositions.positions, options),
    ]);
  const poolShares: PoolShareEntry[] = entries.poolShares.map((share) => ({
    ...share,
    pool: pools.get(share.poolId) ?? null,
  }));

  const recentCloseActivity = closeActivity === null ? undefined : await closeActivity;
  return {
    ...entries,
    network,
    ...(typeof account.num_sponsored === "number" && account.num_sponsored > 0
      ? { numSponsored: account.num_sponsored }
      : {}),
    sponsoredEntries,
    sponsorshipEnumerationIncomplete,
    sponsoredBy: account.sponsor ?? null,
    authImmutable: account.flags?.auth_immutable ?? false,
    poolShares,
    claimableBalances,
    ...(claimableBalancesMore ? { claimableBalancesMore } : {}),
    ...(source === null ? { claimableBalancesUnknown: true } : {}),
    ...(ledgerCloseTime === null ? {} : { ledgerCloseTime }),
    // Ground truth for completeness: numSubEntries is what the ledger says the account holds.
    // Enumerating fewer means the plan would leave entries behind and the merge would fail
    // with op_has_sub_entries, so a mismatch has to reach the caller as a blocker. It is the
    // answer, not a prompt to look again: the snapshot is one provider's, and a later provider
    // is only tried for an outage or a non-conforming response, never for a different count.
    subEntryMismatch: detectSubEntryMismatch({
      address,
      signers,
      trustlines,
      openOffers,
      dataEntries,
      poolShares,
      numSubEntries,
    }),
    defiPositions,
    defiPositionsWarnings,
    sorobanTokens: tokens,
    ...(recentCloseActivity === undefined ? {} : { recentCloseActivity }),
  };
}

/**
 * Reads only what is needed to judge whether an account can receive a payment: that it exists,
 * and its trustlines.
 *
 * Deliberately not `readAccountState`. That one also paginates offers and claimable balances and
 * lists what the account sponsors - three upstream requests at least and forty or more at worst,
 * for an account whose offers and sponsorships are irrelevant here. Since a caller names these
 * addresses freely and there can be one per asset, using the full reader would turn a single
 * inbound request into an unbounded fan-out against a shared Horizon budget: exactly the
 * amplification #110 removed from the account path. It also cannot raise
 * TruncatedCollectionError, which the full reader throws for a destination holding more than
 * 1000 offers - a fact about the destination that has no bearing on its ability to be paid.
 */
export async function readTrustlinesOnly(
  address: string,
  network: Network = "testnet",
  deps: HorizonDeps = horizonDepsFor(network),
  fallbacks: HorizonDeps[] = horizonFallbacksFor(network)
): Promise<{
  address: string;
  trustlines: Trustline[];
  memoRequired: boolean;
} | null> {
  return withHorizonFailover(network, deps, fallbacks, async (attempt, isPrimary) => {
    const account = await horizonGet<ApiAccount>(`/accounts/${address}`, attempt);
    if (!account && !isPrimary) throw new AccountNotFoundError(address);
    return account ? trustlinesOf(account, address) : null;
  });
}

function trustlinesOf(account: ApiAccount, address: string) {
  if (!Array.isArray(account.balances)) {
    throw new Error(
      `Horizon returned an account body for ${address} with no balances; refusing to treat ` +
        `absent data as "holds no trustlines".`
    );
  }
  const unusable = unusableAuthorizationFields(account.balances);
  if (unusable.length > 0) throw new UnusableProviderResponseError(address, unusable);
  return {
    address,
    trustlines: account.balances.filter(isCreditBalance).map(toTrustline),
    memoRequired: dataValue(account.data, MEMO_REQUIRED_DATA_NAME) === "1",
  };
}

function dataValue(data: Record<string, string> | undefined, name: string): string | null {
  const encoded = data?.[name];
  return typeof encoded === "string" ? Buffer.from(encoded, "base64").toString("utf8") : null;
}

/**
 * Reads only what the mediator flow needs: whether the account exists, and its native balance.
 *
 * Deliberately not `getAccountState`. Both mediator call sites (the merge co-sign's balance
 * cross-check, and the destination probe that only cares whether the read throws
 * `AccountNotFoundError`) never touch DeFi positions, Soroban tokens, offers, claimable
 * balances, or sponsorships - so the full reader would pay for OctoPos/direct-read detection
 * and token discovery (tens of seconds in a degraded case) to answer a question one Horizon
 * call already settles. Same amplification `readTrustlinesOnly` (#110) removed from the
 * payment-destination path, applied here to the mediator's own checks.
 */
export async function readNativeBalance(
  address: string,
  network: Network,
  deps: HorizonDeps = horizonDepsFor(network),
  fallbacks: HorizonDeps[] = horizonFallbacksFor(network)
): Promise<{ nativeBalanceLumens: string }> {
  return withHorizonFailover(network, deps, fallbacks, async (attempt) => {
    const account = await horizonGet<ApiAccount>(`/accounts/${address}`, attempt);
    if (!account) throw new AccountNotFoundError(address);
    return nativeBalanceOf(account, address);
  });
}

function nativeBalanceOf(account: ApiAccount, address: string): { nativeBalanceLumens: string } {
  if (!Array.isArray(account.balances)) {
    throw new Error(
      `Horizon returned an account body for ${address} with no balances; refusing to treat ` +
        `absent data as "holds no balance".`
    );
  }
  const nativeBalance = account.balances.find((b) => b.asset_type === "native");
  return { nativeBalanceLumens: nativeBalance?.balance ?? "0" };
}

/** Reads account state from the provider configured for `network`. */
export async function getAccountState(
  address: string,
  network: Network = "testnet",
  options: AccountReadOptions = {}
): Promise<AccountState> {
  const read = (): Promise<AccountState> =>
    readAccountStateFrom(address, network, horizonDepsFor(network), defiPositionsDepsFor(), {
      fallbacks: horizonFallbacksFor(network),
      ...options,
    });
  return options.buildsNothing ? runBuildingNothing(read) : read();
}
