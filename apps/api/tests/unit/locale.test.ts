import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Logger } from "@nestjs/common";
import { negotiateLocale } from "@/i18n/locale";
import { currentLocale, requestContextMiddleware } from "@/common/request-context";
import { requestPair } from "../support/request-context";

afterEach(() => {
  mock.restore();
});

describe("negotiateLocale", () => {
  test.each([
    [undefined, "en"],
    ["", "en"],
    ["es", "es"],
    ["ES", "es"],
    ["es-CO", "es"],
    ["es-419,en;q=0.8", "es"],
    ["en-US,es;q=0.9", "en"],
    ["fr-FR,es;q=0.5,en;q=0.4", "es"],
    ["fr, de", "en"],
    ["en;q=0.5, es;q=0.5", "en"],
    ["es;q=0.5, en;q=0.5", "es"],
    ["en;q=0.1, es", "es"],
    ["es;q=0, en;q=0.1", "en"],
    ["es;q=0", "en"],
    ["es;q=0.000", "en"],
    ["*", "en"],
    ["es, ", "es"],
    ["pt-BR;q=1.0,es;q=0.999", "es"],
  ] as const)("%p reads as %p", (header, expected) => {
    expect(negotiateLocale(header)).toBe(expected);
  });

  test.each([
    "es;q=2",
    "es;q=0.5;q=0.6",
    "es;level=1",
    "es_CO",
    "español",
    "es-",
    "es-toolongsubtag",
    "es;q=0.12345",
    `es,${"en,".repeat(100)}`,
  ])("the malformed or oversized %p reads as English", (header) => {
    expect(negotiateLocale(header)).toBe("en");
  });

  test("repeated headers are read as one list", () => {
    expect(negotiateLocale(["fr", "es-MX;q=0.7"])).toBe("es");
  });
});

describe("the request context", () => {
  function run(headers: Record<string, string>): { locale: string; vary: unknown; logged: string } {
    const { req, res } = requestPair();
    Object.assign(req.headers, headers);
    const log = spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    let locale = "";
    requestContextMiddleware()(req, res, () => {
      locale = currentLocale();
    });
    res.emit("finish");
    return { locale, vary: res.getHeader("Vary"), logged: JSON.stringify(log.mock.calls) };
  }

  test("carries the negotiated locale and asks caches to vary on the header", () => {
    expect(run({ "accept-language": "es-CO,es;q=0.9" })).toMatchObject({
      locale: "es",
      vary: "Accept-Language",
    });
    expect(run({}).locale).toBe("en");
  });

  test("never writes the header's value to the access line", () => {
    const { logged } = run({ "accept-language": "es, x-canary-a1b2c3;q=0.1" });
    expect(logged).toContain("request");
    expect(logged).not.toContain("canary");
  });

  test("outside a request, the locale is English", () => {
    expect(currentLocale()).toBe("en");
  });
});
