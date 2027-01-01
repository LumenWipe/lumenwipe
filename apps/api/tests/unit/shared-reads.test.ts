import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getEventListeners } from "node:events";
import { Logger } from "@nestjs/common";
import { Keypair, xdr } from "@stellar/stellar-sdk";
import { createDeadline, untilOver } from "@/common/deadline";
import {
  currentRequestId,
  currentUpstreamCalls,
  currentUpstreamMs,
  isRequestOver,
  requestContextMiddleware,
  runBuildingNothing,
} from "@/common/request-context";
import { SharedReads } from "@/common/shared-reads";
import { HORIZON_TIMEOUT_MS } from "@/config/constants";
import { RPC_FALLBACKS, RPC_HEADERS, RPC_URLS } from "@/config/networks";
import { horizonGet } from "@/lib/stellar/horizon-http";
import { getRpcServer, pinRpcProvider, resetRpcProviders } from "@/lib/stellar/rpc";
import {
  rateLimitHits,
  resetUpstreamCounters,
  resetUpstreamHolds,
  upstreamGetJson,
  type UpstreamOptions,
} from "@/lib/stellar/upstream-client";
import { fakeFetch, neverAnswers } from "../support/fetch";
import { inRequestContext, requestPair, showing } from "../support/request-context";
import { virtualTime } from "./fixtures/virtual-time";

const settle = (): Promise<void> => Bun.sleep(2);

const outcomeOf = (call: Promise<unknown>): Promise<unknown> =>
  call.catch((error: unknown) => error);

