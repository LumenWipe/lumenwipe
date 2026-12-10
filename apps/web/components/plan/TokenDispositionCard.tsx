"use client";

import { AlertTriangle, ArrowRightLeft, CheckCircle2, Send } from "lucide-react";
import { formatStroops, type AssetConvertibility, type TokenQuote } from "@/lib/api/plan-adapters";
import type { Network } from "@/config/networks";
import type { AssetDisposition } from "@/types/plan";
import { AddressField } from "@/components/ui/address-field";
import {
  isUsableTransferDestination,
  transferDestinationError,
} from "@/lib/plan/transfer-destination";
import { Badge } from "@/components/ui/badge";
import { ShortAddress } from "@/components/ui/short-address";
import { DECISION_TAGS, DecisionCard, type DecisionOption } from "@/components/ui/decision-card";
import { useLocale } from "@/lib/i18n/locale-context";
import {
  DECISIONS,
  type DecisionsCopy,
  type TokenUnconvertible,
} from "@/lib/i18n/messages/app/decisions";

interface TokenDispositionCardProps {
  network: Network;
  item: AssetConvertibility;
  disposition: AssetDisposition | undefined;
  transferDestination: string | undefined;
  mergeDestination: string | null;
  onSetDisposition: (asset: string, disposition: AssetDisposition) => void;
  onSetTransferDestination: (asset: string, destination: string | null) => void;
  /** Whether the user confirmed converting at the floor the convert answer carries now. */
  impactConfirmed: boolean;
  onConfirmImpact: (asset: string, confirmed: boolean) => void;
}

const PROVIDER_NAMES = { soroswap: "Soroswap", xbull: "xBull" } as const;

/** Basis points as a percentage, with no trailing zeros. */
function formatImpact(bps: number): string {
  return (bps / 100).toFixed(2).replace(/\.?0+$/, "");
}

/** Why a flagged quote is not recommended, in one sentence the user can weigh. */
function flaggedNotice(quote: TokenQuote, T: DecisionsCopy["token"]): string {
  const parts: string[] = [];
  if (quote.flags.includes("high_impact") && quote.priceImpactBps !== null) {
    parts.push(T.highImpact(formatImpact(quote.priceImpactBps)));
  }
  if (quote.flags.includes("impact_unknown")) {
    parts.push(T.unknownImpact);
  }
  if (quote.flags.includes("provider_disagreement") && quote.runnerUp) {
    parts.push(
      T.disagreement(
        PROVIDER_NAMES[quote.provider],
        formatStroops(quote.amountOut),
        PROVIDER_NAMES[quote.runnerUp.provider],
        formatStroops(quote.runnerUp.amountOut)
      )
    );
  }
  return parts.join(" ");
}

/** Why there is no conversion to offer, as the plan reported it. */
function unconvertibleReason(item: AssetConvertibility): TokenUnconvertible {
  const token = item.token!;
  if (token.decimals === null || token.reason === "metadata_unreadable") return "metadata";
  switch (token.reason) {
    case "quote_limit":
      return "quoteLimit";
    case "provider_unavailable":
      return "providerUnavailable";
    default:
      return "noRoute";
  }
}

/**
 * One Soroban token balance's disposition.
 *
 * Unlike a trustline, a token balance does not stop the close: the account can be merged with
 * the tokens still bound to its key, and that is precisely the danger - they would be left behind
 * in silence. So there is no unresolved-by-default here that quietly passes: the user converts the
 * balance (when a route exists), sends it as the token to an account they name, or acknowledges,
 * by name, that it stays with the address. Leaving is never pre-selected.
 */
