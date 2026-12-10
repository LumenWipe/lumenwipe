import { test, expect, beforeEach } from "bun:test";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { localize } from "@/i18n/localize";
import { mapDomainError, PLAN_ERRORS } from "@/lib/close-api/domain-errors";
import { createDeadline } from "@/common/deadline";
import {
  horizonGet,
  horizonPaginate,
  rateLimitHits,
  resetRateLimitHits,
  TruncatedCollectionError,
} from "@/lib/stellar/horizon-http";
import { fakeFetch } from "../support/fetch";

const BASE = "https://horizon.example";
const NO_WAIT = { sleep: async (): Promise<void> => {} };

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

/** Records every URL requested, so tests can assert call counts and hosts. */
function recordingFetch(handler: (url: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  const fn = fakeFetch(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push(url);
    return handler(url);
  });
  return { fetch: fn, calls };
}

beforeEach(() => resetRateLimitHits());

// ─── horizonGet ──────────────────────────────────────────────────────────────

test("returns the parsed body on 200", async () => {
  const { fetch } = recordingFetch(() => jsonResponse({ id: "abc" }));
  expect(await horizonGet<{ id: string }>("/accounts/G1", { baseUrl: BASE, fetch })).toEqual({
    id: "abc",
  });
});

test("returns null on 404 so callers can distinguish 'absent' from 'failed'", async () => {
  const { fetch } = recordingFetch(() => new Response("", { status: 404 }));
  expect(await horizonGet("/accounts/G1", { baseUrl: BASE, fetch })).toBeNull();
});

// A partial read is worse than a failed one: a close plan built from it silently skips entries.
test("throws on a server error instead of degrading to an empty result", async () => {
  const { fetch } = recordingFetch(() => new Response("", { status: 500 }));
  const failure = await horizonGet("/accounts/G1", { baseUrl: BASE, fetch, client: NO_WAIT }).catch(
    (e: unknown) => e
  );
  expect(failure).toBeInstanceOf(UpstreamError);
  expect(failure).toMatchObject({ kind: "unavailable" });
  expect((failure as Error).message).not.toMatch(/500|horizon\.example/);
});

test("a 429 is not retried, and the next read waits out the hold without a request", async () => {
  let n = 0;
  const { fetch, calls } = recordingFetch(() => {
    n++;
    return n === 1
      ? new Response("", { status: 429, headers: { "Retry-After": "30" } })
      : jsonResponse({ ok: true });
  });
  const read = () => horizonGet("/accounts/G1", { baseUrl: BASE, fetch }).catch((e: unknown) => e);
  expect(await read()).toMatchObject({ kind: "rate_limited" });
  expect(await read()).toMatchObject({ kind: "rate_limited" });
  expect(calls).toHaveLength(1);
});

test("gives up on sustained 429 with a plain rate_limited error", async () => {
  const { fetch } = recordingFetch(
    () => new Response("", { status: 429, headers: { "Retry-After": "0" } })
  );
  const failure = await horizonGet("/accounts/G1", { baseUrl: BASE, fetch, client: NO_WAIT }).catch(
    (e: unknown) => e
  );
  expect(failure).toMatchObject({ kind: "rate_limited" });
  expect((failure as Error).message).not.toMatch(/429|horizon\.example/);
});

// The counter is the early warning: the public Horizon limits each IP address and Cloud Run
// egresses from one address, so a rising count means move providers before users notice.
test("counts every rate-limited request", async () => {
  const { fetch } = recordingFetch(
    () => new Response("", { status: 429, headers: { "Retry-After": "0" } })
  );
  expect(rateLimitHits()).toBe(0);
  await horizonGet("/accounts/G1", { baseUrl: BASE, fetch, client: NO_WAIT }).catch(() => {});
  await horizonGet("/accounts/G1", { baseUrl: BASE, fetch, client: NO_WAIT }).catch(() => {});
  expect(rateLimitHits()).toBe(1);
});

// ─── swapping providers ──────────────────────────────────────────────────────

