import { DEFAULT_LOCALE, type Locale } from "./locale";
import { render, textsOf } from "./text";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function walk(value: unknown, locale: Locale): unknown {
  if (Array.isArray(value)) return value.map((item) => walk(item, locale));
  if (!isPlainObject(value)) return value;
  const texts = textsOf(value);
  const out: Record<string, unknown> = {};
  for (const [field, item] of Object.entries(value)) {
    const t = texts && Object.hasOwn(texts, field) ? texts[field] : undefined;
    // Defined, not assigned: an own `__proto__` key must stay a key, never set the copy's prototype.
    Object.defineProperty(out, field, {
      value: t ? render(t, locale) : walk(item, locale),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * A response body with every localized field written in `locale`, the same shape and key order
 * as the English one. English returns the body itself, untouched, so an English response stays
 * byte-identical.
 */
export function localize<T>(body: T, locale: Locale): T {
  return locale === DEFAULT_LOCALE ? body : (walk(body, locale) as T);
}
