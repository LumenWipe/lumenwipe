import "server-only";
import type { NextRequest } from "next/server";
import { APP_LOCALE_HEADER, appLocaleFromHeader, type Locale } from "@/lib/i18n/locale";

/**
 * The language a browser call to one of the close app's API routes asks the API to word its text
 * in: the tab's, from `APP_LOCALE_HEADER`, or English for anything missing or unknown. Passed to
 * the SDK per call, which sends it as `Accept-Language`. The header is never logged.
 */
export function apiLocaleOf(req: NextRequest): { locale: Locale } {
  return { locale: appLocaleFromHeader(req.headers.get(APP_LOCALE_HEADER)) };
}
