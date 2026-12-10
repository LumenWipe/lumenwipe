import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import RootDocument from "@/app/root-document";
import { negotiateLocale } from "@/lib/i18n/locale";
import { rootMetadata, ROOT_VIEWPORT } from "@/lib/site/root-metadata";

export const viewport: Viewport = ROOT_VIEWPORT;

/** The script nonce proxy.ts put in the request's Content-Security-Policy. */
function nonceOf(csp: string | null): string | undefined {
  return csp?.match(/'nonce-([^']+)'/)?.[1];
}

export async function generateMetadata(): Promise<Metadata> {
  return rootMetadata(negotiateLocale((await headers()).get("accept-language")));
}

/** The network and sign-in routes: rendered per request, so every script carries the nonce
 *  proxy.ts put in the request. The first paint is in the language the browser asks for; the
 *  language chosen in the app, kept in this browser, takes over before the app is shown. */
export default async function AppRootLayout({ children }: { children: React.ReactNode }) {
  const requestHeaders = await headers();
  const locale = negotiateLocale(requestHeaders.get("accept-language"));
  return (
    <RootDocument
      locale={locale}
      app={{ nonce: nonceOf(requestHeaders.get("content-security-policy")) }}
    >
      {children}
    </RootDocument>
  );
}
