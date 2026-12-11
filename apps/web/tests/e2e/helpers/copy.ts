import { isLocale, LOCALE_TAGS, type Locale } from "../../../lib/i18n/locale";
import { ALLOWANCES } from "../../../lib/i18n/messages/app/allowances";
import { ANALYZE, type AnalyzeCopy } from "../../../lib/i18n/messages/app/analyze";
import { API_KEYS } from "../../../lib/i18n/messages/app/api-keys";
import { COSIGN } from "../../../lib/i18n/messages/app/cosign";
import { DECISIONS } from "../../../lib/i18n/messages/app/decisions";
import { DESTINATION } from "../../../lib/i18n/messages/app/destination";
import { ENTRY } from "../../../lib/i18n/messages/app/entry";
import { ERRORS } from "../../../lib/i18n/messages/app/errors";
import { EXECUTE } from "../../../lib/i18n/messages/app/execute";
import { NOTICES } from "../../../lib/i18n/messages/app/notices";
import { PLAN } from "../../../lib/i18n/messages/app/plan";
import { RECEIPT } from "../../../lib/i18n/messages/app/receipt";
import { REVIEW } from "../../../lib/i18n/messages/app/review";
import { SHELL } from "../../../lib/i18n/messages/app/shell";
import { STEP_LABELS } from "../../../lib/i18n/messages/app/steps";
import { PAGE_TITLES } from "../../../lib/i18n/messages/app/titles";
import { UI } from "../../../lib/i18n/messages/app/ui";

/**
 * The language the suite runs the app in: `E2E_LOCALE`, English when unset. The nightly
 * alternates it (e2e-nightly.yml), so every spec finds the page by its copy in either language.
 */
export const E2E_LOCALE: Locale = isLocale(process.env.E2E_LOCALE) ? process.env.E2E_LOCALE : "en";

/** The `Accept-Language` the browser sends, so the app's first paint is already in it. */
export const E2E_BROWSER_LOCALE = LOCALE_TAGS[E2E_LOCALE].html;

const DICTIONARIES = [
  ALLOWANCES,
  ANALYZE,
  API_KEYS,
  COSIGN,
  DECISIONS,
  DESTINATION,
  ENTRY,
  ERRORS,
  EXECUTE,
  NOTICES,
  PLAN,
  RECEIPT,
  REVIEW,
  SHELL,
  STEP_LABELS,
  PAGE_TITLES,
  UI,
] as Record<Locale, unknown>[];

/** Marks where a worded sentence puts one of the values it is built with, by the value's path. */
const OPEN = "\u0000";
const CLOSE = "\u0001";
const SLOT = /\u0000([^\u0001]*)\u0001/g;

/** A value that words itself as its own slot, whatever is read from it. */
function slot(path: string): unknown {
  return new Proxy(() => undefined, {
    get: (_, key) =>
      key === Symbol.toPrimitive || key === "toString"
        ? () => `${OPEN}${path}${CLOSE}`
        : key === "length"
          ? 1
          : slot(`${path}.${String(key)}`),
  });
}

function worded(leaf: unknown): string | null {
  if (typeof leaf === "string") return leaf;
  if (typeof leaf !== "function") return null;
  try {
    const text: unknown = leaf(slot("0"), slot("1"), slot("2"));
    return typeof text === "string" ? text : null;
  } catch {
    return null;
  }
}

/** Every sentence the app and the API word, in English and in `locale`, side by side. */
function pairs(locale: Locale): [en: string, shown: string][] {
  const found: [string, string][] = [];
  const walk = (en: unknown, shown: unknown): void => {
    const a = worded(en);
    const b = worded(shown);
    if (a !== null && b !== null) {
      found.push([a, b]);
      return;
    }
    if (typeof en !== "object" || en === null || typeof shown !== "object" || shown === null)
      return;
    for (const key of Object.keys(en)) {
      walk((en as Record<string, unknown>)[key], (shown as Record<string, unknown>)[key]);
    }
  };
  for (const dictionary of DICTIONARIES) walk(dictionary.en, dictionary[locale]);
  return found;
}

const catalogs = new Map<Locale, [string, string][]>();

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A worded sentence as a pattern whose groups capture its values, in the order they appear. */
function template(text: string): { pattern: RegExp; paths: string[] } {
  const paths: string[] = [];
  const source = text
    .split(SLOT)
    .map((part, i) => (i % 2 === 0 ? escape(part) : (paths.push(part), "(.+?)")))
    .join("");
  return { pattern: new RegExp(`^${source}$`, "i"), paths };
}

