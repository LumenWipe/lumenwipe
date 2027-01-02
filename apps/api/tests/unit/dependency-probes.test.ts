import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { rpc } from "@stellar/stellar-sdk";
import { Test } from "@nestjs/testing";
import { TerminusModule } from "@nestjs/terminus";
import {
  CORE_PROBE_TTL_MS,
  DependencyProbes,
  DEFI_PROBE_TTL_MS,
  QUOTA_PROBE_TTL_MS,
  liveDependencyProbes,
  type DependencyProbe,
} from "@/health/dependency-probes";
import { currentUpstreamMs } from "@/common/request-context";
import { HealthController } from "@/health/health.controller";
import {
  HORIZON_FALLBACKS,
  OCTOPOS_API_URL_MAINNET,
  PATH_ROUTING_API_URLS,
  RPC_URLS,
} from "@/config/networks";
import * as accountState from "@/lib/stellar/account-state";
import { drainUpstreamCounts } from "@/lib/stellar/upstream-metrics";
import { after } from "./fixtures/fake-providers";
import { virtualTime } from "./fixtures/virtual-time";
import { fakeFetch } from "../support/fetch";
import { inRequestContext } from "../support/request-context";

function probe(run: DependencyProbe["run"], ttlMs = 1000): DependencyProbe {
  return { upstream: "horizon", network: "testnet", ttlMs, run };
}

afterEach(() => {
  mock.restore();
  drainUpstreamCounts();
});

test("a row is cached for its TTL", async () => {
  let runs = 0;
  let now = 1000;
  const probes = new DependencyProbes(
    [
      probe(async () => {
        runs++;
        return [null];
      }),
    ],
    () => now
  );
  await probes.statuses();
  now += 999;
  await probes.statuses();
  expect(runs).toBe(1);
  now += 1;
  await probes.statuses();
  expect(runs).toBe(2);
});

test("concurrent readers share one probe", async () => {
  let runs = 0;
  const probes = new DependencyProbes([
    probe(async () => {
      runs++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return [null];
    }),
  ]);
  const [a, b] = await Promise.all([probes.statuses(), probes.statuses()]);
  expect(runs).toBe(1);
  expect(a).toEqual(b);
});

test("rows are cached apart: one row's TTL does not hold back another", async () => {
  const runs = { short: 0, long: 0 };
  let now = 1000;
  const probes = new DependencyProbes(
    [
      probe(async () => {
        runs.short++;
        return [null];
      }, 10),
      probe(async () => {
        runs.long++;
        return [null];
      }, 100),
    ],
    () => now
  );
  await probes.statuses();
  now += 10;
  await probes.statuses();
  expect(runs).toEqual({ short: 2, long: 1 });
});

test.each([
  [[null], "up"],
  [[null, "timeout"], "degraded"],
  [["timeout", "unavailable"], "down"],
  [[], "unconfigured"],
] as const)("providers %j are %s", async (results, state) => {
  const [row] = await new DependencyProbes([probe(async () => [...results])]).statuses();
  expect(row?.state).toBe(state);
});

test("the last error and last success outlive a recovery and an outage", async () => {
  let result: "rate_limited" | null = null;
  let now = 1_700_000_000_000;
  const probes = new DependencyProbes([probe(async () => [result], 1)], () => now);
  const [up] = await probes.statuses();
  expect(up?.lastSuccessAt).toBe(new Date(now).toISOString());
  expect(up?.lastErrorClass).toBeNull();

  const successAt = up?.lastSuccessAt;
  result = "rate_limited";
  now += 5;
  const [down] = await probes.statuses();
  expect(down?.state).toBe("down");
  expect(down?.lastSuccessAt).toBe(successAt);
  expect(down?.lastErrorClass).toBe("rate_limited");

  result = null;
  now += 5;
  const [back] = await probes.statuses();
  expect(back?.state).toBe("up");
  expect(back?.lastErrorClass).toBe("rate_limited");
});

