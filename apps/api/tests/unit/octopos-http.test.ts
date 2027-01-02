import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ReadMemo } from "@/common/read-memo";
import {
  requestContextMiddleware,
  runBuildingNothing,
  runInOwnContext,
} from "@/common/request-context";
import { OCTOPOS_TIMEOUT_MS } from "@/config/constants";
import {
  askOctoPos,
  fetchOctoPosPortfolio,
  rememberedAddresses,
  resetOctoPosAnswers,
  UNTRACKED_FOR_MS,
  type OctoPosResult,
} from "@/lib/defi-positions/octopos-http";
import { drainUpstreamCounts } from "@/lib/stellar/upstream-metrics";
import { after, fakeClock } from "./fixtures/fake-providers";
import { virtualTime } from "./fixtures/virtual-time";
import { fakeFetch, neverAnswers } from "../support/fetch";
import { inRequestContext, requestPair, showing } from "../support/request-context";

const BASE = "https://octopos.example";
const ADDRESS = "GDQNY3PBOJOKYZSRMK2S7LHHGWZIUISD4QORETLMXEWXBI7KFZZMKTL3";
const UNAVAILABLE: OctoPosResult = {
  ok: false,
  reason: "unavailable",
  detail: expect.any(String),
};

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

/** Records every request (URL + headers), so tests can assert both call shape and count. */
function recordingFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>
) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = fakeFetch(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    return handler(url, init);
  });
  return { fetch: fn, calls };
}

// ─── unconfigured ────────────────────────────────────────────────────────────

test("an empty baseUrl short-circuits without a network call", async () => {
  const { fetch, calls } = recordingFetch(() => jsonResponse({}));
  const result = await fetchOctoPosPortfolio(ADDRESS, { baseUrl: "", fetch });
  expect(result).toEqual({
    ok: false,
    reason: "unconfigured",
    detail: expect.any(String),
  });
  expect(calls).toHaveLength(0);
});

// ─── happy path ──────────────────────────────────────────────────────────────

test("returns the parsed body on 200", async () => {
  const { fetch } = recordingFetch(() => jsonResponse({ address: ADDRESS, positions: [] }));
  const result = await fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, fetch });
  expect(result).toEqual({ ok: true, raw: { address: ADDRESS, positions: [] } });
});

test("sends no x-api-key header when no key is configured", async () => {
  const { fetch, calls } = recordingFetch(() => jsonResponse({ positions: [] }));
  await fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, fetch });
  const headers = new Headers(calls[0].init?.headers);
  expect(headers.has("x-api-key")).toBe(false);
});

test("sends the x-api-key header when a key is configured", async () => {
  const { fetch, calls } = recordingFetch(() => jsonResponse({ positions: [] }));
  await fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, apiKey: "secret123", fetch });
  const headers = new Headers(calls[0].init?.headers);
  expect(headers.get("x-api-key")).toBe("secret123");
});

// ─── degraded mode: never throws ────────────────────────────────────────────

// OctoPos is an optional enhancement (architecture.md: "an OctoPos outage never blocks a
// classic-only close"), so unlike horizonGet this never rejects - it returns a typed failure
// the caller can log and fall back from.
test("a sustained 5xx becomes an unavailable result rather than a rejection", async () => {
  const { fetch } = recordingFetch(() => new Response("", { status: 503 }));
  const result = await fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, fetch });
  expect(result).toEqual({ ok: false, reason: "unavailable", detail: expect.any(String) });
});

test("retries a 429 and succeeds once the provider relents", async () => {
  let n = 0;
  const { fetch, calls } = recordingFetch(() => {
    n++;
    return n === 1 ? new Response("", { status: 429 }) : jsonResponse({ positions: [] });
  });
  const result = await fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, fetch });
  expect(result).toEqual({ ok: true, raw: { positions: [] } });
  expect(calls).toHaveLength(2);
});

// A third attempt (on top of the ~10s of AbortController timeouts a fully-stalled OctoPos
// already costs) is what turns "OctoPos is having a bad day" into "the analyze call itself
// times out" - this is the fail-fast side of that budget: give up after 2 attempts, not 3.
test("gives up after 2 attempts on sustained 5xx failures, not 3", async () => {
  const { fetch, calls } = recordingFetch(() => new Response("", { status: 503 }));
  const result = await fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, fetch });
  expect(result).toEqual({ ok: false, reason: "unavailable", detail: expect.any(String) });
  expect(calls).toHaveLength(2);
});

