import { NextRequest, NextResponse } from "next/server";
import type { Network } from "@lumenwipe/sdk";
import { apiLocaleOf } from "@/lib/api/app-locale";
import { getApiClient } from "@/lib/api/server-client";
import { proxy } from "@/lib/api/proxy";
import { rateLimitProxy } from "@/lib/api/rate-limit";

// Above the SDK timeout in server-client.ts, which is above the API's submit budget, so the API
// names the outcome rather than the platform cutting it off.
export const maxDuration = 55;

export async function POST(req: NextRequest, { params }: { params: Promise<{ network: string }> }) {
  const { network } = await params;

  const limited = await rateLimitProxy(req, "submit", { params });
  if (limited) return limited;

  let body: { signedXdr?: unknown };
  try {
    body = (await req.json()) as { signedXdr?: unknown };
  } catch {
    return NextResponse.json(
      { error: { code: "invalid_body", message: "Request body must be valid JSON." } },
      { status: 400 }
    );
  }
  const signedXdr = typeof body.signedXdr === "string" ? body.signedXdr : "";

  return proxy(() => getApiClient().submit(signedXdr, network as Network, apiLocaleOf(req)));
}
