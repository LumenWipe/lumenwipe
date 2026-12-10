import type { Locale } from "@/lib/i18n/locale";

const UPSTREAM_TIMEOUT_MS = 15_000;

/**
 * Builds the API call for an integrator route. Only the caller's own session `Authorization` is
 * forwarded: these routes authenticate the wallet owner, so the shared server-side API key must
 * never be attached. The API words its text in `locale`, the tab's, sent as `Accept-Language`.
 */
export function buildUpstreamRequest(
  baseUrl: string,
  path: string,
  method: "GET" | "POST",
  authorization: string | null,
  bodyText: string,
  locale: Locale
): { url: string; init: RequestInit } {
  const headers: Record<string, string> = { Accept: "application/json", "Accept-Language": locale };
  if (authorization) headers.Authorization = authorization;
  if (method === "POST" && bodyText) headers["Content-Type"] = "application/json";
  return {
    url: `${baseUrl.replace(/\/+$/, "")}/v1/integrator/${path}`,
    init: {
      method,
      headers,
      body: method === "POST" && bodyText ? bodyText : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    },
  };
}