test("a network failure becomes an unavailable result rather than a rejection", async () => {
  const fn = fakeFetch(async () => {
    throw new Error("ECONNRESET");
  });
  const result = await fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, fetch: fn });
  expect(result).toEqual({ ok: false, reason: "unavailable", detail: expect.any(String) });
});

test("a non-JSON 200 body becomes an unavailable result rather than a rejection", async () => {
  const { fetch } = recordingFetch(() => new Response("not json", { status: 200 }));
  const result = await fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, fetch });
  expect(result).toEqual({ ok: false, reason: "unavailable", detail: expect.any(String) });
});

test("a 404 becomes an unavailable result rather than a rejection", async () => {
  const { fetch } = recordingFetch(() => new Response("", { status: 404 }));
  const result = await fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, fetch });
  expect(result).toEqual({ ok: false, reason: "unavailable", detail: expect.any(String) });
});

/** A body that arrives after `ms`, or never, and is cut with the request, as a real one is. */
const bodyAfter = (ms: number | null, signal: AbortSignal, body: object = { positions: [] }) =>
  new ReadableStream({
    async start(stream) {
      signal.addEventListener("abort", () => stream.error(signal.reason));
      if (ms === null) return;
      await after(ms, null);
      stream.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      stream.close();
    },
  });

/** A body that never arrives, for an answer whose headers do. */
const stalls = (_url: string, init?: RequestInit) => new Response(bodyAfter(null, init!.signal!));

test("a slow answer is taken while its headers and its body are each in time", async () => {
  const clock = fakeClock(60_000);
  const almost = OCTOPOS_TIMEOUT_MS - 100;
  try {
    const { fetch, calls } = recordingFetch((_url, init) =>
      after(almost, new Response(bodyAfter(2 * almost, init!.signal!), { status: 200 }))
    );
    const result = await fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, fetch });
    expect(result).toEqual({ ok: true, raw: { positions: [] } });
    expect(calls).toHaveLength(1);
  } finally {
    clock.restore();
  }
});

test("an answer that stalls after its headers is cut like one that never came", async () => {
  const clock = fakeClock(60_000);
  try {
    const { fetch, calls } = recordingFetch(stalls);
    const result = await fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, fetch });
    expect(result).toEqual(UNAVAILABLE);
    expect(calls).toHaveLength(2);
    expect(clock.elapsed()).toBeLessThan(3 * OCTOPOS_TIMEOUT_MS);
  } finally {
    clock.restore();
  }
});

// ─── an address OctoPos does not track ───────────────────────────────────────

const UNTRACKED = { positions: [], source: "not-tracked", timestamp: null, queryKeys: {} };
const TRACKED = { ...UNTRACKED, source: "empty", timestamp: "2026-01-01T00:00:00.000Z" };
const IS_UNTRACKED: OctoPosResult = {
  ok: false,
  reason: "untracked",
  detail: "OctoPos does not track this address",
};

/** Runs `run` in a request that is answered the moment it has begun. */
function answeredAtOnce(run: () => void): void {
  const { req, res } = requestPair();
  requestContextMiddleware()(req, res, () => {
    run();
    res.end();
  });
}

