import { NextRequest } from "next/server";
import type { Network } from "@lumenwipe/sdk";
import { apiLocaleOf } from "@/lib/api/app-locale";
import { getApiClient } from "@/lib/api/server-client";
import { proxy } from "@/lib/api/proxy";
import { rateLimitProxy } from "@/lib/api/rate-limit";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ network: string; address: string }> }
) {
  const limited = await rateLimitProxy(req, "allowances", { params });
  if (limited) return limited;
  const { network, address } = await params;
  return proxy(() => getApiClient().getAllowances(address, network as Network, apiLocaleOf(req)));
}
