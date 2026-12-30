import type { Network } from "@lumenwipe/types";
import { SLIPPAGE_BPS } from "@/config/constants";
import { floorUnderQuote, xlmContractId } from "@/lib/soroswap/conversion-quotes";
import type {
  ProviderQuoteOutcome,
  TokenConversionQuote,
  XoxnoRawQuote,
} from "@/lib/soroswap/conversion-quotes";
import { fetchAgainIfCut } from "@/lib/stellar/upstream-client";
import { countedFetch } from "@/lib/stellar/upstream-metrics";
import { readXoxnoRoute } from "@/lib/xoxno/route";

/**
 * Soroban token conversion quotes through XOXNO's swap aggregator (stellar-swap.xoxno.com), raced
 * alongside Soroswap and xBull. The API needs no key. It is asked for a quote only, never for a
 * transaction, so it learns the token and the amount and never the account. Its quote already
 * carries the route the contract takes, minimum included, and the build uses those bytes as they
 * are once `readXoxnoRoute` has read them. Mainnet only: the aggregator has no testnet deployment.
 */

export const XOXNO_QUOTE_TIMEOUT_MS = 8_000;
const DEFAULT_XOXNO_API_URL = "https://stellar-swap.xoxno.com";

export function readXoxnoEnv(env: NodeJS.ProcessEnv = process.env): {
  baseUrl: string;
  enabled: boolean;
} {
  return {
    baseUrl: env.XOXNO_SWAP_API_URL?.trim() || DEFAULT_XOXNO_API_URL,
    enabled: env.XOXNO_CONVERSION_ENABLED === "true",
  };
}

export interface XoxnoConversionDeps {
  /** Null when XOXNO is disabled, so every quote reads as `disabled`. */
  fetch: typeof fetch | null;
  baseUrl: string;
  now: () => number;
}

export function defaultXoxnoConversionDeps(): XoxnoConversionDeps {
  const env = readXoxnoEnv();
  return {
    fetch: env.enabled ? fetchAgainIfCut(countedFetch("xoxno", "mainnet", globalThis.fetch)) : null,
    baseUrl: env.baseUrl,
    now: () => Date.now(),
  };
}

function asPositiveBigInt(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const n = BigInt(value);
  return n > 0n ? n : null;
}

/** An error body: an unknown pair answers 404 `no_route`, and a token the API does not follow 400
 *  "... not tracked in snapshot". Both mean there is no route here. */
async function failureOf(res: Response): Promise<ProviderQuoteOutcome> {
  if (res.status === 429) return { kind: "rate_limited" };
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const code = body?.code;
  if (res.status === 503 && code === "overloaded") return { kind: "rate_limited" };
  if (res.status === 404 && code === "no_route") return { kind: "no_route" };
  if (res.status === 400 && JSON.stringify(body).includes("not tracked")) {
    return { kind: "no_route" };
  }
  return { kind: "unavailable" };
}

/** The API rounds the minimum on its own side, so it may sit this far under ours: one stroop, plus
 *  one part in a million of the quote. */
function withinRounding(minOut: bigint, amountOut: bigint): boolean {
  return minOut + 1n + amountOut / 1_000_000n >= floorUnderQuote(amountOut);
}

/**
 * Quotes the whole balance of a token into XLM through XOXNO and says why when it cannot. Never
 * throws. The minimum is the one encoded in the route, which is the one the contract enforces, and
 * a quote whose route does not read as this exact swap is a failed read.
 */
export async function quoteTokenToXlmViaXoxnoOutcome(
  token: string,
  amountIn: bigint,
  network: Network,
  deps: XoxnoConversionDeps = defaultXoxnoConversionDeps()
): Promise<ProviderQuoteOutcome> {
  if (!deps.fetch || network === "testnet") return { kind: "disabled" };
  if (amountIn <= 0n) return { kind: "no_route" };
  const xlm = xlmContractId(network);
  if (token === xlm) return { kind: "no_route" };

  let raw: XoxnoRawQuote;
  try {
    const url = new URL("/api/v1/quote", deps.baseUrl);
    url.searchParams.set("from", token);
    url.searchParams.set("to", xlm);
    url.searchParams.set("amount_in", amountIn.toString());
    url.searchParams.set("platform", "aggregator");
    url.searchParams.set("slippage", (SLIPPAGE_BPS / 10_000).toString());
    url.searchParams.set("referral_id", "0");
    const res = await deps.fetch(url.toString(), {
      signal: AbortSignal.timeout(XOXNO_QUOTE_TIMEOUT_MS),
    });
    if (!res.ok) return await failureOf(res);
    raw = (await res.json()) as XoxnoRawQuote;
  } catch {
    return { kind: "unavailable" };
  }

  if (raw.from !== token || raw.to !== xlm) return { kind: "unavailable" };
  if (raw.mode !== "forward" || raw.platform !== "aggregator") return { kind: "unavailable" };
  if (asPositiveBigInt(raw.amountIn) !== amountIn) return { kind: "unavailable" };
  const amountOut = asPositiveBigInt(raw.amountOut);
  if (amountOut === null || typeof raw.routeXdr !== "string") return { kind: "unavailable" };
  const route = readXoxnoRoute(Buffer.from(raw.routeXdr, "base64"));
  if (!route || route.tokenIn !== token || route.tokenOut !== xlm) return { kind: "unavailable" };
  if (route.minOut > amountOut || !withinRounding(route.minOut, amountOut)) {
    return { kind: "unavailable" };
  }
  return {
    kind: "quote",
    quote: {
      token,
      amountIn: amountIn.toString(),
      amountOut: amountOut.toString(),
      minAmountOut: route.minOut.toString(),
      platform: "aggregator",
      route: ["xoxno"],
      raw,
    },
  };
}

/** The build round's wrapper over `quoteTokenToXlmViaXoxnoOutcome`: a quote, or null. */
export async function quoteTokenToXlmViaXoxno(
  token: string,
  amountIn: bigint,
  network: Network,
  deps: XoxnoConversionDeps = defaultXoxnoConversionDeps()
): Promise<TokenConversionQuote | null> {
  const outcome = await quoteTokenToXlmViaXoxnoOutcome(token, amountIn, network, deps);
  return outcome.kind === "quote" ? outcome.quote : null;
}
