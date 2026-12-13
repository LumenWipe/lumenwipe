import {
  APP_LOCALE_HEADER,
  APP_LOCALE_PARAM,
  APP_LOCALE_STORAGE_KEY,
  DEFAULT_APP_LOCALE,
  LOCALE_TAGS,
  LOCALES,
  isLocale,
  type Locale,
} from "@/lib/i18n/locale";

/**
 * The language the close app shows in this tab, outside React: the browser calls to the app's API
 * routes read it when they are made, so a call started after a switch asks in the new language.
 * The provider keeps it in step with what it renders (`LocaleProvider`).
 */
let current: Locale | null = null;

/** The language chosen in the app, as `localStorage` keeps it; null when none is kept or storage
 *  cannot be read. */
export function storedAppLocale(): Locale | null {
  try {
    const value = window.localStorage.getItem(APP_LOCALE_STORAGE_KEY);
    return isLocale(value) ? value : null;
  } catch {
    return null;
  }
}

/** Keeps `locale` as the language chosen in the app. A storage that refuses it leaves the choice
 *  to this tab alone. */
export function storeAppLocale(locale: Locale): void {
  try {
    window.localStorage.setItem(APP_LOCALE_STORAGE_KEY, locale);
  } catch {
    // Private windows and blocked site data refuse it: the switch still applies to this tab.
  }
}

/** The language a site link named in this page's URL, kept as the app's choice and then taken
 *  out of the URL, so a reload or a shared link does not override a later choice. */
export function takeLinkedAppLocale(): Locale | null {
  const url = new URL(window.location.href);
  const linked = url.searchParams.get(APP_LOCALE_PARAM);
  if (linked === null) return null;
  url.searchParams.delete(APP_LOCALE_PARAM);
  window.history.replaceState(window.history.state, "", url);
  if (!isLocale(linked)) return null;
  storeAppLocale(linked);
  return linked;
}

/** The locale whose `lang` tag the page carries. */
function documentLocale(): Locale {
  const lang = typeof document === "undefined" ? null : document.documentElement.lang;
  return LOCALES.find((locale) => LOCALE_TAGS[locale].html === lang) ?? DEFAULT_APP_LOCALE;
}

export function setAppLocale(locale: Locale): void {
  current = locale;
}

/** The language this tab shows: the provider's once it has rendered, else the stored choice, else
 *  the page's own. */
export function appLocale(): Locale {
  return current ?? (typeof window === "undefined" ? null : storedAppLocale()) ?? documentLocale();
}

/** The header a browser call to one of the app's localized API routes carries: the tab's
 *  language, or `locale` when the caller fixed it for every attempt of one call. */
export function appLocaleHeaders(
  locale: Locale = appLocale()
): Record<typeof APP_LOCALE_HEADER, Locale> {
  return { [APP_LOCALE_HEADER]: locale };
}