test("a probe that throws reports a fixed class, never its text", async () => {
  const secret = "https://key-in-subdomain.provider.example/abc123";
  const [row] = await new DependencyProbes([
    probe(() => Promise.reject(new Error(secret))),
  ]).statuses();
  expect(row).toMatchObject({ state: "down", lastErrorClass: "unavailable" });
  expect(JSON.stringify(row)).not.toContain("provider.example");
});

test("DeFi and path finding keep the longer TTLs, and DeFi is one mainnet row", () => {
  const rows = liveDependencyProbes();
  for (const row of rows) {
    if (row.upstream === "defi") expect(row.ttlMs).toBe(DEFI_PROBE_TTL_MS);
    else expect(row.ttlMs).toBe(row.upstream === "paths" ? QUOTA_PROBE_TTL_MS : CORE_PROBE_TTL_MS);
  }
  expect(DEFI_PROBE_TTL_MS).toBe(1_800_000);
  expect(QUOTA_PROBE_TTL_MS).toBe(300_000);
  expect(CORE_PROBE_TTL_MS).toBe(60_000);
  expect(rows.filter((r) => r.upstream === "defi").map((r) => r.network)).toEqual(["mainnet"]);
});

test("the route exposes only the fixed fields, whatever the providers answered", async () => {
  const KEY = "aaaaaaaa";
  const url = `https://${KEY}.provider.example/${KEY}`;
  const realMain = PATH_ROUTING_API_URLS.mainnet;
  const realTest = PATH_ROUTING_API_URLS.testnet;
  const realFallbacks = HORIZON_FALLBACKS.mainnet;
  const realRpc = { ...RPC_URLS };
  const realFetch = globalThis.fetch;
  PATH_ROUTING_API_URLS.mainnet = url;
  PATH_ROUTING_API_URLS.testnet = url;
  HORIZON_FALLBACKS.mainnet = [{ url, headers: {} }];
  RPC_URLS.mainnet = url;
  RPC_URLS.testnet = url;
  const seen: string[] = [];
  globalThis.fetch = fakeFetch(async (input: string | URL | Request) => {
    seen.push(String(input));
    return new Response(JSON.stringify({ detail: `failed at ${url}`, balance: "9.99" }), {
      status: 503,
    });
  });
  const health = spyOn(rpc.Server.prototype, "getHealth").mockRejectedValue(new Error(url));
  try {
    const moduleRef = await Test.createTestingModule({
      imports: [TerminusModule.forRoot()],
      controllers: [HealthController],
    }).compile();
    const { dependencies } = await moduleRef.get(HealthController).dependencies();
    const body = JSON.stringify(dependencies);
    expect(body).not.toContain(KEY);
    expect(body).not.toContain("provider.example");
    expect(body).not.toContain("9.99");
    expect(seen.length).toBeGreaterThan(0);
    const fields = new Set(dependencies.flatMap((d) => Object.keys(d)));
    expect([...fields].sort()).toEqual([
      "lastErrorClass",
      "lastSuccessAt",
      "latencyMs",
      "network",
      "state",
      "upstream",
    ]);
    for (const row of dependencies) {
      if (row.upstream === "defi" && OCTOPOS_API_URL_MAINNET === "") {
        expect(row.state).toBe("unconfigured");
      } else {
        expect(row.state).toBe("down");
      }
      if (row.lastErrorClass !== null) {
        expect(["rate_limited", "timeout", "unavailable", "bad_response"]).toContain(
          row.lastErrorClass
        );
      }
    }
    expect(
      dependencies.find((d) => d.upstream === "horizon" && d.network === "mainnet")
    ).toMatchObject({ state: "down", lastErrorClass: "unavailable" });
  } finally {
    health.mockRestore();
    globalThis.fetch = realFetch;
    PATH_ROUTING_API_URLS.mainnet = realMain;
    PATH_ROUTING_API_URLS.testnet = realTest;
    HORIZON_FALLBACKS.mainnet = realFallbacks;
    RPC_URLS.mainnet = realRpc.mainnet;
    RPC_URLS.testnet = realRpc.testnet;
  }
});

