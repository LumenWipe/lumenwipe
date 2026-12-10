import { describe, expect, test } from "bun:test";
import { MAX_SIGNED_VALIDITY_SECONDS } from "@/config/constants";
import { localize } from "@/i18n/localize";
import { codedMessage, text } from "@/i18n/text";
import { RELAY_TEXT_SCENARIOS } from "../support/response-text/relay";
import { respondIn } from "../support/request-context";

type Field = { path: string; text: string };

const LOCALIZED = /^(?:message|reason)$/;

/** Words that would only be there if an English fragment slipped into a Spanish sentence. */
const ENGLISH = /\b(?:the|of|and|with|your|this|that|to|is|not)\b/i;

/**
 * Text another area writes and these routes pass through unchanged: the memo rules and the live
 * ledger read. Each is read in Spanish where it is written.
 */
const PASSED_THROUGH = new Set([
  "relay.sign.memoRequiredByRegistry",
  "relay.sign.memoRequiredByAccount",
  "relay.sign.hashMemoToExchange",
  "relay.sign.wrongMemoType",
  "relay.sign.hashMemoToAccount",
  "relay.sign.memoReadFailed",
  "relay.check.memoReadFailed",
  "relay.sponsor.sequenceReadFailed",
]);

function textFields(value: unknown, path = ""): Field[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => textFields(item, `${path}[${i}]`));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    typeof item === "string" && LOCALIZED.test(key)
      ? [{ path: `${path}.${key}`, text: item }]
      : textFields(item, `${path}.${key}`)
  );
}

const SIGNING = Object.entries(RELAY_TEXT_SCENARIOS).filter(
  ([name]) => !name.startsWith("relay.check.") && !PASSED_THROUGH.has(name)
);

describe("the relay co-signature and the fee sponsor refuse in Spanish", () => {
  for (const [name, run] of SIGNING) {
    test(name, async () => {
      const english = textFields(await respondIn("en", run));
      const spanish = new Map(textFields(await respondIn("es", run)).map((f) => [f.path, f.text]));
      if (name === "relay.sign.cosigned" || name === "relay.sponsor.sponsored") {
        expect(english).toEqual([]);
        return;
      }
      expect(english.length).toBeGreaterThan(0);
      for (const { path, text: en } of english) {
        expect(spanish.get(path), path).toBeString();
        expect(spanish.get(path), path).not.toBe(en);
        expect(spanish.get(path), path).not.toMatch(ENGLISH);
      }
    });
  }

  test("the fee cap refusal, which no transaction the network accepts can reach", () => {
    const body = localize(
      { error: codedMessage("fee_bump_exceeds_cap", text("relay.feeBumpExceedsCap")) },
      "es"
    );
    expect(body.error.message).toBe("La comisión patrocinada supera lo que este endpoint cubre");
  });

  test("the validity window names its limit in both languages", () => {
    const body = {
      error: codedMessage(
        "time_bounds_required",
        text("relay.mustExpire", {
          seconds: MAX_SIGNED_VALIDITY_SECONDS,
        })
      ),
    };
    expect(body.error.message).toBe(
      `The transaction must expire within ${MAX_SIGNED_VALIDITY_SECONDS} seconds.`
    );
    expect(localize(body, "es").error.message).toBe(
      `La transacción debe vencer en ${MAX_SIGNED_VALIDITY_SECONDS} segundos como máximo.`
    );
  });
});

/** Every `{ code, message }` the relay scenarios answer with, in the language asked for. */
async function messagesByCode(language: string): Promise<Map<string, Set<string>>> {
  const byCode = new Map<string, Set<string>>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (typeof value !== "object" || value === null) return;
    const { code, message } = value as { code?: unknown; message?: unknown };
    if (typeof code === "string" && typeof message === "string") {
      byCode.set(code, (byCode.get(code) ?? new Set()).add(message));
    }
    Object.values(value).forEach(visit);
  };
  for (const run of Object.values(RELAY_TEXT_SCENARIOS)) visit(await respondIn(language, run));
  return byCode;
}

test("Spanish says as many different things per code as English does, never fewer or more", async () => {
  const english = await messagesByCode("en");
  const spanish = await messagesByCode("es");
  expect([...spanish.keys()].sort()).toEqual([...english.keys()].sort());
  for (const [code, messages] of english) {
    expect(spanish.get(code)?.size, code).toBe(messages.size);
  }
});

describe("what the relay signs is the same in every language", () => {
  for (const name of ["relay.sign.cosigned", "relay.sponsor.sponsored"]) {
    test(name, async () => {
      const run = RELAY_TEXT_SCENARIOS[name]!;
      const english = (await respondIn("en", run)) as {
        status: number;
        body: { transaction: string };
      };
      expect(english.status).toBe(200);
      expect(english.body.transaction.length).toBeGreaterThan(0);
      expect(await respondIn("es", run)).toEqual(english);
    });
  }
});
