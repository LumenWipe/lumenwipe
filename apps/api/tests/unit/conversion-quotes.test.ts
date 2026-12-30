/**
 * Soroswap quotes: the API proposes a route and a price; this module decides whether that is a
 * conversion the close can offer, and computes the floor itself.
 */
import { expect, test } from "bun:test";
import { Address } from "@stellar/stellar-sdk";
import { TradeType, type ExactInQuoteResponse, type QuoteResponse } from "@soroswap/sdk";
import { soroswapQuote } from "../support/quotes";
import { SLIPPAGE_BPS } from "@/config/constants";
import {
  CONVERSION_PROTOCOLS,
  buildTokenConversion,
  floorUnderQuote,
  isConversionEnabled,
  isRateLimitRejection,
  quoteTokenToXlm,
  quoteTokenToXlmOutcome,
  xlmContractId,
  type ConversionSdk,
  type XBullRawQuote,
  type TokenConversionQuote,
} from "@/lib/soroswap/conversion-quotes";

const TOKEN = Address.contract(Buffer.alloc(32, 1)).toString();
const XLM = xlmContractId("mainnet");

function rawQuote(over: Partial<ExactInQuoteResponse> = {}): ExactInQuoteResponse {
  return soroswapQuote(TOKEN, XLM, {
    amountOut: 524_963_090n,
    // Observed live: the API's own threshold equals the quote - no floor at all.
    otherAmountThreshold: 524_963_090n,
    rawTrade: { amountIn: 100_000_000n, amountOutMin: 522_338_275n, distribution: [] },
    ...over,
  });
}

function fakeSdk(
  answer: QuoteResponse | Error | Record<string, unknown>,
  xdr = "AAAA"
): ConversionSdk & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    async quote(request) {
      calls.push(request);
      if (answer instanceof Error) throw answer;
      if (!("assetIn" in answer)) throw answer;
      return answer as QuoteResponse;
    },
    async build(request) {
      calls.push(request);
      return { xdr, action: "swap", description: "" };
    },
  };
}

const deps = (sdk: ConversionSdk | null) => ({ sdk, now: () => 1_700_000_000_000 });

test("a quote becomes a conversion with our own floor under it, never the API's threshold", async () => {
  const sdk = fakeSdk(rawQuote());
  const quote = await quoteTokenToXlm(TOKEN, 100_000_000n, "mainnet", deps(sdk));
  expect(quote).toMatchObject({
    token: TOKEN,
    amountIn: "100000000",
    amountOut: "524963090",
    minAmountOut: floorUnderQuote(524_963_090n).toString(),
    platform: "aggregator",
    route: ["soroswap"],
  });
  expect(BigInt(quote!.minAmountOut)).toBeLessThan(524_963_090n);
  expect(floorUnderQuote(10_000n)).toBe(BigInt(10_000 - SLIPPAGE_BPS));
  // The request asked for every protocol, the whole amount, exact-in, into XLM.
  expect(sdk.calls[0]).toMatchObject({
    assetIn: TOKEN,
    assetOut: XLM,
    amount: 100_000_000n,
    tradeType: TradeType.EXACT_IN,
    protocols: CONVERSION_PROTOCOLS,
  });
});

test("no route, an error, a mismatched or empty answer, or conversion switched off all read as not convertible", async () => {
  expect(
    await quoteTokenToXlm(TOKEN, 1n, "mainnet", deps(fakeSdk(new Error("No path found"))))
  ).toBeNull();
  expect(await quoteTokenToXlm(TOKEN, 1n, "mainnet", deps(null))).toBeNull();
  expect(await quoteTokenToXlm(TOKEN, 0n, "mainnet", deps(fakeSdk(rawQuote())))).toBeNull();
  expect(await quoteTokenToXlm(XLM, 5n, "mainnet", deps(fakeSdk(rawQuote())))).toBeNull();
  const cases: Array<Partial<ExactInQuoteResponse>> = [
    { amountOut: 0n },
    { amountIn: 99n },
    { assetOut: TOKEN },
    { assetIn: XLM },
    { platform: "phoenix" as never },
    { platform: "sdex" as never },
    { amountOut: "abc" as never },
  ];
  for (const over of cases) {
    expect(
      await quoteTokenToXlm(TOKEN, 100_000_000n, "mainnet", deps(fakeSdk(rawQuote(over))))
    ).toBeNull();
  }
  // A quote too small to leave anything after slippage is not a swap worth offering.
  expect(
    await quoteTokenToXlm(
      TOKEN,
      1n,
      "mainnet",
      deps(fakeSdk(rawQuote({ amountIn: 1n, amountOut: 1n })))
    )
  ).toBeNull();
});

