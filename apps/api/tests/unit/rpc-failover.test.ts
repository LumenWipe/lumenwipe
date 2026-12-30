import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { rpc } from "@stellar/stellar-sdk";
import { inRequestContext } from "../support/request-context";
import {
  failedTransaction,
  healthAnswer,
  latestLedger as parsedLatestLedger,
  missingTransaction,
  successfulTransaction,
} from "../support/rpc-fixtures";
import { fakeRpcServer } from "../support/rpc-server";
import { RPC_FALLBACKS, RPC_HEADERS, RPC_URLS } from "@/config/networks";
import { blendSdkNetwork } from "@/lib/blend-sdk";
import {
  getRpcServer,
  nextRpcServer,
  pinnedRpcProvider,
  pinRpcProvider,
  readLatestLedger,
  requestLedger,
  resetRpcProviders,
  rpcReferenceLedger,
} from "@/lib/stellar/rpc";
import { providerFailoverCount, resetProviderFailoverCount } from "@/lib/stellar/provider-failover";
import { submitAndWait, type SubmitClock } from "@/lib/stellar/submit";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { TxSubmitError } from "@/lib/utils/errors";
import { fakeFetch } from "../support/fetch";
import { unhandledDuring } from "../support/unhandled-rejections";

const A = "https://rpc-a.test";
const B = "https://rpc-b.test";
const C = "https://rpc-c.test";

// All-zero bytes are a valid header and a valid empty v0 close meta; the probe reads neither.
const HEADER_XDR = Buffer.alloc(4 + 32 + 48 + 32 + 32 + 4 + 8 + 8 + 4 + 8 + 4 + 4 + 4 + 128 + 4);
const META_XDR = Buffer.alloc(4 + 32 + HEADER_XDR.length + 4 + 32 + 4 + 4 + 4 + 4);

function latestLedger(sequence: number, ageSeconds = 1) {
  return {
    id: "synthetic",
    sequence,
    protocolVersion: 23,
    closeTime: String(Math.floor(Date.now() / 1000) - ageSeconds),
    headerXdr: HEADER_XDR.toString("base64"),
    metadataXdr: META_XDR.toString("base64"),
  };
}

interface Call {
  host: string;
  method: string;
  headers: Headers;
}

type Handler = (method: string) => unknown;

