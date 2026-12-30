import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readXoxnoRoute } from "@/lib/stellar/xoxno-route";
import sample from "./fixtures/xoxno-swap.json";

const REPO = join(import.meta.dir, "../../../..");

test("the browser reads a real route", () => {
  expect(readXoxnoRoute(Buffer.from(sample.quote.routeXdr, "base64"))).toMatchObject({
    tokenIn: sample.quote.from,
    tokenOut: sample.quote.to,
  });
});

test("the browser and the API read routes with the same code", () => {
  const code = (path: string): string => {
    const source = readFileSync(join(REPO, path), "utf8");
    return source.slice(source.indexOf("export interface XoxnoRoute"));
  };
  const browser = code("apps/web/lib/stellar/xoxno-route.ts");
  expect(browser).toContain("export function readXoxnoRoute");
  expect(browser).toBe(code("apps/api/src/lib/xoxno/route.ts"));
});