describe("what OctoPos says of an address it does not track", () => {
  let time: ReturnType<typeof virtualTime>;
  beforeEach(() => {
    time = virtualTime();
  });
  afterEach(() => time.restore());

  test("counts for ten minutes from when it was asked, and for that address alone", async () => {
    const { fetch, calls } = recordingFetch(() => after(2_000, jsonResponse(UNTRACKED)));
    const ask = (address = ADDRESS) => askOctoPos(address, { baseUrl: BASE, fetch });
    expect(UNTRACKED_FOR_MS).toBe(600_000);
    expect(await ask()).toEqual(IS_UNTRACKED);
    expect(await ask("GOTHER")).toEqual(IS_UNTRACKED);
    expect(calls).toHaveLength(2);
    await after(UNTRACKED_FOR_MS - 1 - time.elapsed(), null);
    expect(await ask()).toEqual(IS_UNTRACKED);
    expect(calls).toHaveLength(2);
    await after(1, null);
    expect(await ask()).toEqual(IS_UNTRACKED);
    expect(await ask("GOTHER")).toEqual(IS_UNTRACKED);
    expect(calls.map(({ url }) => url)).toEqual(
      [ADDRESS, "GOTHER", ADDRESS, "GOTHER"].map((address) => `${BASE}/v1/positions/${address}`)
    );
  });

  test.each([
    ["it tracks the address", () => jsonResponse(TRACKED)],
    ["it gives no portfolio", () => jsonResponse({ nope: "not a portfolio" })],
    ["it fails", () => new Response("", { status: 503 })],
    ["it does not answer", neverAnswers],
  ])("is not remembered when %s", async (_when, answer) => {
    const { fetch, calls } = recordingFetch(answer);
    const ask = () => askOctoPos(ADDRESS, { baseUrl: BASE, fetch });
    expect(await ask()).not.toEqual(IS_UNTRACKED);
    const asked = calls.length;
    expect(await ask()).not.toEqual(IS_UNTRACKED);
    expect(calls).toHaveLength(2 * asked);
  });

  test.each([
    ["asked before OctoPos found that it does", UNTRACKED, 300, TRACKED, 100, 1_000, false],
    ["the same, and heard after it", UNTRACKED, 1_000, TRACKED, 100, 300, false],
    ["asked before OctoPos said that it does", TRACKED, 300, UNTRACKED, 100, 1_000, false],
    ["the same, and heard before it", TRACKED, 1_000, UNTRACKED, 100, 300, false],
    ["asked after OctoPos said that it does", TRACKED, 300, UNTRACKED, 301, 300, true],
  ] as const)(
    "holds only when nothing heard since it was asked says otherwise: %s",
    async (_when, first, firstTakes, second, secondLeaves, secondTakes, holds) => {
      const { fetch, calls } = recordingFetch(() =>
        calls.length === 1
          ? after(firstTakes, jsonResponse(first))
          : after(secondTakes, jsonResponse(second))
      );
      const ask = () => askOctoPos(ADDRESS, { baseUrl: BASE, fetch });
      const asked = ask();
      await after(secondLeaves, null);
      await Promise.all([asked, ask()]);
      expect(calls).toHaveLength(2);
      await ask();
      expect(calls).toHaveLength(holds ? 2 : 3);
    }
  );

  test.each([
    ["it tracks the address", TRACKED],
    ["it does not", UNTRACKED],
  ])("is forgotten once it no longer counts, whether %s", async (_whether, answer) => {
    const { fetch } = recordingFetch(() => jsonResponse(answer));
    const ask = (address: string) => askOctoPos(address, { baseUrl: BASE, fetch });
    await ask("GFIRST");
    await after(1, null);
    await ask("GSECOND");
    await after(UNTRACKED_FOR_MS - 2, null);
    await ask("GTHIRD");
    expect(rememberedAddresses()).toEqual(["GFIRST", "GSECOND", "GTHIRD"]);
    await after(1, null);
    await ask("GFOURTH");
    expect(rememberedAddresses()).toEqual(["GSECOND", "GTHIRD", "GFOURTH"]);
  });

  test("does not count with an API key, which may have subscriptions of its own", async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse(UNTRACKED));
    for (let asked = 1; asked <= 2; asked++) {
      expect(await askOctoPos(ADDRESS, { baseUrl: BASE, apiKey: "k", fetch })).toEqual(
        IS_UNTRACKED
      );
      expect(calls).toHaveLength(asked);
    }
    expect(rememberedAddresses()).toEqual([]);
  });

  test("is no newer for being given again by the status probe, which keeps it for longer", async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse(UNTRACKED));
    const ask = () => askOctoPos(ADDRESS, { baseUrl: BASE, fetch });
    const reads = new ReadMemo(3 * UNTRACKED_FOR_MS);
    const inProbe = () => runInOwnContext(40_000, ask, reads);
    expect(await inProbe()).toEqual(IS_UNTRACKED);
    await after(UNTRACKED_FOR_MS, null);
    expect(await inProbe()).toEqual(IS_UNTRACKED);
    expect(calls).toHaveLength(1);
    expect(await ask()).toEqual(IS_UNTRACKED);
    expect(calls).toHaveLength(2);
  });

  test("is asked for once by an analysis and a plan of it that begin together, and by each round", async () => {
    const { fetch, calls } = recordingFetch((url) =>
      after(100, jsonResponse(url.endsWith(ADDRESS) ? UNTRACKED : TRACKED))
    );
    const ask = (address = ADDRESS) => askOctoPos(address, { baseUrl: BASE, fetch });
    const showingBoth = [showing(ask), showing(ask), showing(() => ask("GOTHER"))];
    expect(await Promise.all(showingBoth)).toEqual([
      IS_UNTRACKED,
      IS_UNTRACKED,
      { ok: true, raw: TRACKED },
    ]);
    expect(calls).toHaveLength(2);
    resetOctoPosAnswers();
    await Promise.all([inRequestContext(ask), inRequestContext(ask)]);
    expect(calls).toHaveLength(4);
  });
});

