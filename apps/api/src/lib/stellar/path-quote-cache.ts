import type { Network } from "@/config/networks";
import { fetchConversionPath, type PathResult } from "@/lib/stellar/path-finding";

/** How long a plan may reuse a route answer. Short against the market, long against a user
 *  changing answers: re-plans of one account land seconds apart. */
export const PATH_QUOTE_TTL_MS = 15_000;

/** Bounds the memory one burst of large accounts can take. */
export const PATH_QUOTE_CACHE_MAX_ENTRIES = 5_000;

interface Entry {
  result: PathResult;
  expiresAt: number;
}

const answers = new Map<string, Entry>();
const pending = new Map<string, Promise<PathResult>>();

const keyOf = (network: Network, fromAsset: string, amount: string): string =>
  `${network}\n${fromAsset}\n${amount}`;

/** Test-only: forgets every answer so one test's quotes don't price another test's plan. */
export function resetPathQuoteCache(): void {
  answers.clear();
  pending.clear();
}

/**
 * `fetchConversionPath` to XLM for pricing a plan, answered from the last lookup of the same
 * network, asset and amount while it is younger than `PATH_QUOTE_TTL_MS`, and shared with a
 * lookup of the same key already in flight. An unavailable answer is never kept. Building a
 * transaction does not come through here: it quotes live right before it builds.
 */
export async function cachedConversionPath(
  fromAsset: string,
  amount: string,
  network: Network,
  now: () => number = Date.now
): Promise<PathResult> {
  const key = keyOf(network, fromAsset, amount);
  const kept = answers.get(key);
  if (kept && kept.expiresAt > now()) return kept.result;
  if (kept) answers.delete(key);

  const inFlight = pending.get(key);
  if (inFlight) return inFlight;

  const lookup = fetchConversionPath(fromAsset, amount, network)
    .then((result) => {
      if (result.kind !== "unavailable") {
        answers.set(key, { result, expiresAt: now() + PATH_QUOTE_TTL_MS });
        if (answers.size > PATH_QUOTE_CACHE_MAX_ENTRIES) {
          answers.delete(answers.keys().next().value!);
        }
      }
      return result;
    })
    .finally(() => pending.delete(key));
  pending.set(key, lookup);
  return lookup;
}
