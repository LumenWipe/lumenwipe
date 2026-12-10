import { afterEach, describe, expect, test } from "bun:test";
import {
  createKey,
  createSession,
  endSession,
  getSession,
  IntegratorRequestError,
  listKeys,
} from "@/lib/integrator/client";
import { buildUpstreamRequest } from "@/lib/integrator/upstream";
import { setAppLocale } from "@/lib/i18n/app-locale";
import { APP_LOCALE_HEADER } from "@/lib/i18n/locale";
import { noticeText } from "@/lib/i18n/notice";
import { fakeFetch } from "./fixtures/fetch";

const realFetch = globalThis.fetch;

function stubFetch(status: number, body: unknown): { calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = fakeFetch(async (url, init) => {
    calls.push({ url, init: init ?? {} });
    return new Response(JSON.stringify(body), { status });
  });
  return { calls };
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("buildUpstreamRequest", () => {
  test("forwards only the caller's session authorization", () => {
    const { url, init } = buildUpstreamRequest(
      "http://api.test/",
      "keys",
      "GET",
      "Bearer lws.session",
      "",
      "en"
    );
    const headers = init.headers as Record<string, string>;
    expect(url).toBe("http://api.test/v1/integrator/keys");
    expect(headers.Authorization).toBe("Bearer lws.session");
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain("x-api-key");
  });

  test("sends no authorization when the caller has none", () => {
    const { init } = buildUpstreamRequest(
      "http://api.test",
      "auth/challenge",
      "POST",
      null,
      "{}",
      "en"
    );
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(init.body).toBe("{}");
  });

  test("asks the API for the tab's language", () => {
    const { init } = buildUpstreamRequest("http://api.test", "keys", "GET", null, "", "es");
    expect((init.headers as Record<string, string>)["Accept-Language"]).toBe("es");
  });

  test("never sends a body on GET", () => {
    const { init } = buildUpstreamRequest("http://api.test", "keys", "GET", null, "ignored", "en");
    expect(init.body).toBeUndefined();
  });
});

describe("integrator client", () => {
  test("sends no credential of its own: the session rides in the httpOnly cookie", async () => {
    const { calls } = stubFetch(200, { keys: [], usage: { today: 0, last30Days: 0 } });
    await listKeys();
    const headers = calls[0].init.headers as Record<string, string>;
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain("authorization");
    expect(calls[0].init.credentials).toBe("same-origin");
    expect(calls[0].url).toBe("/api/integrator/keys");
  });

  test("restores, starts and ends the session through the session route", async () => {
    const { calls } = stubFetch(200, { address: "G", expiresAt: "2026-01-01T00:00:00.000Z" });
    expect(await getSession()).toEqual({ address: "G", expiresAt: "2026-01-01T00:00:00.000Z" });
    await createSession("G", "m", "s");
    expect(calls.map((c) => [c.url, c.init.method])).toEqual([
      ["/api/integrator/auth/session", "GET"],
      ["/api/integrator/auth/session", "POST"],
    ]);
    globalThis.fetch = fakeFetch(async () => new Response(null, { status: 204 }));
    expect(await endSession()).toBeUndefined();
  });

  test("keeps the API's error code", async () => {
    stubFetch(503, { error: { code: "integrator_api_not_configured", message: "Off." } });
    const error = (await getSession().catch((e: unknown) => e)) as IntegratorRequestError;
    expect(error.code).toBe("integrator_api_not_configured");
    expect(error.status).toBe(503);
  });

  test("sends the label and networks it is given, and an empty object otherwise", async () => {
    const { calls } = stubFetch(201, { key: "k", record: {} });
    await createKey({ label: "ops", networks: ["testnet"] });
    await createKey();
    expect(calls.map((c) => c.init.method)).toEqual(["POST", "POST"]);
    expect(calls.map((c) => JSON.parse(c.init.body as string))).toEqual([
      { label: "ops", networks: ["testnet"] },
      {},
    ]);
  });

  test("surfaces the API's plain-language error message", async () => {
    stubFetch(409, { error: { code: "key_limit_reached", message: "Revoke one first." } });
    const error = await createKey().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IntegratorRequestError);
    expect((error as IntegratorRequestError).notice).toEqual({ text: "Revoke one first." });
    expect((error as IntegratorRequestError).status).toBe(409);
  });

  test("asks the user to sign in again on 401 without a message, in either language", async () => {
    stubFetch(401, {});
    const error = (await listKeys().catch((e: unknown) => e)) as IntegratorRequestError;
    expect(noticeText(error.notice, "en")).toBe(
      "Your session ended. Sign in again to manage your keys."
    );
    expect(noticeText(error.notice, "es")).toBe(
      "Tu sesión terminó. Vuelve a iniciar sesión para gestionar tus claves."
    );
  });

  test("words the relay's own refusals in the reader's language, not the relay's English", async () => {
    stubFetch(502, {
      error: { code: "api_unavailable", message: "The API is currently unavailable." },
    });
    const error = (await listKeys().catch((e: unknown) => e)) as IntegratorRequestError;
    expect(error.notice).toEqual({ key: "unavailable" });
  });

  test("sends the tab's language", async () => {
    const { calls } = stubFetch(200, { keys: [], usage: { today: 0, last30Days: 0 } });
    setAppLocale("es");
    try {
      await listKeys();
    } finally {
      setAppLocale("en");
    }
    expect((calls[0].init.headers as Record<string, string>)[APP_LOCALE_HEADER]).toBe("es");
  });

  test("reports a network failure in plain language", async () => {
    globalThis.fetch = fakeFetch(async () => {
      throw new TypeError("fetch failed");
    });
    const error = await listKeys().catch((e: unknown) => e);
    expect((error as IntegratorRequestError).notice).toEqual({ key: "unreachable" });
  });
});
