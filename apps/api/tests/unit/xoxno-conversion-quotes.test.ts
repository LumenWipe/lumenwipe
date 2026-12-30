import { expect, test } from "bun:test";
import { Address } from "@stellar/stellar-sdk";
import {
  floorUnderQuote,
  xlmContractId,
  type XoxnoRawQuote,
} from "@/lib/soroswap/conversion-quotes";
import {
  defaultXoxnoConversionDeps,
  quoteTokenToXlmViaXoxno,
  quoteTokenToXlmViaXoxnoOutcome,
  readXoxnoEnv,
} from "@/lib/xoxno/conversion-quotes";
import { fakeFetch } from "../support/fetch";
import { encodeRoute } from "../support/xoxno-route";
import fixture from "../fixtures/xoxno-execute-strategy-sample.json";

const TOKEN = fixture.token;
const XLM = xlmContractId("mainnet");
const AMOUNT_IN = BigInt(fixture.quote.amountIn);
const AMOUNT_OUT = BigInt(fixture.quote.amountOut);
const POOL = Address.contract(Buffer.alloc(32, 7)).toString();
const OTHER = Address.contract(Buffer.alloc(32, 8)).toString();

const deps = (fetchImpl: typeof fetch | null) => ({
  fetch: fetchImpl,
  baseUrl: "https://stellar-swap.xoxno.com",
  now: () => 1_700_000_000_000,
});

const answering = (status: number, body: unknown): typeof fetch =>
  fakeFetch(async () => new Response(JSON.stringify(body), { status }));

const ask = (body: unknown, status = 200) =>
  quoteTokenToXlmViaXoxnoOutcome(TOKEN, AMOUNT_IN, "mainnet", deps(answering(status, body)));

const quoteWith = (over: Partial<XoxnoRawQuote>): XoxnoRawQuote => ({ ...fixture.quote, ...over });

const route = (minOut: bigint, assets = [TOKEN, XLM, POOL]): string =>
  Buffer.from(encodeRoute({ amounts: [minOut], assets })).toString("base64");

test("a real quote becomes a conversion whose floor is the minimum the route itself enforces", async () => {
  const outcome = await ask(fixture.quote);
  expect(outcome).toMatchObject({
    kind: "quote",
    quote: {
      token: TOKEN,
      amountIn: fixture.quote.amountIn,
      amountOut: fixture.quote.amountOut,
      route: ["xoxno"],
    },
  });
  const floor = outcome.kind === "quote" ? BigInt(outcome.quote.minAmountOut) : 0n;
  expect(floor).toBeLessThan(AMOUNT_OUT);
  expect(floorUnderQuote(AMOUNT_OUT) - floor).toBeLessThanOrEqual(1n + AMOUNT_OUT / 1_000_000n);
});

test("the request names the token, the amount and our slippage, and never an account or a referral", async () => {
  let asked = new URL("https://unset.test");
  const fetchImpl = fakeFetch(async (input: string | URL) => {
    asked = new URL(input.toString());
    return new Response(JSON.stringify(fixture.quote));
  });
  await quoteTokenToXlmViaXoxno(TOKEN, AMOUNT_IN, "mainnet", deps(fetchImpl));
  expect(asked.origin + asked.pathname).toBe("https://stellar-swap.xoxno.com/api/v1/quote");
  expect(Object.fromEntries(asked.searchParams)).toEqual({
    from: TOKEN,
    to: XLM,
    amount_in: fixture.quote.amountIn,
    platform: "aggregator",
    slippage: "0.005",
    referral_id: "0",
  });
});

test("the API's errors are told apart: no route, over its limit, and anything else unavailable", async () => {
  expect(await ask({ code: "no_route" }, 404)).toEqual({ kind: "no_route" });
  expect(
    await ask({ code: "invalid_request", message: "token not tracked in snapshot" }, 400)
  ).toEqual({ kind: "no_route" });
  expect(await ask({}, 429)).toEqual({ kind: "rate_limited" });
  expect(await ask({ code: "overloaded" }, 503)).toEqual({ kind: "rate_limited" });
  expect(await ask({ code: "snapshot_stale" }, 503)).toEqual({ kind: "unavailable" });
  expect(await ask({ code: "invalid_request", message: "bad amount" }, 400)).toEqual({
    kind: "unavailable",
  });
  expect(await ask({}, 404)).toEqual({ kind: "unavailable" });
  const down = fakeFetch(async () => {
    throw new Error("network down");
  });
  expect(await quoteTokenToXlmViaXoxnoOutcome(TOKEN, 1n, "mainnet", deps(down))).toEqual({
    kind: "unavailable",
  });
});

test("a quote for another token, amount, direction or venue is a failed read", async () => {
  for (const over of [
    { from: OTHER },
    { to: OTHER },
    { amountIn: "1" },
    { amountOut: "0" },
    { amountOut: "1.5" },
    { mode: "reverse" },
    { platform: "router" },
    { routeXdr: "" },
    { routeXdr: "AAAA" },
  ]) {
    expect(await ask(quoteWith(over))).toEqual({ kind: "unavailable" });
  }
});

test("a route that sells or buys something else, or whose minimum is not our floor, is a failed read", async () => {
  const floor = floorUnderQuote(AMOUNT_OUT);
  const accepted = await ask(quoteWith({ routeXdr: route(floor) }));
  expect(accepted).toMatchObject({ kind: "quote", quote: { minAmountOut: floor.toString() } });
  for (const routeXdr of [
    route(floor, [OTHER, XLM, POOL]),
    route(floor, [TOKEN, OTHER, POOL]),
    route(1n),
    route(floor - 2n - AMOUNT_OUT / 1_000_000n),
    route(AMOUNT_OUT + 1n),
  ]) {
    expect(await ask(quoteWith({ routeXdr }))).toEqual({ kind: "unavailable" });
  }
});

test("it is off unless enabled, never called on testnet, and has no route for XLM or an empty balance", async () => {
  const untouched = fakeFetch(async () => {
    throw new Error("must not be called");
  });
  const outcome = (token: string, amount: bigint, network: "mainnet" | "testnet") =>
    quoteTokenToXlmViaXoxnoOutcome(token, amount, network, deps(untouched));
  expect(await quoteTokenToXlmViaXoxnoOutcome(TOKEN, 1n, "mainnet", deps(null))).toEqual({
    kind: "disabled",
  });
  expect(await outcome(TOKEN, 1n, "testnet")).toEqual({ kind: "disabled" });
  expect(await outcome(TOKEN, 0n, "mainnet")).toEqual({ kind: "no_route" });
  expect(await outcome(XLM, 1n, "mainnet")).toEqual({ kind: "no_route" });

  expect(readXoxnoEnv({})).toEqual({
    baseUrl: "https://stellar-swap.xoxno.com",
    enabled: false,
  });
  const env = { XOXNO_CONVERSION_ENABLED: "true", XOXNO_SWAP_API_URL: " https://x.test " };
  expect(readXoxnoEnv(env)).toEqual({
    baseUrl: "https://x.test",
    enabled: true,
  });
  expect(defaultXoxnoConversionDeps().fetch).toBeNull();
});
