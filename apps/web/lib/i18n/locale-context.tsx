"use client";

import {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { LOCALE_TAGS, SITE_LOCALE, type Locale } from "@/lib/i18n/locale";
import {
  setAppLocale,
  storeAppLocale,
  storedAppLocale,
  takeLinkedAppLocale,
} from "@/lib/i18n/app-locale";
import { LOCALE_PENDING_ATTRIBUTE } from "@/lib/i18n/app-locale-boot";

const LocaleContext = createContext<Locale>(SITE_LOCALE);
const ChooseLocaleContext = createContext<((locale: Locale) => void) | null>(null);

/**
 * The language the client components render in. With `follow`, the close app's provider: it
 * starts in the language the server rendered (from `Accept-Language`), switches to the one stored
 * in this browser before the first paint, and to any the user then chooses. It switches by state,
 * never by remounting, so nothing the app holds is lost.
 */
export function LocaleProvider({
  locale: initial,
  follow = false,
  children,
}: {
  locale: Locale;
  follow?: boolean;
  children: ReactNode;
}) {
  const [locale, setLocale] = useState(initial);
  // The language the page is switching to; the app is shown once it is rendered.
  const target = useRef(initial);

  useLayoutEffect(() => {
    if (!follow) return;
    const stored = takeLinkedAppLocale() ?? storedAppLocale();
    if (stored !== null && stored !== target.current) {
      target.current = stored;
      setAppLocale(stored);
      setLocale(stored);
    } else {
      setAppLocale(target.current);
    }
  }, [follow]);

  useEffect(() => {
    if (!follow || locale !== target.current) return;
    const root = document.documentElement;
    root.lang = LOCALE_TAGS[locale].html;
    root.removeAttribute(LOCALE_PENDING_ATTRIBUTE);
  }, [follow, locale]);

  const choose = useCallback((next: Locale) => {
    target.current = next;
    storeAppLocale(next);
    setAppLocale(next);
    setLocale(next);
  }, []);

  return (
    <ChooseLocaleContext value={follow ? choose : null}>
      <LocaleContext value={locale}>{children}</LocaleContext>
    </ChooseLocaleContext>
  );
}

export function useLocale(): Locale {
  return use(LocaleContext);
}

/** Switches the app's language and keeps the choice; null outside the close app. */
export function useChooseLocale(): ((locale: Locale) => void) | null {
  return use(ChooseLocaleContext);
}
