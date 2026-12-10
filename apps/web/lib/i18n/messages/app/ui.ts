import { plural } from "@/lib/i18n/format";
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
  closeTargets: {
    closing: "You are closing",
    accountClosed: "account being closed",
    destinationAddress: "destination address",
    memo: "Memo",
    memoNone: "none",
    memoCopy: "memo",
    bytes: (count: number): string => `(${plural("en", count, { one: "byte", other: "bytes" })})`,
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
  closeTargets: {
    closing: "Vas a cerrar",
    accountClosed: "la cuenta que se cierra",
    destinationAddress: "dirección de destino",
    memo: "Memo",
    memoNone: "ninguno",
    memoCopy: "el memo",
    bytes: (count) => `(${plural("es", count, { one: "byte", other: "bytes" })})`,
  },
};

/** The copy of the shared controls under components/ui that the app renders. */
export const UI: Record<Locale, UiCopy> = { en, es };