export default function TokenDispositionCard({
  network,
  item,
  disposition,
  transferDestination,
  mergeDestination,
  onSetDisposition,
  onSetTransferDestination,
  impactConfirmed,
  onConfirmImpact,
}: TokenDispositionCardProps) {
  const locale = useLocale();
  const T = DECISIONS[locale].token;
  const token = item.token!;
  const isTransfer = disposition === "transfer";
  const isLeave = disposition === "leave";
  const isConvert = disposition === "convert" && item.convertible;
  const flagged = item.convertible && (token.quote?.flags.length ?? 0) > 0;
  const transferReady = isTransfer && isUsableTransferDestination(transferDestination, network);
  const convertReady = isConvert && (!flagged || impactConfirmed);
  const resolved = convertReady || isLeave || transferReady;

  const headline = isTransfer
    ? T.headlines.transfer
    : isLeave
      ? T.headlines.leave
      : convertReady
        ? T.headlines.convert
        : T.headlines.open;

  const options: DecisionOption<AssetDisposition>[] = [
    ...(item.convertible
      ? [
          {
            value: "convert" as const,
            label: T.convert(item.balance, item.code),
            tag: flagged ? DECISION_TAGS.confirmFirst : DECISION_TAGS.recommended,
            detail: token.quote ? (
              <>
                {T.quote(
                  formatStroops(token.quote.amountOut),
                  formatStroops(token.quote.minAmountOut),
                  PROVIDER_NAMES[token.quote.provider]
                )}
                {token.quote.route.length > 0 ? ` (${token.quote.route.join(", ")})` : ""}
                {token.quote.priceImpactBps !== null
                  ? T.impact(formatImpact(token.quote.priceImpactBps))
                  : ""}
                .
              </>
            ) : (
              T.bestRoute
            ),
            ...(flagged && token.quote
              ? {
                  notice: flaggedNotice(token.quote, T),
                  children: (
                    <label className="flex cursor-pointer items-start gap-2 text-xs text-white/80">
                      <input
                        type="checkbox"
                        checked={impactConfirmed}
                        onChange={(e) => onConfirmImpact(item.asset, e.target.checked)}
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-accent"
                      />
                      {T.confirm(item.balance, item.code, formatStroops(token.quote.minAmountOut))}
                    </label>
                  ),
                }
              : {}),
          },
        ]
      : []),
    {
      value: "transfer",
      label: T.transfer(item.balance, item.code),
      tag: DECISION_TAGS.keep,
      detail: T.noTrustline,
      children: (
        <div className="space-y-1.5">
          <AddressField
            label={DECISIONS[locale].asset.transferField(item.code)}
            hideLabel
            value={transferDestination ?? ""}
            onChange={(next) => onSetTransferDestination(item.asset, next || null)}
            error={
              transferDestination
                ? transferDestinationError(transferDestination, network, locale)
                : null
            }
            placeholder={T.transferPlaceholder}
            helper={T.transferHelper}
          />
          {isUsableTransferDestination(mergeDestination, network) &&
            transferDestination !== mergeDestination && (
              <button
                type="button"
                onClick={() => onSetTransferDestination(item.asset, mergeDestination)}
                className="text-label text-accent/90 underline-offset-2 hover:underline"
              >
                {DECISIONS[locale].asset.sameAccount}
              </button>
            )}
        </div>
      ),
    },
    {
      value: "leave",
      label: T.leave(item.balance, item.code),
      tag: DECISION_TAGS.giveUp,
      detail: <span className="text-warning">{T.leaveDetail}</span>,
    },
  ];

  return (
    <DecisionCard
      legend={DECISIONS[locale].asset.legend(item.code)}
      options={options}
      value={disposition}
      onValueChange={(next) => onSetDisposition(item.asset, next)}
      tone={resolved ? (isLeave ? "neutral" : "success") : "warning"}
      data-testid={`token-card-${token.contract}`}
    >
      <div className="flex items-start gap-3">
        {convertReady ? (
          <ArrowRightLeft className="mt-0.5 h-4 w-4 shrink-0 text-success" />
        ) : isTransfer ? (
          <Send className="mt-0.5 h-4 w-4 shrink-0 text-fg-muted" />
        ) : isLeave ? (
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-fg-muted" />
        ) : (
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <p className="min-w-0 text-sm font-medium text-white">
              {item.code} <span className="text-fg-subtle">→</span> {headline}
            </p>
            <Badge
              tone={convertReady ? "success" : resolved ? "neutral" : "warning"}
              className="shrink-0 uppercase tracking-wide"
            >
              {convertReady
                ? T.badges.swap
                : isTransfer
                  ? T.badges.send
                  : isLeave
                    ? T.badges.stays
                    : T.badges.decide}
            </Badge>
          </div>
          <p className="text-xs text-fg-muted">
            {token.arrivesFromExit ? T.fromExit : `${item.balance} ${item.code}`}
            <span className="text-fg-subtle">
              {" "}
              {T.sorobanToken}{" "}
              <ShortAddress value={token.contract} label={T.contractAddress(item.code)} />
            </span>
          </p>
          {!item.convertible && !isTransfer && !isLeave && (
            <p className="mt-1 text-xs leading-relaxed text-fg-muted">
              {T.unconvertible[unconvertibleReason(item)]} {T.bound}
            </p>
          )}
        </div>
      </div>
    </DecisionCard>
  );
}