describe("an answer that nobody waits for any more", () => {
  let time: ReturnType<typeof virtualTime>;
  beforeEach(() => {
    drainUpstreamCounts();
    time = virtualTime();
  });
  afterEach(() => time.restore());

  test("has a minute more for its headers, and for its body, and is remembered", async () => {
    const late = OCTOPOS_TIMEOUT_MS + 60_000 - 1;
    const { fetch, calls } = recordingFetch(async (_url, init) => {
      await after(late, null);
      init!.signal!.throwIfAborted();
      return new Response(bodyAfter(late, init!.signal!, UNTRACKED));
    });
    const ask = () => askOctoPos(ADDRESS, { baseUrl: BASE, fetch });
    answeredAtOnce(() => void runBuildingNothing(ask));
    await after(2 * late + 1, null);
    expect(await inRequestContext(ask)).toEqual(IS_UNTRACKED);
    expect(calls).toHaveLength(1);
    const failures = drainUpstreamCounts().filter(({ metric }) => metric !== "requests");
    expect(failures).toEqual([]);
  });

  test.each([
    ["its headers", neverAnswers],
    ["its body", stalls],
  ])("is given up when %s take longer, and not asked for again", async (_what, answer) => {
    const { fetch, calls } = recordingFetch(answer);
    answeredAtOnce(
      () => void runBuildingNothing(() => askOctoPos(ADDRESS, { baseUrl: BASE, fetch }))
    );
    await after(OCTOPOS_TIMEOUT_MS + 60_000 - 1, null);
    expect(calls[0].init?.signal?.aborted).toBe(false);
    await after(1, null);
    expect(calls[0].init?.signal?.aborted).toBe(true);
    await after(60_000, null);
    expect(calls).toHaveLength(1);
  });

  test("is not asked for again when OctoPos fails", async () => {
    const { fetch, calls } = recordingFetch(() => new Response("", { status: 503 }));
    answeredAtOnce(
      () => void runBuildingNothing(() => askOctoPos(ADDRESS, { baseUrl: BASE, fetch }))
    );
    await after(60_000, null);
    expect(calls).toHaveLength(1);
  });

  test("is still cut while another request that asked with it waits", async () => {
    const { fetch, calls } = recordingFetch(neverAnswers);
    const ask = () => askOctoPos(ADDRESS, { baseUrl: BASE, fetch });
    answeredAtOnce(() => void runBuildingNothing(ask));
    expect(await showing(ask)).toEqual(UNAVAILABLE);
    // One question for both, and its one retry.
    expect(calls).toHaveLength(2);
    expect(time.elapsed()).toBeLessThan(3 * OCTOPOS_TIMEOUT_MS);
  });

  test("is still cut for requests that have used their whole budget, as they wait for it", async () => {
    const { fetch } = recordingFetch(neverAnswers);
    const ask = () => askOctoPos(ADDRESS, { baseUrl: BASE, fetch });
    for (const inRequest of [inRequestContext, showing]) {
      const startedAt = time.elapsed();
      const both = [inRequest(ask, 1_000), inRequest(ask, 1_000)];
      expect(await Promise.all(both)).toEqual([UNAVAILABLE, UNAVAILABLE]);
      expect(time.elapsed() - startedAt).toBe(5_300);
    }
  });

  test("holds a later run of the status probe no longer than a question of its own could", async () => {
    const { fetch, calls } = recordingFetch(neverAnswers);
    const ask = () => askOctoPos(ADDRESS, { baseUrl: BASE, fetch });
    const reads = new ReadMemo(UNTRACKED_FOR_MS);
    await runInOwnContext(40_000, () => Promise.resolve(void ask()), reads);
    await after(OCTOPOS_TIMEOUT_MS + 1, null);
    const startedAt = time.elapsed();
    expect(await runInOwnContext(40_000, ask, reads)).toEqual(UNAVAILABLE);
    expect(time.elapsed() - startedAt).toBe(10_300);
    expect(calls).toHaveLength(1);
    // Until it is cut, it would be answered in the next test.
    await after(60_000, null);
  });
});
