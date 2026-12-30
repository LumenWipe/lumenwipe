import { describe, expect, test } from "bun:test";
import { OCTOPOS_TIMEOUT_MS } from "@/config/constants";
import { fetchOctoPosPortfolio } from "@/lib/defi-positions/octopos-http";
import { drainUpstreamCounts, NO_LONGER_NEEDED } from "@/lib/stellar/upstream-metrics";
import { after, fakeClock } from "./fixtures/fake-providers";
import { fakeFetch, neverAnswers } from "../support/fetch";

const BASE = "https://octopos.example";
const ADDRESS = "GDQNY3PBOJOKYZSRMK2S7LHHGWZIUISD4QORETLMXEWXBI7KFZZMKTL3";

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
const bodyAfter = (ms: number | null, signal: AbortSignal) =>
  new ReadableStream({
    async start(stream) {
      signal.addEventListener("abort", () => stream.error(signal.reason));
      if (ms === null) return;
      await after(ms, null);
      stream.enqueue(new TextEncoder().encode('{"positions":[]}'));
      stream.close();
    },
  });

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
    for (const dropped of [undefined, new AbortController().signal]) {
      const { fetch, calls } = recordingFetch(
        (_url, init) => new Response(bodyAfter(null, init!.signal!), { status: 200 })
      );
      const startedAt = clock.elapsed();
      const result = await fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, fetch }, dropped);
      expect(result).toEqual({ ok: false, reason: "unavailable", detail: expect.any(String) });
      expect(calls).toHaveLength(2);
      expect(clock.elapsed() - startedAt).toBeLessThan(3 * OCTOPOS_TIMEOUT_MS);
    }
  } finally {
    clock.restore();
  }
});

// ─── dropped by a caller that no longer needs it ─────────────────────────────

describe("a dropped read asks nothing again and counts as no failure", () => {
  const stalled = (_url: string, init?: RequestInit) =>
    new Response(bodyAfter(null, init!.signal!));
  const failing = () => new Response("", { status: 503 });

  test.each([
    ["before its headers", [neverAnswers]],
    ["in the middle of its body", [stalled]],
    ["before it is asked again", [failing]],
    ["while it is asked again", [failing, neverAnswers]],
  ])("%s", async (_when, answers) => {
    drainUpstreamCounts();
    const { fetch, calls } = recordingFetch((url, init) => answers[calls.length - 1]!(url, init));
    const drop = new AbortController();
    const read = fetchOctoPosPortfolio(ADDRESS, { baseUrl: BASE, fetch }, drop.signal);
    do await new Promise((resolve) => setTimeout(resolve, 5));
    while (calls.length < answers.length);
    drop.abort(NO_LONGER_NEEDED);
    expect(await read).toEqual({ ok: false, reason: "dropped", detail: expect.any(String) });
    expect(calls).toHaveLength(answers.length);
    const failures = drainUpstreamCounts().filter(
      ({ upstream, metric }) =>
        upstream === "defi" && (metric === "timeouts" || metric === "unavailable")
    );
    expect(failures).toEqual([]);
  });
});
