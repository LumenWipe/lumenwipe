import { describe, expect, test } from "bun:test";
import { StrKey } from "@stellar/stellar-sdk";
import { MAX_SIGNED_VALIDITY_SECONDS } from "@/config/constants";
import { localize } from "@/i18n/localize";
import { carryTexts, codedMessage, text } from "@/i18n/text";
import { readAccountSequence } from "@/lib/stellar/account-sequence";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import { readMemoRequired } from "@/lib/stellar/memo-required";
import { RELAY_TEXT_SCENARIOS } from "../support/response-text/relay";
import { respondIn } from "../support/request-context";

type Field = { path: string; text: string };

const LOCALIZED = /^(?:message|reason)$/;

/** Words that would only be there if an English fragment slipped into a Spanish sentence. */
const ENGLISH = /\b(?:the|of|and|with|your|this|that|to|is|not)\b/i;

/** Built with the recording's own English strings; the route's own refusals are read end to end,
 *  and the live reads below. */
const RECORDED_STRINGS = new Set([
  "relay.check.invalidParams",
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

const WRITTEN_HERE = Object.entries(RELAY_TEXT_SCENARIOS).filter(
  ([name]) => !RECORDED_STRINGS.has(name)
);

describe("the relay co-signature, its check and the fee sponsor answer in Spanish", () => {
  for (const [name, run] of WRITTEN_HERE) {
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

describe("a live read these routes make fails in Spanish", () => {
  const unreadable = {
    getLedgerEntries: () => Promise.reject(new Error("rpc down")),
  } as unknown as Parameters<typeof readMemoRequired>[0];
  const account = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));

  test.each([
    [
      "the memo requirement",
      () => readMemoRequired(unreadable, account),
      "el requisito de memo del destino",
    ],
    [
      "the account to sponsor",
      () => readAccountSequence(unreadable, account),
      "la cuenta que se va a patrocinar",
    ],
  ])("%s", async (_name, read, label) => {
    const err = await read().then(
      () => null,
      (e: unknown) => e as Error
    );
    expect(err).toBeInstanceOf(LiveReadError);
    const written = (await respondIn("es", () => carryTexts(err!, { message: err!.message }))) as {
      message: string;
    };
    expect(written.message).toBe(
      `No fue posible leer ${label} desde la red. Vuelve a intentarlo en un momento.`
    );
  });
});
