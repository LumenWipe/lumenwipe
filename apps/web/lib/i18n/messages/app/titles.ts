import type { Locale } from "@/lib/i18n/locale";

export type AppPage =
  "analyze" | "review" | "execute" | "complete" | "receipt" | "allowances" | "cosign" | "apiKeys";

const en: Record<AppPage, string> = {
  analyze: "Plan the close",
  review: "Review the plan",
  execute: "Sign the close",
  complete: "Close result",
  receipt: "Receipt",
  allowances: "Token allowances",
  cosign: "Cosign a transaction",
  apiKeys: "API keys",
};

const es: Record<AppPage, string> = {
  analyze: "Planifica el cierre",
  review: "Revisa el plan",
  execute: "Firma el cierre",
  complete: "Resultado del cierre",
  receipt: "Recibo",
  allowances: "Permisos de tokens",
  cosign: "Cofirmar una transacción",
  apiKeys: "Claves de API",
};

/** Each app page's name in the browser tab, before the root layout's "| LumenWipe". */
export const PAGE_TITLES: Record<Locale, Record<AppPage, string>> = { en, es };
