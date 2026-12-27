import { expect, test, type Page, type Request, type Route } from "@playwright/test";
import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import type {
  AccountState,
  AllowancesResult,
  CloseDeliveredResponse,
  CloseTransactionsRequest,
  MediatorCheckResult,
  PlanResponse,
  PlannedStep,
  TransactionLookupResponse,
  TransactionsResponse,
} from "@lumenwipe/types";
import type { RecoveryEstimate } from "../../../lib/api/estimate-client";
import type { FeedData, StatsResult } from "../../../lib/stats";
import { emptyDefiPositionsResult } from "../../unit/fixtures/defi-positions";

/**
 * Answers every `/api/**` call the app makes from the browser, so the accessibility gate is
 * deterministic and never reaches testnet. A request no fixture answers fails the test that
 * made it, rather than letting a screen render its error state unnoticed.
 */

const SEQUENCE = "100";

/** An account the analyze page cannot render: `trustlines` is not a list, so reading it throws
 *  during render and the network error boundary takes over. */
export const UNRENDERABLE_ACCOUNT = Keypair.random().publicKey();

/** An account whose read is always busy, asking for 30 seconds: the page waits, then says so. */
export const BUSY_ACCOUNT = Keypair.random().publicKey();

/** An account whose first read is busy for a second and whose next read answers. */
export const BUSY_ONCE_ACCOUNT = Keypair.random().publicKey();

/** An account holding one Soroban token whose only quote is flagged for its price impact, so
 *  the analyze page shows the conversion's warning and its confirmation checkbox. */
export const FLAGGED_TOKEN_ACCOUNT = Keypair.random().publicKey();
const FLAGGED_TOKEN = "CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV";

function flaggedTokenAccount(address: string): AccountState {
  return {
    ...accountState(address),
    sorobanTokens: {
      tokens: [
        {
          contract: FLAGGED_TOKEN,
          balance: "2500000000",
          symbol: "XTAR",
          decimals: 7,
          sources: ["list"],
        },
      ],
      unreadable: [],
      coverage: [],
      eventsScanned: null,
      warnings: [],
    },
  };
}

function flaggedTokenPlan(): PlanResponse {
  return {
    ...plan(),
    status: "needs_decisions",
    decisionPoints: [
      {
        id: `token:${FLAGGED_TOKEN}`,
        type: "asset_disposition",
        subject: {
          kind: "soroban_token",
          contract: FLAGGED_TOKEN,
          symbol: "XTAR",
          decimals: 7,
          balance: "2500000000",
          convertible: true,
          arrivesFromExit: false,
          quote: {
            amountOut: "50000000",
            minAmountOut: "49750000",
            platform: "aggregator",
            provider: "soroswap",
            route: ["soroswap"],
            priceImpactBps: 2450,
            flags: ["high_impact"],
          },
        },
        options: [
          { id: "convert_to_xlm", note: "Converting needs your confirmation." },
          { id: "transfer_to_account" },
          { id: "acknowledge_residue" },
        ],
        default: "transfer_to_account",
        required: true,
      },
    ],
  };
}

/** An account with one asset to swap, one to send to another account and one claimable balance
 *  to leave unclaimed, so the review has one row of each to show. */
export const OUTCOMES_ACCOUNT = Keypair.random().publicKey();
export const OUTCOMES_ISSUER = Keypair.random().publicKey();
const OUTCOMES_BALANCE_ID = `00000000${"ab".repeat(32)}`;

function outcomesTrustline(code: string, balance: string): AccountState["trustlines"][number] {
  return {
    asset: `${code}:${OUTCOMES_ISSUER}`,
    code,
    issuer: OUTCOMES_ISSUER,
    balance,
    authorized: true,
    authorization: "authorized",
    clawbackEnabled: false,
  };
}

function outcomesAccount(address: string): AccountState {
  return {
    ...accountState(address),
    nativeBalanceLumens: "20.0000000",
    numSubEntries: 2,
    trustlines: [outcomesTrustline("USDC", "5.0000000"), outcomesTrustline("EURC", "3.0000000")],
    claimableBalances: [
      {
        id: OUTCOMES_BALANCE_ID,
        asset: `USDC:${OUTCOMES_ISSUER}`,
        amount: "1.5000000",
        claimants: [{ destination: address, predicate: { type: "unconditional" } }],
        sponsor: null,
      },
    ],
  };
}

