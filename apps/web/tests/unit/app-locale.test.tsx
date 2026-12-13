import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import AppLanguageSwitch from "@/components/layout/AppLanguageSwitch";
import {
  APP_LOCALE_HEADER,
  APP_LOCALE_STORAGE_KEY,
  appHref,
  appLocaleFromHeader,
  negotiateLocale,
  type Locale,
} from "@/lib/i18n/locale";
import {
  appLocale,
  appLocaleHeaders,
  setAppLocale,
  storeAppLocale,
  storedAppLocale,
  takeLinkedAppLocale,
} from "@/lib/i18n/app-locale";
import {
  APP_LOCALE_BOOT_SCRIPT,
  LOCALE_PENDING_ATTRIBUTE,
  LOCALE_PENDING_FAILSAFE_MS,
} from "@/lib/i18n/app-locale-boot";
import { LocaleProvider, useChooseLocale, useLocale } from "@/lib/i18n/locale-context";
import { legalText } from "./fixtures/legal-text";

const WEB = join(import.meta.dir, "..", "..");

function openAt(url: string): void {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);
}

function clearStorage(): void {
  window.localStorage.clear();
  document.documentElement.lang = "en";
  document.documentElement.removeAttribute(LOCALE_PENDING_ATTRIBUTE);
}

beforeEach(clearStorage);
afterEach(() => {
  cleanup();
  clearStorage();
  setAppLocale("en");
});

describe("the language a request asks for", () => {
  test.each([
    [null, "en"],
    ["", "en"],
    ["es", "es"],
    ["es-CO,es;q=0.9,en;q=0.8", "es"],
    ["en-US,en;q=0.9,es;q=0.8", "en"],
    ["fr-FR,fr;q=0.9,es;q=0.5", "es"],
    ["es;q=0", "en"],
    ["pt-BR", "en"],
    ["es;q=0.5,en;q=0.6", "en"],
    ["*", "en"],
    ["es;q=2", "en"],
    ["e".repeat(300), "en"],
  ] as [string | null, Locale][])("Accept-Language %p reads as %p", (header, locale) => {
    expect(negotiateLocale(header)).toBe(locale);
  });

  test.each([
    ["es", "es"],
    ["en", "en"],
    ["ES", "en"],
    ["es-CO", "en"],
    ["", "en"],
    [null, "en"],
  ] as [string | null, Locale][])("the app's header %p reads as %p", (header, locale) => {
    expect(appLocaleFromHeader(header)).toBe(locale);
  });
});

describe("the stored choice", () => {
  test("is kept in localStorage under its key, and read back only when it names a locale", () => {
    expect(storedAppLocale()).toBeNull();
    storeAppLocale("es");
    expect(window.localStorage.getItem(APP_LOCALE_STORAGE_KEY)).toBe("es");
    expect(storedAppLocale()).toBe("es");
    window.localStorage.setItem(APP_LOCALE_STORAGE_KEY, "fr");
    expect(storedAppLocale()).toBeNull();
  });

  test("a storage that throws neither breaks a read nor a write", () => {
    // Blocked site data throws on the very access to localStorage.
    const own = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    try {
      expect(storedAppLocale()).toBeNull();
      expect(() => storeAppLocale("es")).not.toThrow();
      expect(() => new Function(APP_LOCALE_BOOT_SCRIPT)()).not.toThrow();
      expect(document.documentElement.hasAttribute(LOCALE_PENDING_ATTRIBUTE)).toBe(false);
    } finally {
      if (own) Object.defineProperty(window, "localStorage", own);
      else delete (window as { localStorage?: Storage }).localStorage;
    }
    expect(storedAppLocale()).toBeNull();
  });

  test("is never a cookie", () => {
    storeAppLocale("es");
    expect(document.cookie).not.toContain(APP_LOCALE_STORAGE_KEY);
  });
});

describe("the tab's language for API calls", () => {
  test("is the provider's once set, else the stored choice, else the page's", () => {
    expect(appLocaleHeaders()).toEqual({ [APP_LOCALE_HEADER]: "en" });
    setAppLocale("es");
    expect(appLocale()).toBe("es");
    expect(appLocaleHeaders()).toEqual({ [APP_LOCALE_HEADER]: "es" });
  });
});

describe("a site link into the app", () => {
  test.each([
    ["en", "/mainnet", "/mainnet?lang=en"],
    ["es", "/mainnet", "/mainnet?lang=es"],
    ["es", "/mainnet/analyze?source=G", "/mainnet/analyze?source=G&lang=es"],
    ["es", "/mainnet#start", "/mainnet?lang=es#start"],
  ] as const)("in %s to %s is %s", (locale, path, href) => {
    expect(appHref(locale, path)).toBe(href);
  });
});