test("building echoes the API's quote back as the account, and an empty or failed build is null", async () => {
  const sdk = fakeSdk(rawQuote(), "AAAAAgAA");
  const quote = (await quoteTokenToXlm(TOKEN, 100_000_000n, "mainnet", deps(sdk)))!;
  const from = "GBZVDYLAYVGQW6GVBUXROVXZO3AQXC6ZQRJYCNHVXU7NG26BJTHKFSIK";
  expect(await buildTokenConversion(quote, from, "mainnet", deps(sdk))).toBe("AAAAAgAA");
  expect(sdk.calls[1]).toMatchObject({ quote: quote.raw, from, to: from });
  expect(
    await buildTokenConversion(quote, from, "mainnet", deps(fakeSdk(rawQuote(), "")))
  ).toBeNull();
  expect(await buildTokenConversion(quote, from, "mainnet", deps(null))).toBeNull();
});

test("buildTokenConversion rejects a non-Soroswap raw quote (xBull shape) and returns null", async () => {
  const xbullRaw: XBullRawQuote = {
    route: "soroswap",
    fromAmount: "100000000",
    toAmount: "524963090",
    fromAsset: TOKEN,
    toAsset: XLM,
    fee: { platformFee: "0", referralsFee: "0" },
  };
  const quote: TokenConversionQuote = {
    token: TOKEN,
    amountIn: "100000000",
    amountOut: "524963090",
    minAmountOut: "523000000",
    platform: "aggregator",
    route: ["soroswap"],
    raw: xbullRaw,
  };
  const from = "GBZVDYLAYVGQW6GVBUXROVXZO3AQXC6ZQRJYCNHVXU7NG26BJTHKFSIK";
  const sdk = fakeSdk(rawQuote());
  expect(await buildTokenConversion(quote, from, "mainnet", deps(sdk))).toBeNull();
});

test("conversion is enabled only with the flag on and a key set", () => {
  expect(isConversionEnabled({ enabled: true, apiKey: "sk_x", baseUrl: undefined })).toBe(true);
  expect(isConversionEnabled({ enabled: true, apiKey: undefined, baseUrl: undefined })).toBe(false);
  expect(isConversionEnabled({ enabled: false, apiKey: "sk_x", baseUrl: undefined })).toBe(false);
});

const outcomeOf = (answer: Parameters<typeof fakeSdk>[0]) =>
  quoteTokenToXlmOutcome(TOKEN, 100_000_000n, "mainnet", { sdk: fakeSdk(answer), now: () => 0 });

test("the SDK's rate-limit rejection (its body, without the status) reads as rate_limited, never no route", async () => {
  expect((await outcomeOf({ statusCode: 429, message: "Too Many Requests" })).kind).toBe(
    "rate_limited"
  );
  expect((await outcomeOf({ message: "Rate limit exceeded" })).kind).toBe("rate_limited");
  expect(isRateLimitRejection(new Error("rate limit"))).toBe(false);
  expect(isRateLimitRejection("Rate limit exceeded")).toBe(false);
});

test("Soroswap's own no-path rejection, as observed live, is no_route rather than a failure", async () => {
  const body = {
    title: "No path found",
    detail: "No path found",
    extra: {},
    error: "Quote Failed",
  };
  expect((await outcomeOf(body)).kind).toBe("no_route");
  expect((await outcomeOf({ ...body, title: "Internal error" })).kind).toBe("unavailable");
  expect((await outcomeOf(new Error("No path found"))).kind).toBe("unavailable");
});

test("any other rejection, or an answer that does not add up, is unavailable", async () => {
  expect((await outcomeOf({ statusCode: 500, message: "Internal" })).kind).toBe("unavailable");
  expect((await outcomeOf(new Error("socket hang up"))).kind).toBe("unavailable");
  expect((await outcomeOf(rawQuote({ amountIn: 1n }))).kind).toBe("unavailable");
  expect((await outcomeOf(rawQuote({ assetOut: TOKEN }))).kind).toBe("unavailable");
  expect((await outcomeOf(rawQuote({ amountOut: "x" as never }))).kind).toBe("unavailable");
});

test("an answer of no usable route is no_route, and a missing key is disabled", async () => {
  expect((await outcomeOf(rawQuote({ amountOut: 0n }))).kind).toBe("no_route");
  expect((await outcomeOf(rawQuote({ platform: "sdex" as never }))).kind).toBe("no_route");
  expect((await outcomeOf(rawQuote({ amountOut: 1n }))).kind).toBe("no_route");
  expect(
    (await quoteTokenToXlmOutcome(TOKEN, 1n, "mainnet", { sdk: null, now: () => 0 })).kind
  ).toBe("disabled");
});

test("the build round's null wrapper answers exactly what the outcome holds", async () => {
  for (const answer of [
    rawQuote(),
    rawQuote({ amountOut: 0n }),
    rawQuote({ amountIn: 1n }),
    { statusCode: 429 },
    new Error("down"),
  ]) {
    const outcome = await outcomeOf(answer);
    const wrapped = await quoteTokenToXlm(TOKEN, 100_000_000n, "mainnet", {
      sdk: fakeSdk(answer),
      now: () => 0,
    });
    expect(wrapped).toEqual(outcome.kind === "quote" ? outcome.quote : null);
  }
});
