import { describe, expect, test } from "bun:test";
import { CheckFailed, checkReason } from "@/i18n/check-failed";
import { CHECK_MESSAGES } from "@/i18n/messages/checks";
import { TRANSACTION_MESSAGES } from "@/i18n/messages/transactions";
import type { Message } from "@/i18n/messages/define";
import { render, text, textsOf } from "@/i18n/text";
import { TokenTransferBlockedError } from "@/lib/close-api/token-transfer-round";
import { CloseBuildError } from "@/lib/close-api/build-transactions";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import { TRANSACTIONS_TEXT_SCENARIOS } from "../support/response-text/transactions";
import { respondIn } from "../support/request-context";

type Field = { path: string; text: string };

const LOCALIZED = /^(?:message|summary)$/;

/** Words that would only be there if an English fragment slipped into a Spanish sentence. */
const ENGLISH = /\b(?:the|of|and|with|your|this|that|to|is|not|could|be)\b/;

/** Contract argument names a check quotes as they are spelled on the ledger. */
const ARGUMENT_NAMES = /\b(?:argumento (?:from|to))\b/g;

function textFields(value: unknown, path = ""): Field[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => textFields(item, `${path}[${i}]`));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    typeof item === "string" && LOCALIZED.test(key)
      ? [{ path: `${path}.${key}`, text: item }]
      : textFields(item, `${path}.${key}`)
  );
}

function residue(spanish: string): RegExpMatchArray | null {
  return spanish.replace(ARGUMENT_NAMES, "").match(ENGLISH);
}

/**
 * Scenarios whose text stays English by decision: the refusals that name a request field, and
 * the token conversion floor the round asks for by its field name.
 */
const STAYS_ENGLISH =
  /^transactions\.(?:route\.(?:invalidPlanHash|invalidMemoType|memoNotString)|domain\.(?:transferDestinationMissing|conversionFloorMissing|conversionFloorInvalid|conversionProviderUnrecognized)|build\.classicTransferMissing|soroswap\.floorMissing)$/;

describe("close transaction text read in Spanish", () => {
  for (const [name, run] of Object.entries(TRANSACTIONS_TEXT_SCENARIOS)) {
    if (STAYS_ENGLISH.test(name)) continue;
    test(name, async () => {
      const english = textFields(await respondIn("en", run));
      const spanish = new Map(textFields(await respondIn("es", run)).map((f) => [f.path, f.text]));
      expect(english.length).toBeGreaterThan(0);
      for (const { path, text: en } of english) {
        const es = spanish.get(path);
        expect(es, path).toBeString();
        expect(es, path).not.toBe(en);
        expect(residue(es!), `${path}: ${es}`).toBeNull();
      }
    });
  }

  test("what stays English stays English, in every language", async () => {
    for (const [name, run] of Object.entries(TRANSACTIONS_TEXT_SCENARIOS)) {
      if (!STAYS_ENGLISH.test(name)) continue;
      expect(JSON.stringify(await respondIn("es", run)), name).toBe(
        JSON.stringify(await respondIn("en", run))
      );
    }
  });
});

/** Any parameter a message reads, as a value every message can render. */
const ANY_PARAMS = new Proxy({}, { get: () => 2 });

/** Joins and punctuation, the same in every language. */
const NEUTRAL = new Set(["summary.join", "summary.sentence"]);

describe("every close transaction message", () => {
  const catalog = [...Object.entries(TRANSACTION_MESSAGES), ...Object.entries(CHECK_MESSAGES)].map(
    ([key, message]): [string, Message<unknown>] => [key, message as Message<unknown>]
  );

  for (const [key, message] of catalog) {
    if (NEUTRAL.has(key)) continue;
    test(key, () => {
      const es = message.es(ANY_PARAMS);
      expect(es).not.toBe(message.en(ANY_PARAMS));
      expect(residue(es), es).toBeNull();
    });
  }
});

describe("a refusal keeps its text whoever raises it", () => {
  test("a failed check is written into the refusal in the request's language", () => {
    const check = new CheckFailed(text("check.toNotDestination"));
    const refusal = new TokenTransferBlockedError(
      "soroban_token_transfer_unsafe",
      text("token.transferUnsafe", { name: "TKN", reason: checkReason(check) })
    );
    const build = new CloseBuildError(refusal.code, textsOf(refusal)!.message!, 422);
    expect(build.message).toBe(
      "The TKN token's transfer could not be offered for signing: to is not the destination. " +
        "Move this balance through the token's own interface, or leave it on record."
    );
    expect(render(textsOf(build)!.message!, "es")).toBe(
      "La transferencia del token TKN no se pudo ofrecer para firmar: el argumento to no es el " +
        "destino. Mueve este saldo desde la interfaz del propio token, o déjalo registrado."
    );
  });

  test("an upstream error keeps its own English inside the Spanish sentence", () => {
    const sentence = text("conversion.unsafe", {
      name: "TKN",
      reason: checkReason(new Error("XDR Read Error: unknown")),
    });
    expect(render(sentence, "es")).toBe(
      "El swap de TKN no se pudo ofrecer para firmar: XDR Read Error: unknown. Envía el saldo " +
        "a otra cuenta, o déjalo registrado."
    );
  });

  test("a live read names what it read in the request's language", () => {
    const what = text("live.destinationTrustline", { code: "USDC", destination: "GABC" });
    expect(new LiveReadError(what).message).toBe(
      "The USDC trustline of GABC could not be read from the network. Retry in a moment."
    );
    expect(render(text("live.readFailed", { what }), "es")).toBe(
      "No fue posible leer la trustline de USDC de GABC desde la red. " +
        "Vuelve a intentarlo en un momento."
    );
  });
});