/** An injected fetch speaking JSON-RPC; a handler that throws is a dead provider. */
function fakeRpc(hosts: Record<string, Handler>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = fakeFetch(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const { method } = JSON.parse(String(init?.body)) as { method: string };
    calls.push({ host: url.origin, method, headers: new Headers(init?.headers) });
    const result = hosts[url.origin]!(method);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  return calls;
}

const dead: Handler = () => {
  throw new Error("connection refused");
};

function health(sequence: number, ageSeconds = 1) {
  return {
    status: "healthy",
    latestLedger: sequence,
    latestLedgerCloseTime: String(Math.floor(Date.now() / 1000) - ageSeconds),
  };
}

const NETWORK = { passphrase: "Test SDF Network ; September 2015", protocolVersion: 23 };

/** Fresh on the probe; `getNetwork` stands in for any other read. */
const alive =
  (sequence: number, ageSeconds = 1): Handler =>
  (method) => {
    if (method === "getHealth") return health(sequence, ageSeconds);
    if (method === "getLatestLedger") return latestLedger(sequence, ageSeconds);
    return NETWORK;
  };

const realFetch = globalThis.fetch;
const realPrimary = RPC_URLS.testnet;
const realFallbacks = RPC_FALLBACKS.testnet;
const realHeaders = RPC_HEADERS.testnet;

beforeEach(() => {
  resetRpcProviders();
  resetProviderFailoverCount();
  RPC_URLS.testnet = A;
  RPC_FALLBACKS.testnet = [{ url: B, headers: {} }];
});

afterEach(() => {
  globalThis.fetch = realFetch;
  RPC_URLS.testnet = realPrimary;
  RPC_FALLBACKS.testnet = realFallbacks;
  RPC_HEADERS.testnet = realHeaders;
});

const hostsOf = (calls: Call[], method: string): string[] =>
  calls.filter((c) => c.method === method).map((c) => c.host);

test("with the first URL failing, a read succeeds against the second", async () => {
  const calls = fakeRpc({ [A]: dead, [B]: alive(100) });
  const network = await inRequestContext(() => getRpcServer("testnet").getNetwork());
  expect(network.passphrase).toBe(NETWORK.passphrase);
  expect(hostsOf(calls, "getNetwork")).toEqual([B]);
  expect(providerFailoverCount()).toBe(1);
});

test("with every URL failing, the caller gets the typed unavailable", async () => {
  fakeRpc({ [A]: dead, [B]: dead });
  const failure = await inRequestContext(() => getRpcServer("testnet").getNetwork()).catch(
    (e: unknown) => e
  );
  expect(failure).toBeInstanceOf(UpstreamError);
  expect(failure).toMatchObject({ kind: "unavailable" });
});

test("a provider whose newest ledger is old is passed over; a recent one is pinned", async () => {
  const calls = fakeRpc({ [A]: alive(90, 45), [B]: alive(100, 25) });
  const pin = await inRequestContext(() => pinRpcProvider("testnet"));
  expect(pin).toMatchObject({ endpoint: { url: B }, latest: { sequence: 100 } });
  expect(hostsOf(calls, "getHealth")).toEqual([A, B]);
});

test("a ledger with no readable close time cannot prove a provider is fresh", async () => {
  fakeRpc({
    [A]: (method) =>
      method === "getHealth"
        ? { ...health(90), latestLedgerCloseTime: "not-a-time" }
        : { ...latestLedger(90), closeTime: "not-a-time" },
    [B]: alive(100),
  });
  expect((await inRequestContext(() => pinRpcProvider("testnet"))).endpoint.url).toBe(B);
});

test("the pin holds for the whole request: a primary dying mid-request is not failed over", async () => {
  let primaryDead = false;
  const primary: Handler = (method) => {
    if (primaryDead) throw new Error("connection refused");
    return alive(100)(method);
  };
  const calls = fakeRpc({ [A]: primary, [B]: alive(100) });
  await inRequestContext(async () => {
    const server = getRpcServer("testnet");
    await Promise.all([server.getNetwork(), server.getNetwork()]);
    primaryDead = true;
    await expect(server.getNetwork()).rejects.toMatchObject({ kind: "unavailable" });
  });
  expect(hostsOf(calls, "getHealth")).toEqual([A]);
  expect(hostsOf(calls, "getNetwork")).toEqual([A, A, A, A]);
});

test("a pinned round reads its latest ledger and everything else from the pinned provider", async () => {
  const withoutCloseTime: Handler = (method) =>
    method === "getHealth" ? { status: "healthy", latestLedger: 101 } : alive(101)(method);
  for (const pinned of [alive(100), withoutCloseTime]) {
    const calls = fakeRpc({ [A]: alive(90, 45), [B]: pinned });
    const latest = await inRequestContext(async () => {
      const server = getRpcServer("testnet");
      await pinRpcProvider("testnet");
      const [ledger] = await Promise.all([readLatestLedger(server), server.getNetwork()]);
      return ledger;
    });
    expect(latest.sequence).toBe(pinned === withoutCloseTime ? 101 : 100);
    expect(calls.filter((c) => c.host === A).map((c) => c.method)).toEqual(["getHealth"]);
    expect(hostsOf(calls, "getNetwork")).toEqual([B]);
  }
});

test("each request settles its own provider", async () => {
  const calls = fakeRpc({ [A]: alive(100), [B]: alive(100) });
  await inRequestContext(() => getRpcServer("testnet").getNetwork());
  await inRequestContext(() => getRpcServer("testnet").getNetwork());
  expect(hostsOf(calls, "getHealth")).toEqual([A, A]);
});

test("outside a request the primary is used, with no probe", async () => {
  const calls = fakeRpc({ [A]: alive(100), [B]: alive(100) });
  expect(await pinRpcProvider("testnet")).toMatchObject({ endpoint: { url: A }, latest: null });
  await getRpcServer("testnet").getNetwork();
  expect(hostsOf(calls, "getHealth")).toEqual([]);
  expect(hostsOf(calls, "getNetwork")).toEqual([A]);
});

test("a one-entry list probes nothing and keeps its singleton", async () => {
  RPC_FALLBACKS.testnet = [];
  const send = spyOn(rpc.Server.prototype, "getHealth").mockResolvedValue({
    status: "healthy",
    latestLedger: 1,
    ledgerRetentionWindow: 17_280,
    oldestLedger: 1,
  });
  const latest = spyOn(rpc.Server.prototype, "getLatestLedger");
  try {
    const server = await inRequestContext(async () => {
      const shared = getRpcServer("testnet");
      await shared.getHealth();
      return shared;
    });
    expect(server).toBe(getRpcServer("testnet"));
    expect(await inRequestContext(() => pinRpcProvider("testnet"))).toMatchObject({ latest: null });
    expect(send).toHaveBeenCalledTimes(1);
    expect(latest).not.toHaveBeenCalled();
    expect(providerFailoverCount()).toBe(0);
  } finally {
    send.mockRestore();
    latest.mockRestore();
  }
});

test("each provider gets its own headers and no other's", async () => {
  RPC_HEADERS.testnet = { "x-primary-key": "synthetic-a" };
  RPC_FALLBACKS.testnet = [{ url: B, headers: { "x-fallback-key": "synthetic-b" } }];
  const calls = fakeRpc({ [A]: dead, [B]: alive(100) });
  await inRequestContext(() => getRpcServer("testnet").getNetwork());
  const onA = calls.filter((c) => c.host === A);
  const onB = calls.filter((c) => c.host === B);
  expect(onA.length).toBeGreaterThan(0);
  expect(onB.length).toBeGreaterThan(0);
  for (const call of onA) expect(call.headers.get("x-primary-key")).toBe("synthetic-a");
  for (const call of onB) {
    expect(call.headers.get("x-primary-key")).toBeNull();
    expect(call.headers.get("x-fallback-key")).toBe("synthetic-b");
  }
});

test("the Blend SDK sees the pinned URL with that provider's headers once the pin settled", async () => {
  RPC_HEADERS.testnet = { "x-primary-key": "synthetic-a" };
  RPC_FALLBACKS.testnet = [{ url: B, headers: { "x-fallback-key": "synthetic-b" } }];
  fakeRpc({ [A]: dead, [B]: alive(100) });
  const network = await inRequestContext(async () => {
    expect(blendSdkNetwork("testnet").rpc).toBe(A);
    await pinRpcProvider("testnet");
    return blendSdkNetwork("testnet");
  });
  expect(network.rpc).toBe(B);
  expect(network.opts?.headers).toEqual({ "x-fallback-key": "synthetic-b" });
});

test("the reference ledger is the pin's, or a read on a lone provider", async () => {
  const calls = fakeRpc({ [A]: dead, [B]: alive(100) });
  expect(await inRequestContext(() => rpcReferenceLedger("testnet"))).toBe(100);
  expect(hostsOf(calls, "getHealth")).toEqual([A, A, B]);
  expect(hostsOf(calls, "getLatestLedger")).toEqual([]);

  RPC_FALLBACKS.testnet = [];
  const health = spyOn(rpc.Server.prototype, "getHealth");
  const latest = spyOn(rpc.Server.prototype, "getLatestLedger");
  try {
    health.mockResolvedValueOnce(healthAnswer(55));
    expect(await rpcReferenceLedger("testnet")).toBe(55);
    health.mockResolvedValueOnce(Object.assign(healthAnswer(56), { latestLedgerCloseTime: "" }));
    latest.mockResolvedValueOnce(parsedLatestLedger(56));
    expect(await rpcReferenceLedger("testnet")).toBe(56);
    health.mockRejectedValueOnce(new Error("down"));
    await expect(rpcReferenceLedger("testnet")).rejects.toBeInstanceOf(UpstreamError);
  } finally {
    health.mockRestore();
    latest.mockRestore();
  }
});

test("every caller of one request shares the ledger its probe saw", async () => {
  const calls = fakeRpc({ [A]: alive(100), [B]: alive(200) });
  const [first, second, reference] = await inRequestContext(() =>
    Promise.all([requestLedger("testnet"), requestLedger("testnet"), rpcReferenceLedger("testnet")])
  );
  expect([first.sequence, second.sequence, reference]).toEqual([100, 100, 100]);
  expect(hostsOf(calls, "getHealth")).toEqual([A]);
});

test("on a lone provider one request reads the ledger once, and again only if that read failed", async () => {
  RPC_FALLBACKS.testnet = [];
  const health = spyOn(rpc.Server.prototype, "getHealth");
  try {
    health.mockRejectedValueOnce(new Error("connection refused"));
    health.mockResolvedValueOnce(healthAnswer(300));
    health.mockResolvedValueOnce(healthAnswer(301));
    await inRequestContext(async () => {
      await expect(requestLedger("testnet")).rejects.toThrow("connection refused");
      const shared = await Promise.all([requestLedger("testnet"), requestLedger("testnet")]);
      const later = await requestLedger("testnet");
      expect([...shared, later].map((l) => l.sequence)).toEqual([300, 300, 300]);
    });
    expect(health).toHaveBeenCalledTimes(2);
    expect((await inRequestContext(() => requestLedger("testnet"))).sequence).toBe(301);
  } finally {
    health.mockRestore();
  }
});

test("the ledger one request shares is each network's own", async () => {
  RPC_FALLBACKS.testnet = [];
  const fallbacks = RPC_FALLBACKS.mainnet;
  RPC_FALLBACKS.mainnet = [];
  const health = spyOn(rpc.Server.prototype, "getHealth");
  try {
    health.mockResolvedValueOnce(healthAnswer(300));
    health.mockResolvedValueOnce(healthAnswer(900));
    const [testnet, mainnet] = await inRequestContext(async () => [
      await requestLedger("testnet"),
      await requestLedger("mainnet"),
    ]);
    expect([testnet!.sequence, mainnet!.sequence]).toEqual([300, 900]);
  } finally {
    RPC_FALLBACKS.mainnet = fallbacks;
    health.mockRestore();
  }
});

test("the next provider wraps around from the last, and a lone list has none", async () => {
  RPC_FALLBACKS.testnet = [
    { url: B, headers: {} },
    { url: C, headers: {} },
  ];
  fakeRpc({ [A]: dead, [B]: dead, [C]: alive(100) });
  await inRequestContext(async () => {
    expect(nextRpcServer("testnet")!.serverURL.toString()).toContain("rpc-b.test");
    await pinRpcProvider("testnet");
    expect(pinnedRpcProvider("testnet").url).toBe(C);
    expect(nextRpcServer("testnet")!.serverURL.toString()).toContain("rpc-a.test");
  });
  RPC_FALLBACKS.testnet = [];
  expect(nextRpcServer("testnet")).toBeNull();
});

const pastDeadline = async <T>(call: () => Promise<T>): Promise<unknown> =>
  inRequestContext(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return call().catch((e: unknown) => e);
  }, 1);

