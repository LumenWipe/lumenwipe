import type { ClosePlanRequest } from "@lumenwipe/sdk";
import { VALID_NETWORKS, type Network } from "@/config/networks";
import { appLocale, appLocaleHeaders } from "@/lib/i18n/app-locale";
import {
  APP_LOCALE_HEADER,
  APP_LOCALE_STORAGE_KEY,
  DEFAULT_APP_LOCALE,
  LOCALE_TAGS,
  LOCALES,
  type Locale,
} from "@/lib/i18n/locale";
import { REGISTRY_FETCH_TIMEOUT_MS, requestRegistry } from "@/lib/exchange-registry/request";
import { DECISIONS_KEY_PREFIX } from "@/lib/session/decision-snapshot";
import { serializeJsonLd } from "@/lib/site/structured-data";

/**
 * The first three requests of an analysis page, sent before the page's own code has arrived: by an
 * inline script when the page is opened by its address, or by the form that leads to it. The first
 * load of the page claims them, and takes an answer only for the very request it was about to make:
 * one that would ask anything else (with a stored answer, in another language) asks for itself.
 */
interface AskedAhead {
  network: string;
  source: string;
  locale: string;
  askedAt: number;
  cancel: AbortController;
  account?: Promise<Response>;
  plan?: Promise<Response>;
  registry?: Promise<Response>;
  /** The account or the plan ended without a success. */
  refused?: boolean;
}

declare global {
  interface Window {
    __lumenwipeAskedAhead?: AskedAhead;
  }
}

/** What was asked ahead, for the one load that claimed it. Each answer is given once, and is null
 *  when the page has to ask: it was not asked for, it failed, or it is for another request. */
export interface AnswersAhead {
  account: () => Promise<Response | null>;
  plan: (body: ClosePlanRequest, locale: Locale) => Promise<Response | null>;
  /** Asks for it when what was asked ahead failed, in what is left of the time one request has. */
  registry: () => Promise<Response>;
  /** Cancels what is still on its way. */
  drop: () => void;
}

/** How old an answer asked for ahead may be when the page claims it. */
export const ASKED_AHEAD_MAX_AGE_MS = 30_000;

/** The plan a page asks for first when it holds no answer for the account. */
const planWithNoAnswers = (source: string): string => JSON.stringify({ source, decisions: [] });

/** Whether what was asked for is about this account, and recent enough to be shown. */
const stands = (asked: AskedAhead, network: Network, source: string): boolean =>
  asked.network === network &&
  asked.source === source &&
  Date.now() - asked.askedAt <= ASKED_AHEAD_MAX_AGE_MS;

/** Asks for the account and for its first plan, on the way to the analysis page. Asked again about
 *  the same account it keeps what is there, unless that was refused. */
export function askAhead(network: Network, source: string): void {
  const locale = appLocale();
  const before = window.__lumenwipeAskedAhead;
  if (before && !before.refused && before.locale === locale && stands(before, network, source)) {
    return;
  }
  dropAskedAhead();
  const cancel = new AbortController();
  const { signal } = cancel;
  const headers = appLocaleHeaders();
  const account = fetch(`/api/${network}/account/${source}`, { signal, headers });
  const plan = fetch(`/api/v1/${network}/close/plan`, {
    signal,
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: planWithNoAnswers(source),
  });
  const registry = requestRegistry();
  const askedAt = Date.now();
  const asked: AskedAhead = { network, source, locale, askedAt, cancel, account, plan, registry };
  // Nobody may take them, and a rejection nothing handles is reported as an error of the page.
  const refuse = (): void => void (asked.refused = true);
  for (const answer of [account, plan]) answer.then((res) => res.ok || refuse(), refuse);
  registry.catch(() => undefined);
  window.__lumenwipeAskedAhead = asked;
}

/** Cancels what was asked for ahead and no page has claimed. */
export function dropAskedAhead(): void {
  window.__lumenwipeAskedAhead?.cancel.abort();
  window.__lumenwipeAskedAhead = undefined;
}

/** What was asked for ahead about this account, for the load that is starting. Whatever it was
 *  about, no later load gets it. */
export function claimAskedAhead(network: Network, source: string): AnswersAhead | null {
  const asked = window.__lumenwipeAskedAhead;
  if (!asked) return null;
  if (!stands(asked, network, source)) {
    dropAskedAhead();
    return null;
  }
  window.__lumenwipeAskedAhead = undefined;
  const take = (what: "account" | "plan" | "registry"): Promise<Response> | undefined => {
    const answer = asked[what];
    delete asked[what];
    return answer;
  };
  const orNull = async (answer: Promise<Response> | undefined): Promise<Response | null> =>
    answer?.catch(() => null) ?? null;
  return {
    account: () => orNull(asked.locale === appLocale() ? take("account") : undefined),
    plan: (body, locale) =>
      orNull(
        asked.locale === locale && JSON.stringify(body) === planWithNoAnswers(source)
          ? take("plan")
          : undefined
      ),
    registry: async () => {
      const until = Date.now() + REGISTRY_FETCH_TIMEOUT_MS;
      const answer = await orNull(take("registry"));
      return answer?.ok ? answer : requestRegistry(until - Date.now());
    },
    drop: () => asked.cancel.abort(),
  };
}

const HTML_LANG = Object.fromEntries(LOCALES.map((locale) => [locale, LOCALE_TAGS[locale].html]));

/**
 * `askAhead` for the account the page's address names, run while the HTML is still being read. It
 * leaves out the plan of an account this tab holds answers for, which the page asks for with them.
 * A constant, so its nonce is the only thing that lets it run; it sends nothing the page would not
 * send itself, and only to this site.
 */
export const ASK_AHEAD_BOOT_SCRIPT = `(function(){try{var a=window.location,m=/^\\/(${VALID_NETWORKS.join("|")})\\/analyze\\/?$/.exec(a.pathname),s=new URLSearchParams(a.search).get("source");if(!m||!s||!/^G[A-Z2-7]{55}$/.test(s))return;var n=m[1],t=${serializeJsonLd(HTML_LANG)},l=null,k=null;try{l=window.localStorage.getItem(${serializeJsonLd(APP_LOCALE_STORAGE_KEY)});k=window.sessionStorage.getItem(${serializeJsonLd(DECISIONS_KEY_PREFIX)}+n+":"+s)}catch(e){}if(typeof l!=="string"||!Object.prototype.hasOwnProperty.call(t,l)){l=${serializeJsonLd(DEFAULT_APP_LOCALE)};for(var i in t)if(t[i]===document.documentElement.lang)l=i}var c=new AbortController(),q=window.__lumenwipeAskedAhead={network:n,source:s,locale:l,askedAt:Date.now(),cancel:c},h={${serializeJsonLd(APP_LOCALE_HEADER)}:l};q.account=fetch("/api/"+n+"/account/"+s,{signal:c.signal,headers:h});q.account.catch(function(){});if(k===null){q.plan=fetch("/api/v1/"+n+"/close/plan",{signal:c.signal,method:"POST",headers:{"Content-Type":"application/json",${serializeJsonLd(APP_LOCALE_HEADER)}:l},body:JSON.stringify({source:s,decisions:[]})});q.plan.catch(function(){})}q.registry=fetch("/api/config/exchange-registry",{signal:AbortSignal.timeout(${REGISTRY_FETCH_TIMEOUT_MS})}).then(function(r){return r.arrayBuffer().then(function(b){return new Response(b,r)})});q.registry.catch(function(){})}catch(e){}})();`;
