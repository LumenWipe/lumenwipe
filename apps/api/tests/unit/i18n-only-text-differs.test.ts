import { describe, expect, test } from "bun:test";
import { PLAN_TEXT_SCENARIOS } from "../support/plan-text-scenarios";
import { RESPONSE_TEXT_SCENARIOS } from "../support/response-text-scenarios";
import { respondIn } from "../support/request-context";

/** The fields whose text may follow the request's language; everything else is a contract. */
const LOCALIZED = /^(?:title|description|message|note|reason|summary|warnings?)$/;

/** Every place the two bodies differ, as a path and whether the language may change it there. */
function differences(en: unknown, es: unknown, path = "", key = ""): string[] {
  if (Array.isArray(en)) {
    if (!Array.isArray(es) || es.length !== en.length) return [`${path}: shape`];
    return en.flatMap((item, i) => differences(item, es[i], `${path}[${i}]`, key));
  }
  if (typeof en === "object" && en !== null) {
    if (typeof es !== "object" || es === null || Array.isArray(es)) return [`${path}: shape`];
    const keys = Object.keys(en);
    if (JSON.stringify(keys) !== JSON.stringify(Object.keys(es))) return [`${path}: keys`];
    return keys.flatMap((k) =>
      differences(
        (en as Record<string, unknown>)[k],
        (es as Record<string, unknown>)[k],
        `${path}.${k}`,
        k
      )
    );
  }
  if (Object.is(en, es)) return [];
  return typeof en === "string" && typeof es === "string" && LOCALIZED.test(key)
    ? []
    : [`${path}: ${JSON.stringify(en)} became ${JSON.stringify(es)}`];
}

const SCENARIOS = { ...PLAN_TEXT_SCENARIOS, ...RESPONSE_TEXT_SCENARIOS };

describe("a Spanish response differs from the English one only in its text", () => {
  for (const [name, run] of Object.entries(SCENARIOS)) {
    test(name, async () => {
      const en = JSON.parse(JSON.stringify(await respondIn("en", run))) as unknown;
      const es = JSON.parse(JSON.stringify(await respondIn("es", run))) as unknown;
      expect(differences(en, es)).toEqual([]);
    });
  }

  test("the comparison catches a changed code, a changed amount and a reshaped body", () => {
    expect(differences({ code: "a" }, { code: "b" })).toHaveLength(1);
    expect(differences({ amount: "1" }, { amount: "2" })).toHaveLength(1);
    expect(differences({ steps: [1] }, { steps: [1, 2] })).toHaveLength(1);
    expect(differences({ message: "Hi" }, { message: "Hola" })).toEqual([]);
  });
});
