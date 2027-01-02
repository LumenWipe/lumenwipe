import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HORIZON_FALLBACKS, PATH_ROUTING_API_URLS } from "@/config/networks";
import { idleLimitMs } from "@/lib/utils/provider-connections";

// That Node's fetch keeps and resumes connections is checked in the built image, by
// scripts/check-provider-connections.sh: under Bun the undici package does nothing.
describe("how long a connection nobody uses is kept", () => {
  const url = PATH_ROUTING_API_URLS.mainnet;
  const fallbacks = HORIZON_FALLBACKS.mainnet;

  beforeEach(() => {
    PATH_ROUTING_API_URLS.mainnet = "https://horizon.example.org/";
    HORIZON_FALLBACKS.mainnet = [{ url: "https://second.example.org/horizon/v1", headers: {} }];
  });
  afterEach(() => {
    PATH_ROUTING_API_URLS.mainnet = url;
    HORIZON_FALLBACKS.mainnet = fallbacks;
  });

  test("one to a Horizon provider goes before the 60 seconds at which Horizon closes it", () => {
    for (const origin of ["https://horizon.example.org", "https://second.example.org"]) {
      expect(idleLimitMs(origin)).toBeLessThan(60_000);
      expect(idleLimitMs(origin)).toBeGreaterThan(50_000);
    }
  });

  test("one to any other provider lasts from one request of a visitor to the next", () => {
    expect(idleLimitMs("https://rpc.example.org")).toBe(240_000);
  });

  test("a Horizon address that is not one breaks no other provider", () => {
    HORIZON_FALLBACKS.mainnet = [{ url: "second.example.org", headers: {} }];
    expect(idleLimitMs("https://rpc.example.org")).toBe(240_000);
    expect(idleLimitMs("https://horizon.example.org")).toBeLessThan(60_000);
  });
});
