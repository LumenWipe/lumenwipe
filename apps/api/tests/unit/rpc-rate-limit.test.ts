import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { Logger } from "@nestjs/common";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import type { Response as ExpressResponse } from "express";
import { inRequestContext, requestPair } from "../support/request-context";
import {
  MAX_PROVIDER_GAP_LEDGERS,
  REQUEST_DEADLINE_MS,
  RPC_BEHIND_RETRY_MS,
  RPC_BEHIND_WAIT_MS,
  RPC_PROVIDER_COOLDOWN_MS,
  RPC_REFUSED_RETRY_MS,
  SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS,
} from "@/config/constants";
import { RPC_FALLBACKS, RPC_HEADERS, RPC_URLS } from "@/config/networks";
import { RPC_RATE_LIMITS, rpcRateLimit } from "@/config/rpc-limits";
import {
  currentUpstreamMs,
  requestContextMiddleware,
  runBuildingNothing,
  runInOwnContext,
  shareWork,
  type SharedWork,
} from "@/common/request-context";
import { readWithBlendSdk } from "@/lib/blend-sdk";
import { mapDomainError, PLAN_ERRORS, UPSTREAM_ERRORS } from "@/lib/close-api/domain-errors";
import {
  getRpcServer,
  noteAccountLedger,
  readLatestLedger,
  resetRpcProviders,
} from "@/lib/stellar/rpc";
import { providerFailoverCount, resetProviderFailoverCount } from "@/lib/stellar/provider-failover";
import { sorobanInclusionFee } from "@/lib/stellar/soroban-fee";
import { submitAndWait } from "@/lib/stellar/submit";
import { CUT_WITHIN_MS, UpstreamError } from "@/lib/stellar/upstream-client";
import { drainUpstreamCounts } from "@/lib/stellar/upstream-metrics";
import * as connections from "@/lib/utils/provider-connections";
import { fakeFetch } from "../support/fetch";
import { ReadStatusRecorder } from "../support/read-status";
import { feeStats } from "../support/rpc-fixtures";

const A = "https://rpc-a.test";
const B = "https://rpc-b.test";

const HEADER_XDR = Buffer.alloc(4 + 32 + 48 + 32 + 32 + 4 + 8 + 8 + 4 + 8 + 4 + 4 + 4 + 128 + 4);
const META_XDR = Buffer.alloc(4 + 32 + HEADER_XDR.length + 4 + 32 + 4 + 4 + 4 + 4);

/** A JSON-RPC result, an HTTP error status, a thrown fetch failure, or a raw 200 body. */
type Reply =
  | { result: unknown }
  | { status: number; retryAfter?: string }
  | { hangs: true }
  | { rpcError: string; code?: number }
  | { throws: Error; afterMs?: number }
  | { raw: () => ConstructorParameters<typeof Response>[0] };
type Handler = (method: string) => Reply;

interface Call {
  host: string;
  method: string;
  at: number;
  /** What the call asked to go out through; undefined for the kept connections every call shares. */
  dispatcher: unknown;
}

