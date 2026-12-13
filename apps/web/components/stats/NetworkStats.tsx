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
    <div className="flex justify-center px-4 pb-6 pt-2 select-none">
      <p
        title={stale ? T.staleHint : undefined}
        className="inline-flex max-w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-1 rounded-full border border-white/10 bg-surface/95 px-4 py-1.5 text-caption"
      >
        <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
        {stale && <span className="sr-only">{T.staleHint}</span>}
        <span className="tabular-nums font-semibold text-accent">
          {formatNumber(locale, stats.testnet)}
        </span>
        <span className="text-fg-subtle">{T.testnet}</span>
        <span aria-hidden className="text-fg-disabled">
          ·
        </span>
        <span className="tabular-nums font-semibold text-accent">
          {formatNumber(locale, stats.mainnet)}
        </span>
        <span className="text-fg-subtle">{T.mainnet}</span>
        <span aria-hidden className="text-fg-disabled">
          ·
        </span>
        <span className="tabular-nums font-semibold text-value">{xlmRecovered} XLM</span>
        <span className="text-fg-subtle">{T.recoveredShort}</span>
      </p>
    </div>
  );
}
