import { describe, expect, test } from "bun:test";
import { localize } from "@/i18n/localize";
import { PLAN_TEXT_SCENARIOS } from "../support/plan-text-scenarios";

type Field = { path: string; text: string };

/** Every string under a localized field name, by its path, so English and Spanish line up. */
function textFields(value: unknown, path = ""): Field[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => textFields(item, `${path}[${i}]`));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    typeof item === "string" && LOCALIZED.test(key)
      ? [{ path: `${path}.${key}`, text: item }]
      : textFields(item, `${path}.${key}`)
  );
}

const LOCALIZED = /^(?:title|description)$/;
/** Words that would only be there if an English fragment slipped into a Spanish sentence. */
const ENGLISH = /\b(?:the|of|and|with|your|this|that|to)\b/;

const IN_SCOPE = /\.steps\[\d+\]\./;

describe("a plan read in Spanish", () => {
  for (const [name, run] of Object.entries(PLAN_TEXT_SCENARIOS)) {
    test(name, async () => {
      const english = await run();
      const fields = textFields(english).filter((f) => IN_SCOPE.test(f.path));
      const spanish = new Map(
        textFields(localize(english, "es")).map((f) => [f.path, f.text] as const)
      );
      for (const { path, text } of fields) {
        expect(spanish.get(path), path).toBeString();
        expect(spanish.get(path), path).not.toBe(text);
        expect(spanish.get(path), path).not.toMatch(ENGLISH);
      }
    });
  }
});