describe("the language a site link names", () => {
  test("is kept as the app's choice and taken out of the URL", () => {
    openAt("http://localhost/mainnet/analyze?source=G&lang=es#top");
    try {
      storeAppLocale("en");
      expect(takeLinkedAppLocale()).toBe("es");
      expect(storedAppLocale()).toBe("es");
      expect(window.location.search).toBe("?source=G");
      expect(window.location.hash).toBe("#top");
    } finally {
      openAt("about:blank");
    }
  });

  test("is taken out of the URL and ignored when it names no locale", () => {
    openAt("http://localhost/mainnet?lang=fr");
    try {
      expect(takeLinkedAppLocale()).toBeNull();
      expect(storedAppLocale()).toBeNull();
      expect(window.location.search).toBe("");
    } finally {
      openAt("about:blank");
    }
  });

  test("is none when the URL names none", () => {
    openAt("http://localhost/mainnet");
    try {
      expect(takeLinkedAppLocale()).toBeNull();
    } finally {
      openAt("about:blank");
    }
  });
});

describe("the boot script", () => {
  test("hides the app while the stored language differs from the page's, then shows it", () => {
    let fire: (() => void) | undefined;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number
    ) => {
      expect(ms).toBe(LOCALE_PENDING_FAILSAFE_MS);
      fire = fn;
      return 0;
    }) as typeof setTimeout);
    try {
      storeAppLocale("es");
      document.documentElement.lang = "en";
      new Function(APP_LOCALE_BOOT_SCRIPT)();
      expect(document.documentElement.hasAttribute(LOCALE_PENDING_ATTRIBUTE)).toBe(true);
      fire?.();
      expect(document.documentElement.hasAttribute(LOCALE_PENDING_ATTRIBUTE)).toBe(false);
    } finally {
      timer.mockRestore();
    }
  });

  test.each([
    ["the stored language is the page's", "es", "es-419"],
    ["nothing is stored", null, "en"],
    ["the stored value names no locale", "fr", "en"],
  ])("leaves the app shown when %s", (_, stored, lang) => {
    if (stored !== null) window.localStorage.setItem(APP_LOCALE_STORAGE_KEY, stored);
    document.documentElement.lang = lang;
    new Function(APP_LOCALE_BOOT_SCRIPT)();
    expect(document.documentElement.hasAttribute(LOCALE_PENDING_ATTRIBUTE)).toBe(false);
  });

  test("stores the language a site link names, so the app opens in it", () => {
    openAt("http://localhost/mainnet/analyze?source=G&lang=es");
    try {
      storeAppLocale("en");
      new Function(APP_LOCALE_BOOT_SCRIPT)();
      expect(storedAppLocale()).toBe("es");
      expect(document.documentElement.hasAttribute(LOCALE_PENDING_ATTRIBUTE)).toBe(true);
    } finally {
      openAt("about:blank");
    }
  });

  test("ignores a link language that names no locale", () => {
    openAt("http://localhost/mainnet?lang=fr");
    try {
      new Function(APP_LOCALE_BOOT_SCRIPT)();
      expect(storedAppLocale()).toBeNull();
    } finally {
      openAt("about:blank");
    }
  });

  test("is the same text for every request, so only its nonce lets it run", () => {
    expect(APP_LOCALE_BOOT_SCRIPT).not.toContain("${");
    const layout = readFileSync(join(WEB, "app", "root-document.tsx"), "utf8");
    expect(layout).toContain("nonce={app.nonce}");
    expect(layout).toContain("__html: APP_LOCALE_BOOT_SCRIPT");
  });

  test("hides only the app root, and only while pending", () => {
    const css = readFileSync(join(WEB, "app", "globals.css"), "utf8");
    expect(css).toContain(`html[${LOCALE_PENDING_ATTRIBUTE}] #app-root`);
  });
});

/** A child with state of its own: a remount would reset it. */
function Probe() {
  const locale = useLocale();
  const [clicks, setClicks] = useState(0);
  return (
    <button type="button" onClick={() => setClicks((n) => n + 1)}>
      {locale}:{clicks}
    </button>
  );
}

