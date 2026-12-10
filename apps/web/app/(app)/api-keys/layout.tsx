import type { ReactNode } from "react";
import MarketingShell from "@/components/marketing/MarketingShell";
import { requestLocale } from "@/lib/i18n/request-locale";

/** A sign-in route, so it renders under the nonce policy, in the marketing site's frame, in the
 *  language the browser asks for. */
export default async function ApiKeysLayout({ children }: { children: ReactNode }) {
  return <MarketingShell locale={await requestLocale()}>{children}</MarketingShell>;
}
