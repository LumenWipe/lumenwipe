import { describe, expect, test } from "bun:test";
import { HttpException } from "@nestjs/common";
import { lastValueFrom, of } from "rxjs";
import { ErrorEnvelopeFilter } from "@/common/error-envelope.filter";
import { carryTexts, english, localized, render, text, textsOf } from "@/i18n/text";
import { localize } from "@/i18n/localize";
import { LocalizedTextInterceptor } from "@/i18n/localized-text.interceptor";
import { inLanguage } from "../support/request-context";

const title = text("step.convert.title", { asset: "USDC" });
const nested = text("step.convert.title", {
  asset: text("step.token.unnamed", { contract: "CAAA…BBBB" }),
});

function step(): { index: number; title: string; extra: { kept: boolean } } {
  return localized({ index: 0, title: english(title), extra: { kept: true } }, { title });
}

describe("a localized field", () => {
  test("holds its English, and JSON writes nothing else", () => {
    expect(JSON.stringify(step())).toBe(
      '{"index":0,"title":"Convert USDC to XLM","extra":{"kept":true}}'
    );
  });

  test("renders in Spanish, a nested message included", () => {
    expect(render(title, "es")).toBe("Convertir USDC a XLM");
    expect(render(nested, "es")).toBe("Convertir token CAAA…BBBB a XLM");
  });

  test("is invisible to a deep equality", () => {
    expect(step()).toEqual({ index: 0, title: "Convert USDC to XLM", extra: { kept: true } });
  });

  test("a copy keeps the messages only when asked to, and only for the fields it has", () => {
    expect(textsOf({ ...step() })).toBeUndefined();
    const copy = carryTexts(step(), { title: "Convert USDC to XLM" });
    expect(textsOf(copy)).toEqual({ title });
  });
});

describe("localize", () => {
  test("returns an English body itself", () => {
    const body = { steps: [step()] };
    expect(localize(body, "en")).toBe(body);
  });

  test("writes every localized field in Spanish, keeping the shape and the key order", () => {
    const out = localize({ planHash: "h", steps: [step()], when: new Date(0) }, "es");
    expect(JSON.stringify(out)).toBe(
      '{"planHash":"h","steps":[{"index":0,"title":"Convertir USDC a XLM","extra":{"kept":true}}],"when":"1970-01-01T00:00:00.000Z"}'
    );
  });

  test("an own __proto__ key stays a key and never becomes the copy's prototype", () => {
    const body: unknown = JSON.parse('{"__proto__":{"x":1},"a":"b","steps":[]}');
    const out = localize(body, "es");
    expect(JSON.stringify(out)).toBe('{"__proto__":{"x":1},"a":"b","steps":[]}');
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect((out as { x?: unknown }).x).toBeUndefined();
  });

  test("a structured clone loses the messages, so it falls back to English rather than failing", () => {
    expect(localize(structuredClone({ steps: [step()] }), "es")).toEqual({
      steps: [{ index: 0, title: "Convert USDC to XLM", extra: { kept: true } }],
    });
  });
});

describe("the response boundary", () => {
  test("the interceptor writes the body in the request's language", async () => {
    const interceptor = new LocalizedTextInterceptor();
    const context: never = undefined as never;
    const respond = (language: string) =>
      inLanguage(language, () =>
        lastValueFrom(interceptor.intercept(context, { handle: () => of({ step: step() }) }))
      );
    expect(await respond("es-CO")).toEqual({
      step: { index: 0, title: "Convertir USDC a XLM", extra: { kept: true } },
    });
    expect(await respond("en")).toEqual({
      step: { index: 0, title: "Convert USDC to XLM", extra: { kept: true } },
    });
  });

  test("the error envelope filter writes a localized message in Spanish only where asked to", async () => {
    const message = text("step.merge.title");
    const exception = new HttpException(
      { error: localized({ code: "plan_failed", message: english(message) }, { message }) },
      422
    );
    let body: unknown;
    const res = {
      getHeader: () => undefined,
      setHeader: () => undefined,
      status() {
        return this;
      },
      json(value: unknown) {
        body = value;
        return this;
      },
    };
    const host = { switchToHttp: () => ({ getResponse: () => res }) };
    const respond = (localized: boolean) =>
      inLanguage("es", async () =>
        new ErrorEnvelopeFilter(localized).catch(exception, host as never)
      );
    await respond(true);
    expect(body).toEqual({
      error: { code: "plan_failed", message: "Hacer el merge de la cuenta" },
    });
    await respond(false);
    expect(body).toEqual({ error: { code: "plan_failed", message: "Merge account" } });
  });
});
