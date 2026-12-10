import { NextRequest } from "next/server";
import type { Network } from "@lumenwipe/sdk";
import { apiLocaleOf } from "@/lib/api/app-locale";
import { APP_LOCALE_HEADER } from "@/lib/i18n/locale";
import { getApiClient } from "@/lib/api/server-client";
import { proxy } from "@/lib/api/proxy";
import { rateLimitProxy } from "@/lib/api/rate-limit";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ network: string; address: string }> }
) {
  const limited = await rateLimitProxy(req, "mediator-check", { params });
  if (limited) return limited;
  const { network, address } = await params;
  return proxy(
    () => getApiClient().mediatorCheck(address, network as Network, apiLocaleOf(req)),
    "public, s-maxage=30, stale-while-revalidate=120",
    // The only shared-cached answer worded in the tab's language: kept apart per language.
    { Vary: APP_LOCALE_HEADER }
  );
}