// The whole "pluggable provider" property: the upstream is a base URL, so pointing at another
// Horizon-compatible host is configuration, not code.
test("every request goes to the configured provider", async () => {
  const other = "https://horizon.other-provider.example";
  const { fetch, calls } = recordingFetch(() => jsonResponse({ id: "abc" }));
  await horizonGet("/accounts/G1", { baseUrl: other, fetch });
  expect(calls).toEqual([`${other}/accounts/G1`]);
});

// ─── horizonPaginate ─────────────────────────────────────────────────────────

const PAGE_LIMIT = 2;

test("drains every page of a paginated collection", async () => {
  const { fetch } = recordingFetch((url) =>
    url.includes("cursor=2")
      ? jsonResponse({ _embedded: { records: [{ n: 3 }] } })
      : jsonResponse({
          _embedded: { records: [{ n: 1 }, { n: 2 }] },
          _links: { next: { href: `${BASE}/offers?cursor=2` } },
        })
  );
  const all = await horizonPaginate<{ n: number }>(
    "/offers",
    { baseUrl: BASE, fetch },
    PAGE_LIMIT,
    100
  );
  expect(all.map((r) => r.n)).toEqual([1, 2, 3]);
});

// The failure a domain-level stub could not express, and the reason `fetch` is the seam:
// the provider advertises more data and then delivers nothing. The read must come back short
// so the caller's sub-entry reconciliation can refuse to build a plan, rather than looping.
test("a next link that yields nothing returns a short result rather than hanging", async () => {
  const { fetch, calls } = recordingFetch((url) =>
    url.includes("cursor=2")
      ? jsonResponse({ _embedded: { records: [] } })
      : jsonResponse({
          _embedded: { records: [{ n: 1 }, { n: 2 }] },
          _links: { next: { href: `${BASE}/offers?cursor=2` } },
        })
  );
  const all = await horizonPaginate<{ n: number }>(
    "/offers",
    { baseUrl: BASE, fetch },
    PAGE_LIMIT,
    100
  );
  expect(all).toHaveLength(2);
  expect(calls).toHaveLength(2);
});

test("stops at a short page even when next is advertised", async () => {
  const { fetch, calls } = recordingFetch(() =>
    jsonResponse({
      _embedded: { records: [{ n: 1 }] },
      _links: { next: { href: `${BASE}/offers?cursor=9` } },
    })
  );
  const all = await horizonPaginate<{ n: number }>(
    "/offers",
    { baseUrl: BASE, fetch },
    PAGE_LIMIT,
    100
  );
  expect(all).toHaveLength(1);
  expect(calls).toHaveLength(1);
});

test("refuses a collection that exceeds the cap rather than returning a subset", async () => {
  const { fetch } = recordingFetch(() =>
    jsonResponse({
      _embedded: { records: [{ n: 1 }, { n: 2 }] },
      _links: { next: { href: `${BASE}/offers?cursor=x` } },
    })
  );
  // Returning what it got would hand back a subset that reads like the whole set. For
  // claimable balances the sub-entry reconciliation cannot catch that, so it is a silent,
  // permanent loss at merge time - the read has to fail instead.
  await expect(
    horizonPaginate<{ n: number }>("/offers", { baseUrl: BASE, fetch }, PAGE_LIMIT, 5)
  ).rejects.toThrow(/more than a close can enumerate/);
});

test("the refusal of an oversized collection is written in the request's language", async () => {
  const { fetch } = recordingFetch(() =>
    jsonResponse({
      _embedded: { records: [{ n: 1 }, { n: 2 }] },
      _links: { next: { href: `${BASE}/offers?cursor=x` } },
    })
  );
  const refusal = await horizonPaginate("/offers", { baseUrl: BASE, fetch }, PAGE_LIMIT, 5).catch(
    (e: unknown) => e
  );
  expect(localize(mapDomainError(PLAN_ERRORS, refusal), "es")?.message).toStartWith(
    "Esta cuenta tiene más de 5 entradas en /offers"
  );
});