test("a call rejecting after the deadline passed is a typed timeout, on a lone provider", async () => {
  RPC_FALLBACKS.testnet = [];
  const health = spyOn(rpc.Server.prototype, "getHealth").mockRejectedValue(new Error("down"));
  try {
    let failure: unknown;
    const unhandled = await unhandledDuring(async () => {
      failure = await pastDeadline(() => getRpcServer("testnet").getHealth());
    });
    expect(failure).toBeInstanceOf(UpstreamError);
    expect(failure).toMatchObject({ kind: "timeout" });
    expect(health).toHaveBeenCalledTimes(1);
    expect(unhandled).toEqual([]);
  } finally {
    health.mockRestore();
  }
});

test("a rejected pin after the deadline passed is a typed timeout, with a list", async () => {
  fakeRpc({ [A]: dead, [B]: dead });
  let failure: unknown;
  const unhandled = await unhandledDuring(async () => {
    failure = await pastDeadline(() => getRpcServer("testnet").getHealth());
  });
  expect(failure).toBeInstanceOf(UpstreamError);
  expect(failure).toMatchObject({ kind: "timeout" });
  expect(unhandled).toEqual([]);
});

const SOURCE = Keypair.random();

function signedXdr(): string {
  const tx = new TransactionBuilder(new Account(SOURCE.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "200" }))
    .setTimeout(30)
    .build();
  tx.sign(SOURCE);
  return tx.toXDR();
}

