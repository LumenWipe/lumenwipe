import type { Locale } from "@/lib/i18n/locale";

export type DecisionTagName =
  "recommended" | "confirmFirst" | "keep" | "giveUp" | "keepBalance" | "giveUpBalance";

const en = {
  decisionTags: {
    recommended: "Recommended",
    confirmFirst: "Needs your confirmation",
    keep: "You keep the tokens",
    giveUp: "You give up the tokens",
    keepBalance: "You keep the balance",
    giveUpBalance: "You give up the balance",
  } satisfies Record<DecisionTagName, string>,
  copy: {
    button: (label: string): string => `Copy ${label}`,
    copied: "Copied",
    failed: "Could not copy",
    copiedStatus: (label: string): string => `Copied the ${label}.`,
    failedStatus: (label: string): string => `Could not copy the ${label}.`,
  },
  identifier: {
    shorten: "Shorten",
    showFull: "Show full",
  },
};

export type UiCopy = typeof en;

const es: UiCopy = {
  decisionTags: {
    recommended: "Recomendado",
    confirmFirst: "Necesita tu confirmación",
    keep: "Conservas los tokens",
    giveUp: "Renuncias a los tokens",
    keepBalance: "Conservas el saldo",
    giveUpBalance: "Renuncias al saldo",
  },
  copy: {
    button: (label) => `Copiar ${label}`,
    copied: "Copiado",
    failed: "No se pudo copiar",
    copiedStatus: (label) => `Se copió: ${label}.`,
    failedStatus: (label) => `No se pudo copiar: ${label}.`,
  },
  identifier: {
    shorten: "Acortar",
    showFull: "Ver completo",
  },
};

/** The copy of the shared controls under components/ui that the app renders. */
export const UI: Record<Locale, UiCopy> = { en, es };
