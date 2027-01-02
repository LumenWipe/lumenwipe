import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { AsyncResource } from "node:async_hooks";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import {
  currentDeadline,
  currentProviderPins,
  currentRequestId,
  currentSensitiveLiterals,
  currentUpstreamCalls,
  currentUpstreamMs,
  isBuildingNothing,
  isRequestOver,
  runBuildingNothing,
  shareWork,
} from "@/common/request-context";
import { RPC_SIMULATE_TIMEOUT_MS } from "@/config/constants";
import { PATH_ROUTING_API_URLS, RPC_FALLBACKS, RPC_HEADERS, RPC_URLS } from "@/config/networks";
import { RPC_RATE_LIMITS } from "@/config/rpc-limits";
import { getAccountState } from "@/lib/stellar/account-state";
import {
  getRpcServer,
  pinRpcProvider,
  recentLedger,
  requestLedger,
  resetRpcProviders,
} from "@/lib/stellar/rpc";
import {
  defaultSorobanTokensDeps,
  discoverSorobanTokens,
  EVENTS_LEDGERS,
  RECENT_LEDGER_MARGIN,
  startTokenReads,
} from "@/lib/stellar/soroban-tokens";
import { fakeFetch } from "../support/fetch";
import { inRequestContext } from "../support/request-context";
import { unhandledDuring } from "../support/unhandled-rejections";

// A request asks its RPC provider for its health before anything else. These are about the reads
// that leave before that answer is back.

const A = "https://rpc-a.test";
const B = "https://rpc-b.test";
const LATEST = 50_000;
const ACCOUNT = Keypair.random().publicKey();
const keyOf = (): xdr.LedgerKey =>
  xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.random().xdrAccountId() }));
const KEY = keyOf();

interface Call {
  host: string;
  method: string;
  params?: Record<string, unknown>;
}

/** What a provider answers a method with: a JSON-RPC result, or a whole response. */
type Handler = (method: string) => unknown;