test("OctoPos is up whatever it says of the address, and is asked at each run", async () => {
  const portfolio = { positions: [], timestamp: null, queryKeys: {} };
  const answers: Array<[Response, string]> = [
    [Response.json({ ...portfolio, source: "not-tracked" }), "up"],
    [new Response("", { status: 404 }), "down"],
    [Response.json({ ...portfolio, source: "empty" }), "up"],
  ];
  const states: Array<string | undefined> = [];
  for (const [answer] of answers) {
    spyOn(accountState, "defiPositionsDepsFor").mockReturnValue({
      octopos: { baseUrl: "https://octopos.example", fetch: fakeFetch(() => answer) },
    });
    const probes = liveDependencyProbes().filter(({ upstream }) => upstream === "defi");
    states.push((await new DependencyProbes(probes).statuses())[0]?.state);
  }
  expect(states).toEqual(answers.map(([, state]) => state));
});

test("the request whose probe asks OctoPos says how long it waited for it", async () => {
  const time = virtualTime();
  try {
    const answer = { positions: [], source: "not-tracked", timestamp: null, queryKeys: {} };
    spyOn(accountState, "defiPositionsDepsFor").mockReturnValue({
      octopos: {
        baseUrl: "https://octopos.example",
        fetch: fakeFetch(() => after(600, Response.json(answer))),
      },
    });
    const probes = liveDependencyProbes().filter(({ upstream }) => upstream === "defi");
    const waited = await inRequestContext(async () => {
      await new DependencyProbes(probes).statuses();
      return currentUpstreamMs()?.get("defi");
    });
    expect(waited).toBe(600);
  } finally {
    time.restore();
  }
});

describe("a live probe", () => {
  const ORIGIN = "https://provider.example";
  const realFetch = globalThis.fetch;
  const real = { rpc: RPC_URLS.testnet, horizon: PATH_ROUTING_API_URLS.testnet };
  const fallbacks = HORIZON_FALLBACKS.testnet;

  beforeEach(() => {
    RPC_URLS.testnet = ORIGIN;
    PATH_ROUTING_API_URLS.testnet = ORIGIN;
    HORIZON_FALLBACKS.testnet = [];
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    RPC_URLS.testnet = real.rpc;
    PATH_ROUTING_API_URLS.testnet = real.horizon;
    HORIZON_FALLBACKS.testnet = fallbacks;
  });

  /** One testnet row, when the first `failing` requests end with `failure` and the rest are answered. */
  async function rowOf(upstream: DependencyProbe["upstream"], failing: number, failure: Error) {
    let asked = 0;
    globalThis.fetch = fakeFetch(async () => {
      if (++asked <= failing) throw failure;
      return Response.json({ jsonrpc: "2.0", id: 1, result: { status: "healthy" } });
    });
    const probes = liveDependencyProbes().filter(
      (row) => row.upstream === upstream && row.network === "testnet"
    );
    const [row] = await new DependencyProbes(probes).statuses();
    return { state: row?.state, lastErrorClass: row?.lastErrorClass, asked };
  }

  test.each(["rpc", "horizon", "paths"] as const)(
    "of %s asks once more when its connection had gone",
    async (upstream) => {
      const gone = new TypeError("fetch failed");
      expect(await rowOf(upstream, 1, gone)).toEqual({
        state: "up",
        lastErrorClass: null,
        asked: 2,
      });
      expect(await rowOf(upstream, 2, gone)).toEqual({
        state: "down",
        lastErrorClass: "unavailable",
        asked: 2,
      });
    }
  );

  test("of the RPC does not ask again after a timeout", async () => {
    const timeout = new DOMException("The operation timed out.", "TimeoutError");
    expect(await rowOf("rpc", 1, timeout)).toMatchObject({ state: "down", asked: 1 });
  });
});
