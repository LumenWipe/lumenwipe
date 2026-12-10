"use client";

import { stroopsToXlm } from "@/lib/utils/amounts";
import { useStats } from "@/hooks/useStats";
import { formatNumber } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/locale";
import { useLocale } from "@/lib/i18n/locale-context";
import { SHELL } from "@/lib/i18n/messages/app/shell";

function formatXlmCompact(locale: Locale, stroops: string): string {
  const xlm = parseFloat(stroopsToXlm(stroops));
  if (isNaN(xlm) || xlm === 0) return "0";
  return formatNumber(locale, xlm, { maximumFractionDigits: 2 });
}

export default function NetworkStats() {
  const locale = useLocale();
  const T = SHELL[locale].stats;
  const { stats, stale } = useStats();

  if (!stats) return null;

  const dotClass = stale ? "bg-warning" : "bg-value mkt-pulse";
  const xlmRecovered = formatXlmCompact(locale, stats.mainnetXlmStroops);

  return (
    <>
      {/* Floating card (large screens) */}
      <div className="fixed bottom-4 right-4 z-40 hidden xl:block select-none">
        <div
          title={stale ? T.staleHint : undefined}
          className="rounded-2xl border border-white/10 bg-surface/95 px-4 py-3"
        >
          <div className="flex items-center gap-1.5 mb-2">
            <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
            <span className="mkt-eyebrow text-caption text-fg-subtle">
              {stale ? T.stale : T.live}
            </span>
          </div>
          <div className="space-y-1 text-xs">
            <div className="flex items-baseline justify-between gap-6">
              <span className="text-fg-subtle">{T.testnetClosed}</span>
              <span className="tabular-nums font-semibold text-accent">
                {formatNumber(locale, stats.testnet)}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-6">
              <span className="text-fg-subtle">{T.mainnetClosed}</span>
              <span className="tabular-nums font-semibold text-accent">
                {formatNumber(locale, stats.mainnet)}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-6 border-t border-white/10 pt-1 mt-1">
              <span className="text-fg-subtle">{T.recoveredOnMainnet}</span>
              <span className="tabular-nums font-semibold text-value">{xlmRecovered} XLM</span>
            </div>
          </div>
        </div>
      </div>

      {/* Floating pill (small screens) */}
      <div className="fixed bottom-3 inset-x-0 z-40 flex justify-center px-4 xl:hidden select-none pointer-events-none">
        <div
          title={stale ? T.staleHint : undefined}
          className="inline-flex max-w-full items-center justify-center gap-x-1.5 overflow-hidden whitespace-nowrap rounded-full border border-white/10 bg-surface/95 px-4 py-1.5 text-caption shadow-[0_8px_32px_rgba(0,0,0,0.5)]"
        >
          <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
          <span className="tabular-nums font-semibold text-accent">
            {formatNumber(locale, stats.testnet)}
          </span>
          <span className="text-fg-subtle">{T.testnet}</span>
          <span className="text-fg-disabled">·</span>
          <span className="tabular-nums font-semibold text-accent">
            {formatNumber(locale, stats.mainnet)}
          </span>
          <span className="text-fg-subtle">{T.mainnet}</span>
          <span className="text-fg-disabled">·</span>
          <span className="tabular-nums font-semibold text-value">{xlmRecovered} XLM</span>
          <span className="hidden text-fg-subtle sm:inline">{T.recoveredShort}</span>
        </div>
      </div>
    </>
  );
}