// A `next` pointing anywhere but the configured provider is a fault, not something to
// silently rewrite: pages 2+ of a collection coming from somewhere else means forged or
// omitted records, and claimable balances have no reconciliation to catch it.
test("refuses a pagination link pointing at a different host", async () => {
  const { fetch } = recordingFetch((url) =>
    url.includes("cursor=2")
      ? jsonResponse({ _embedded: { records: [{ n: 3 }] } })
      : jsonResponse({
          _embedded: { records: [{ n: 1 }, { n: 2 }] },
          _links: { next: { href: "https://evil.example/offers?cursor=2" } },
        })
  );
  await expect(
    horizonPaginate<{ n: number }>("/offers", { baseUrl: BASE, fetch }, PAGE_LIMIT, 100)
  ).rejects.toMatchObject({ kind: "bad_response" });
});

// The case a string-prefix check waves through: "https://horizon.example.attacker.com"
// startsWith "https://horizon.example". Origins are compared, not prefixes.
test("refuses a pagination link on a host that merely prefixes the provider", async () => {
  const { fetch, calls } = recordingFetch(() =>
    jsonResponse({
      _embedded: { records: [{ n: 1 }, { n: 2 }] },
      _links: { next: { href: "https://horizon.example.attacker.com/offers?cursor=2" } },
    })
  );
  await expect(
    horizonPaginate<{ n: number }>("/offers", { baseUrl: BASE, fetch }, PAGE_LIMIT, 100)
  ).rejects.toMatchObject({ kind: "bad_response" });
  expect(calls.every((c) => c.startsWith(`${BASE}/`))).toBe(true);
});

test("follows a relative pagination link on the configured provider", async () => {
  const { fetch, calls } = recordingFetch((url) =>
    url.includes("cursor=2")
      ? jsonResponse({ _embedded: { records: [{ n: 3 }] } })
      : jsonResponse({
          _embedded: { records: [{ n: 1 }, { n: 2 }] },
          _links: { next: { href: "/offers?cursor=2" } },
        })
  );
  const all = await horizonPaginate<{ n: number }>(
    "/offers",
    { baseUrl: BASE, fetch },
    PAGE_LIMIT,
    100
  );
  expect(all.map((r) => r.n)).toEqual([1, 2, 3]);
  expect(calls.every((c) => c.startsWith(`${BASE}/`))).toBe(true);
});

// A 404 mid-collection used to read as "end of collection" and return a short list.
test("refuses a 404 on a collection page instead of treating it as the end", async () => {
  const { fetch } = recordingFetch((url) =>
    url.includes("cursor=2")
      ? new Response("", { status: 404 })
      : jsonResponse({
          _embedded: { records: [{ n: 1 }, { n: 2 }] },
          _links: { next: { href: `${BASE}/offers?cursor=2` } },
        })
  );
  await expect(
    horizonPaginate<{ n: number }>("/offers", { baseUrl: BASE, fetch }, PAGE_LIMIT, 100)
  ).rejects.toMatchObject({ kind: "bad_response" });
});

test("a trailing slash on the configured base does not produce a double slash", async () => {
  const { fetch, calls } = recordingFetch(() => jsonResponse({ id: "abc" }));
  await horizonGet("/accounts/G1", { baseUrl: `${BASE}/`, fetch });
  expect(calls).toEqual([`${BASE}/accounts/G1`]);
});

test("retries a 5xx and succeeds once the provider recovers", async () => {
  let n = 0;
  const { fetch, calls } = recordingFetch(() => {
    n++;
    return n === 1 ? new Response("", { status: 503 }) : jsonResponse({ ok: true });
  });
  expect(await horizonGet<{ ok: boolean }>("/accounts/G1", { baseUrl: BASE, fetch })).toEqual({
    ok: true,
  });
  expect(calls).toHaveLength(2);
});

test("retries a network failure rather than failing the whole read on one bad packet", async () => {
  let n = 0;
  const { fetch, calls } = recordingFetch(() => {
    n++;
    if (n === 1) throw new Error("ECONNRESET");
    return jsonResponse({ ok: true });
  });
  expect(await horizonGet<{ ok: boolean }>("/accounts/G1", { baseUrl: BASE, fetch })).toEqual({
    ok: true,
  });
  expect(calls).toHaveLength(2);
});

