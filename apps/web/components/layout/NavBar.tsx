"use client";

import { useState } from "react";
import { History } from "lucide-react";
import type { Network } from "@/config/networks";
import Logo from "@/components/marketing/Logo";
import NetworkSwitcher from "./NetworkSwitcher";
import NetworkBadge from "./NetworkBadge";
import { LeaveLink } from "./LeaveGuard";
import HistoryPanel from "@/components/history/HistoryPanel";
import AppLanguageSwitch from "./AppLanguageSwitch";
import { useLocale } from "@/lib/i18n/locale-context";
import { localeHref } from "@/lib/site/pages";
import { SHELL } from "@/lib/i18n/messages/app/shell";

interface NavBarProps {
  network: Network;
}

export default function NavBar({ network }: NavBarProps) {
  const locale = useLocale();
  const T = SHELL[locale].nav;
  const [historyOpen, setHistoryOpen] = useState(false);

  return (
    <>
      <header className="sticky top-0 z-50 print:hidden border-b border-white/10 bg-canvas/80 backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-5xl items-center justify-between px-4 sm:px-6">
          <div className="flex items-center gap-2 sm:gap-3">
            <LeaveLink href={localeHref(locale, "/")} aria-label={T.home} className="shrink-0">
              {/* The word gives way on a phone so the network badge and switcher fit beside it. */}
              <Logo wordClassName="hidden min-[400px]:inline" />
            </LeaveLink>
            <span className="hidden h-4 w-px bg-white/10 sm:block" />
            <NetworkBadge network={network} />
          </div>

          <div className="flex items-center gap-1.5 sm:gap-4">
            <LeaveLink
              href={localeHref(locale, "/how-it-works")}
              className="hidden text-sm text-white/65 transition-colors hover:text-white sm:block"
            >
              {T.howItWorks}
            </LeaveLink>
            <LeaveLink
              href={localeHref(locale, "/blog")}
              className="hidden text-sm text-white/65 transition-colors hover:text-white sm:block"
            >
              {T.blog}
            </LeaveLink>
            <button
              onClick={() => setHistoryOpen(true)}
              title={T.history}
              aria-label={T.history}
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-white/10 text-white/65 transition-colors hover:border-white/20 hover:text-white"
            >
              <History className="h-4 w-4" />
            </button>
            <AppLanguageSwitch />
            <NetworkSwitcher currentNetwork={network} />
          </div>
        </div>
      </header>

      {historyOpen && <HistoryPanel onClose={() => setHistoryOpen(false)} />}
    </>
  );
}