function outcomesPlan(decided: boolean): PlanResponse {
  const step = (index: number, type: PlannedStep["type"], title: string): PlannedStep => ({
    ...MERGE_STEP,
    index,
    type,
    title,
    description: "",
  });
  const usdc = `USDC:${OUTCOMES_ISSUER}`;
  const eurc = `EURC:${OUTCOMES_ISSUER}`;
  return {
    ...plan(),
    status: decided ? "ready" : "needs_decisions",
    steps: [
      step(0, "HANDLE_ASSETS", "Swap and send assets"),
      step(1, "REMOVE_TRUSTLINES", "Remove trustlines"),
      { ...MERGE_STEP, index: 2 },
    ],
    estimate: {
      feeStroops: "300",
      freedReserveXlm: "2",
      feeParts: { classicStroops: "300", sorobanSimulatedStroops: "0", sorobanBoundStroops: "0" },
    },
    execution: { estimatedTransactionCount: 2, transactions: [] },
    decisionPoints: [
      {
        id: `asset:${usdc.replace(":", "-")}`,
        type: "asset_disposition",
        subject: {
          kind: "trustline",
          asset: usdc,
          balance: "5.0000000",
          convertible: true,
          quote: { estimatedReceive: "25000000", minAmountOut: "24000000" },
          arrivesFromExit: false,
        },
        options: [{ id: "convert_to_xlm" }, { id: "transfer_to_account" }],
        default: "convert_to_xlm",
        required: true,
      },
      {
        id: `asset:${eurc.replace(":", "-")}`,
        type: "asset_disposition",
        subject: {
          kind: "trustline",
          asset: eurc,
          balance: "3.0000000",
          convertible: false,
          arrivesFromExit: false,
        },
        options: [{ id: "return_to_issuer" }, { id: "transfer_to_account" }],
        default: "",
        required: true,
      },
      {
        id: `claim:${OUTCOMES_BALANCE_ID}`,
        type: "claimable_balance",
        subject: {
          kind: "claimable_balance",
          balanceId: OUTCOMES_BALANCE_ID,
          asset: usdc,
          amount: "1.5000000",
          currentlyClaimable: true,
          predicate: { type: "unconditional" },
        },
        options: [{ id: "claim" }, { id: "forfeit" }],
        default: "claim",
        required: true,
      },
    ],
  };
}

/** A multisig account whose signer normalization the cosign station checks: the master key and
 *  one cosigner, neither able to reach the thresholds alone. */
export const COSIGN_ACCOUNT = Keypair.random().publicKey();
export const COSIGN_SIGNER = Keypair.random().publicKey();

/** A signer normalization request for `COSIGN_ACCOUNT` on its next sequence number, unsigned. */
export function cosignRequestEnvelope(): string {
  return new TransactionBuilder(new Account(COSIGN_ACCOUNT, SEQUENCE), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: COSIGN_SIGNER, weight: 0 } }))
    .addOperation(Operation.setOptions({ lowThreshold: 0, medThreshold: 1, highThreshold: 1 }))
    .setTimeout(300)
    .build()
    .toEnvelope()
    .toXDR("base64");
}

function cosignAccount(address: string): AccountState {
  return {
    ...accountState(address),
    signers: [
      { key: address, weight: 1, type: "ed25519_public_key" },
      { key: COSIGN_SIGNER, weight: 1, type: "ed25519_public_key" },
    ],
    thresholds: { low: 0, med: 2, high: 2 },
  };
}

export function accountState(address: string): AccountState {
  return {
    address,
    network: "testnet",
    sequence: SEQUENCE,
    nativeBalanceLumens: "10.0000000",
    dataEntries: [],
    signers: [{ key: address, weight: 1, type: "ed25519_public_key" }],
    thresholds: { low: 0, med: 0, high: 0 },
    numSubEntries: 0,
    numSponsoring: 0,
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
    sponsoredBy: null,
    authImmutable: false,
    trustlines: [],
    openOffers: [],
    poolShares: [],
    claimableBalances: [],
    subEntryMismatch: false,
    defiPositions: emptyDefiPositionsResult(address),
    defiPositionsWarnings: [],
  };
}

const MERGE_STEP: PlannedStep = {
  index: 0,
  type: "MERGE",
  title: "Merge account",
  description: "Send the remaining XLM to the destination and remove the account.",
  operationCount: 1,
  estimatedFeeLumens: "0.0000100",
  txXdr: null,
  status: "pending",
  txHash: null,
  error: null,
};