test("a long Retry-After never parks a close: the read refuses at once", async () => {
  const started = Date.now();
  const { fetch, calls } = recordingFetch(
    () => new Response("", { status: 429, headers: { "Retry-After": "600" } })
  );
  const failure = await horizonGet("/accounts/G1", { baseUrl: BASE, fetch }).catch(
    (e: unknown) => e
  );
  expect(failure).toMatchObject({ kind: "rate_limited" });
  expect(calls).toHaveLength(1);
  expect(Date.now() - started).toBeLessThan(1_000);
});

// Horizon advertises `next` on every full page, including the last one. Checking the cap
// before knowing whether another page exists rejected a *complete* collection of exactly
// maxTotal as truncated - so an account with exactly 1000 offers could not be read at all.
test("accepts a complete collection of exactly maxTotal records", async () => {
  let page = 0;
  const { fetch } = recordingFetch(() => {
    page++;
    // Two full pages, then the empty page Horizon serves past the end - `next` is advertised
    // on the last full page too, so an empty follow-up is the only end-of-collection signal.
    if (page > 2) return jsonResponse({ _embedded: { records: [] } });
    return jsonResponse({
      _embedded: { records: [{ n: page * 2 - 1 }, { n: page * 2 }] },
      _links: { next: { href: `${BASE}/offers?cursor=${page}` } },
    });
  });
  const all = await horizonPaginate<{ n: number }>("/offers", { baseUrl: BASE, fetch }, 2, 4);
  expect(all).toHaveLength(4);
});

test("an over-cap collection is a typed error the caller can tell from a provider fault", async () => {
  const { fetch } = recordingFetch(() =>
    jsonResponse({
      _embedded: { records: [{ n: 1 }, { n: 2 }] },
      _links: { next: { href: `${BASE}/offers?cursor=x` } },
    })
  );
  await expect(
    horizonPaginate<{ n: number }>("/offers", { baseUrl: BASE, fetch }, 2, 4)
  ).rejects.toBeInstanceOf(TruncatedCollectionError);
});

// Commercial providers serve Horizon under a path prefix. Returning the absolute pathname
// duplicated that prefix from page two onward, so pagination 404'd against exactly the
// providers this seam exists to support.
test("follows pagination on a provider served under a path prefix", async () => {
  const base = "https://prov.example/horizon/v1";
  const { fetch, calls } = recordingFetch((url) =>
    url.includes("cursor=2")
      ? jsonResponse({ _embedded: { records: [{ n: 3 }] } })
      : jsonResponse({
          _embedded: { records: [{ n: 1 }, { n: 2 }] },
          _links: { next: { href: `${base}/offers?cursor=2` } },
        })
  );
  const all = await horizonPaginate<{ n: number }>("/offers", { baseUrl: base, fetch }, 2, 100);
  expect(all.map((r) => r.n)).toEqual([1, 2, 3]);
  expect(calls).toEqual([`${base}/offers`, `${base}/offers?cursor=2`]);
});

// "//evil.example/..." satisfies startsWith("/") but is an absolute URL on another host.
test("refuses a protocol-relative pagination link", async () => {
  const { fetch } = recordingFetch(() =>
    jsonResponse({
      _embedded: { records: [{ n: 1 }, { n: 2 }] },
      _links: { next: { href: "//evil.example/offers?cursor=2" } },
    })
  );
  await expect(
    horizonPaginate<{ n: number }>("/offers", { baseUrl: BASE, fetch }, 2, 100)
  ).rejects.toMatchObject({ kind: "bad_response" });
});

test("one deadline bounds a whole paginated read, not each page", async () => {
  let pages = 0;
  const fetch = fakeFetch(async () => {
    pages++;
    await new Promise((r) => setTimeout(r, 40));
    return jsonResponse({
      _embedded: { records: [{ id: pages }, { id: pages + 0.5 }] },
      _links: { next: { href: `${BASE}/offers?cursor=${pages}` } },
    });
  });

  const started = Date.now();
  const failure = await horizonPaginate(
    "/offers",
    { baseUrl: BASE, fetch, deadline: createDeadline(150) },
    2,
    10_000
  ).catch((e: unknown) => e);

  expect(failure).toMatchObject({ kind: "timeout" });
  expect(pages).toBeLessThan(6);
  expect(Date.now() - started).toBeLessThan(500);
});
