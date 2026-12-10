import { describe, expect, test } from "bun:test";
import { carryTexts, english, localized, render, text, textsOf } from "@/i18n/text";
import { CheckFailed, checkReason } from "@/i18n/check-failed";
import { localize } from "@/i18n/localize";
import { respondIn } from "../support/request-context";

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

  test("a field named like an Object.prototype member is never read as a message", () => {
    const plain: Record<string, string> = {
      constructor: "kept",
      toString: "kept",
      title: english(title),
    };
    const body = localized(plain, { title });
    expect(localize(body, "es")).toEqual({
      constructor: "kept",
      toString: "kept",
      title: "Convertir USDC a XLM",
    });
  });

  test("a structured clone loses the messages, so it falls back to English rather than failing", () => {
    expect(localize(structuredClone({ steps: [step()] }), "es")).toEqual({
      steps: [{ index: 0, title: "Convert USDC to XLM", extra: { kept: true } }],
    });
  });
});

describe("the response boundary", () => {
  test("writes the body in the request's language", async () => {
    expect(await respondIn("es-CO", () => ({ step: step() }))).toEqual({
      step: { index: 0, title: "Convertir USDC a XLM", extra: { kept: true } },
    });
    expect(await respondIn("en", () => ({ step: step() }))).toEqual({
      step: { index: 0, title: "Convert USDC to XLM", extra: { kept: true } },
    });
  });

  test("writes an error envelope's message in Spanish and still copies the request id into it", async () => {
    const message = text("step.merge.title");
    const written = (await respondIn(
      "es",
      () => ({ error: localized({ code: "plan_failed", message: english(message) }, { message }) }),
      422
    )) as { error: Record<string, unknown> };
    expect(written.error).toMatchObject({
      code: "plan_failed",
      message: "Hacer el merge de la cuenta",
    });
    expect(written.error.requestId).toBeString();
  });

  test("hands over a body that kept no message untouched, without walking it", async () => {
    const body = { entries: [{ title: "kept" }] };
    expect(await respondIn("es", () => body)).toBe(body);
  });

  test("an English request gets the very body the route answered with", async () => {
    const body = { step: step() };
    expect(await respondIn("en", () => body)).toBe(body);
  });
});

describe("a failed check", () => {
  test("keeps its English as the error message and its text for the response", () => {
    const err = new CheckFailed(title);
    expect(err.message).toBe("Convert USDC to XLM");
    expect(checkReason(err)).toBe(title);
  });

  test("anything else that was caught keeps its own English message", () => {
    expect(checkReason(new Error("upstream said no"))).toBe("upstream said no");
    expect(checkReason("plain")).toBe("plain");
  });
});
