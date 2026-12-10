import { describe, expect, test } from "bun:test";
import { MESSAGES } from "@/i18n/messages";
import { LOCALES } from "@/i18n/locale";
import { RESULT_CODE_TEXT } from "@/i18n/messages/submit";

/** The words the web's glossary bans from Spanish copy (apps/web/lib/glossary.ts), in every form. */
const BANNED =
  /(?<![\w-])(?:mediador(?:a|es|as)?|intermediari(?:o|a|os|as)|demol(?:er|ido|ida|idos|idas|iendo|ición|iciones)|demoledor(?:a|es|as)?)(?![\w-])/giu;

/** The copy speaks to the user as tú: no usted, and none of the usted commands the copy would use. */
const USTED =
  /(?<![\p{L}])(?:usted(?:es)?|agregue|añada|cancele|confirme|elija|envíe|espere|intente|quite|retire|revise|vuelva)(?![\p{L}])/giu;

const entries: [string, Record<string, unknown>][] = Object.entries(MESSAGES).map(
  ([key, entry]) => [key, { ...entry }]
);

describe("the message catalog", () => {
  test("every message has every language", () => {
    for (const [key, entry] of entries) {
      for (const locale of LOCALES)
        expect(typeof entry[locale], `${key}.${locale}`).toBe("function");
    }
  });

  test("Spanish never uses a banned word", () => {
    for (const [key, entry] of entries) {
      expect(String(entry.es).match(BANNED), key).toBeNull();
    }
  });

  test("Spanish speaks to the user as tú", () => {
    for (const [key, entry] of entries) {
      expect(String(entry.es).match(USTED), key).toBeNull();
    }
  });

  test("the result-code table follows the same rules", () => {
    for (const [code, { es }] of Object.entries(RESULT_CODE_TEXT)) {
      expect(es.match(BANNED), code).toBeNull();
      expect(es.match(USTED), code).toBeNull();
    }
  });

  test("the banned-word and register checks catch what they are for", () => {
    expect("pasa por el mediador".match(BANNED)).not.toBeNull();
    expect("una cuenta intermediaria".match(BANNED)).not.toBeNull();
    expect("Elija otra cuenta".match(USTED)).not.toBeNull();
    expect("Elige otra cuenta".match(USTED)).toBeNull();
  });
});