describe("reads that requests share", () => {
  /** A read that ends when told to, and how many times it was made. */
  function pending() {
    const next = () => Promise.withResolvers<{ held: string[] }>();
    const made: Array<ReturnType<typeof next>> = [];
    const read = (): Promise<{ held: string[] }> => {
      const one = next();
      made.push(one);
      return one.promise;
    };
    return { made, read };
  }

  test("two requests that ask the same at once make one read, and each has its own answer", async () => {
    const reads = new SharedReads();
    const { made, read } = pending();
    const first = showing(() => reads.read("account", read));
    const second = showing(() => reads.read("account", read));
    const other = showing(() => reads.read("offers", read));
    await settle();
    expect(made).toHaveLength(2);
    made[0]!.resolve({ held: ["XLM"] });
    made[1]!.resolve({ held: [] });
    const answer = await first;
    answer.held.push("changed by the first");
    expect(await second).toEqual({ held: ["XLM"] });
    expect(await other).toEqual({ held: [] });
  });

  test("an answer is copied before the request that made the read goes on with it", async () => {
    const reads = new SharedReads();
    const { made, read } = pending();
    const first = showing(() => reads.read("account", read)).then((answer) => answer.held.pop());
    const late = (answer: Promise<{ held: string[] }>) => settle().then(() => answer);
    const slow = async (answer: Promise<{ held: string[] }>) => {
      const given = await answer;
      await settle();
      return given;
    };
    const others = [late, slow].map((wait) => showing(() => reads.read("account", read, wait)));
    await settle();
    made[0]!.resolve({ held: ["XLM"] });
    expect(await first).toBe("XLM");
    expect(await Promise.all(others)).toEqual([{ held: ["XLM"] }, { held: ["XLM"] }]);
  });

  test("only who waits for the read of another request waits in the way it says", async () => {
    const reads = new SharedReads();
    const waited: string[] = [];
    const read = () => settle().then(() => "answer");
    const ask = (who: string) => () =>
      reads.read("account", read, (answer) => {
        waited.push(who);
        return answer;
      });
    await Promise.all([
      showing(ask("first")),
      showing(ask("second")),
      inRequestContext(ask("round")),
    ]);
    expect(waited).toEqual(["second"]);
  });

  test("nothing is kept once a read has ended, well or not", async () => {
    const reads = new SharedReads();
    const { made, read } = pending();
    for (const end of ["resolve", "reject", "resolve"] as const) {
      const both = [1, 2].map(() => outcomeOf(showing(() => reads.read("account", read))));
      await settle();
      const outage = new Error("no answer");
      if (end === "resolve") made.at(-1)!.resolve({ held: [end] });
      else made.at(-1)!.reject(outage);
      const expected = end === "resolve" ? { held: [end] } : outage;
      expect(await Promise.all(both)).toEqual([expected, expected]);
    }
    expect(made).toHaveLength(3);
  });

  test("a round that builds waits for no read of another request, and nobody waits for its own", async () => {
    const reads = new SharedReads();
    const { made, read } = pending();
    const calls = [
      showing(() => reads.read("account", read)),
      inRequestContext(() => reads.read("account", read)),
      inRequestContext(() => reads.read("account", read)),
      showing(() => reads.read("account", read)),
    ];
    await settle();
    // The two that build made one each, and the two that only show share theirs.
    expect(made).toHaveLength(3);
    made.forEach((one, i) => one.resolve({ held: [String(i)] }));
    expect(await Promise.all(calls)).toEqual(["0", "1", "2", "0"].map((i) => ({ held: [i] })));
  });

  test("only requests whose time ends together share, or one would wait on the other's", async () => {
    for (const [apart, expected] of [
      [-2_000, 2],
      [-500, 1],
      [500, 1],
      [2_000, 2],
    ] as const) {
      const reads = new SharedReads();
      const { made, read } = pending();
      const calls = [
        showing(() => reads.read("account", read), 10_000),
        showing(() => reads.read("account", read), 10_000 + apart),
      ];
      await settle();
      expect([apart, made.length]).toEqual([apart, expected]);
      made.forEach((one) => one.resolve({ held: [] }));
      await Promise.all(calls);
    }
  });

  test("a read that began a while ago is not joined: it may be one that hangs", async () => {
    const clock = virtualTime();
    try {
      for (const [after, expected] of [
        [900, 1],
        [1_100, 2],
      ] as const) {
        const reads = new SharedReads();
        const { made, read } = pending();
        const inTime = async (ms: number): Promise<unknown> => {
          await new Promise((resolve) => setTimeout(resolve, ms));
          return reads.read("account", read);
        };
        // The requests themselves began together.
        const calls = [0, after].map((ms) => showing(() => inTime(ms)));
        await new Promise((resolve) => setTimeout(resolve, after + 1));
        expect([after, made.length]).toEqual([after, expected]);
        made.forEach((one) => one.resolve({ held: [] }));
        await Promise.all(calls);
      }
    } finally {
      clock.restore();
    }
  });

  test("the end of an older read leaves the newer one to be shared", async () => {
    const reads = new SharedReads();
    const { made, read } = pending();
    const calls = [
      showing(() => reads.read("account", read), 10_000),
      showing(() => reads.read("account", read), 20_000),
    ];
    await settle();
    made[0]!.resolve({ held: ["older"] });
    await calls[0];
    calls.push(showing(() => reads.read("account", read), 20_000));
    await settle();
    expect(made).toHaveLength(2);
    made[1]!.resolve({ held: ["newer"] });
    expect(await Promise.all(calls.slice(1))).toEqual([{ held: ["newer"] }, { held: ["newer"] }]);
  });

  test("a read goes on for whoever still waits, not only for the request that made it", async () => {
    const reads = new SharedReads();
    const over: boolean[] = [];
    const { promise: heard, resolve: hear } = Promise.withResolvers<void>();
    const read = async (): Promise<string> => {
      over.push(isRequestOver());
      await heard;
      over.push(isRequestOver());
      return "answer";
    };
    const { req, res } = requestPair();
    const first = new Promise<string>((resolve, reject) =>
      requestContextMiddleware()(req, res, () => {
        runBuildingNothing(() => reads.read("account", read)).then(resolve, reject);
      })
    );
    const second = showing(() => reads.read("account", read));
    await settle();
    // The client of the first one leaves.
    res.destroy();
    hear();
    expect(await Promise.all([first, second])).toEqual(["answer", "answer"]);
    expect(over).toEqual([false, false]);
  });
});

