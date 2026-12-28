import { afterEach, expect, spyOn, test } from "bun:test";
import { submitClassicViaHorizon } from "@/lib/horizon-submit";

const REFUSAL = JSON.stringify({ extras: { result_codes: { transaction: "tx_bad_seq" } } });

const fetchSpy = spyOn(globalThis, "fetch");
afterEach(() => fetchSpy.mockReset());

test("a refusal keeps its code on a server that mislabels compressed answers", async () => {
  fetchSpy.mockImplementation((async (_url: string | URL | Request, init?: RequestInit) =>
    new Headers(init?.headers).get("accept-encoding") === "identity"
      ? new Response(REFUSAL, { status: 400 })
      : new Response("not gzip", { status: 400 })) as typeof fetch);

  await expect(submitClassicViaHorizon("AAAA")).rejects.toMatchObject({ resultCode: "tx_bad_seq" });
});
