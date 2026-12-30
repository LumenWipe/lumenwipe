import type { ReactNode } from "react";
import { Toaster } from "sonner";
import RedactedAnalytics from "@/components/analytics/RedactedAnalytics";
import StatusBannerSlot from "@/components/layout/StatusBannerSlot";
import { LOCALE_TAGS, type Locale } from "@/lib/i18n/locale";
import { ASK_AHEAD_BOOT_SCRIPT } from "@/lib/api/ask-ahead";
import { APP_LOCALE_BOOT_SCRIPT } from "@/lib/i18n/app-locale-boot";
import { LocaleProvider } from "@/lib/i18n/locale-context";
import { siteFontVars } from "./fonts";
import "./globals.css";

/**
 * The html and body every root layout renders. App and sign-in routes are rendered per request,
 * so Next gives their scripts the request's nonce; marketing pages are prerendered without one,
 * and the build hashes their inline scripts instead (scripts/marketing-csp.mjs).
 *
 * `app` is the close app's: its language follows the one stored in this browser. Its boot scripts
 * run with the request's nonce: one keeps the app hidden until it has switched, the next asks for
 * the account an analysis page was opened with.
 */
export default function RootDocument({
  locale,
  app,
  children,
}: {
  locale: Locale;
  app?: { nonce: string | undefined };
  children: ReactNode;
}) {
  return (
    // The boot script may mark the page while it switches language, before React hydrates it.
    <html
      lang={LOCALE_TAGS[locale].html}
      className={`dark ${siteFontVars}`}
      suppressHydrationWarning={!!app}
    >
      <body className="font-body">
        {app && (
          <script
            nonce={app.nonce}
            dangerouslySetInnerHTML={{ __html: APP_LOCALE_BOOT_SCRIPT + ASK_AHEAD_BOOT_SCRIPT }}
          />
        )}
        <LocaleProvider locale={locale} follow={!!app}>
          <StatusBannerSlot />
          <div id="app-root" className="contents">
            {children}
          </div>
        </LocaleProvider>
        <RedactedAnalytics />
        <Toaster position="bottom-right" theme="dark" richColors />
      </body>
    </html>
  );
}