describe("waiting for work until a deadline is over", () => {
  test("nothing listens to the deadline once the work has ended, well or not", async () => {
    const { signal } = new AbortController();
    const deadline = { signal, remainingMs: () => 1_000 };
    const ends = [Promise.resolve("done"), Promise.reject(new Error("failed"))];
    const waits = ends.map((work) => outcomeOf(untilOver(work, deadline, () => "over")));
    expect(getEventListeners(signal, "abort")).toHaveLength(2);
    expect(await Promise.all(waits)).toMatchObject(["done", { message: "failed" }]);
    await settle();
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  test("work that fails after its deadline, or came to one already over, is no unhandled rejection", async () => {
    for (const isOverBefore of [false, true]) {
      const over = new AbortController();
      const deadline = { signal: over.signal, remainingMs: () => 0 };
      const { promise, reject } = Promise.withResolvers<string>();
      if (isOverBefore) over.abort();
      const wait = untilOver(promise, deadline, () => "over");
      over.abort();
      expect(await wait).toBe("over");
      reject(new Error("too late"));
      await settle();
    }
  });
});

describe("what an analysis and a plan of the same account both read", () => {
  const RPC = "https://rpc.shared.test";
  const OTHER = "https://other.shared.test";
  const HORIZON = "https://horizon.shared.test";
  const LATEST = 50_000;
  const keyOf = (): xdr.LedgerKey =>
    xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.random().xdrAccountId() }));
  const KEY = keyOf();

  const real = {
    fetch: globalThis.fetch,
    primary: RPC_URLS.testnet,
    fallbacks: RPC_FALLBACKS.testnet,
    headers: RPC_HEADERS.testnet,
  };

  const reset = (): void => {
    resetRpcProviders();
    resetUpstreamHolds();
    resetUpstreamCounters();
  };

  beforeEach(() => {
    reset();
    RPC_URLS.testnet = RPC;
    // A second provider, so that every request asks the first one for its health.
    RPC_FALLBACKS.testnet = [{ url: OTHER, headers: {} }];
    RPC_HEADERS.testnet = {};
  });

  afterEach(() => {
    reset();
    globalThis.fetch = real.fetch;
    RPC_URLS.testnet = real.primary;
    RPC_FALLBACKS.testnet = real.fallbacks;
    RPC_HEADERS.testnet = real.headers;
  });

  const ANSWERS_AFTER_MS = 5;

  /** Answers every call a moment later with what `answer` gives, and lists what was asked. */
  function provider(answer: (asked: string, times: number) => unknown): string[] {
    const calls: string[] = [];
    globalThis.fetch = fakeFetch(async (url, init) => {
      const { pathname, origin } = new URL(url);
      const body = init?.body ? (JSON.parse(String(init.body)) as { method: string }) : null;
      const asked = body?.method ?? `${origin}${pathname}`;
      calls.push(asked);
      const times = calls.filter((call) => call === asked).length;
      await Bun.sleep(ANSWERS_AFTER_MS);
      if (asked === "getHealth") {
        const closedAt = String(Math.floor(Date.now() / 1000));
        const health = { status: "healthy", latestLedger: LATEST, latestLedgerCloseTime: closedAt };
        return Response.json({ jsonrpc: "2.0", id: 1, result: health });
      }
      const given = answer(asked, times);
      if (given instanceof Error) throw given;
      if (given instanceof Response) return given;
      return body ? Response.json({ jsonrpc: "2.0", id: 1, result: given }) : Response.json(given);
    });
    return calls;
  }

  const entriesAt = (latestLedger: number) => ({ entries: [], latestLedger });
  const entries = (key = KEY) => getRpcServer("testnet").getLedgerEntries(key);

  /** What `read` gives, and what the access line of its request says: the calls it sent, and whether
   *  it counts each wait whole and once. */
  const logged = async <T>(read: () => Promise<T>) => {
    const startedAt = performance.now();
    const answer = await read();
    const tookMs = performance.now() - startedAt;
    const waits = [...(currentUpstreamMs() ?? [])].map(
      ([key, ms]) => [key, ms >= ANSWERS_AFTER_MS - 1 && ms <= tookMs] as const
    );
    const calls = Object.fromEntries(currentUpstreamCalls() ?? []);
    return { answer, calls, waited: Object.fromEntries(waits) };
  };

  test("one call to the RPC provider answers both, its health included", async () => {
    const calls = provider(() => entriesAt(LATEST));
    const both = await Promise.all([1, 2].map(() => showing(() => logged(() => entries()))));
    expect(calls).toEqual(["getHealth", "getLedgerEntries"]);
    const answer = { latestLedger: LATEST };
    // Only the request that asked first made them, and each of the two waited for them.
    const waited = { "rpc.getHealth": true, "rpc.getLedgerEntries": true };
    expect(both).toMatchObject([
      { answer, waited },
      { answer, waited },
    ]);
    expect(both.map((one) => one.calls)).toEqual([{ rpc: 2 }, {}]);
  });

  test("reads of other keys, and those of a round that builds, are calls of their own", async () => {
    const calls = provider(() => entriesAt(LATEST));
    await Promise.all([
      showing(() => entries()),
      showing(() => entries(keyOf())),
      inRequestContext(() => entries()),
    ]);
    expect(calls.filter((asked) => asked === "getLedgerEntries")).toHaveLength(3);
  });

  test("requests that settled on different providers share nothing", async () => {
    const calls = provider(() => entriesAt(LATEST));
    const settled = Promise.withResolvers<void>();
    const reads: Array<Promise<unknown>> = [];
    for (const [first, second] of [
      [RPC, OTHER],
      [OTHER, RPC],
    ] as const) {
      RPC_URLS.testnet = first;
      RPC_FALLBACKS.testnet = [{ url: second, headers: {} }];
      const pinned = Promise.withResolvers<void>();
      reads.push(
        showing(async () => {
          await pinRpcProvider("testnet");
          pinned.resolve();
          await settled.promise;
          return entries();
        })
      );
      await pinned.promise;
    }
    settled.resolve();
    await Promise.all(reads);
    expect(calls.filter((asked) => asked === "getLedgerEntries")).toHaveLength(2);
  });

  test("nor do requests that send a provider different headers", async () => {
    const calls = provider(() => entriesAt(LATEST));
    const reads = ["one", "another"].map((key) => {
      RPC_HEADERS.testnet = { authorization: key };
      return showing(() => entries());
    });
    await Promise.all(reads);
    expect(calls.filter((asked) => asked === "getLedgerEntries")).toHaveLength(2);
  });

  test("a read the provider turned away is asked again once for both", async () => {
    const busy = (): Response =>
      new Response("busy", { status: 429, headers: { "Retry-After": "0.01" } });
    let calls = provider((_, times) => (times === 1 ? busy() : entriesAt(LATEST)));
    const both = () => Promise.all([1, 2].map(() => outcomeOf(showing(() => entries()))));
    expect(await both()).toMatchObject([{ latestLedger: LATEST }, { latestLedger: LATEST }]);
    expect(calls.filter((asked) => asked === "getLedgerEntries")).toHaveLength(2);
    calls = provider(busy);
    expect(await both()).toMatchObject([{ kind: "rate_limited" }, { kind: "rate_limited" }]);
    expect(calls.filter((asked) => asked === "getLedgerEntries")).toHaveLength(2);
  });

  test("a read whose connection breaks is made again once for both", async () => {
    const calls = provider((_, times) =>
      times === 1 ? new TypeError("connection closed") : entriesAt(LATEST)
    );
    const both = await Promise.all([1, 2].map(() => showing(() => entries())));
    expect(both).toMatchObject([{ latestLedger: LATEST }, { latestLedger: LATEST }]);
    expect(calls.filter((asked) => asked === "getLedgerEntries")).toHaveLength(2);
  });

  const account = (options: Partial<UpstreamOptions> = {}, path = "/accounts/G") =>
    upstreamGetJson(HORIZON, path, {
      target: "horizon",
      random: () => 0,
      notFoundIsNull: true,
      ...options,
    });

  test("one call to Horizon answers both, and each hears of its ledger", async () => {
    const calls = provider(() =>
      Response.json({ sequence: "7" }, { headers: { "Latest-Ledger": String(LATEST) } })
    );
    const heard: number[] = [];
    const deps = { baseUrl: HORIZON, onLedger: (ledger: number) => void heard.push(ledger) };
    const read = () => logged(() => horizonGet("/accounts/G", deps));
    const both = await Promise.all([1, 2].map(() => showing(read)));
    const heardOf = { answer: { sequence: "7" }, waited: { horizon: true } };
    expect(both).toEqual([
      { ...heardOf, calls: { horizon: 1 } },
      { ...heardOf, calls: {} },
    ]);
    expect(heard).toEqual([LATEST, LATEST]);
    expect(calls).toHaveLength(1);
  });

  test("each request waits for a shared call as long as its own time allows, and no longer", async () => {
    const SHORT_MS = 4_000;
    const clock = virtualTime();
    try {
      let startedAt = 0;
      const sinceStart = (): number => clock.elapsed() - startedAt;
      const cutAfter: number[] = [];
      globalThis.fetch = fakeFetch((url, init) => {
        init?.signal?.addEventListener("abort", () => cutAfter.push(sinceStart()));
        return neverAnswers(url, init);
      });
      const hangs = async (limitMs?: number) => {
        const deadline = limitMs === undefined ? undefined : createDeadline(limitMs);
        const error = await outcomeOf(account({ policy: { maxRetries: 0 }, deadline }));
        expect(error).toMatchObject({ kind: "timeout" });
        return { after: sinceStart(), timed: currentUpstreamMs()?.has("horizon") };
      };
      for (const limits of [
        [undefined, SHORT_MS],
        [SHORT_MS, undefined],
      ]) {
        startedAt = clock.elapsed();
        const both = await Promise.all(limits.map((ms) => showing(() => hangs(ms))));
        expect(both).toEqual(
          limits.map((ms) => ({ after: ms ?? HORIZON_TIMEOUT_MS, timed: true }))
        );
        // One call, which went on for the request that had longer.
        expect(cutAfter.splice(0)).toEqual([HORIZON_TIMEOUT_MS]);
      }
      // Nobody else can wait for the call of a round, so it ends with its read.
      startedAt = clock.elapsed();
      await inRequestContext(() => hangs(SHORT_MS));
      expect(cutAfter).toEqual([SHORT_MS]);
    } finally {
      clock.restore();
    }
  });

  test("a read that ends with its request is logged under that request's id", async () => {
    const logged: unknown[] = [];
    const warn = spyOn(Logger.prototype, "warn").mockImplementation(
      (entry: unknown) => void logged.push([entry, currentRequestId()])
    );
    try {
      globalThis.fetch = fakeFetch(neverAnswers);
      const ids: unknown[] = [];
      const hangs = () => {
        ids.push(currentRequestId());
        return outcomeOf(account({ policy: { maxRetries: 0 } }));
      };
      await Promise.all([showing(hangs, 20), showing(hangs, 20), inRequestContext(hangs, 20)]);
      const failed = { message: "upstream read failed", target: "horizon", kind: "timeout" };
      expect(new Set(ids).size).toBe(3);
      expect(logged).toEqual(expect.arrayContaining(ids.map((id) => [failed, id])));
      expect(logged).toHaveLength(3);
    } finally {
      warn.mockRestore();
    }
  });

  test("an account that does not exist, a refusal and an outage are the answer of both", async () => {
    const both = () => Promise.all([1, 2].map(() => outcomeOf(showing(() => account()))));
    let calls = provider(() => new Response(null, { status: 404 }));
    expect(await both()).toEqual([null, null]);
    expect(calls).toHaveLength(1);

    calls = provider((_, times) =>
      times === 1 ? new Response(null, { status: 503 }) : Response.json({ sequence: "7" })
    );
    expect(await both()).toEqual([{ sequence: "7" }, { sequence: "7" }]);
    expect(calls).toHaveLength(2);

    calls = provider(() => new Response(null, { status: 429 }));
    expect(await both()).toMatchObject([{ kind: "rate_limited" }, { kind: "rate_limited" }]);
    expect(calls).toHaveLength(1);
    expect(rateLimitHits()).toBe(1);
  });

  test("nobody hears of a ledger from an answer without an account", async () => {
    provider(() => new Response(null, { status: 404, headers: { "Latest-Ledger": "7" } }));
    const heard: number[] = [];
    const onLedger = (ledger: number) => void heard.push(ledger);
    const read = () => horizonGet("/accounts/G", { baseUrl: HORIZON, onLedger });
    expect(await Promise.all([1, 2].map(() => showing(read)))).toEqual([null, null]);
    expect(heard).toEqual([]);
  });

  test("what one test leaves waiting is not joined by the next one", async () => {
    globalThis.fetch = fakeFetch(() => new Promise<Response>(() => {}));
    void showing(() => entries()).catch(() => {});
    void showing(() => account()).catch(() => {});
    await settle();
    reset();
    provider((asked) => (asked === "getLedgerEntries" ? entriesAt(LATEST) : { sequence: "7" }));
    expect(await showing(() => entries())).toMatchObject({ latestLedger: LATEST });
    expect(await showing(() => account())).toEqual({ sequence: "7" });
  });

  test("a read asked for in another way is a call of its own", async () => {
    const calls = provider(() => new Response(null, { status: 404 }));
    const ways: Array<Partial<UpstreamOptions>> = [
      {},
      { notFoundIsNull: false },
      { holdOnRateLimit: false },
      { headers: { authorization: "another provider's" } },
      // An earlier provider of a longer list gets a shorter try when less time is left.
      { policy: { perAttemptMs: HORIZON_TIMEOUT_MS - 1 } },
    ];
    const asked = ways.map((way) => outcomeOf(showing(() => account(way))));
    await Promise.all([...asked, showing(() => account({}, "/accounts/H"))]);
    expect(calls).toHaveLength(ways.length + 1);
  });
});
