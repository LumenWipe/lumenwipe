"use client";

import { createContext, use, type ReactNode } from "react";
import { SITE_LOCALE, type Locale } from "@/lib/i18n/locale";

const LocaleContext = createContext<Locale>(SITE_LOCALE);

/** The language the app's client components render in. */
export function LocaleProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <LocaleContext value={locale}>{children}</LocaleContext>;
}

export function useLocale(): Locale {
  return use(LocaleContext);
}
