import { renderToStaticMarkup } from "react-dom/server";
import LegalPage from "@/components/marketing/LegalPage";
import type { Locale } from "@/lib/i18n/locale";
import type { LegalDoc } from "@/lib/site/legal";

/** The text of the terms or privacy page as it is served, whitespace collapsed. */
export function legalText(doc: LegalDoc, locale: Locale): string {
  return renderToStaticMarkup(<LegalPage doc={doc} locale={locale} />)
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}
