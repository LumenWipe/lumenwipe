export const LOCALES = ["en", "es"] as const;

export type Locale = (typeof LOCALES)[number];

/** The locale every marketing page renders in. A build-time value, never read from a request, so
 *  the pages stay prerendered (docs/contributing/localization.mdx). */
export const SITE_LOCALE: Locale = "en";

/** The request header proxy.ts sets to the locale of the requested path, so a page rendered per
 *  request, the global 404, can answer in the visitor's language. */
export const LOCALE_HEADER = "x-lumenwipe-locale";

/** The locale of the page at `pathname`: Spanish for `/es` and every path under it, English for
 *  anything else. Paths match case-sensitively, as the routes do, so `/ES` is an English path. */
export function localeOfPath(pathname: string): Locale {
  return pathname === "/es" || pathname.startsWith("/es/") ? "es" : "en";
}

/** The locale a `LOCALE_HEADER` value names, or the site's own for anything else. */
export function localeFromHeader(value: string | null): Locale {
  return LOCALES.find((locale) => locale === value) ?? SITE_LOCALE;
}

export interface LocaleTags {
  /** The `lang` attribute on `<html>`. */
  html: string;
  /** The tag dates and numbers are formatted with. */
  intl: string;
  /** The Open Graph `og:locale` value. */
  openGraph: string;
  /** The `hreflang` value search engines read, a language Google supports. */
  hreflang: "en" | "es";
}

export const LOCALE_TAGS: Record<Locale, LocaleTags> = {
  en: { html: "en", intl: "en-US", openGraph: "en_US", hreflang: "en" },
  es: { html: "es-419", intl: "es-419", openGraph: "es_LA", hreflang: "es" },
};

/** Each locale's name in its own language, as the language switch shows it. */
export const LOCALE_NAMES: Record<Locale, string> = { en: "English", es: "Español" };

/** Whether `value` names one of the app's locales. */
export function isLocale(value: unknown): value is Locale {
  return (LOCALES as readonly unknown[]).includes(value);
}

/** The request header each browser call to the close app's API routes carries: the language the
 *  tab shows, which the route passes on to the API. Never logged. */
export const APP_LOCALE_HEADER = "x-lumenwipe-app-locale";

/** The `localStorage` key that keeps the language chosen in the app. Never a cookie. */
export const APP_LOCALE_STORAGE_KEY = "lumenwipe-locale";

/** The query parameter a translated site page adds to its links into the app, so the app opens in
 *  the language that page was read in. */
export const APP_LOCALE_PARAM = "lang";

/** `path` in the app, opened in `locale`. */
export function appHref(locale: Locale, path: string): string {
  const at = path.indexOf("#");
  const base = at === -1 ? path : path.slice(0, at);
  const fragment = at === -1 ? "" : path.slice(at);
  return `${base}${base.includes("?") ? "&" : "?"}${APP_LOCALE_PARAM}=${locale}${fragment}`;
}

/** The locale the app falls back to when nothing names one it has. */
export const DEFAULT_APP_LOCALE: Locale = "en";

/** The locale an `APP_LOCALE_HEADER` value names, or the default for anything else. */
export function appLocaleFromHeader(value: string | null): Locale {
  return isLocale(value) ? value : DEFAULT_APP_LOCALE;
}

/** Longer than any header a browser sends; anything past it is not worth parsing. */
const MAX_ACCEPT_LANGUAGE = 256;
const RANGE = /^(?:\*|[a-z]{1,8}(?:-[a-z0-9]{1,8})*)$/i;
const QUALITY = /^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/i;

/**
 * The locale an `Accept-Language` value asks for, matched on each range's primary subtag (`es-CO`
 * is `es`) and weighted by its quality, the first listed winning a tie. Anything absent,
 * oversized or malformed, or naming no locale the app has, reads as the default. The API negotiates
 * the same way (apps/api/src/i18n/locale.ts).
 */
export function negotiateLocale(header: string | null): Locale {
  if (header === null || header.length === 0 || header.length > MAX_ACCEPT_LANGUAGE)
    return DEFAULT_APP_LOCALE;
  let best: { locale: Locale; quality: number } | null = null;
  for (const part of header.split(",")) {
    if (part.trim() === "") continue;
    const [range = "", ...params] = part.split(";").map((p) => p.trim());
    if (!RANGE.test(range) || params.length > 1) return DEFAULT_APP_LOCALE;
    const param = params[0];
    if (param !== undefined && !QUALITY.test(param)) return DEFAULT_APP_LOCALE;
    const quality = param === undefined ? 1 : Number(param.slice(2));
    const primary = range.split("-")[0]!.toLowerCase();
    if (quality === 0 || !isLocale(primary)) continue;
    if (best === null || quality > best.quality) best = { locale: primary, quality };
  }
  return best?.locale ?? DEFAULT_APP_LOCALE;
}