/** A plan hash of the shape the API returns: /review refuses to install any other. */
const FIXTURE_PLAN_HASH = "a1".repeat(32);

function plan(): PlanResponse {
  return {
    planHash: FIXTURE_PLAN_HASH,
    status: "ready",
    steps: [MERGE_STEP],
    decisionPoints: [],
    blockers: [],
    estimate: {
      feeStroops: "100",
      freedReserveXlm: "1",
      feeParts: { classicStroops: "100", sorobanSimulatedStroops: "0", sorobanBoundStroops: "0" },
    },
    execution: { estimatedTransactionCount: 1, transactions: [{ order: 0, covers: ["MERGE"] }] },
  };
}

function mergeRound(request: CloseTransactionsRequest): TransactionsResponse {
  const xdr = new TransactionBuilder(new Account(request.source, SEQUENCE), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.accountMerge({ destination: request.destination }))
    .setTimeout(300)
    .build()
    .toXDR();
  return {
    planHash: FIXTURE_PLAN_HASH,
    status: "ready",
    transactions: [
      {
        id: "merge",
        order: 0,
        dependsOn: [],
        xdr,
        networkPassphrase: Networks.TESTNET,
        sourceSequence: String(Number(SEQUENCE) + 1),
        validUntilLedger: 1_000_000,
        covers: ["MERGE"],
        intent: {
          summary: "Merge the account into the destination",
          source: request.source,
          fee: "100",
          memo: null,
          memoType: null,
          guarantees: {
            mergeDestination: request.destination,
            paymentsOnlyTo: [],
            minXlmFromConversions: null,
          },
          operations: [
            { type: "account_merge", destination: request.destination, source: request.source },
          ],
        },
      },
    ],
    remaining: { steps: 0, requiresAnotherCall: false },
    sourceAccount: {
      signers: [{ key: request.source, weight: 1, type: "ed25519_public_key" }],
      thresholds: { low: 0, med: 0, high: 0 },
    },
  };
}

/** A listed exchange with a text memo, answered the way the bundled registry lists it. */
export const COINBASE = "GB5CLRWUCBQ6DFK2LR5ZMWJ7QCVEB3XKMPTQUYCDIYB4DRZJBEW6M26D";
const COINBASE_CHECK: MediatorCheckResult = {
  requiresMediator: true,
  reason: "listed exchange",
  requiresMemo: true,
  memoType: "text",
  exchangeName: "Coinbase",
  available: true,
  registryFresh: true,
};

const NOT_AN_EXCHANGE: MediatorCheckResult = {
  requiresMediator: false,
  reason: "not a listed exchange",
  requiresMemo: false,
  memoType: null,
  exchangeName: null,
  available: true,
  registryFresh: true,
};

function allowances(): AllowancesResult {
  return {
    allowances: [
      {
        token: "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA",
        tokenSymbol: "XLM",
        tokenDecimals: 7,
        spender: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
        spenderProtocol: null,
        amount: "10000000",
        expirationLedger: 2_000_000,
        sources: ["events"],
      },
    ],
    coverage: [
      { source: "events", status: "ok" },
      { source: "registry", status: "ok" },
    ],
    eventsScanned: { fromLedger: 1, toLedger: 2 },
    warnings: [],
  };
}

const STATS: StatsResult = {
  testnet: 12,
  mainnet: 34,
  testnetXlmStroops: "120000000",
  mainnetXlmStroops: "340000000",
};

const FEED: FeedData = {
  recent: [
    {
      txHash: "f".repeat(64),
      network: "mainnet",
      accountsClosed: 1,
      xlmStroops: "15000000",
      timestamp: "2026-01-01T00:00:00.000Z",
    },
  ],
  daily: [{ date: "2026-01-01", count: 1 }],
  totals: STATS,
};

/** Each asked merge delivered 100 XLM, as the API answers when every one resolved. */
function delivered(query: URLSearchParams): CloseDeliveredResponse {
  const hashes = (query.get("hashes") ?? "").split(",");
  const amountStroops = "1000000000";
  return {
    destination: query.get("destination") ?? "",
    entries: hashes.map((hash) => ({ hash, status: "delivered", ledger: 1, amountStroops })),
    totalStroops: (BigInt(amountStroops) * BigInt(hashes.length)).toString(),
  };
}

