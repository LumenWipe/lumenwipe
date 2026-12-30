/** The registry is small and served from our own API; anything slower than this is a stall,
 *  not a slow response. */
export const REGISTRY_FETCH_TIMEOUT_MS = 8_000;

/**
 * Asks for the served registry. Bounded: a failure degrades to the bundled floor, but a hang does
 * not degrade at all. The analyze page waits for this before it shows the account, so an endpoint
 * that accepts the connection and never answers would leave the user on the spinner with no error,
 * no retry and no way out but a reload.
 */
export async function requestRegistry(limitMs = REGISTRY_FETCH_TIMEOUT_MS): Promise<Response> {
  const signal = AbortSignal.timeout(limitMs);
  const res = await fetch("/api/config/exchange-registry", { signal });
  // Its body is read here: the limit would cut one that is still unread when it runs out.
  return new Response(await res.arrayBuffer(), res);
}
