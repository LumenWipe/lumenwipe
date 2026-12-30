import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { inRequestContext } from "../support/request-context";
import {
  REQUEST_DEADLINE_MS,
  RPC_REFUSED_RETRY_MS,
  SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS,
} from "@/config/constants";
import { RPC_FALLBACKS, RPC_HEADERS, RPC_URLS } from "@/config/networks";
import { RPC_RATE_LIMITS, rpcRateLimit } from "@/config/rpc-limits";
import { currentUpstreamMs } from "@/common/request-context";
import { readWithBlendSdk } from "@/lib/blend-sdk";
import { mapDomainError, PLAN_ERRORS, UPSTREAM_ERRORS } from "@/lib/close-api/domain-errors";
import { getRpcServer, readLatestLedger, resetRpcProviders } from "@/lib/stellar/rpc";
import { providerFailoverCount, resetProviderFailoverCount } from "@/lib/stellar/provider-failover";
import { submitAndWait } from "@/lib/stellar/submit";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { drainUpstreamCounts } from "@/lib/stellar/upstream-metrics";
import { fakeFetch } from "../support/fetch";
import { ReadStatusRecorder } from "../support/read-status";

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
  | { throws: Error }
  | { raw: () => ConstructorParameters<typeof Response>[0] };
type Handler = (method: string) => Reply;

interface Call {
  host: string;
  method: string;
  at: number;
}

function fakeRpc(hosts: Record<string, Handler>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = fakeFetch(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const { method } = JSON.parse(String(init?.body)) as { method: string };
    calls.push({ host: url.origin, method, at: performance.now() });
    const reply = hosts[url.origin]!(method);
    if ("throws" in reply) throw reply.throws;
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

test("a JSON-RPC error and a 4xx are the provider's answer: passed through, no cooldown", async () => {
  for (const answer of [{ rpcError: "invalid key" }, { status: 400 }] as Reply[]) {
    const lone = useLoneProvider();
    fakeRpc({ [lone]: provider(answer) });
    const failure = await readEntries();
    expect(failure).toBeDefined();
    expect(failure).not.toBeInstanceOf(UpstreamError);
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

test("a timeout is typed but starts no cooldown", async () => {
  useProviders(A, B);
  const timeout = new DOMException("The operation timed out.", "TimeoutError");
  fakeRpc({ [A]: provider({ throws: timeout }), [B]: provider(EMPTY_ENTRIES) });
  expect(await readEntries()).toMatchObject({ kind: "timeout" });
  const calls = fakeRpc({ [A]: provider(EMPTY_ENTRIES), [B]: provider(EMPTY_ENTRIES) });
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

test("a send refused with a short Retry-After is sent once", async () => {
  for (const setup of [useLoneProvider, () => (useProviders(A, B), A)]) {
    const host = setup();
    const calls = fakeRpc({
      [host]: scripted("sendTransaction", ASKS_SHORT_WAIT, EMPTY_ENTRIES),
      [B]: provider(EMPTY_ENTRIES),
    });
    await inRequestContext(() =>
      getRpcServer("testnet").sendTransaction(signedTransaction())
    ).catch((e: unknown) => e);
    expect(hostsOf(calls, "sendTransaction")).toEqual([host]);
  }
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

const simulated = (error: string): Reply => ({ result: { latestLedger: 100, error } });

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

test("a limit covers every host of its provider and no other domain", () => {
  const gateway = rpcRateLimit("soroban-rpc.mainnet.stellar.gateway.fm");
  expect(gateway).not.toBeNull();
  expect(rpcRateLimit("soroban-rpc.testnet.stellar.gateway.fm")).toBe(gateway);
  for (const host of ["soroban-testnet.stellar.org", "notgateway.fm", "gateway.fm.example"]) {
    expect(rpcRateLimit(host)).toBeNull();
  }
});
