import "server-only";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { negotiateLocale, type Locale } from "@/lib/i18n/locale";
import { PAGE_TITLES, type AppPage } from "@/lib/i18n/messages/app/titles";

/** The language an app page is first rendered in: the one the browser asks for. The language
 *  chosen in the app lives in the browser alone, and takes over there. */
export async function requestLocale(): Promise<Locale> {
  return negotiateLocale((await headers()).get("accept-language"));
}

/** An app page's metadata, titled in the language the browser asks for. */
export async function appPageMetadata(page: AppPage, metadata: Metadata = {}): Promise<Metadata> {
  return { ...metadata, title: PAGE_TITLES[await requestLocale()][page] };
}
