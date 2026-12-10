import { describe, expect, test } from "bun:test";
import {
  MAX_SESSION_SECONDS,
  SESSION_COOKIE,
  SESSION_COOKIE_PATH,
} from "@/lib/integrator/session-cookie";
import { LOCALES } from "@/lib/i18n/locale";
import { legalText } from "./fixtures/legal-text";

const MINUTES = { en: "minutes", es: "minutos" } as const;

describe("the privacy policy states the API keys sign-in cookie as the code sets it", () => {
  for (const locale of LOCALES) {
    test(`${locale}: its name, its longest life and its path`, () => {
      const text = legalText("privacy", locale);
      expect(text).toContain(SESSION_COOKIE);
      expect(text).toContain(`${MAX_SESSION_SECONDS / 60} ${MINUTES[locale]}`);
      expect(text).toContain(`(${SESSION_COOKIE_PATH})`);
    });
  }
});