function json(
  route: Route,
  body: unknown,
  status = 200,
  headers?: Record<string, string>
): Promise<void> {
  return route.fulfill({
    status,
    headers,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function busy(route: Route, retryAfter: string): Promise<void> {
  return json(
    route,
    { error: { code: "service_unavailable", message: "The service is temporarily unavailable." } },
    503,
    { "Retry-After": retryAfter }
  );
}

function txHash(signedXdr: string): string {
  return Buffer.from(TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET).hash()).toString(
    "hex"
  );
}

/** Routes every API call to a fixture and returns the list of calls nothing answered. */
/** WalletConnect's relay, verify and analytics hosts. The a11y build carries a placeholder
 *  project id, so nothing may reach them: every request and socket is refused. */
export const WALLET_CONNECT_HOSTS =
  /^(?:https|wss):\/\/[^/]*(?:walletconnect\.(?:com|org)|reown\.com|web3modal\.(?:com|org))\//;

// Text only the kit's own code carries: its SDK's error, and the WalletConnect module's host. A
// script holding either is kit code, even when only a module and not the SDK was bundled.
const KIT_MARKERS = ["Please set the wallet first", "web3modal"];

interface KitRequests {
  kitScripts: string[];
  walletConnect: string[];
}

export interface KitWatch extends KitRequests {
  /** From here on, what the page requests counts as after the mark. */
  mark(): void;
  /** What the page requested before the mark, once every script requested by then is read. */
  beforeMark(): Promise<KitRequests>;
}

/** Records every script the page loads that holds the wallet kit, and every WalletConnect call. */
export function watchKit(page: Page): KitWatch {
  const early: KitRequests = { kitScripts: [], walletConnect: [] };
  const reads: Promise<void>[] = [];
  let marked = false;
  const watch: KitWatch = {
    kitScripts: [],
    walletConnect: [],
    mark: () => {
      marked = true;
    },
    beforeMark: () => Promise.all(reads).then(() => early),
  };
  page.on("request", (request) => {
    const url = request.url();
    const before = !marked;
    if (WALLET_CONNECT_HOSTS.test(url)) {
      watch.walletConnect.push(url);
      if (before) early.walletConnect.push(url);
    }
    if (request.resourceType() !== "script") return;
    const read = request
      .response()
      .then((response) => response?.text() ?? "")
      .catch(() => "")
      .then((body) => {
        if (!KIT_MARKERS.some((marker) => body.includes(marker))) return;
        watch.kitScripts.push(url);
        if (before) early.kitScripts.push(url);
      });
    if (before) reads.push(read);
  });
  return watch;
}

// Pollar's hosts, and text only its code carries (its client's log prefix and its React hook).
const POLLAR_SITE = "pollar.xyz";
const POLLAR_MARKERS = ["[PollarClient", "usePollar"];

function isPollarHost(url: URL): boolean {
  return url.hostname === POLLAR_SITE || url.hostname.endsWith(`.${POLLAR_SITE}`);
}

export interface PollarWatch {
  /** Every request the page made to a Pollar host; the fixtures abort each one. */
  requests: string[];
  /** Every script the page loaded that holds Pollar's code, once each is read. */
  scripts(): Promise<string[]>;
}

/** Records every script the page loads that holds Pollar's code, and every call to its hosts. */
export function watchPollar(page: Page): PollarWatch {
  const requests: string[] = [];
  const found: string[] = [];
  const reads: Promise<void>[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (isPollarHost(new URL(url))) requests.push(url);
    if (request.resourceType() !== "script") return;
    reads.push(
      request
        .response()
        .then((response) => response?.text() ?? "")
        .catch(() => "")
        .then((body) => {
          if (POLLAR_MARKERS.some((marker) => body.includes(marker))) found.push(url);
        })
    );
  });
  return { requests, scripts: () => Promise.all(reads).then(() => [...found]) };
}

/** The landing page's recovery estimate: a range, one blocker and the assumptions that apply. */
export const ESTIMATE: RecoveryEstimate = {
  readAt: "2026-11-07T12:34:00.000Z",
  range: {
    lowStroops: "124999400",
    highStroops: "201234567",
    feeStroops: "600",
    convertedAssets: 2,
    unquotedSwaps: 1,
    unconvertibleAssets: 1,
    leavesOutDefiExits: true,
    blockers: 1,
  },
};

/** Umami's collector. The a11y build carries a placeholder website id, so its beacons are
 *  answered here and never leave the test. */
export const UMAMI_COLLECTOR = "https://gateway.umami.is";

/** Answers every request to Umami's collector with an empty 204 and returns them as they arrive. */
export async function routeUmamiCollector(page: Page): Promise<Request[]> {
  const beacons: Request[] = [];
  await page.route(
    (url) => url.origin === UMAMI_COLLECTOR,
    (route) => {
      beacons.push(route.request());
      return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } });
    }
  );
  return beacons;
}

