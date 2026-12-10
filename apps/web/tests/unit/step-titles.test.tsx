import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Metadata } from "next";
import * as nextHeaders from "next/headers";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { PAGE_TITLES } from "@/lib/i18n/messages/app/titles";
import * as analyze from "@/app/(app)/[network]/analyze/layout";
import * as review from "@/app/(app)/[network]/review/layout";
import * as execute from "@/app/(app)/[network]/execute/layout";
import * as complete from "@/app/(app)/[network]/complete/layout";

let acceptLanguage: string | null = null;

type StepLayout = {
  default: (props: { children: ReactNode }) => ReactNode;
  generateMetadata: () => Promise<Metadata>;
};

// The root layout's template turns each title into "<title> | LumenWipe". "Close result" stays
// neutral because the server cannot know the outcome; the complete page sets the closed or
// incomplete title at runtime.
const STEPS: [step: string, layout: StepLayout, en: string, es: string][] = [
  ["analyze", analyze, "Plan the close", "Planifica el cierre"],
  ["review", review, "Review the plan", "Revisa el plan"],
  ["execute", execute, "Sign the close", "Firma el cierre"],
  ["complete", complete, "Close result", "Resultado del cierre"],
];

beforeEach(() => {
  spyOn(nextHeaders, "headers").mockImplementation(
    async () =>
      new Headers(acceptLanguage === null ? {} : { "accept-language": acceptLanguage }) as never
  );
});

afterEach(() => {
  acceptLanguage = null;
  mock.restore();
});

describe("close step titles", () => {
  test.each(STEPS)("%s sets its own title", async (_step, layout, en) => {
    expect((await layout.generateMetadata()).title).toBe(en);
  });

  test.each(STEPS)(
    "%s is titled in the language the browser asks for",
    async (_step, layout, _en, es) => {
      acceptLanguage = "es-CO,es;q=0.9,en;q=0.8";
      expect((await layout.generateMetadata()).title).toBe(es);
    }
  );

  test.each(STEPS)("%s renders its page", (_step, layout) => {
    const page = <main />;
    const rendered = layout.default({ children: page });
    // As it is, or beside the tab title that follows the app's language.
    const children =
      rendered !== page && isValidElement(rendered)
        ? (rendered as ReactElement<{ children: ReactNode }>).props.children
        : rendered;
    expect([children].flat()).toContain(page);
  });

  test("every step has a different title", () => {
    for (const locale of ["en", "es"] as const) {
      const titles = STEPS.map(([step]) => PAGE_TITLES[locale][step as "analyze"]);
      expect(new Set(titles).size).toBe(STEPS.length);
    }
  });
});
