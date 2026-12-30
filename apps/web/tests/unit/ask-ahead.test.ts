import "../setup-dom";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import type { ClosePlanRequest } from "@lumenwipe/sdk";
import type { Network } from "@/config/networks";
import { readAccount } from "@/lib/api/analyze-client";
import {
  ASK_AHEAD_BOOT_SCRIPT,
  ASKED_AHEAD_MAX_AGE_MS,
  askAhead,
  claimAskedAhead,
  dropAskedAhead,
} from "@/lib/api/ask-ahead";
import { fetchClosePlan } from "@/lib/api/close-client";
import { REGISTRY_FETCH_TIMEOUT_MS, requestRegistry } from "@/lib/exchange-registry/request";
import { appLocale, setAppLocale, storeAppLocale } from "@/lib/i18n/app-locale";
import { DECISIONS_KEY_PREFIX } from "@/lib/session/decision-snapshot";

import { freshAccount } from "./fixtures/account";
import { freshPlan } from "./fixtures/fresh-plan";

const SOURCE = "GBXIT5W7J7BWYPAZUPFV3RHDVGD5EKIIHKTSYOL5GSADD3YGMIHPLNQX";
const OTHER = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
const ACCOUNT_URL = `/api/mainnet/account/${SOURCE}`;
const PLAN_URL = "/api/v1/mainnet/close/plan";
const REGISTRY_URL = "/api/config/exchange-registry";
const ANSWER = {
  id: `defi_positions:${SOURCE}`,
  choice: "no_defi_positions_confirmed_manually",
};

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
}

const realFetch = globalThis.fetch;
/** What was asked about the account, and apart from it the requests for the registry. */
let sent: Sent[] = [];
let registry: Sent[] = [];
let answer: (request: Sent) => Promise<Response> | Response;

const answers = (request: Sent): Response =>
  Response.json(request.url === PLAN_URL ? freshPlan([]) : freshAccount(SOURCE));

/** What a browser does with an aborted request: a body nobody has read yet goes too. */
const cutWhenAborted = ({ signal }: Sent): Response =>
  new Response(
    new ReadableStream(
      {
        start: (body) => signal.addEventListener("abort", () => body.error(signal.reason)),
        pull: (body) => {
          body.enqueue(new TextEncoder().encode('{"entries":[]}'));
          body.close();
        },
      },
      { highWaterMark: 0 }
    )
  );

function openAt(url: string): void {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);
}

/** Opens the page the way a browser does: its address, then the inline script. */
function open(path: string): void {
  openAt(`http://localhost${path}`);
  new Function(ASK_AHEAD_BOOT_SCRIPT)();
}

const analysisOf = (source: string): string => `/mainnet/analyze?source=${source}`;
const urls = (): string[] => sent.map(({ url }) => url);
/** Long enough for what was sent to have been answered, and for the answer to have been read. */
const settled = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 0));

/** The two requests of a load of the analysis page, as it makes them. */
function load(
  network: Network = "mainnet",
  source = SOURCE,
  decisions: ClosePlanRequest["decisions"] = []
) {
  const ahead = claimAskedAhead(network, source);
  const body = { source, decisions };
  const locale = appLocale();
  const plan = ahead ? () => ahead.plan(body, locale) : undefined;
  return {
    account: readAccount(network, source, undefined, undefined, ahead?.account),
    plan: fetchClosePlan(body, network, undefined, undefined, locale, plan),
    drop: () => ahead?.drop(),
  };
}
const loaded = async (...of: Parameters<typeof load>): Promise<void> => {
  const { account, plan } = load(...of);
  await Promise.all([account, plan]);
};

beforeEach(() => {
  sent = [];
  registry = [];
  answer = answers;
  globalThis.fetch = mock((input: unknown, init: RequestInit = {}) => {
    const request: Sent = {
      url: String(input),
      method: init.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers)),
      body: init.body ?? null,
      signal: init.signal as AbortSignal,
    };
    (request.url === REGISTRY_URL ? registry : sent).push(request);
    return new Promise((resolve, reject) => {
      const fail = () => reject(init.signal?.reason);
      if (init.signal?.aborted) fail();
      init.signal?.addEventListener("abort", fail);
      Promise.resolve(answer(request)).then(resolve, reject);
    });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  dropAskedAhead();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.documentElement.lang = "en";
  setAppLocale("en");
  openAt("about:blank");
  globalThis.fetch = realFetch;
  setSystemTime();
});