export async function installApiFixtures(page: Page): Promise<{ expectAllAnswered(): void }> {
  const unanswered: string[] = [];
  let busyOnceReads = 0;
  const appOrigin = new URL(test.info().project.use.baseURL!).origin;

  await routeUmamiCollector(page);

  await page.route(WALLET_CONNECT_HOSTS, (route) => route.abort());
  await page.routeWebSocket(WALLET_CONNECT_HOSTS, (socket) => socket.close());
  await page.route(isPollarHost, (route) => route.abort());
  await page.routeWebSocket(isPollarHost, (socket) => socket.close());

  const isAppApi = (url: URL) => url.origin === appOrigin && url.pathname.startsWith("/api/");
  await page.route(isAppApi, async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
    let match: RegExpMatchArray | null;

    if ((match = pathname.match(/^\/api\/testnet\/account\/([^/]+)$/))) {
      const address = decodeURIComponent(match[1]);
      if (address === UNRENDERABLE_ACCOUNT) {
        return json(route, { ...accountState(address), trustlines: "unrenderable" });
      }
      if (address === FLAGGED_TOKEN_ACCOUNT) return json(route, flaggedTokenAccount(address));
      if (address === OUTCOMES_ACCOUNT) return json(route, outcomesAccount(address));
      if (address === COSIGN_ACCOUNT) return json(route, cosignAccount(address));
      if (address === BUSY_ACCOUNT) return busy(route, "30");
      if (address === BUSY_ONCE_ACCOUNT && busyOnceReads++ === 0) return busy(route, "1");
      return json(route, accountState(address));
    }
    if (method === "POST" && pathname === "/api/v1/testnet/close/plan") {
      const { source, decisions } = request.postDataJSON() as {
        source: string;
        decisions?: unknown[];
      };
      if (source === OUTCOMES_ACCOUNT) {
        return json(route, outcomesPlan((decisions?.length ?? 0) > 0));
      }
      return json(route, source === FLAGGED_TOKEN_ACCOUNT ? flaggedTokenPlan() : plan());
    }
    if (method === "POST" && pathname === "/api/v1/testnet/close/transactions") {
      return json(route, mergeRound(request.postDataJSON() as CloseTransactionsRequest));
    }
    if (method === "POST" && pathname === "/api/v1/testnet/submit") {
      const { signedXdr } = request.postDataJSON() as { signedXdr: string };
      return json(route, { hash: txHash(signedXdr), ledger: 1 });
    }
    if ((match = pathname.match(/^\/api\/v1\/testnet\/transactions\/([0-9a-f]{64})$/))) {
      const found: TransactionLookupResponse = { status: "confirmed", hash: match[1], ledger: 1 };
      return json(route, found);
    }
    if (method === "GET" && pathname === "/api/v1/testnet/close/delivered") {
      return json(route, delivered(new URL(request.url()).searchParams));
    }
    if (method === "POST" && pathname === "/api/mainnet/estimate") return json(route, ESTIMATE);
    if (pathname === `/api/testnet/mediator/check/${COINBASE}`) return json(route, COINBASE_CHECK);
    if (pathname.startsWith("/api/testnet/mediator/check/")) return json(route, NOT_AN_EXCHANGE);
    if (pathname.startsWith("/api/testnet/allowances/")) return json(route, allowances());
    if (pathname === "/api/config/exchange-registry") return json(route, {}, 503);
    if (pathname === "/api/stats") return json(route, STATS);
    if (pathname === "/api/stats/feed") return json(route, FEED);

    unanswered.push(`${method} ${pathname}`);
    return json(route, { error: { code: "UNROUTED", message: "no fixture" } }, 500);
  });

  return {
    expectAllAnswered: () => expect(unanswered, "API calls with no fixture").toEqual([]),
  };
}