/** Providers speaking JSON-RPC, one for each host. Every other host has nothing. */
function fakeRpc(hosts: Record<string, Handler>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = fakeFetch(async (url, init) => {
    const host = new URL(url).origin;
    const handler = hosts[host];
    if (!handler) return new Response(null, { status: 404 });
    const { method, params } = JSON.parse(String(init?.body)) as Omit<Call, "host">;
    calls.push({ host, method, params });
    const result = await handler(method);
    return result instanceof Response ? result : Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  return calls;
}

/** Answers the probe as `probed` and every other method as `read`. */
const provider =
  (probed: { ledger: number; age?: number }, read: () => unknown): Handler =>
  (method) =>
    method === "getHealth"
      ? {
          status: "healthy",
          latestLedger: probed.ledger,
          latestLedgerCloseTime: String(Math.floor(Date.now() / 1000) - (probed.age ?? 1)),
        }
      : read();

const answerAt = (ledger: number) => ({
  entries: [],
  events: [],
  cursor: "",
  latestLedger: ledger,
});

const well = provider({ ledger: LATEST }, () => answerAt(LATEST));
/** Too old for a probe, though its reads look recent. */
const behind = provider({ ledger: LATEST - 9, age: 45 }, () => answerAt(LATEST - 1));

/** Names a wait so short that the one retry costs the test nothing. */
const refused = (): Response =>
  new Response("busy", { status: 429, headers: { "Retry-After": "0.01" } });

/** Holds back the answer to a provider's probe, and to nothing else, until it is released. */
function held(handler: Handler): { handler: Handler; release: () => void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return {
    release: resolve,
    handler: async (method) => {
      if (method === "getHealth") await promise;
      return handler(method);
    },
  };
}

const settle = (): Promise<void> => Bun.sleep(5);

const probesOf = (calls: Call[]): string[] =>
  calls.filter(({ method }) => method === "getHealth").map(({ host }) => host);
const readsOf = (calls: Call[]): string[] =>
  calls.filter(({ method }) => method !== "getHealth").map(({ host }) => host);

const read = (key = KEY) => getRpcServer("testnet").getLedgerEntries(key);
const probe = () => inRequestContext(() => pinRpcProvider("testnet"));
const showing = <T>(run: () => Promise<T>): Promise<T> =>
  inRequestContext(() => runBuildingNothing(run));

function useProviders(...urls: string[]): void {
  RPC_URLS.testnet = urls[0]!;
  RPC_FALLBACKS.testnet = urls.slice(1).map((url) => ({ url, headers: {} }));
}

/** An earlier request found each of these well. Later ones ask them in this order. */
async function foundWell(...urls: string[]): Promise<void> {
  fakeRpc(Object.fromEntries(urls.map((url) => [url, well])));
  for (const url of urls) {
    useProviders(url, ...urls.filter((other) => other !== url));
    await probe();
  }
  useProviders(...urls);
}

function signedTransaction(): Transaction {
  const signer = Keypair.random();
  const tx = new TransactionBuilder(new Account(signer.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
    .setTimeout(0)
    .build();
  tx.sign(signer);
  return tx;
}

const real = {
  fetch: globalThis.fetch,
  primary: RPC_URLS.testnet,
  fallbacks: RPC_FALLBACKS.testnet,
  headers: RPC_HEADERS.testnet,
  horizon: PATH_ROUTING_API_URLS.testnet,
};

beforeEach(() => {
  resetRpcProviders();
  RPC_HEADERS.testnet = {};
  PATH_ROUTING_API_URLS.testnet = "https://horizon.test";
  useProviders(A, B);
});

afterEach(() => {
  resetRpcProviders();
  setSystemTime();
  globalThis.fetch = real.fetch;
  RPC_URLS.testnet = real.primary;
  RPC_FALLBACKS.testnet = real.fallbacks;
  RPC_HEADERS.testnet = real.headers;
  PATH_ROUTING_API_URLS.testnet = real.horizon;
});

test("a read leaves beside the probe, and its answer is the one the caller gets", async () => {
  for (const comes of ["before the probe is back", "after it"]) {
    await foundWell(A, B);
    const answered = Promise.withResolvers<void>();
    if (comes !== "after it") answered.resolve();
    const { handler, release } = held(
      provider({ ledger: LATEST }, async () => {
        await answered.promise;
        return answerAt(LATEST);
      })
    );
    const calls = fakeRpc({ [A]: handler, [B]: well });
    await showing(async () => {
      const reads = Promise.all([read(), read(keyOf())]);
      await settle();
      expect([comes, readsOf(calls)]).toEqual([comes, [A, A]]);
      release();
      await pinRpcProvider("testnet");
      await settle();
      answered.resolve();
      expect((await reads).map(({ latestLedger }) => latestLedger)).toEqual([LATEST, LATEST]);
    });
    expect([comes, readsOf(calls), probesOf(calls)]).toEqual([comes, [A, A], [A]]);
  }
});

test("once the request has its provider, whatever that one answers counts", async () => {
  await foundWell(A, B);
  const calls = fakeRpc({ [A]: provider({ ledger: LATEST }, () => ({ entries: [] })), [B]: well });
  await showing(async () => {
    await pinRpcProvider("testnet");
    await read();
  });
  expect(readsOf(calls)).toEqual([A]);
});

test("an account read leaves beside the probe, whether or not a transaction is built from it", async () => {
  for (const buildsNothing of [true, false]) {
    await foundWell(A, B);
    const { handler, release } = held(well);
    const calls = fakeRpc({ [A]: handler, [B]: well });
    await inRequestContext(async () => {
      const state = getAccountState(ACCOUNT, "testnet", { buildsNothing }).catch(() => undefined);
      await settle();
      expect([buildsNothing, readsOf(calls).length > 0]).toEqual([buildsNothing, true]);
      release();
      await state;
      await settle();
      expect(readsOf(calls)).toContain(A);
      expect(isBuildingNothing()).toBe(false);
    });
  }
  expect(runBuildingNothing(isBuildingNothing)).toBe(false);
});

test("what builds nothing, or is shared with other requests, is still part of its own", async () => {
  await inRequestContext(async () => {
    for (const current of [
      currentRequestId,
      currentDeadline,
      currentProviderPins,
      currentUpstreamCalls,
      currentUpstreamMs,
      currentSensitiveLiterals,
    ]) {
      expect(current()).toBeDefined();
      expect(runBuildingNothing<unknown>(current)).toBe(current());
      expect(await shareWork<unknown>(async () => current()).join()).toBe(current());
    }
    expect(await shareWork(async () => isRequestOver()).join()).toBe(false);
    for (const run of [runBuildingNothing, <T>(fn: () => T): T => fn()]) {
      const shared = run(() => shareWork(async () => isBuildingNothing()));
      expect(await shared.join()).toBe(run(isBuildingNothing));
    }
  });
});

test("work that has ended is over for what it left running, whoever asks for its result later", async () => {
  await inRequestContext(async () => {
    for (const outcome of [() => "done", () => Promise.reject(new Error("failed"))]) {
      let leftRunning!: () => boolean;
      const shared = shareWork(async () => {
        leftRunning = AsyncResource.bind(isRequestOver);
        return outcome();
      });
      expect(leftRunning()).toBe(false);
      await shared.join().catch(() => undefined);
      expect(leftRunning()).toBe(true);
      await shared.join().catch(() => undefined);
      expect(leftRunning()).toBe(true);
      expect(isRequestOver()).toBe(false);
    }
  });
});

test("a read waits for the probe of a provider that is not known to be well", async () => {
  const timeout = new DOMException("The operation timed out.", "TimeoutError");
  const failing = (failure: () => unknown) => async (): Promise<void> => {
    await foundWell(A, B);
    fakeRpc({ [A]: provider({ ledger: LATEST }, failure), [B]: well });
    await expect(inRequestContext(read)).rejects.toBeDefined();
    // Past the time a provider that refused is left out.
    setSystemTime(Date.now() + 5 * 60_000);
  };
  const earlier = {
    "nobody asked it before": async () => undefined,
    "it failed its last probe": async () => {
      await foundWell(A, B);
      fakeRpc({ [A]: behind, [B]: well });
      await probe();
    },
    "a read of it timed out": failing(() => {
      throw timeout;
    }),
    "it refused a read": failing(refused),
  };
  for (const [why, happened] of Object.entries(earlier)) {
    resetRpcProviders();
    await happened();
    const { handler, release } = held(well);
    const calls = fakeRpc({ [A]: handler, [B]: well });
    await showing(async () => {
      const answer = read();
      await settle();
      expect([why, probesOf(calls), readsOf(calls)]).toEqual([why, [A], []]);
      release();
      await answer;
    });
    expect([why, readsOf(calls)]).toEqual([why, [A]]);
  }
});

test("a provider that was only too busy, or too slow for a request already over, still gets early ones", async () => {
  const busy = { jsonrpc: "2.0", id: 1, error: { code: -32001, message: "processing limit" } };
  const slow = new DOMException("The operation timed out.", "TimeoutError");
  const earlier: Record<string, [() => unknown, deadlineMs?: number]> = {
    busy: [() => Response.json(busy)],
    slow: [() => Bun.sleep(20).then(() => Promise.reject(slow)), 10],
  };
  for (const [why, [fails, deadlineMs]] of Object.entries(earlier)) {
    await foundWell(A, B);
    fakeRpc({ [A]: provider({ ledger: LATEST }, fails), [B]: well });
    await expect(inRequestContext(read, deadlineMs)).rejects.toMatchObject({ kind: "timeout" });
    await Bun.sleep(30);
    const { handler, release } = held(well);
    const calls = fakeRpc({ [A]: handler, [B]: well });
    await showing(async () => {
      const answer = read();
      await settle();
      expect([why, readsOf(calls)]).toEqual([why, [A]]);
      release();
      await answer;
    });
  }
});

test("an answer from a provider the request does not settle on is thrown away", async () => {
  await foundWell(A, B);
  const { handler, release } = held(behind);
  const calls = fakeRpc({ [A]: handler, [B]: well });
  await showing(async () => {
    const answer = read();
    await settle();
    expect(readsOf(calls)).toEqual([A]);
    release();
    expect((await answer).latestLedger).toBe(LATEST);
  });
  expect(readsOf(calls)).toEqual([A, B]);
});

test("while the second provider is probed, reads leave for that one", async () => {
  await foundWell(A, B);
  const { handler, release } = held(well);
  const calls = fakeRpc({ [A]: behind, [B]: handler });
  await showing(async () => {
    const pinned = pinRpcProvider("testnet");
    await settle();
    const answer = read();
    await settle();
    expect(readsOf(calls)).toEqual([B]);
    release();
    expect((await pinned).endpoint.url).toBe(B);
    await answer;
  });
  expect(readsOf(calls)).toEqual([B]);
});

test("once every probe has failed, no read is sent", async () => {
  await foundWell(A, B);
  const calls = fakeRpc({ [A]: behind, [B]: behind });
  await showing(async () => {
    await expect(pinRpcProvider("testnet")).rejects.toMatchObject({ kind: "unavailable" });
    await expect(read()).rejects.toMatchObject({ kind: "unavailable" });
  });
  expect(probesOf(calls)).toEqual([A, B]);
  expect(readsOf(calls)).toEqual([]);
});

test("an early answer counts only when it says it is as recent as a probe asks for", async () => {
  const showsOnly = {
    "newer than the probe's ledger": { first: LATEST + 1, used: true },
    "30 seconds behind": { first: LATEST - 6, used: true },
    "35 seconds behind": { first: LATEST - 7, used: false },
    "no ledger in it": { first: undefined, used: false },
  };
  // What a transaction rests on is never older than what the probe saw, as if it had waited for it.
  const mayBuild = {
    "newer than the probe's ledger": { first: LATEST + 1, used: true },
    "the probe's own": { first: LATEST, used: true },
    "a ledger behind": { first: LATEST - 1, used: false },
    "no ledger in it": { first: undefined, used: false },
  };
  const early = [
    ...Object.entries(showsOnly).map(([what, row]) => ({ what, ...row, asks: showing })),
    ...Object.entries(mayBuild).map(([what, row]) => ({ what, ...row, asks: inRequestContext })),
  ];
  for (const { what, first, used, asks } of early) {
    await foundWell(A, B);
    let asked = 0;
    const answers = (): unknown => {
      if (asked++ > 0) return answerAt(LATEST);
      return first === undefined ? { entries: [] } : answerAt(first);
    };
    const { handler, release } = held(provider({ ledger: LATEST }, answers));
    const calls = fakeRpc({ [A]: handler, [B]: well });
    const { latestLedger } = await asks(async () => {
      const answer = read();
      await settle();
      expect([what, readsOf(calls)]).toEqual([what, [A]]);
      release();
      return answer;
    });
    expect([what, latestLedger]).toEqual([what, used ? first! : LATEST]);
    expect([what, readsOf(calls)]).toEqual([what, used ? [A] : [A, A]]);
  }
});

/** Ways a read fails, and how many requests it makes before it does. */
const failures: Record<string, { failure: () => unknown; requests: number }> = {
  "a server error": {
    failure: () => new Response("starting", { status: 503 }),
    requests: 1,
  },
  "an answer cut short": { failure: () => new Response(null, { status: 200 }), requests: 1 },
  "no connection": {
    failure: () => {
      throw new TypeError("fetch failed");
    },
    requests: 2,
  },
  "no answer in time": {
    failure: () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
    requests: 1,
  },
};

test("a read that fails before its provider passes the probe is made again, and is nobody's failure", async () => {
  for (const [what, { failure, requests }] of Object.entries(failures)) {
    await foundWell(A, B);
    let asked = 0;
    const answers = () => (asked++ < requests ? failure() : answerAt(LATEST));
    const { handler, release } = held(provider({ ledger: LATEST }, answers));
    const calls = fakeRpc({ [A]: handler, [B]: well });
    await showing(async () => {
      const failed = read();
      await settle();
      const next = read();
      await settle();
      expect([what, readsOf(calls)]).toEqual([what, Array(requests + 1).fill(A)]);
      release();
      expect((await failed).latestLedger).toBe(LATEST);
      expect((await next).latestLedger).toBe(LATEST);
    });
    expect([what, readsOf(calls)]).toEqual([what, Array(requests + 2).fill(A)]);

    const later = held(well);
    const next = fakeRpc({ [A]: later.handler, [B]: well });
    await showing(async () => {
      const answer = read();
      await settle();
      expect([what, readsOf(next)]).toEqual([what, [A]]);
      later.release();
      await answer;
    });
  }
});

test("a read that fails once its provider has passed the probe is a failed read, not made again", async () => {
  for (const [what, { failure, requests }] of Object.entries(failures)) {
    resetRpcProviders();
    await foundWell(A, B);
    const answered = Promise.withResolvers<void>();
    const { handler, release } = held(
      provider({ ledger: LATEST }, async () => {
        await answered.promise;
        return failure();
      })
    );
    const calls = fakeRpc({ [A]: handler, [B]: well });
    await showing(async () => {
      const answer = read().then(
        () => "answered",
        () => "failed"
      );
      await settle();
      release();
      await pinRpcProvider("testnet");
      answered.resolve();
      expect([what, await answer]).toEqual([what, "failed"]);
      expect([what, readsOf(calls)]).toEqual([what, Array(requests).fill(A)]);
    });
  }
});

test("an early read whose connection breaks is made again before the probe is back", async () => {
  await foundWell(A, B);
  let asked = 0;
  const answers = () => (asked++ === 0 ? failures["no connection"]!.failure() : answerAt(LATEST));
  const { handler, release } = held(provider({ ledger: LATEST }, answers));
  const calls = fakeRpc({ [A]: handler, [B]: well });
  await showing(async () => {
    const answer = read();
    await settle();
    expect(readsOf(calls)).toEqual([A, A]);
    release();
    expect((await answer).latestLedger).toBe(LATEST);
  });
  expect(readsOf(calls)).toEqual([A, A]);
});

test("a read refused beside the probe is asked once more, and a second refusal is an outage", async () => {
  for (const refusals of [1, 2]) {
    await foundWell(A, B);
    let asked = 0;
    const answers = () => (asked++ < refusals ? refused() : answerAt(LATEST));
    const { handler, release } = held(provider({ ledger: LATEST }, answers));
    const calls = fakeRpc({ [A]: handler, [B]: well });
    const outcome = await showing(async () => {
      const answer = read();
      await settle();
      release();
      return answer;
    }).catch((error: unknown) => error);
    expect(outcome).toMatchObject(
      refusals === 1 ? { latestLedger: LATEST } : { kind: "rate_limited" }
    );
    expect(readsOf(calls)).toEqual([A, A]);

    const next = fakeRpc({ [A]: well, [B]: well });
    await probe();
    expect(probesOf(next)).toEqual([refusals === 1 ? A : B]);
  }
});

test("a refusal is held against the provider the request settled on, not the one asked first", async () => {
  await foundWell(A, B);
  const { handler, release } = held(behind);
  fakeRpc({ [A]: handler, [B]: provider({ ledger: LATEST }, refused) });
  await showing(async () => {
    const answer = read();
    await settle();
    release();
    await expect(answer).rejects.toMatchObject({ kind: "rate_limited" });
  });
  for (const order of [
    [A, B],
    [B, A],
  ]) {
    useProviders(...order);
    const calls = fakeRpc({ [A]: well, [B]: well });
    await probe();
    expect(probesOf(calls)).toEqual([A]);
  }
});

test("an early read that fails on a provider left behind is nobody's failure", async () => {
  await foundWell(A, B);
  const refusing = provider({ ledger: LATEST - 9, age: 45 }, refused);
  const { handler, release } = held(refusing);
  const calls = fakeRpc({ [A]: handler, [B]: well });
  const unhandled = await unhandledDuring(() =>
    showing(async () => {
      const answer = read();
      await settle();
      release();
      expect((await answer).latestLedger).toBe(LATEST);
    })
  );
  expect(unhandled).toEqual([]);
  expect(readsOf(calls)).toEqual([A, B]);
  const next = fakeRpc({ [A]: well, [B]: well });
  await probe();
  expect(probesOf(next)).toEqual([A]);
});

test("a simulation leaves beside the probe too, with its own time limit and legacy credentials", async () => {
  await foundWell(A, B);
  const limits = spyOn(AbortSignal, "timeout");
  const failed = { latestLedger: LATEST, error: "HostError: synthetic" };
  const { handler, release } = held(provider({ ledger: LATEST }, () => failed));
  const calls = fakeRpc({ [A]: handler, [B]: well });
  await showing(async () => {
    const simulation = getRpcServer("testnet").simulateTransaction(signedTransaction());
    await settle();
    expect(calls.at(-1)).toMatchObject({
      host: A,
      method: "simulateTransaction",
      params: { useUpgradedAuth: false },
    });
    expect(limits.mock.calls.at(-1)).toEqual([RPC_SIMULATE_TIMEOUT_MS]);
    limits.mockRestore();
    release();
    expect(await simulation).toMatchObject({ error: failed.error });
  });
  expect(readsOf(calls)).toEqual([A]);
});

test("a submit waits for the probe and is sent once, to the provider it settles on", async () => {
  await foundWell(A, B);
  const pending = { status: "PENDING", hash: "0".repeat(64), latestLedger: LATEST };
  const { handler, release } = held(behind);
  const calls = fakeRpc({ [A]: handler, [B]: provider({ ledger: LATEST }, () => pending) });
  await showing(async () => {
    const sent = getRpcServer("testnet").sendTransaction(signedTransaction());
    await settle();
    expect(readsOf(calls)).toEqual([]);
    release();
    expect((await sent).status).toBe("PENDING");
  });
  expect(readsOf(calls)).toEqual([B]);
});

test("a read that would stand in line on a paced provider waits for the probe instead", async () => {
  const domain = "paced-ahead.test";
  const paced = `https://rpc.${domain}`;
  const windowMs = 40;
  RPC_RATE_LIMITS[domain] = { calls: 4, windowMs };
  try {
    await foundWell(paced, B);
    await Bun.sleep(windowMs + 10);
    const { handler, release } = held(behind);
    const calls = fakeRpc({ [paced]: handler, [B]: well });
    await showing(async () => {
      const reads = Promise.all(Array.from({ length: 6 }, () => read(keyOf())));
      await settle();
      // The probe has the fourth place.
      expect(readsOf(calls)).toEqual([paced, paced, paced]);
      release();
      await reads;
    });
    await Bun.sleep(windowMs + 10);
    expect(readsOf(calls)).toEqual([paced, paced, paced, B, B, B, B, B, B]);
  } finally {
    delete RPC_RATE_LIMITS[domain];
  }
});

test("a ledger counts as recent for ten minutes, on its own network", async () => {
  const readAt = Date.now();
  setSystemTime(readAt);
  expect(recentLedger("testnet")).toBeNull();
  fakeRpc({ [A]: well, [B]: well });
  await probe();
  expect([recentLedger("testnet"), recentLedger("mainnet")]).toEqual([LATEST, null]);
  setSystemTime(readAt + 10 * 60_000);
  expect(recentLedger("testnet")).toBe(LATEST);
  setSystemTime(readAt + 10 * 60_000 + 1);
  expect(recentLedger("testnet")).toBeNull();
  // The last one read counts, also when it is lower.
  for (const ledger of [LATEST + 120, LATEST + 100]) {
    fakeRpc({ [A]: provider({ ledger }, () => answerAt(ledger)), [B]: well });
    await probe();
    expect(recentLedger("testnet")).toBe(ledger);
  }
});

test("a provider that fails its probe leaves no recent ledger", async () => {
  fakeRpc({ [A]: behind, [B]: behind });
  await expect(probe()).rejects.toBeDefined();
  expect(recentLedger("testnet")).toBeNull();
});

test("with one provider and no probe, a ledger the request read is recent only if it just closed", async () => {
  const lone = getRpcServer("testnet").serverURL.origin;
  useProviders(lone);
  for (const [age, recent] of [
    [45, null],
    [1, LATEST],
  ] as const) {
    fakeRpc({ [lone]: provider({ ledger: LATEST, age }, () => answerAt(LATEST)) });
    expect((await inRequestContext(() => requestLedger("testnet"))).sequence).toBe(LATEST);
    expect(recentLedger("testnet")).toBe(recent);
  }
});

test("the search for tokens received lately leaves beside the probe", async () => {
  await foundWell(A, B);
  const { handler, release } = held(well);
  const calls = fakeRpc({ [A]: handler, [B]: well });
  const fromLedger = LATEST - RECENT_LEDGER_MARGIN - EVENTS_LEDGERS + 1;
  const { eventsScanned } = await showing(async () => {
    const options = { scanEvents: true, useIndexer: false };
    const deps = { ...defaultSorobanTokensDeps("testnet", [], [], options), listCandidates: [] };
    const reads = startTokenReads(ACCOUNT, "testnet", deps, true);
    await settle();
    expect(
      calls.filter(({ method }) => method === "getEvents").map(({ params }) => params?.startLedger)
    ).toEqual([fromLedger, fromLedger, fromLedger]);
    release();
    return discoverSorobanTokens(ACCOUNT, "testnet", deps, reads);
  });
  expect(eventsScanned).toEqual({ fromLedger, toLedger: LATEST });
});