describe("the app's provider", () => {
  test("starts in the server's language and switches to the stored one before showing", async () => {
    storeAppLocale("es");
    document.documentElement.setAttribute(LOCALE_PENDING_ATTRIBUTE, "");
    await act(async () => {
      render(
        <LocaleProvider locale="en" follow>
          <Probe />
        </LocaleProvider>
      );
    });
    expect(screen.getByRole("button").textContent).toBe("es:0");
    expect(document.documentElement.lang).toBe("es-419");
    expect(document.documentElement.hasAttribute(LOCALE_PENDING_ATTRIBUTE)).toBe(false);
    expect(appLocale()).toBe("es");
  });

  test("the switch changes the language in place, keeps the choice and remounts nothing", async () => {
    await act(async () => {
      render(
        <LocaleProvider locale="en" follow>
          <AppLanguageSwitch />
          <Probe />
        </LocaleProvider>
      );
    });
    const probe = () => screen.getByRole("button", { name: /^(en|es):/ });
    fireEvent.click(probe());
    expect(probe().textContent).toBe("en:1");
    const spanish = screen.getByRole("button", { name: "Español" });
    expect(spanish.getAttribute("aria-pressed")).toBe("false");
    expect(spanish.getAttribute("lang")).toBe("es-419");
    await act(async () => fireEvent.click(spanish));
    expect(probe().textContent).toBe("es:1");
    expect(screen.getByRole("group", { name: "Idioma" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Español" }).getAttribute("aria-pressed")).toBe(
      "true"
    );
    expect(storedAppLocale()).toBe("es");
    expect(appLocaleHeaders()).toEqual({ [APP_LOCALE_HEADER]: "es" });
    expect(document.documentElement.lang).toBe("es-419");
  });

  test("outside the app it follows no stored choice and offers no switch", async () => {
    storeAppLocale("es");
    function Chooser() {
      return <output>{useChooseLocale() === null ? "no switch" : "switch"}</output>;
    }
    await act(async () => {
      render(
        <LocaleProvider locale="en">
          <AppLanguageSwitch />
          <Chooser />
          <Probe />
        </LocaleProvider>
      );
    });
    expect(screen.getByRole("button").textContent).toBe("en:0");
    expect(screen.queryByRole("group")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("no switch");
  });
});

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** The app API routes the close flow's text comes from, each asked in the tab's language. */
const LOCALIZED_ROUTES = [
  "[network]/account/[address]",
  "[network]/allowances/[address]",
  "[network]/allowances/revoke",
  "[network]/fee-bump/sponsor",
  "[network]/mediator/check/[address]",
  "[network]/mediator/sign",
  "v1/[network]/close/delivered",
  "v1/[network]/close/plan",
  "v1/[network]/close/transactions",
  "v1/[network]/submit",
  "v1/[network]/transactions/[hash]",
];

describe("the tab's language on the way to the API", () => {
  const API = join(WEB, "app", "api");

  test("every route that calls the SDK for the close flow passes it on, and only those", () => {
    const passing = sources(API)
      .filter((file) => file.endsWith("route.ts"))
      .filter((file) => readFileSync(file, "utf8").includes("apiLocaleOf(req)"))
      .map((file) => relative(API, file).replace(/\/route\.ts$/, ""))
      .sort();
    expect(passing).toEqual([...LOCALIZED_ROUTES].sort());
  });

  test("every browser call to those routes carries the header", () => {
    const missing = sources(WEB)
      .filter((file) => !file.includes(`${join("tests")}/`) && !file.includes("/app/api/"))
      .flatMap((file) => {
        const source = readFileSync(file, "utf8");
        return [...source.matchAll(/fetch\(\s*`\/api\/(?:v1\/)?\$\{network\}\/([^`?]+)/g)]
          .filter((m) => !m[1]!.startsWith("estimate") && !m[1]!.startsWith("paths"))
          .filter(() => !source.includes("appLocaleHeaders()"))
          .map((m) => `${relative(WEB, file)}: /api/.../${m[1]}`);
      });
    expect(missing).toEqual([]);
  });

  test("the header is never logged", () => {
    const logged = sources(WEB)
      .filter((file) => !file.includes("/tests/"))
      .filter((file) => {
        const source = readFileSync(file, "utf8");
        return /console\.\w+\([^)]*(APP_LOCALE_HEADER|x-lumenwipe-app-locale|apiLocaleOf)/.test(
          source
        );
      });
    expect(logged).toEqual([]);
  });
});

describe("the privacy policy names the stored language", () => {
  test.each([
    ["en", "The language you chose in the app (local storage)"],
    ["es", "El idioma que usted eligió en la aplicación (almacenamiento local)"],
  ] as const)("%s", (locale, item) => {
    const text = legalText("privacy", locale);
    expect(text).toContain(item);
    // The close flow still sets no cookie: the choice is in local storage.
    expect(text).toContain(
      locale === "en"
        ? "The close flow and the informational pages set no cookies."
        : "El flujo de cierre"
    );
  });
});