describe.each([
  ["by its address", () => open(analysisOf(SOURCE))],
  ["from the form", () => askAhead("mainnet", SOURCE)],
])("an analysis page opened %s", (_how, arrive) => {
  test("has its two requests on their way, and does not make them again", async () => {
    arrive();
    expect(urls()).toEqual([ACCOUNT_URL, PLAN_URL]);
    await loaded();
    expect(sent).toHaveLength(2);
  });

  test("asks ahead for exactly what the page would", async () => {
    arrive();
    const ahead = sent.map(({ signal: _signal, ...request }) => request);
    dropAskedAhead();
    sent = [];
    await loaded();
    expect(sent.map(({ signal: _signal, ...request }) => request)).toEqual(ahead);
  });

  test("asks again for what got no answer", async () => {
    let failed = 0;
    answer = (request) => {
      if (request.url !== ACCOUNT_URL || failed++) return answers(request);
      return Promise.reject(new TypeError("Failed to fetch"));
    };
    arrive();
    await loaded();
    expect(urls()).toEqual([ACCOUNT_URL, PLAN_URL, ACCOUNT_URL]);
  });

  test("asks again after a busy answer", async () => {
    let busy = 0;
    answer = (request) =>
      request.url === ACCOUNT_URL && !busy++
        ? new Response("{}", { status: 503 })
        : answers(request);
    arrive();
    const ahead = claimAskedAhead("mainnet", SOURCE);
    const now = { sleep: async () => undefined };
    await readAccount("mainnet", SOURCE, undefined, now, ahead?.account);
    expect(urls()).toEqual([ACCOUNT_URL, PLAN_URL, ACCOUNT_URL]);
  });

  test("takes a refusal as an answer", async () => {
    answer = (request) =>
      request.url === PLAN_URL ? answers(request) : new Response("{}", { status: 404 });
    arrive();
    const { account, plan } = load();
    await expect(account).rejects.toBeDefined();
    await plan;
    expect(sent).toHaveLength(2);
  });

  test("asks for itself when the answers are old", async () => {
    setSystemTime(1_000_000);
    arrive();
    setSystemTime(1_000_000 + ASKED_AHEAD_MAX_AGE_MS + 1);
    await loaded();
    expect(urls()).toEqual([ACCOUNT_URL, PLAN_URL, ACCOUNT_URL, PLAN_URL]);
  });

  test.each<[string, Parameters<typeof load>]>([
    ["another account", ["mainnet", OTHER]],
    ["another network", ["testnet", SOURCE]],
  ])("asks for itself about %s, and nobody gets the answers later", async (_which, other) => {
    arrive();
    await loaded(...other);
    expect(sent.map(({ signal }) => signal?.aborted ?? false)).toEqual([true, true, false, false]);
    await loaded();
    expect(sent).toHaveLength(6);
  });

  test("asks for itself in another language", async () => {
    arrive();
    setAppLocale("es");
    await loaded();
    expect(urls()).toEqual([ACCOUNT_URL, PLAN_URL, ACCOUNT_URL, PLAN_URL]);
  });

  test("asks for its own plan when it holds an answer, and cancels the other", async () => {
    answer = (request) =>
      request.body === JSON.stringify({ source: SOURCE, decisions: [] })
        ? new Promise<never>(() => undefined)
        : answers(request);
    arrive();
    const { account, plan, drop } = load("mainnet", SOURCE, [ANSWER]);
    await Promise.all([account, plan]);
    expect(urls()).toEqual([ACCOUNT_URL, PLAN_URL, PLAN_URL]);
    drop();
    expect(sent[1]!.signal.aborted).toBe(true);
  });

  test("gives its answers to one load only, and what that one leaves to no other", async () => {
    arrive();
    await loaded("mainnet", SOURCE, [ANSWER]);
    expect(sent).toHaveLength(3);
    await loaded();
    expect(sent).toHaveLength(5);
  });

  test("has the registry on its way too, asked for as the page would", async () => {
    const limit = spyOn(AbortSignal, "timeout");
    arrive();
    void requestRegistry();
    expect(limit.mock.calls).toEqual([[REGISTRY_FETCH_TIMEOUT_MS], [REGISTRY_FETCH_TIMEOUT_MS]]);
    const [ahead, own] = registry.map((request) => ({ ...request, signal: undefined }));
    expect(ahead).toEqual(own);
    const limits: unknown[] = limit.mock.results.map(({ value }) => value);
    expect(registry.map(({ signal }) => limits.indexOf(signal))).toEqual([0, 1]);
    limit.mockRestore();
    const claimed = claimAskedAhead("mainnet", SOURCE);
    expect((await claimed!.registry()).ok).toBe(true);
    expect(registry).toHaveLength(2);
    await claimed!.registry();
    expect(registry).toHaveLength(3);
  });

  test("keeps the registry past the time limit of its request", async () => {
    const running = new AbortController();
    const limit = spyOn(AbortSignal, "timeout").mockReturnValue(running.signal);
    answer = (request) =>
      request.url === REGISTRY_URL ? cutWhenAborted(request) : answers(request);
    arrive();
    await settled();
    running.abort(new DOMException("The operation timed out.", "TimeoutError"));
    limit.mockRestore();
    const served = await claimAskedAhead("mainnet", SOURCE)!.registry();
    expect(served.status).toBe(200);
    expect(await served.json()).toEqual({ entries: [] });
    expect(registry).toHaveLength(1);
  });

  test.each([
    ["was refused", () => new Response("{}", { status: 503 })],
    ["never came", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("asks again for a registry that %s before the page did", async (_how, failure) => {
    answer = (request) => (request.url === REGISTRY_URL ? failure() : answers(request));
    arrive();
    await settled();
    answer = answers;
    expect((await claimAskedAhead("mainnet", SOURCE)!.registry()).ok).toBe(true);
    expect(registry).toHaveLength(2);
  });

  test("asks again for a registry that fails while the page waits, in what is left of its time", async () => {
    let fail = (): void => undefined;
    answer = (request) =>
      request.url === REGISTRY_URL
        ? new Promise((_, reject) => (fail = () => reject(new TypeError("Failed to fetch"))))
        : answers(request);
    setSystemTime(1_000_000);
    arrive();
    setSystemTime(1_002_000);
    const served = claimAskedAhead("mainnet", SOURCE)!.registry();
    setSystemTime(1_007_000);
    answer = answers;
    const limit = spyOn(AbortSignal, "timeout");
    fail();
    expect((await served).ok).toBe(true);
    expect(registry).toHaveLength(2);
    expect(limit.mock.calls).toEqual([[REGISTRY_FETCH_TIMEOUT_MS - 5_000]]);
    limit.mockRestore();
  });

  test("a load that ends leaves the next one's answers alone", async () => {
    arrive();
    const first = load();
    await Promise.all([first.account, first.plan]);
    arrive();
    const next = load();
    first.drop();
    await Promise.all([next.account, next.plan]);
    expect(sent).toHaveLength(4);
  });
});

describe("a form that asks a second time", () => {
  test("about the same account keeps the first answers", async () => {
    askAhead("mainnet", SOURCE);
    await settled();
    askAhead("mainnet", SOURCE);
    await loaded();
    expect(sent).toHaveLength(2);
    expect(registry).toHaveLength(1);
  });

  test.each<[string, () => void]>([
    ["another account", () => askAhead("mainnet", OTHER)],
    ["another network", () => askAhead("testnet", SOURCE)],
    ["another language", () => (setAppLocale("es"), askAhead("mainnet", SOURCE))],
    [
      "an account it asked about long ago",
      () => {
        setSystemTime(Date.now() + ASKED_AHEAD_MAX_AGE_MS + 1);
        askAhead("mainnet", SOURCE);
      },
    ],
  ])("about %s cancels the first and asks", (_which, again) => {
    askAhead("mainnet", SOURCE);
    again();
    expect(sent.map(({ signal }) => signal.aborted)).toEqual([true, true, false, false]);
  });

  test.each([
    ["the account was refused", ACCOUNT_URL, () => new Response("{}", { status: 503 })],
    ["the plan was refused", PLAN_URL, () => new Response("{}", { status: 429 })],
    ["nothing came back", ACCOUNT_URL, () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("asks again when %s", async (_why, url, refusal) => {
    answer = (request) => (request.url === url ? refusal() : answers(request));
    askAhead("mainnet", SOURCE);
    await settled();
    answer = answers;
    askAhead("mainnet", SOURCE);
    await loaded();
    expect(sent).toHaveLength(4);
  });

  test("keeps the answers when only the registry failed", async () => {
    answer = (request) =>
      request.url === REGISTRY_URL ? new Response("{}", { status: 503 }) : answers(request);
    askAhead("mainnet", SOURCE);
    await settled();
    askAhead("mainnet", SOURCE);
    expect(sent).toHaveLength(2);
  });
});

describe("the script of a page opened by its address", () => {
  test.each([
    ["another page of the app", `/mainnet?source=${SOURCE}`],
    ["the review", `/mainnet/review?source=${SOURCE}`],
    ["a network it does not have", `/futurenet/analyze?source=${SOURCE}`],
    ["a page below the analysis", `/mainnet/analyze/more?source=${SOURCE}`],
    ["the same path further down", `/en/mainnet/analyze?source=${SOURCE}`],
    ["no account", "/mainnet/analyze"],
    ["something that is no account", "/mainnet/analyze?source=../../v1/keys"],
    ["more than an account", `/mainnet/analyze?source=${SOURCE}/../../v1/keys`],
    ["an account after something else", `/mainnet/analyze?source=../${SOURCE}`],
    ["a secret key", `/mainnet/analyze?source=S${"A".repeat(55)}`],
  ])("asks nothing on %s", (_page, path) => {
    open(path);
    expect([...sent, ...registry]).toEqual([]);
  });

  test("asks where the browser blocks its storage", () => {
    const own = Object.getOwnPropertyDescriptor(window, "localStorage");
    const get = mock((): Storage => {
      throw new DOMException("blocked", "SecurityError");
    });
    Object.defineProperty(window, "localStorage", { configurable: true, get });
    document.documentElement.lang = "es-419";
    try {
      open(analysisOf(SOURCE));
    } finally {
      if (own) Object.defineProperty(window, "localStorage", own);
      else Reflect.deleteProperty(window, "localStorage");
    }
    expect(get).toHaveBeenCalled();
    expect(urls()).toEqual([ACCOUNT_URL, PLAN_URL]);
    expect(sent[0]!.headers["x-lumenwipe-app-locale"]).toBe("es");
  });

  test("leaves the plan of an account this tab holds answers for to the page", () => {
    window.sessionStorage.setItem(`${DECISIONS_KEY_PREFIX}mainnet:${SOURCE}`, "{}");
    open(analysisOf(SOURCE));
    expect(urls()).toEqual([ACCOUNT_URL]);
  });

  test.each([
    ["the language kept in this browser", "es", "en", "es"],
    ["the page's, when none is kept", null, "es-419", "es"],
    ["the page's, when what is kept names none", "fr", "es-419", "es"],
    ["the default, when the page names none either", null, "fr", "en"],
  ])("asks in %s", (_which, stored, lang, expected) => {
    if (stored === "es") storeAppLocale(stored);
    else if (stored) window.localStorage.setItem("lumenwipe-locale", stored);
    document.documentElement.lang = lang;
    open(analysisOf(SOURCE));
    expect(sent.map(({ headers }) => headers["x-lumenwipe-app-locale"])).toEqual([
      expected,
      expected,
    ]);
  });

  test("is the same text for every request, so only its nonce lets it run", () => {
    expect(ASK_AHEAD_BOOT_SCRIPT).not.toContain("${");
    expect(ASK_AHEAD_BOOT_SCRIPT).not.toContain("</");
  });
});