/** `text` with each of its slots filled from `values`, or left open when one is not known. */
function fill(text: string, values: Map<string, string>, open: (part: string) => string): string {
  return text
    .split(SLOT)
    .map((part, i) => (i % 2 === 0 ? open(part) : (values.get(part) ?? null)))
    .map((part) => part ?? ".+?")
    .join("");
}

/** The English sentence an example matches, with the values it was built with. */
function valuesOf(en: string, example: string): Map<string, string> | null {
  const { pattern, paths } = template(en);
  const match = pattern.exec(example);
  if (match === null) return null;
  return new Map(paths.map((path, i) => [path, match[i + 1]!]));
}

/**
 * The page's copy for `english` in the suite's language: the English text a spec was written
 * against, found in the app's dictionaries or the API's messages, and the same sentence in
 * `E2E_LOCALE`, with the values the English named (an asset code, a count) carried over. A string
 * finds one whole sentence; a pattern finds the sentences it matches and comes back as a pattern
 * for them. A text no dictionary holds, or one that names two different sentences, fails at once
 * rather than as a locator that never resolves.
 */
export function copy(english: string | RegExp): string | RegExp {
  return copyIn(E2E_LOCALE, english);
}

/** Whether a worded sentence says enough of its own to be told from others by an example. */
const distinctive = (en: string): boolean => en.replace(SLOT, "").replace(/\W/g, "").length > 3;

/** `copy` for a given language. */
export function copyIn(locale: Locale, english: string | RegExp): string | RegExp {
  if (locale === "en") return english;
  let catalog = catalogs.get(locale);
  if (catalog === undefined) {
    catalog = pairs(locale);
    catalogs.set(locale, catalog);
  }
  const escaped = new Set<string>();
  if (typeof english === "string") {
    // The same English may be worded more than one way where it appears; any of them will do.
    for (const [en, shown] of catalog) if (en === english) escaped.add(escape(shown));
  } else {
    for (const [en, shown] of catalog) {
      if (english.test(en.replace(SLOT, ""))) escaped.add(fill(shown, new Map(), escape));
    }
  }
  if (escaped.size === 0) {
    // What the spec's text reads as once its pattern syntax is set aside: a value it names, such
    // as the asset in /Return my .*NOSWAP to the issuer/, fills the sentence's slot.
    const example =
      typeof english === "string"
        ? english
        : english.source
            .replace(/^\^|\$$/g, "")
            .replace(/\.\*\??|\.\+\??/g, "")
            .replace(/\\([^dDwWsS])/g, "$1");
    for (const [en, shown] of catalog) {
      const values = distinctive(en) ? valuesOf(en, example) : null;
      if (values !== null) escaped.add(fill(shown, values, escape));
    }
  }
  if (escaped.size === 0) throw new Error(`No dictionary holds the copy ${String(english)}.`);
  const source = [...escaped].join("|");
  if (typeof english === "string") {
    return escaped.size === 1 && !source.includes(".+?")
      ? source.replace(/\\(.)/g, "$1")
      : new RegExp(`^(?:${source})$`);
  }
  return new RegExp(source, english.flags.replace("g", ""));
}

/** `copy` of a whole sentence the page shows as written, never a pattern. */
export function copyText(english: string): string {
  const shown = copy(english);
  if (typeof shown !== "string") throw new Error(`"${english}" is worded more than one way.`);
  return shown;
}

/** Stands in for a value a spec does not know, such as a balance it did not set. */
export const ANY_VALUE = `${OPEN}any${CLOSE}`;

/**
 * A sentence the app words from values, in the suite's language, as a pattern: `pick` reads the
 * wording from `dictionary`, and `args` are the values, `ANY_VALUE` for one that may be anything.
 */
export function phrase<D, A extends unknown[]>(
  dictionary: Record<Locale, D>,
  pick: (copy: D) => (...args: A) => string,
  ...args: A
): RegExp {
  return new RegExp(
    pick(dictionary[E2E_LOCALE])(...args)
      .split(ANY_VALUE)
      .map(escape)
      .join(".+?")
  );
}

/**
 * Text the API words, such as a plan step's title, in the suite's language. The web may not import
 * the API's messages, so a spec names each wording as apps/api/src/i18n/messages holds it.
 */
export function apiCopy(wording: Record<Locale, string>): string {
  return wording[E2E_LOCALE];
}

/** What the review button says is still open, such as "Open: 1 asset", in the suite's language. */
export function openReason(pick: (kinds: AnalyzeCopy["reasons"]["openKinds"]) => string): string {
  const reasons = ANALYZE[E2E_LOCALE].reasons;
  return reasons.open(pick(reasons.openKinds));
}
