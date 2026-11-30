import { expect, test } from "bun:test";
import { PHASE_PRODUCTION_SERVER } from "next/constants.js";
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import config from "@/next.config.mjs";

async function redirectFor(path: string) {
  const rules = await config(PHASE_PRODUCTION_SERVER).redirects!();
  return rules.find((r) => !("has" in r && r.has) && getPathMatch(r.source)(path) !== false);
}

test("allowances › the bare path goes to the mainnet page, temporarily", async () => {
  expect(await redirectFor("/allowances")).toEqual({
    source: "/allowances",
    destination: "/mainnet/allowances",
    permanent: false,
  });
});

test("allowances › the network pages are not redirected", async () => {
  expect(await redirectFor("/mainnet/allowances")).toBeUndefined();
  expect(await redirectFor("/testnet/allowances")).toBeUndefined();
});
