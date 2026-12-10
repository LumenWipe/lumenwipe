export const LOCALES = ["en", "es"] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

/** Longer than any header a browser sends; anything past it is not worth parsing. */
const MAX_HEADER_LENGTH = 256;

const RANGE = /^(?:\*|[a-z]{1,8}(?:-[a-z0-9]{1,8})*)$/i;
const QUALITY = /^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/i;

function isLocale(value: string): value is Locale {
  return (LOCALES as readonly string[]).includes(value);
}

/**
 * The locale an `Accept-Language` value asks for, matched on each range's primary subtag (`es-CO`
 * is `es`) and weighted by its quality, the first listed winning a tie. Anything absent,
 * oversized or malformed, or naming no supported language, reads as English.
 */
export function negotiateLocale(header: string | string[] | undefined): Locale {
  const value = Array.isArray(header) ? header.join(",") : header;
  if (value === undefined || value.length === 0 || value.length > MAX_HEADER_LENGTH) {
    return DEFAULT_LOCALE;
  }
  let best: { locale: Locale; quality: number } | null = null;
  for (const part of value.split(",")) {
    if (part.trim() === "") continue;
    const [range = "", ...params] = part.split(";").map((p) => p.trim());
    if (!RANGE.test(range) || params.length > 1) return DEFAULT_LOCALE;
    const param = params[0];
    if (param !== undefined && !QUALITY.test(param)) return DEFAULT_LOCALE;
    const quality = param === undefined ? 1 : Number(param.slice(2));
    const primary = range.split("-")[0]!.toLowerCase();
    if (quality === 0 || !isLocale(primary)) continue;
    if (best === null || quality > best.quality) best = { locale: primary, quality };
  }
  return best?.locale ?? DEFAULT_LOCALE;
}