/** Counts submit traffic per provider across every server instance. */
function submitSpies(afterSend: () => rpc.Api.GetTransactionResponse) {
  const sends: string[] = [];
  const lookups: string[] = [];
  const send = spyOn(rpc.Server.prototype, "sendTransaction").mockImplementation(function (
    this: rpc.Server
  ) {
    sends.push(this.serverURL.toString());
    return Promise.reject(new Error("socket hang up"));
  });
  const lookup = spyOn(rpc.Server.prototype, "getTransaction").mockImplementation(function (
    this: rpc.Server
  ) {
    lookups.push(this.serverURL.toString());
    return Promise.resolve(sends.length === 0 ? missingTransaction() : afterSend());
  });
  return {
    sends,
    lookups,
    restore: () => {
      send.mockRestore();
      lookup.mockRestore();
    },
  };
}

const instantClock = (): SubmitClock => {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };
};

test("a failed send is never replayed: one send anywhere, one by-hash look at the next provider", async () => {
  fakeRpc({ [A]: alive(100), [B]: alive(100) });
  const spies = submitSpies(() => missingTransaction());
  try {
    await expect(
      inRequestContext(() =>
        submitAndWait(signedXdr(), "testnet", undefined, undefined, undefined, instantClock())
      )
    ).rejects.toThrow("socket hang up");
    expect(spies.sends).toEqual([`${A}/`]);
    expect(spies.lookups.filter((url) => url === `${B}/`)).toHaveLength(1);
    expect(spies.lookups.at(-1)).toBe(`${B}/`);
  } finally {
    spies.restore();
  }
});

