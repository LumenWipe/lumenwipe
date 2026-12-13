import { APP_LOCALE_PARAM, APP_LOCALE_STORAGE_KEY, LOCALE_TAGS } from "@/lib/i18n/locale";
import { serializeJsonLd } from "@/lib/site/structured-data";

/** Set on `<html>` while the app is about to switch to the stored language: `#app-root` stays
 *  hidden meanwhile (globals.css), so the server's language never flashes. */
export const LOCALE_PENDING_ATTRIBUTE = "data-locale-pending";

/** How long the app may stay hidden waiting for the switch, should hydration never come. */
export const LOCALE_PENDING_FAILSAFE_MS = 1500;

const TAGS = Object.fromEntries(
  Object.entries(LOCALE_TAGS).map(([locale, tags]) => [locale, tags.html])
);

/**
 * Runs before the app's first paint: a language named by the URL's `APP_LOCALE_PARAM` is stored as
 * the app's choice first. When the stored language differs from the one the server rendered, the
 * app is hidden until the provider has switched to it, and shown after
 * `LOCALE_PENDING_FAILSAFE_MS` whatever happens. A constant, so its nonce is the only thing that
 * lets it run; it reads the URL and storage and nothing else.
 */
export const APP_LOCALE_BOOT_SCRIPT = `(function(){try{var t=${serializeJsonLd(TAGS)},k=${serializeJsonLd(APP_LOCALE_STORAGE_KEY)},p=new URLSearchParams(window.location.search).get(${serializeJsonLd(APP_LOCALE_PARAM)});if(typeof p==="string"&&Object.prototype.hasOwnProperty.call(t,p))window.localStorage.setItem(k,p);var s=window.localStorage.getItem(k),d=document.documentElement;if(typeof s==="string"&&Object.prototype.hasOwnProperty.call(t,s)&&t[s]!==d.lang){d.setAttribute(${serializeJsonLd(LOCALE_PENDING_ATTRIBUTE)},"");setTimeout(function(){d.removeAttribute(${serializeJsonLd(LOCALE_PENDING_ATTRIBUTE)})},${LOCALE_PENDING_FAILSAFE_MS})}}catch(e){}})();`;