function fakeRpc(hosts: Record<string, Handler>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = fakeFetch(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const { method } = JSON.parse(String(init?.body)) as { method: string };
    const { dispatcher } = init as { dispatcher?: unknown };
    calls.push({ host: url.origin, method, at: performance.now(), dispatcher });
    const reply = hosts[url.origin]!(method);
    if ("throws" in reply) {
      if (reply.afterMs) await Bun.sleep(reply.afterMs);
      throw reply.throws;
    }
    if ("hangs" in reply) return new Promise<Response>(() => undefined);
    if ("status" in reply) {
      const headers: Record<string, string> =
        reply.retryAfter === undefined ? {} : { "Retry-After": reply.retryAfter };
      return new Response("busy", { status: reply.status, headers });
    }
    if ("raw" in reply) return new Response(reply.raw(), { status: 200 });
    const body =
      "rpcError" in reply
        ? { jsonrpc: "2.0", id: 1, error: { code: reply.code ?? -32602, message: reply.rpcError } }
        : { jsonrpc: "2.0", id: 1, result: reply.result };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  return calls;
}

function latestLedger(sequence: number) {
  return {
    id: "synthetic",
    sequence,
    protocolVersion: 23,
    closeTime: String(Math.floor(Date.now() / 1000) - 1),
    headerXdr: HEADER_XDR.toString("base64"),
    metadataXdr: META_XDR.toString("base64"),
  };
}

function health(sequence: number) {
  return {
    status: "healthy",
    latestLedger: sequence,
    latestLedgerCloseTime: String(Math.floor(Date.now() / 1000) - 1),
  };
}

/** Fresh on the probe; `entries` answers every other method. */
const provider =
  (entries: Reply): Handler =>
  (method) =>
    method === "getHealth" ? { result: health(100) } : entries;

const EMPTY_ENTRIES: Reply = { result: { entries: [], latestLedger: 100 } };
/** Refused every time, naming a wait so short that the one retry costs the test nothing. */
const RATE_LIMITED: Reply = { status: 429, retryAfter: "0.01" };
const REFUSED_WITHOUT_A_WAIT: Reply = { status: 429 };

/** Headers, then a body that never completes: the SDK's client reads it as no data at all. */
const CUT_OFF: Reply = {
  raw: () =>
    new ReadableStream({
      start(controller) {
        controller.error(new Error("socket closed mid-body"));
      },
    }),
};

const KEY = xdr.LedgerKey.account(
  new xdr.LedgerKeyAccount({ accountId: Keypair.random().xdrAccountId() })
);

const readEntries = (): Promise<unknown> =>
  inRequestContext(() => getRpcServer("testnet").getLedgerEntries(KEY)).catch((e: unknown) => e);

/** The testnet RPC failure counts recorded since the last drain, requests left out. */
const rpcFailureCounts = (): Record<string, number> =>
  Object.fromEntries(
    drainUpstreamCounts()
      .filter((d) => d.network === "testnet" && d.upstream === "rpc" && d.metric !== "requests")
      .map((d) => [d.metric, d.count])
  );

const hostsOf = (calls: Call[], method: string): string[] =>
  calls.filter((c) => c.method === method).map((c) => c.host);

const realFetch = globalThis.fetch;
const realPrimary = RPC_URLS.testnet;
const realFallbacks = RPC_FALLBACKS.testnet;
const realHeaders = RPC_HEADERS.testnet;

function useProviders(...urls: string[]): void {
  RPC_URLS.testnet = urls[0]!;
  RPC_HEADERS.testnet = {};
  RPC_FALLBACKS.testnet = urls.slice(1).map((url) => ({ url, headers: {} }));
}

/**
 * A one-entry list reads the memoized server, whose URL is whatever the first caller in this process
 * saw; the stub answers on that origin instead of assuming it.
 */
function useLoneProvider(): string {
  const origin = getRpcServer("testnet").serverURL.origin;
  useProviders(origin);
  return origin;
}

beforeEach(() => {
  resetRpcProviders();
  resetProviderFailoverCount();
});

afterEach(() => {
  mock.restore();
  resetRpcProviders();
  setSystemTime();
  globalThis.fetch = realFetch;
  RPC_URLS.testnet = realPrimary;
  RPC_FALLBACKS.testnet = realFallbacks;
  RPC_HEADERS.testnet = realHeaders;
});

test("a 429 from a lone provider is a typed rate limit that every route answers as a 503", async () => {
  const lone = useLoneProvider();
  fakeRpc({ [lone]: provider(RATE_LIMITED) });
  const failure = await readEntries();
  expect(failure).toBeInstanceOf(UpstreamError);
  expect(failure).toMatchObject({ kind: "rate_limited" });
  for (const table of [UPSTREAM_ERRORS, PLAN_ERRORS]) {
    const mapped = mapDomainError(table, failure);
    expect(mapped).toMatchObject({ code: "service_unavailable", status: 503 });
    expect(mapped!.message).not.toContain(new URL(lone).host);
  }
});

test("a 503 from the provider is a typed unavailable", async () => {
  const lone = useLoneProvider();
  fakeRpc({ [lone]: provider({ status: 503 }) });
  expect(await readEntries()).toMatchObject({ kind: "unavailable" });
});

test("a read that times out is a typed timeout", async () => {
  const lone = useLoneProvider();
  const timeout = new DOMException("The operation timed out.", "TimeoutError");
  fakeRpc({ [lone]: provider({ throws: timeout }) });
  expect(await readEntries()).toMatchObject({ kind: "timeout" });
});

test("a JSON-RPC error, a 3xx and a 4xx are the provider's answer: passed through, asked once, no cooldown", async () => {
  for (const answer of [{ rpcError: "invalid key" }, { status: 300 }, { status: 400 }] as Reply[]) {
    const lone = useLoneProvider();
    const calls = fakeRpc({ [lone]: provider(answer) });
    const failure = await readEntries();
    expect(failure).toBeDefined();
    expect(failure).not.toBeInstanceOf(UpstreamError);
    expect(hostsOf(calls, "getLedgerEntries")).toEqual([lone]);
  }
  useProviders(A, B);
  const calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();
  expect(hostsOf(calls, "getHealth")).toEqual([A]);
  expect(providerFailoverCount()).toBe(0);
});

test("a missing account whose address spells TIMEOUT is still the SDK's not-found", async () => {
  const lone = useLoneProvider();
  fakeRpc({ [lone]: provider(EMPTY_ENTRIES) });
  const address = "GAJA7Z7F5HTIMEOUTCBAH5EG6GJNI7U2BJL4Z7GTYMTN4DGXUL4VNHIK";
  const failure = await inRequestContext(() => getRpcServer("testnet").getAccount(address)).catch(
    (e: unknown) => e
  );
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(UpstreamError);
  expect((failure as Error).message).toContain(address);
});

test("a cooling provider is still probed after every ready one fails", async () => {
  useProviders(A, B);
  fakeRpc({ [A]: provider(RATE_LIMITED), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();
  const calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: () => ({ status: 503 }) });
  expect(await readEntries()).toMatchObject({ entries: [] });
  expect(hostsOf(calls, "getHealth")).toEqual([B, A]);
});

test("a rate-limited provider answers this request with a 503 and is skipped by the next", async () => {
  useProviders(A, B);
  let calls = fakeRpc({ [A]: provider(RATE_LIMITED), [B]: provider(EMPTY_ENTRIES) });
  expect(await readEntries()).toMatchObject({ kind: "rate_limited" });
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([A, A]);

  calls = fakeRpc({ [A]: provider(RATE_LIMITED), [B]: provider(EMPTY_ENTRIES) });
  expect(await readEntries()).toMatchObject({ entries: [] });
  expect(calls.map((c) => c.host)).toEqual([B, B]);
  expect(providerFailoverCount()).toBe(1);
});

test("with every provider cooling down, the probe walks the whole list from the primary", async () => {
  useProviders(A, B);
  fakeRpc({ [A]: provider(RATE_LIMITED), [B]: provider(RATE_LIMITED) });
  await readEntries();
  await readEntries();
  const calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  expect(await readEntries()).toMatchObject({ entries: [] });
  expect(hostsOf(calls, "getHealth")).toEqual([A]);
});

test("a cooldown outlasts a Retry-After counted from the end of the deadline, then ends", async () => {
  useProviders(A, B);
  const start = Date.now();
  setSystemTime(start);
  fakeRpc({ [A]: provider(RATE_LIMITED), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();

  const retryAt = start + REQUEST_DEADLINE_MS + SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS * 1000;
  setSystemTime(retryAt - 1);
  let calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();
  expect(hostsOf(calls, "getHealth")).toEqual([B]);

  setSystemTime(retryAt);
  calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();
  expect(hostsOf(calls, "getHealth")).toEqual([A]);
});

test("a timeout is typed but is not asked again and starts no cooldown", async () => {
  useProviders(A, B);
  const timeout = new DOMException("The operation timed out.", "TimeoutError");
  let calls = fakeRpc({ [A]: provider({ throws: timeout }), [B]: provider(EMPTY_ENTRIES) });
  expect(await readEntries()).toMatchObject({ kind: "timeout" });
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([A]);
  calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();
  expect(hostsOf(calls, "getHealth")).toEqual([A]);
});

test("an answer with no JSON-RPC envelope is a typed unavailable, never the SDK's TypeError", async () => {
  const bodies = ["null", "", "<html>bad gateway</html>", "[]", '{"jsonrpc":"2.0","id":1}'];
  for (const answer of [CUT_OFF, ...bodies.map((body): Reply => ({ raw: () => body }))]) {
    const lone = useLoneProvider();
    fakeRpc({ [lone]: provider(answer) });
    const failure = await readEntries();
    expect(failure).toBeInstanceOf(UpstreamError);
    expect(failure).toMatchObject({ kind: "unavailable" });
    expect(mapDomainError(PLAN_ERRORS, failure)).toMatchObject({ status: 503 });
  }
});

test("a provider that answered with no envelope ends this request and is skipped by the next", async () => {
  useProviders(A, B);
  drainUpstreamCounts();
  let calls = fakeRpc({ [A]: provider(CUT_OFF), [B]: provider(EMPTY_ENTRIES) });
  expect(await readEntries()).toMatchObject({ kind: "unavailable" });
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([A]);
  expect(rpcFailureCounts()).toEqual({ unavailable: 1 });

  calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  expect(await readEntries()).toMatchObject({ entries: [] });
  expect(calls.map((c) => c.host)).toEqual([B, B]);
  expect(providerFailoverCount()).toBe(1);
});

test("a probe answered with no envelope fails over within the request", async () => {
  useProviders(A, B);
  const calls = fakeRpc({
    [A]: (method) => (method === "getHealth" ? CUT_OFF : EMPTY_ENTRIES),
    [B]: provider(EMPTY_ENTRIES),
  });
  expect(await readEntries()).toMatchObject({ entries: [] });
  expect(hostsOf(calls, "getHealth")).toEqual([A, B]);
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([B]);
});

test("an enveloped answer the SDK cannot parse stays untyped and cools nothing", async () => {
  useProviders(A, B);
  fakeRpc({
    [A]: provider({ result: { entries: [{}], latestLedger: 100 } }),
    [B]: provider(EMPTY_ENTRIES),
  });
  const failure = await readEntries();
  expect(failure).toBeInstanceOf(TypeError);
  expect(failure).not.toBeInstanceOf(UpstreamError);
  const calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();
  expect(hostsOf(calls, "getHealth")).toEqual([A]);
});

const SOURCE = Keypair.random();

function signedTransaction() {
  const tx = new TransactionBuilder(new Account(SOURCE.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "200" }))
    .setTimeout(30)
    .build();
  tx.sign(SOURCE);
  return tx;
}

test("a rate-limited send keeps its untyped error and starts no cooldown", async () => {
  useProviders(A, B);
  fakeRpc({ [A]: provider(RATE_LIMITED), [B]: provider(EMPTY_ENTRIES) });
  const failure = await inRequestContext(() =>
    getRpcServer("testnet").sendTransaction(signedTransaction())
  ).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(UpstreamError);
  const calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();
  expect(hostsOf(calls, "getHealth")).toEqual([A]);
});

test("a send answered with no envelope stays untyped, says nothing raw and starts no cooldown", async () => {
  useProviders(A, B);
  fakeRpc({
    [A]: (method) => (method === "sendTransaction" ? CUT_OFF : provider(EMPTY_ENTRIES)(method)),
    [B]: provider(EMPTY_ENTRIES),
  });
  const failure = await inRequestContext(() =>
    getRpcServer("testnet").sendTransaction(signedTransaction())
  ).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(UpstreamError);
  expect((failure as Error).message).toBe("The data provider sent an incomplete answer.");
  const calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();
  expect(hostsOf(calls, "getHealth")).toEqual([A]);
});

test("a send goes out on a new connection, and every read on the kept ones", async () => {
  const pending = { result: { status: "PENDING", hash: "ab".repeat(32), latestLedger: 100 } };
  for (const providers of [[A, B], [useLoneProvider()]]) {
    useProviders(...providers);
    const answers = (method: string): Reply =>
      method === "sendTransaction" ? pending : provider(EMPTY_ENTRIES)(method);
    const calls = fakeRpc({ [A]: answers, [providers[0]!]: answers });
    await inRequestContext(async () => {
      const server = getRpcServer("testnet");
      await Promise.all([
        server.getLedgerEntries(KEY),
        server.sendTransaction(signedTransaction()),
      ]);
    });
    const sends = calls.filter(({ method }) => method === "sendTransaction");
    expect(sends.map(({ dispatcher }) => dispatcher)).toEqual([connections.newConnection]);
    const reads = calls.filter(({ method }) => method !== "sendTransaction");
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(({ dispatcher }) => dispatcher === undefined)).toBe(true);
  }
});

test("a send names no connection where fetch would refuse it", async () => {
  spyOn(connections, "takesDispatchers").mockReturnValue(false);
  const pending = { result: { status: "PENDING", hash: "ab".repeat(32), latestLedger: 100 } };
  const lone = useLoneProvider();
  const calls = fakeRpc({ [lone]: () => pending });
  await inRequestContext(() => getRpcServer("testnet").sendTransaction(signedTransaction()));
  expect(calls.map(({ method, dispatcher }) => [method, dispatcher])).toEqual([
    ["sendTransaction", undefined],
  ]);
});

test("a rate-limited by-hash check before a submit sends nothing", async () => {
  const lone = useLoneProvider();
  fakeRpc({ [lone]: provider(RATE_LIMITED) });
  const send = spyOn(rpc.Server.prototype, "sendTransaction");
  try {
    const failure = await inRequestContext(() =>
      submitAndWait(signedTransaction().toXDR(), "testnet")
    ).catch((e: unknown) => e);
    expect(failure).toMatchObject({ kind: "rate_limited" });
    expect(send).not.toHaveBeenCalled();
  } finally {
    send.mockRestore();
  }
});

/** Answers `method` with each reply in turn, the last one from then on; fresh on every probe. */
function scripted(method: string, ...replies: Reply[]): Handler {
  let served = 0;
  return (asked) => {
    if (asked !== method) return provider(EMPTY_ENTRIES)(asked);
    const reply = replies[Math.min(served, replies.length - 1)]!;
    served += 1;
    return reply;
  };
}

const ASKS_SHORT_WAIT: Reply = { status: 429, retryAfter: "0.05" };

test("a ledger read refused with a short Retry-After is answered by its one retry", async () => {
  const lone = useLoneProvider();
  const calls = fakeRpc({ [lone]: scripted("getLedgerEntries", ASKS_SHORT_WAIT, EMPTY_ENTRIES) });
  expect(await readEntries()).toMatchObject({ entries: [] });
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([lone, lone]);
});

test("a latest-ledger read refused with a short Retry-After is answered by its one retry", async () => {
  const lone = useLoneProvider();
  const calls = fakeRpc({
    [lone]: scripted("getLatestLedger", ASKS_SHORT_WAIT, { result: latestLedger(100) }),
  });
  const latest = await inRequestContext(() => getRpcServer("testnet").getLatestLedger());
  expect(latest.sequence).toBe(100);
  expect(hostsOf(calls, "getLatestLedger")).toEqual([lone, lone]);
});

test("a health read refused with a short Retry-After is answered by its one retry", async () => {
  const lone = useLoneProvider();
  const calls = fakeRpc({
    [lone]: scripted("getHealth", ASKS_SHORT_WAIT, { result: health(100) }),
  });
  const latest = await inRequestContext(() => readLatestLedger(getRpcServer("testnet")));
  expect(latest.sequence).toBe(100);
  expect(hostsOf(calls, "getHealth")).toEqual([lone, lone]);
});

test("a probe refused with a short Retry-After is not retried before the next provider", async () => {
  useProviders(A, B);
  const calls = fakeRpc({
    [A]: scripted("getHealth", ASKS_SHORT_WAIT, { result: health(100) }),
    [B]: provider(EMPTY_ENTRIES),
  });
  expect(await readEntries()).toMatchObject({ entries: [] });
  expect(hostsOf(calls, "getHealth")).toEqual([A, B]);
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([B]);
});

test("with several providers the retry stays on the pinned one and cools nothing", async () => {
  useProviders(A, B);
  let calls = fakeRpc({
    [A]: scripted("getLedgerEntries", ASKS_SHORT_WAIT, EMPTY_ENTRIES),
    [B]: provider(EMPTY_ENTRIES),
  });
  expect(await readEntries()).toMatchObject({ entries: [] });
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([A, A]);
  calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();
  expect(hostsOf(calls, "getHealth")).toEqual([A]);
});

test("a second refusal is not retried again", async () => {
  const lone = useLoneProvider();
  const calls = fakeRpc({ [lone]: scripted("getLedgerEntries", ASKS_SHORT_WAIT) });
  expect(await readEntries()).toMatchObject({ kind: "rate_limited" });
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([lone, lone]);
});

test("a refusal that names no wait is asked again after a second", async () => {
  const lone = useLoneProvider();
  const calls = fakeRpc({
    [lone]: scripted("getLedgerEntries", REFUSED_WITHOUT_A_WAIT, EMPTY_ENTRIES),
  });
  expect(await readEntries()).toMatchObject({ entries: [] });
  const [first, second, ...more] = calls.filter((c) => c.method === "getLedgerEntries");
  expect(more).toEqual([]);
  expect(second!.at - first!.at).toBeGreaterThan(RPC_REFUSED_RETRY_MS - 5);
});

test("a Retry-After that ends past the request's deadline is not waited for", async () => {
  const lone = useLoneProvider();
  const calls = fakeRpc({
    [lone]: scripted("getLedgerEntries", { status: 429, retryAfter: "1" }, EMPTY_ENTRIES),
  });
  const started = Date.now();
  const failure = await inRequestContext(
    () => getRpcServer("testnet").getLedgerEntries(KEY),
    300
  ).catch((e: unknown) => e);
  expect(failure).toMatchObject({ kind: "rate_limited" });
  expect(Date.now() - started).toBeLessThan(1000);
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([lone]);
});

test("a retry that does not answer still ends at the request's deadline", async () => {
  const lone = useLoneProvider();
  fakeRpc({ [lone]: scripted("getLedgerEntries", ASKS_SHORT_WAIT, { hangs: true }) });
  const started = Date.now();
  const failure = await inRequestContext(
    () => getRpcServer("testnet").getLedgerEntries(KEY),
    300
  ).catch((e: unknown) => e);
  expect(failure).toMatchObject({ kind: "timeout" });
  expect(Date.now() - started).toBeLessThan(1000);
});

test("outside a request a refusal is not retried", async () => {
  const lone = useLoneProvider();
  const calls = fakeRpc({ [lone]: scripted("getLedgerEntries", ASKS_SHORT_WAIT, EMPTY_ENTRIES) });
  const failure = await getRpcServer("testnet")
    .getLedgerEntries(KEY)
    .catch((e: unknown) => e);
  expect(failure).toMatchObject({ kind: "rate_limited" });
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([lone]);
});

/** How Node's fetch ends when its connection breaks. */
const BROKEN = new TypeError("fetch failed", {
  cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
});
const CUT: Reply = { throws: BROKEN };

test("a send that is refused or whose connection breaks is sent once and stays untyped", async () => {
  for (const setup of [useLoneProvider, () => (useProviders(A, B), A)]) {
    for (const first of [ASKS_SHORT_WAIT, CUT]) {
      const host = setup();
      const calls = fakeRpc({
        [host]: scripted("sendTransaction", first, EMPTY_ENTRIES),
        [B]: provider(EMPTY_ENTRIES),
      });
      const failure = await inRequestContext(() =>
        getRpcServer("testnet").sendTransaction(signedTransaction())
      ).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(UpstreamError);
      expect(hostsOf(calls, "sendTransaction")).toEqual([host]);
    }
  }
});

test("a read whose connection breaks is made again at once on its provider, and cools nothing", async () => {
  useProviders(A, B);
  drainUpstreamCounts();
  let calls = fakeRpc({
    [A]: scripted("getLedgerEntries", CUT, EMPTY_ENTRIES),
    [B]: provider(EMPTY_ENTRIES),
  });
  expect(await readEntries()).toMatchObject({ entries: [] });
  const [first, second, ...more] = calls.filter((c) => c.method === "getLedgerEntries");
  expect([first!.host, second!.host, more]).toEqual([A, A, []]);
  expect(second!.at - first!.at).toBeLessThan(RPC_REFUSED_RETRY_MS / 2);
  expect(rpcFailureCounts()).toEqual({ unavailable: 1 });

  calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();
  expect(hostsOf(calls, "getHealth")).toEqual([A]);
});

test("a read whose connection breaks twice is a typed outage, a 503, and the next request skips its provider", async () => {
  useProviders(A, B);
  let calls = fakeRpc({ [A]: provider(CUT), [B]: provider(EMPTY_ENTRIES) });
  const failure = await readEntries();
  expect(failure).toBeInstanceOf(UpstreamError);
  expect(failure).toMatchObject({ kind: "unavailable" });
  expect(mapDomainError(PLAN_ERRORS, failure)).toMatchObject({
    code: "service_unavailable",
    status: 503,
  });
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([A, A]);

  calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  expect(await readEntries()).toMatchObject({ entries: [] });
  expect(calls.map((c) => c.host)).toEqual([B, B]);
});

test("a probe whose connection breaks is made again before the next provider is asked", async () => {
  useProviders(A, B);
  const calls = fakeRpc({
    [A]: scripted("getHealth", CUT, { result: health(100) }),
    [B]: provider(EMPTY_ENTRIES),
  });
  expect(await readEntries()).toMatchObject({ entries: [] });
  expect(calls.map((c) => c.host)).toEqual([A, A, A]);
  expect(providerFailoverCount()).toBe(0);
});

test("a lone provider's reads and simulations are made again too, in a request or out of one", async () => {
  const reads: Array<[string, Reply, () => Promise<unknown>]> = [
    ["getLedgerEntries", EMPTY_ENTRIES, () => getRpcServer("testnet").getLedgerEntries(KEY)],
    [
      "simulateTransaction",
      { result: { latestLedger: 100, error: "HostError: synthetic" } },
      () => getRpcServer("testnet").simulateTransaction(signedTransaction()),
    ],
  ];
  for (const [method, answer, read] of reads) {
    for (const run of [read, () => inRequestContext(read)]) {
      const lone = useLoneProvider();
      const calls = fakeRpc({ [lone]: scripted(method, CUT, answer) });
      expect(await run()).toMatchObject({ latestLedger: 100 });
      expect(hostsOf(calls, method)).toEqual([lone, lone]);
    }
  }
});

const entriesAt = (latestLedger?: number): Reply => ({ result: { entries: [], latestLedger } });
const simulatedAt = (latestLedger: number): Reply => ({
  result: { latestLedger, error: "HostError: synthetic" },
});
const eventsAt = (latestLedger: number): Reply => ({
  result: { events: [], latestLedger, cursor: "" },
});
const transactionAt = (latestLedger: number): Reply => ({
  result: { status: "NOT_FOUND", latestLedger, oldestLedger: 1 },
});
const entries = () => getRpcServer("testnet").getLedgerEntries(KEY);
const simulation = () => getRpcServer("testnet").simulateTransaction(signedTransaction());
const events = () => getRpcServer("testnet").getEvents({ startLedger: 90, filters: [] });
const byHash = () => getRpcServer("testnet").getTransaction("00".repeat(32));

/** Each method answered in turn from a list of its own, and any other as `provider` would. */
const scriptedByMethod = (answers: Record<string, Reply[]>): Handler => {
  const handlers = Object.entries(answers).map(
    ([method, replies]) => [method, scripted(method, ...replies)] as const
  );
  const byMethod = new Map(handlers);
  return (method) => (byMethod.get(method) ?? provider(EMPTY_ENTRIES))(method);
};

test("what the ledger holds is not read from before what the provider had already shown the request", async () => {
  // With so little time a read is not asked for again, and ends as the outage it is.
  const deadlineMs = RPC_BEHIND_RETRY_MS;
  const cases: Array<{
    shown: string;
    reads: Array<() => Promise<unknown>>;
    answers: Record<string, Reply[]>;
    last: number | undefined | "refused";
  }> = [
    ...[99, 100, 101, undefined].map((ledger) => ({
      shown: `100 by entries, then ${ledger}`,
      reads: [entries, entries],
      answers: { getLedgerEntries: [entriesAt(100), entriesAt(ledger)] },
      last: ledger === 99 ? ("refused" as const) : ledger,
    })),
    {
      shown: "by entries, before a simulation",
      reads: [entries, simulation],
      answers: { getLedgerEntries: [entriesAt(100)], simulateTransaction: [simulatedAt(99)] },
      last: "refused",
    },
    {
      shown: "by entries, before events, which say themselves how far they go",
      reads: [entries, events],
      answers: { getLedgerEntries: [entriesAt(100)], getEvents: [eventsAt(99)] },
      last: 99,
    },
    {
      shown: "by a simulation, before entries",
      reads: [simulation, entries],
      answers: { getLedgerEntries: [entriesAt(99)], simulateTransaction: [simulatedAt(100)] },
      last: "refused",
    },
    {
      shown: "by a lookup, before entries",
      reads: [byHash, entries],
      answers: { getLedgerEntries: [entriesAt(99)], getTransaction: [transactionAt(100)] },
      last: "refused",
    },
    {
      shown: "by entries, before a lookup, which says nothing the ledger holds",
      reads: [entries, byHash],
      answers: { getLedgerEntries: [entriesAt(100)], getTransaction: [transactionAt(99)] },
      last: 99,
    },
    {
      shown: "by entries, with an older lookup since",
      reads: [entries, byHash, entries],
      answers: {
        getLedgerEntries: [entriesAt(100), entriesAt(99)],
        getTransaction: [transactionAt(99)],
      },
      last: "refused",
    },
    {
      shown: "by entries, before a read made again",
      reads: [entries, simulation],
      answers: { getLedgerEntries: [entriesAt(100)], simulateTransaction: [CUT, simulatedAt(99)] },
      last: "refused",
    },
    {
      shown: "by a read made again",
      reads: [entries, simulation],
      answers: { getLedgerEntries: [CUT, entriesAt(100)], simulateTransaction: [simulatedAt(99)] },
      last: "refused",
    },
  ];
  for (const setup of [useLoneProvider, () => (useProviders(A, B), A)]) {
    for (const { shown, reads, answers, last } of cases) {
      resetRpcProviders();
      const host = setup();
      fakeRpc({ [host]: scriptedByMethod(answers), [B]: provider(EMPTY_ENTRIES) });
      const outcome = await inRequestContext(async () => {
        for (const read of reads.slice(0, -1)) await read();
        return reads.at(-1)!();
      }, deadlineMs).catch((e: unknown) => e);
      const { kind, latestLedger } = outcome as { kind?: string; latestLedger?: number };
      expect({ shown, last: kind === "unavailable" ? "refused" : latestLedger }).toEqual({
        shown,
        last,
      });
    }
  }
});

test("what the ledger holds is not read from before the account the round builds on", async () => {
  type Note = Parameters<typeof noteAccountLedger>;
  const [older, same, newer] = [99, 100, 101].map((ledger): Note => ["testnet", ledger]) as [
    Note,
    Note,
    Note,
  ];
  const cases: Array<{
    account: Note[];
    read: () => Promise<unknown>;
    answered: 100 | "refused";
  }> = [
    { account: [], read: entries, answered: 100 },
    { account: [same], read: entries, answered: 100 },
    { account: [newer], read: entries, answered: "refused" },
    { account: [newer], read: simulation, answered: "refused" },
    { account: [newer], read: events, answered: 100 },
    // The round builds on the body it read last.
    { account: [newer, older], read: entries, answered: 100 },
    { account: [older, newer], read: entries, answered: "refused" },
    { account: [["mainnet", 101]], read: entries, answered: 100 },
    { account: [newer], read: byHash, answered: 100 },
    { account: [newer], read: () => runBuildingNothing(entries), answered: 100 },
  ];
  const answers = {
    getLedgerEntries: [entriesAt(100)],
    simulateTransaction: [simulatedAt(100)],
    getEvents: [eventsAt(100)],
    getTransaction: [transactionAt(100)],
  };
  for (const setup of [useLoneProvider, () => (useProviders(A, B), A)]) {
    for (const [index, { account, read, answered }] of cases.entries()) {
      resetRpcProviders();
      const host = setup();
      fakeRpc({ [host]: scriptedByMethod(answers), [B]: provider(EMPTY_ENTRIES) });
      const outcome = await inRequestContext(async () => {
        for (const note of account) noteAccountLedger(...note);
        return read();
      }, RPC_REFUSED_RETRY_MS / 2).catch((e: unknown) => e);
      const { kind, latestLedger } = outcome as { kind?: string; latestLedger?: number };
      expect([index, kind === "unavailable" ? "refused" : latestLedger]).toEqual([index, answered]);
    }
  }
});

test("an account far ahead of all the RPC has shown is an outage of Horizon, at once and at no cost to the RPC", async () => {
  const furthest = 100 + MAX_PROVIDER_GAP_LEDGERS;
  const cases = [
    { account: furthest, shown: 100, blamed: "rpc", tries: 2 },
    { account: furthest, shown: 99, blamed: "rpc", tries: 2 },
    { account: furthest + 1, shown: 100, blamed: "horizon", tries: 1 },
    { account: furthest + 1, shown: 101, blamed: "rpc", tries: 2 },
  ];
  for (const { account, shown, blamed, tries } of cases) {
    const waitedInVain = blamed === "rpc";
    const outcomeOn = async (host: string): Promise<unknown> => {
      let asked = 0;
      fakeRpc({
        [host]: (method) => {
          if (method === "getTransaction") return transactionAt(shown);
          if (method !== "getLedgerEntries") return provider(EMPTY_ENTRIES)(method);
          if (asked++ === 1) setSystemTime(Date.now() + RPC_BEHIND_WAIT_MS);
          return entriesAt(100);
        },
      });
      const failure = await inRequestContext(async () => {
        await byHash();
        noteAccountLedger("testnet", account);
        return entries();
      }).catch((e: unknown) => e);
      return { target: (failure as UpstreamError).target, tries: asked };
    };

    resetRpcProviders();
    const lone = useLoneProvider();
    expect(await outcomeOn(lone)).toEqual({ target: blamed, tries });
    // One waited for in vain is not waited for again.
    expect(await triesOf(lone, 99, 100)).toBe(waitedInVain ? 1 : 2);

    resetRpcProviders();
    useProviders(A, B);
    expect(await outcomeOn(A)).toEqual({ target: blamed, tries });
    const calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
    await readEntries();
    expect(hostsOf(calls, "getHealth")).toEqual([waitedInVain ? B : A]);
  }
});

test("the account of one request holds no other request's reads", async () => {
  const lone = useLoneProvider();
  fakeRpc({ [lone]: provider(EMPTY_ENTRIES) });
  noteAccountLedger("testnet", 101);
  await inRequestContext(async () => noteAccountLedger("testnet", 101));
  expect(await readEntries()).toMatchObject({ latestLedger: 100 });
});

test("the probe of a provider shows the request a ledger too", async () => {
  useProviders(A, B);
  fakeRpc({
    [A]: scriptedByMethod({
      getHealth: [{ result: health(101) }],
      getLedgerEntries: [entriesAt(100)],
    }),
    [B]: provider(EMPTY_ENTRIES),
  });
  const failure = await inRequestContext(entries, RPC_BEHIND_RETRY_MS).catch((e: unknown) => e);
  expect(failure).toMatchObject({ kind: "unavailable" });
});

test("an answer from too old a ledger is asked for again on its provider until it catches up, and cools nothing", async () => {
  const warn = spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  useProviders(A, B);
  let calls = fakeRpc({
    [A]: scripted("getLedgerEntries", ...[100, 98, 99, 100].map((ledger) => entriesAt(ledger))),
    [B]: provider(EMPTY_ENTRIES),
  });
  const last = await inRequestContext(() => entries().then(entries));
  const lines = warn.mock.calls.map(([line]) => line);
  warn.mockRestore();
  expect(last).toMatchObject({ latestLedger: 100 });
  expect(lines).toEqual([
    { message: "older rpc answer", from: "rpc-a.test", method: "getLedgerEntries", behind: 2 },
  ]);
  const asked = calls.filter((c) => c.method === "getLedgerEntries");
  expect(asked.map((c) => c.host)).toEqual([A, A, A, A]);
  for (const again of [2, 3]) {
    expect(asked[again]!.at - asked[again - 1]!.at).toBeGreaterThan(RPC_BEHIND_RETRY_MS - 5);
  }

  calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();
  expect(hostsOf(calls, "getHealth")).toEqual([A]);
});

test("a provider that stays behind for the time it is given is a typed outage, and the next request skips it", async () => {
  useProviders(A, B);
  const tookMs = [RPC_BEHIND_WAIT_MS, RPC_BEHIND_WAIT_MS - 1, 1];
  let older = 0;
  let calls = fakeRpc({
    [A]: (method) => {
      if (method !== "getLedgerEntries") return provider(EMPTY_ENTRIES)(method);
      // The time the first older answer itself takes is not part of the wait.
      if (older > 0) setSystemTime(Date.now() + tookMs[older - 1]!);
      return entriesAt(older++ === 0 ? 100 : 99);
    },
    [B]: provider(EMPTY_ENTRIES),
  });
  setSystemTime(new Date());
  const failure = await inRequestContext(() => entries().then(entries)).catch((e: unknown) => e);
  setSystemTime();
  expect(mapDomainError(PLAN_ERRORS, failure)).toMatchObject({
    code: "service_unavailable",
    status: 503,
  });
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([A, A, A, A]);

  calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  await readEntries();
  expect(hostsOf(calls, "getHealth")).toEqual([B]);
});

/** How often a request that knows of ledger 100 asks for the state before it ends, one way or the other. */
async function triesOf(host: string, ...ledgers: number[]): Promise<number> {
  const calls = fakeRpc({
    [host]: scriptedByMethod({
      getTransaction: [transactionAt(100)],
      getLedgerEntries: ledgers.map((ledger) => entriesAt(ledger)),
    }),
  });
  await inRequestContext(() => byHash().then(entries)).catch(() => undefined);
  return hostsOf(calls, "getLedgerEntries").length;
}

/** Answers from ledger 99 a request that knows of 100, for as long as it is waited for. */
async function staysBehind(host: string, end?: (res: ExpressResponse) => void): Promise<void> {
  let res!: ExpressResponse;
  let asked = 0;
  fakeRpc({
    [host]: (method) => {
      if (method !== "getLedgerEntries") return transactionAt(100);
      if (asked++ === 1) {
        setSystemTime(Date.now() + RPC_BEHIND_WAIT_MS);
        end?.(res);
      }
      return entriesAt(99);
    },
  });
  const waiting = inRequestThatEnds(
    () => byHash().then(entries),
    (response) => void (res = response)
  );
  await expect(waiting).rejects.toMatchObject({ kind: "unavailable" });
  expect(asked).toBe(2);
}

test("a provider waited for in vain is not waited for again until its cooldown ends", async () => {
  const lone = useLoneProvider();
  await staysBehind(lone);
  const meanwhile: Record<string, () => unknown> = {
    nothing: () => undefined,
    "a health answer from the ledger it was waited for": () => {
      fakeRpc({ [lone]: scripted("getHealth", { result: health(100) }) });
      return getRpcServer("testnet").getHealth();
    },
    "a state from the ledger before that one": () => {
      fakeRpc({ [lone]: scripted("getLedgerEntries", entriesAt(99)) });
      return entries();
    },
    "nearly all of its cooldown": () => setSystemTime(Date.now() + RPC_PROVIDER_COOLDOWN_MS - 1),
  };
  for (const [what, happens] of Object.entries(meanwhile)) {
    await happens();
    expect([what, await triesOf(lone, 99, 100)]).toEqual([what, 1]);
  }
  setSystemTime(Date.now() + 1);
  expect(await triesOf(lone, 99, 100)).toBe(2);
});

test("a provider waited for in vain is waited for again once a state it answers has got that far", async () => {
  const lone = useLoneProvider();
  await staysBehind(lone);
  fakeRpc({ [lone]: scripted("getLedgerEntries", entriesAt(100)) });
  await inRequestContext(() => runBuildingNothing(entries));
  expect(await triesOf(lone, 99, 100)).toBe(2);

  // An answer that is still too old for its own request can show as much.
  await staysBehind(lone);
  const calls = fakeRpc({
    [lone]: scriptedByMethod({
      getTransaction: [transactionAt(105)],
      getLedgerEntries: [entriesAt(101), entriesAt(105)],
    }),
  });
  expect(await inRequestContext(() => byHash().then(entries))).toMatchObject({ latestLedger: 105 });
  expect(hostsOf(calls, "getLedgerEntries")).toHaveLength(2);
});

test("one provider waited for in vain says nothing about another", async () => {
  await staysBehind(useLoneProvider());
  setSystemTime();
  useProviders(A, B);
  expect(await triesOf(A, 99, 100)).toBe(2);
});

test("a read that waits for a provider ends as soon as another one has waited in vain", async () => {
  const lone = useLoneProvider();
  const calls = fakeRpc({
    [lone]: scriptedByMethod({
      getTransaction: [transactionAt(100)],
      getLedgerEntries: [99, 99, 99, 99, 100].map((ledger) => entriesAt(ledger)),
    }),
  });
  const read = (): Promise<unknown> =>
    inRequestContext(() => byHash().then(entries)).catch((e: unknown) => e);
  setSystemTime(new Date());
  const first = read();
  await Bun.sleep(RPC_BEHIND_RETRY_MS / 2);
  setSystemTime(Date.now() + 1_000);
  const second = read();
  await Bun.sleep(RPC_BEHIND_RETRY_MS / 10);
  setSystemTime(Date.now() + RPC_BEHIND_WAIT_MS - 1_000);
  expect(await Promise.all([first, second])).toMatchObject([
    { kind: "unavailable" },
    { kind: "unavailable" },
  ]);
  expect(hostsOf(calls, "getLedgerEntries")).toHaveLength(4);
});

test("a wait whose request ended meanwhile says nothing about the provider", async () => {
  for (const end of [isAnswered, losesItsClient]) {
    const lone = useLoneProvider();
    await staysBehind(lone, end);
    setSystemTime();
    expect(await triesOf(lone, 99, 100)).toBe(2);
  }
});

test("what builds nothing takes an answer from an older ledger, and what builds after it does not", async () => {
  const lone = useLoneProvider();
  const ledgers = [100, 99, 99, 101, 100];
  fakeRpc({ [lone]: scripted("getLedgerEntries", ...ledgers.map((ledger) => entriesAt(ledger))) });
  const building = () => entries().catch((e: unknown) => e);
  await inRequestContext(async () => {
    expect(await building()).toMatchObject({ latestLedger: 100 });
    expect(await runBuildingNothing(entries)).toMatchObject({ latestLedger: 99 });
    expect(await building()).toMatchObject({ kind: "unavailable" });
    // What it showed still counts for what builds.
    expect(await runBuildingNothing(entries)).toMatchObject({ latestLedger: 101 });
    expect(await building()).toMatchObject({ kind: "unavailable" });
  }, RPC_BEHIND_RETRY_MS);
});

test("a read made again is held to its own provider's ledgers, not to those of one left aside", async () => {
  useProviders(A, B);
  const calls = fakeRpc({
    [A]: () => ({ result: { ...health(200), latestLedgerCloseTime: "1" } }),
    [B]: scripted("getLedgerEntries", CUT, entriesAt(100)),
  });
  expect(await readEntries()).toMatchObject({ latestLedger: 100 });
  expect(calls.map((c) => c.host)).toEqual([A, B, B, B]);
});

test("what was read after it first asked, or by another request, does not hold a repeated read", async () => {
  const lone = useLoneProvider();
  const answers = [entriesAt(100), CUT, entriesAt(101), entriesAt(100)];
  fakeRpc({ [lone]: scripted("getLedgerEntries", ...answers) });
  const together = await inRequestContext(async () => {
    await entries();
    return Promise.all([entries(), entries()]);
  });
  expect(together.map(({ latestLedger }) => latestLedger)).toEqual([100, 101]);

  fakeRpc({ [lone]: scripted("getLedgerEntries", entriesAt(101), CUT, entriesAt(100)) });
  await inRequestContext(entries);
  expect(await inRequestContext(entries)).toMatchObject({ latestLedger: 100 });
});

/** How long Node's fetch waits for a connection to open. */
const NODE_CONNECT_TIMEOUT_MS = 10_000;

test("a connection that takes long to break, or to open, is not tried again", async () => {
  for (const [tookMs, requests] of [
    [CUT_WITHIN_MS, 2],
    [CUT_WITHIN_MS + 1, 1],
    [NODE_CONNECT_TIMEOUT_MS, 1],
  ] as const) {
    setSystemTime(new Date());
    resetRpcProviders();
    useProviders(A, B);
    let tries = 0;
    const calls = fakeRpc({
      [A]: (method) => {
        if (method !== "getLedgerEntries") return provider(EMPTY_ENTRIES)(method);
        if (tries++ > 0) return EMPTY_ENTRIES;
        setSystemTime(Date.now() + tookMs);
        return CUT;
      },
    });
    const outcome = await readEntries();
    if (requests === 2) expect(outcome).toMatchObject({ entries: [] });
    else expect(outcome).toMatchObject({ kind: "unavailable" });
    expect(hostsOf(calls, "getLedgerEntries")).toEqual(Array(requests).fill(A));
    setSystemTime();
  }
});

test("a method nobody listed as a read is not made again", async () => {
  const lone = useLoneProvider();
  const calls = fakeRpc({ [lone]: provider(CUT) });
  await expect(getRpcServer("testnet").getVersionInfo()).rejects.toBeDefined();
  expect(hostsOf(calls, "getVersionInfo")).toEqual([lone]);
});

/** Starts `run` in a request that `end` closes at once, and waits for what `run` started. */
function inRequestThatEnds<T>(
  run: () => Promise<T>,
  end: (res: ExpressResponse) => void,
  deadlineMs?: number
): Promise<T> {
  const { req, res } = requestPair();
  return new Promise<T>((resolve, reject) =>
    requestContextMiddleware(deadlineMs)(req, res, () => {
      run().then(resolve, reject);
      end(res);
    })
  );
}
const isAnswered = (res: ExpressResponse): void => void res.end();
const losesItsClient = (res: ExpressResponse): void => void res.destroy();
const CUT_LATER: Reply = { throws: BROKEN, afterMs: 10 };
const simulated = (error: string): Reply => ({ result: { latestLedger: 100, error } });

test("a read that fails once its request is over is not made again, and cools its provider only for a failure of its own", async () => {
  const older = [entriesAt(100), entriesAt(99)];
  const cases: Array<{
    over: string;
    deadlineMs?: number;
    end?: (res: ExpressResponse) => void;
    read?: () => Promise<unknown>;
    reply: () => Reply;
    asked?: number;
    nextProbes: string;
  }> = [
    {
      over: "its time ran out",
      deadlineMs: 30,
      reply: () => ({ throws: BROKEN, afterMs: 60 }),
      nextProbes: A,
    },
    {
      over: "its time ran out while the process slept, before the timer could say so",
      reply: () => {
        setSystemTime(Date.now() + REQUEST_DEADLINE_MS);
        return CUT;
      },
      nextProbes: A,
    },
    { over: "it was answered", end: isAnswered, reply: () => CUT_LATER, nextProbes: A },
    { over: "its client left", end: losesItsClient, reply: () => CUT_LATER, nextProbes: A },
    {
      over: "it was answered, and only shows what it reads",
      end: isAnswered,
      read: () => runBuildingNothing(entries),
      reply: () => CUT_LATER,
      nextProbes: A,
    },
    {
      over: "it was answered, and the body never arrives",
      end: isAnswered,
      reply: () => ({ raw: () => "" }),
      nextProbes: A,
    },
    {
      over: "it was answered, and the node is a ledger behind",
      end: isAnswered,
      read: () => entries().then(entries),
      reply: () => older.shift()!,
      asked: 2,
      nextProbes: A,
    },
    {
      over: "it was answered, and the provider refuses once",
      end: isAnswered,
      reply: () => RATE_LIMITED,
      nextProbes: A,
    },
    {
      over: "it was answered, and the provider fails",
      end: isAnswered,
      reply: () => ({ status: 502 }),
      nextProbes: B,
    },
    {
      over: "it was answered, and the node says it can run no simulation",
      end: isAnswered,
      read: simulation,
      reply: () => simulated("missing meta for latest ledger (100)"),
      nextProbes: B,
    },
  ];
  for (const { over, deadlineMs, end, read, reply, asked, nextProbes } of cases) {
    resetRpcProviders();
    useProviders(A, B);
    let calls = fakeRpc({
      [A]: (method) => (method === "getHealth" ? { result: health(100) } : reply()),
      [B]: provider(EMPTY_ENTRIES),
    });
    const outcome = await inRequestThatEnds(
      read ?? entries,
      end ?? (() => undefined),
      deadlineMs
    ).catch((e: unknown) => e);
    expect({ over, outcome }).toMatchObject({ over, outcome: { name: "UpstreamError" } });
    await Bun.sleep(80);
    const hosts = calls.filter(({ method }) => method !== "getHealth").map(({ host }) => host);
    expect({ over, hosts }).toEqual({ over, hosts: Array(asked ?? 1).fill(A) });

    calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
    await readEntries();
    expect({ over, probed: hostsOf(calls, "getHealth") }).toEqual({ over, probed: [nextProbes] });
    setSystemTime();
  }
});

test("work shared by several requests is asked again until the last of them is over", async () => {
  const answered = [CUT_LATER, EMPTY_ENTRIES];
  for (const { others, asks } of [
    { others: [], asks: 1 },
    { others: [isAnswered], asks: 1 },
    { others: [isAnswered, () => undefined], asks: 2 },
  ]) {
    const lone = useLoneProvider();
    const calls = fakeRpc({ [lone]: scripted("getLedgerEntries", ...answered) });
    let shared!: SharedWork<unknown>;
    const starter = inRequestThatEnds(() => (shared = shareWork(entries)).join(), isAnswered);
    const outcomes = await Promise.allSettled([
      starter,
      ...others.map((end) => inRequestThatEnds(() => shared.join(), end)),
    ]);
    const status = asks === 2 ? "fulfilled" : "rejected";
    expect(outcomes.map((o) => o.status)).toEqual(Array(1 + others.length).fill(status));
    expect(hostsOf(calls, "getLedgerEntries")).toEqual(Array(asks).fill(lone));
  }
});

test("the fee stats several rounds wait for are asked for again when the one that asked is over", async () => {
  for (const failure of [ASKS_SHORT_WAIT, CUT_LATER]) {
    const lone = useLoneProvider();
    const calls = fakeRpc({
      [lone]: scripted("getFeeStats", failure, { result: feeStats("200") }),
    });
    // A reader of its own, so no earlier read of the stats answers for it.
    const reader = { getFeeStats: () => getRpcServer("testnet").getFeeStats() };
    const fee = (): Promise<bigint> => sorobanInclusionFee(reader);
    const fees = await Promise.all([inRequestThatEnds(fee, losesItsClient), inRequestContext(fee)]);
    expect(fees).toEqual([400n, 400n]);
    expect(hostsOf(calls, "getFeeStats")).toEqual([lone, lone]);
  }
});

test("what a request starts in a context of its own outlives it", async () => {
  const lone = useLoneProvider();
  const calls = fakeRpc({ [lone]: scripted("getLedgerEntries", CUT_LATER, EMPTY_ENTRIES) });
  const read = () => runInOwnContext(REQUEST_DEADLINE_MS, entries);
  expect(await inRequestThatEnds(read, isAnswered)).toMatchObject({ entries: [] });
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([lone, lone]);
});

const QUEUE_FULL: Reply = { rpcError: "preflight queue full; retry later", code: -32004 };
const OVER_LIMIT: Reply = {
  rpcError: "request exceeded processing limit threshold",
  code: -32001,
};

const simulate = (): Promise<unknown> =>
  inRequestContext(() => getRpcServer("testnet").simulateTransaction(signedTransaction())).catch(
    (e: unknown) => e
  );

test("a simulation the node had no room or time for is a typed outage, a 503 and an unread monitor read", async () => {
  for (const setup of [useLoneProvider, () => (useProviders(A, B), A)]) {
    for (const [answer, kind, counted, asked] of [
      [QUEUE_FULL, "rate_limited", "rate_limited", 2],
      [OVER_LIMIT, "timeout", "timeouts", 1],
    ] as const) {
      const host = setup();
      drainUpstreamCounts();
      const calls = fakeRpc({ [host]: provider(answer), [B]: provider(EMPTY_ENTRIES) });
      const failure = await simulate();
      expect(failure).toBeInstanceOf(UpstreamError);
      expect(failure).toMatchObject({ kind });
      expect(mapDomainError(PLAN_ERRORS, failure)).toMatchObject({
        code: "service_unavailable",
        status: 503,
      });
      expect(hostsOf(calls, "simulateTransaction")).toEqual(Array(asked).fill(host));
      expect(rpcFailureCounts()).toEqual({ [counted]: asked });
      const monitor = new ReadStatusRecorder();
      monitor.record(failure);
      expect(monitor.status()).toBe("incomplete");
    }
  }
});

test("a simulation turned away is answered by its one retry, with a 429 or a full queue", async () => {
  const simulated: Reply = { result: { latestLedger: 100, error: "HostError: synthetic" } };
  for (const refusal of [ASKS_SHORT_WAIT, QUEUE_FULL]) {
    const lone = useLoneProvider();
    const calls = fakeRpc({ [lone]: scripted("simulateTransaction", refusal, simulated) });
    expect(await simulate()).toMatchObject({ error: "HostError: synthetic" });
    expect(hostsOf(calls, "simulateTransaction")).toEqual([lone, lone]);
  }
});

test("a full simulation queue does not move the next requests off the provider", async () => {
  useProviders(A, B);
  fakeRpc({ [A]: provider(QUEUE_FULL), [B]: provider(EMPTY_ENTRIES) });
  await simulate();
  const calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  expect(await readEntries()).toMatchObject({ entries: [] });
  expect(calls.map((c) => c.host)).toEqual([A, A]);
  expect(providerFailoverCount()).toBe(0);
});

test("a node that can run no simulation is a typed outage, and the next request goes to another", async () => {
  const refusal = "HostError: Error(Contract, #3)";
  for (const error of [
    "cannot simulate transaction: the network is on protocol 32, but this stellar-rpc only " +
      "supports protocols 30 and 31; run a stellar-rpc release that supports protocol 32",
    "missing meta for latest ledger (100)",
    "latest ledger (100) meta has unexpected version (3)",
  ]) {
    resetRpcProviders();
    useProviders(A, B);
    drainUpstreamCounts();
    let calls = fakeRpc({ [A]: provider(simulated(error)), [B]: provider(simulated(refusal)) });
    const failure = await simulate();
    expect(failure).toBeInstanceOf(UpstreamError);
    expect(mapDomainError(PLAN_ERRORS, failure)).toMatchObject({
      code: "service_unavailable",
      status: 503,
    });
    expect(hostsOf(calls, "simulateTransaction")).toEqual([A]);
    expect(rpcFailureCounts()).toEqual({ server_errors: 1 });

    calls = fakeRpc({ [A]: provider(simulated(error)), [B]: provider(simulated(refusal)) });
    expect(await simulate()).toMatchObject({ error: refusal });
    expect(calls.map((c) => c.host)).toEqual([B, B]);
  }
});

test("a simulation that fails for what the transaction does is an answer and cools nothing", async () => {
  useProviders(A, B);
  for (const error of [
    "HostError: Error(Contract, #3)\n\nEvent log:\nmissing meta for latest ledger (100)",
    // The keys are the contract's choice, and one the node cannot look up ends here.
    "could not read the ledger state at ledger 100: could not query captive core: bad key",
    "simulation exceeded its resource limits or failed",
    "the simulation read more than 100 ledger entries, the most a transaction's footprint may hold",
    "Could not unmarshal transaction",
  ]) {
    const calls = fakeRpc({ [A]: provider(simulated(error)), [B]: provider(EMPTY_ENTRIES) });
    expect(await simulate()).toMatchObject({ error });
    expect(calls.map((c) => c.host)).toEqual([A, A]);
  }
});

test("a send the node had no time for is sent once and stays untyped", async () => {
  const lone = useLoneProvider();
  const calls = fakeRpc({ [lone]: provider(OVER_LIMIT) });
  const failure = await inRequestContext(() =>
    getRpcServer("testnet").sendTransaction(signedTransaction())
  ).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(UpstreamError);
  expect(hostsOf(calls, "sendTransaction")).toEqual([lone]);
});

const readRawEntries = (): Promise<unknown> =>
  inRequestContext(() => getRpcServer("testnet")._getLedgerEntries(KEY)).catch((e: unknown) => e);

test("the raw ledger read stays on the request's provider and keeps its extXdr", async () => {
  useProviders(A, B);
  const entry = { key: KEY.toXDR("base64"), xdr: "AAAA", extXdr: "AAAAAA==" };
  const calls = fakeRpc({
    [A]: provider({ result: { entries: [entry], latestLedger: 100 } }),
    [B]: provider(EMPTY_ENTRIES),
  });
  const both = await inRequestContext(async () => {
    const server = getRpcServer("testnet");
    return [await server._getLedgerEntries(KEY), await server._getLedgerEntries(KEY)];
  });
  expect(both).toMatchObject([{ entries: [entry] }, { entries: [entry] }]);
  expect(calls.map((c) => c.host)).toEqual([A, A, A]);
});

test("a raw ledger read the provider fails is a typed outage, and one short Retry-After is retried", async () => {
  let lone = useLoneProvider();
  fakeRpc({ [lone]: provider({ status: 503 }) });
  expect(await readRawEntries()).toMatchObject({ kind: "unavailable" });

  lone = useLoneProvider();
  const calls = fakeRpc({ [lone]: scripted("getLedgerEntries", ASKS_SHORT_WAIT, EMPTY_ENTRIES) });
  expect(await readRawEntries()).toMatchObject({ entries: [] });
  expect(hostsOf(calls, "getLedgerEntries")).toEqual([lone, lone]);
});

const PACED_CALLS = 4;
const PACED_WINDOW_MS = 150;
let pacedProviders = 0;

/** A primary with a rate limit, new for every test so none waits for the places of another. */
function usePacedProvider(): string {
  const domain = `paced-${++pacedProviders}.test`;
  RPC_RATE_LIMITS[domain] = { calls: PACED_CALLS, windowMs: PACED_WINDOW_MS };
  const url = `https://rpc.${domain}`;
  useProviders(url, B);
  return url;
}

function busiestWindow(calls: Call[]): number {
  return Math.max(
    ...calls.map(
      ({ at }) => calls.filter((c) => c.at >= at && c.at < at + PACED_WINDOW_MS - 5).length
    )
  );
}

const readTogether = (reads: number): Promise<unknown[]> =>
  Promise.all(Array.from({ length: reads }, () => getRpcServer("testnet").getLedgerEntries(KEY)));

test("reads and simulations together stay inside the provider's rate limit", async () => {
  const host = usePacedProvider();
  const calls = fakeRpc({ [host]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  const waited = await inRequestContext(async () => {
    const simulations = Array.from({ length: 4 }, () =>
      getRpcServer("testnet").simulateTransaction(signedTransaction())
    );
    await Promise.all([readTogether(6), ...simulations]);
    return currentUpstreamMs()?.get("rpc.paced");
  });
  // The probe that pinned the provider took a turn as well.
  expect(calls.map((c) => c.host)).toEqual(Array(11).fill(host));
  expect(busiestWindow(calls)).toBe(PACED_CALLS);
  expect(waited).toBeGreaterThan(PACED_WINDOW_MS);
});

test("a lone provider is kept inside its rate limit as well", async () => {
  const origin = useLoneProvider();
  const { hostname } = new URL(origin);
  RPC_RATE_LIMITS[hostname] = { calls: PACED_CALLS, windowMs: PACED_WINDOW_MS };
  try {
    const calls = fakeRpc({ [origin]: provider(EMPTY_ENTRIES) });
    await inRequestContext(() => readTogether(2 * PACED_CALLS));
    expect(calls).toHaveLength(2 * PACED_CALLS);
    expect(busiestWindow(calls)).toBe(PACED_CALLS);
  } finally {
    delete RPC_RATE_LIMITS[hostname];
  }
});

test("a request with one read does not wait behind another request's many", async () => {
  const host = usePacedProvider();
  const calls = fakeRpc({ [host]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  const many = inRequestContext(() => readTogether(5 * PACED_CALLS));
  await Bun.sleep(20);
  await inRequestContext(() => getRpcServer("testnet").getNetwork());
  await many;
  const methods = calls.map((c) => c.method);
  expect(methods.indexOf("getNetwork")).toBeLessThan(methods.length / 2);
  expect(busiestWindow(calls)).toBe(PACED_CALLS);
});

test("a provider with no rate limit of its own is asked at once", async () => {
  useProviders(A, B);
  const calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  const waited = await inRequestContext(async () => {
    await readTogether(40);
    return currentUpstreamMs()?.has("rpc.paced");
  });
  expect(busiestWindow(calls.filter((c) => c.method === "getLedgerEntries"))).toBe(40);
  expect(waited).toBe(false);
});

test("a send leaves at once while reads wait for their turn", async () => {
  const host = usePacedProvider();
  const calls = fakeRpc({
    [host]: scripted("sendTransaction", {
      result: { status: "PENDING", hash: "ab".repeat(32), latestLedger: 100 },
    }),
    [B]: provider(EMPTY_ENTRIES),
  });
  await inRequestContext(async () => {
    const reads = readTogether(3 * PACED_CALLS);
    await Bun.sleep(20);
    const asked = calls.length;
    await getRpcServer("testnet").sendTransaction(signedTransaction());
    expect(calls.map((c) => c.method).indexOf("sendTransaction")).toBe(asked);
    await reads;
  });
});

test("a read whose deadline passes while it waits is a typed timeout and is never sent", async () => {
  const host = usePacedProvider();
  const calls = fakeRpc({ [host]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  const failure = await inRequestContext(
    () => readTogether(3 * PACED_CALLS),
    PACED_WINDOW_MS / 2
  ).catch((e: unknown) => e);
  expect(failure).toMatchObject({ kind: "timeout" });
  await Bun.sleep(2 * PACED_WINDOW_MS);
  expect(calls).toHaveLength(PACED_CALLS);
});

test("a read made again after its connection broke waits for its turn like any other", async () => {
  const host = usePacedProvider();
  const answers = scripted(
    "getLedgerEntries",
    ...Array<Reply>(PACED_CALLS).fill(CUT),
    EMPTY_ENTRIES
  );
  const calls = fakeRpc({ [host]: answers, [B]: provider(EMPTY_ENTRIES) });
  await inRequestContext(() => readTogether(PACED_CALLS));
  expect(hostsOf(calls, "getLedgerEntries")).toEqual(Array(2 * PACED_CALLS).fill(host));
  expect(busiestWindow(calls)).toBe(PACED_CALLS);
});

test("the wait for its turn does not count against a read whose connection then breaks at once", async () => {
  const host = usePacedProvider();
  const first = Array<Reply>(PACED_CALLS).fill(EMPTY_ENTRIES);
  const calls = fakeRpc({
    [host]: scripted("getLedgerEntries", ...first, CUT, EMPTY_ENTRIES),
    [B]: provider(EMPTY_ENTRIES),
  });
  setSystemTime(new Date());
  await inRequestContext(async () => {
    const reads = readTogether(PACED_CALLS + 1);
    await Bun.sleep(20);
    setSystemTime(Date.now() + CUT_WITHIN_MS + 1);
    await reads;
  });
  setSystemTime();
  expect(hostsOf(calls, "getLedgerEntries")).toEqual(Array(PACED_CALLS + 2).fill(host));
});

test("a read through the Blend SDK waits for its turn, and one turned away is asked once more", async () => {
  const host = usePacedProvider();
  const calls = fakeRpc({ [host]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  const refusals = [
    { response: { status: 429, headers: new Headers({ "Retry-After": "0.01" }) } },
    { code: -32004, message: "preflight queue full; retry later" },
  ];
  for (const refusal of refusals) {
    const started: number[] = [];
    const seen = await inRequestContext(async () => {
      // The probe and these reads leave no room for the three calls below.
      const reads = readTogether(PACED_CALLS - 1);
      await Bun.sleep(20);
      const read = readWithBlendSdk(
        "testnet",
        async (sdk) => {
          started.push(performance.now());
          if (started.length === 1) throw refusal;
          return sdk.rpc;
        },
        3
      );
      await reads;
      return read;
    });
    expect(seen).toBe(host);
    expect(started).toHaveLength(2);
    expect(started[0]! - calls.at(-1)!.at).toBeGreaterThan(PACED_WINDOW_MS - 5);
  }
});

test("a read through the Blend SDK whose connection breaks is run once more", async () => {
  useLoneProvider();
  const cut = Object.assign(new Error("fetch failed"), { isAxiosError: true });
  for (const [breaks, outcome, runs] of [
    [1, "read", 2],
    [2, cut, 2],
  ] as const) {
    let run = 0;
    const read = inRequestContext(() =>
      readWithBlendSdk("testnet", () =>
        ++run <= breaks ? Promise.reject(cut) : Promise.resolve("read")
      )
    );
    expect(await read.catch((e: unknown) => e)).toBe(outcome);
    expect(run).toBe(runs);
  }
});

test("its wait for a turn does not count against a Blend read whose connection then breaks", async () => {
  const host = usePacedProvider();
  fakeRpc({ [host]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
  setSystemTime(new Date());
  let run = 0;
  const read = inRequestContext(async () => {
    const reads = readTogether(PACED_CALLS - 1);
    await Bun.sleep(20);
    const blend = readWithBlendSdk(
      "testnet",
      () =>
        ++run === 1
          ? Promise.reject(Object.assign(new Error("fetch failed"), { isAxiosError: true }))
          : Promise.resolve("read"),
      3
    );
    setSystemTime(Date.now() + CUT_WITHIN_MS + 1);
    await reads;
    return blend;
  });
  expect(await read).toBe("read");
});

test("a limit covers every host of its provider and no other domain", () => {
  const gateway = rpcRateLimit("soroban-rpc.mainnet.stellar.gateway.fm");
  expect(gateway).not.toBeNull();
  expect(rpcRateLimit("soroban-rpc.testnet.stellar.gateway.fm")).toBe(gateway);
  for (const host of ["soroban-testnet.stellar.org", "notgateway.fm", "gateway.fm.example"]) {
    expect(rpcRateLimit(host)).toBeNull();
  }
});