test("the by-hash look turning up a success reports the success", async () => {
  fakeRpc({ [A]: alive(100), [B]: alive(100) });
  const spies = submitSpies(() => successfulTransaction({ ledger: 321 }));
  try {
    const result = await inRequestContext(() => submitAndWait(signedXdr(), "testnet"));
    expect(result.ledger).toBe(321);
    expect(spies.sends).toHaveLength(1);
  } finally {
    spies.restore();
  }
});

test("the by-hash look turning up a failure reports a rejection", async () => {
  fakeRpc({ [A]: alive(100), [B]: alive(100) });
  const spies = submitSpies(() => failedTransaction({ ledger: 321 }));
  try {
    await expect(
      inRequestContext(() => submitAndWait(signedXdr(), "testnet"))
    ).rejects.toBeInstanceOf(TxSubmitError);
    expect(spies.sends).toHaveLength(1);
  } finally {
    spies.restore();
  }
});

test("a by-hash look that itself fails leaves the original error", async () => {
  const server = fakeRpcServer({
    getTransaction: async () => missingTransaction(),
    sendTransaction: async () => {
      throw new Error("socket hang up");
    },
  });
  const failing = fakeRpcServer({
    getTransaction: async () => {
      throw new Error("also down");
    },
  });
  await expect(
    submitAndWait(
      signedXdr(),
      "testnet",
      undefined,
      () => server,
      () => failing,
      instantClock()
    )
  ).rejects.toThrow("socket hang up");
});

test("a one-entry list reads the only provider by hash and never replays the send", async () => {
  RPC_FALLBACKS.testnet = [];
  const spies = submitSpies(() => successfulTransaction({ ledger: 1 }));
  try {
    const result = await submitAndWait(signedXdr(), "testnet");
    expect(result.ledger).toBe(1);
    expect(spies.sends).toHaveLength(1);
    expect(spies.lookups).toHaveLength(2);
  } finally {
    spies.restore();
  }
});
