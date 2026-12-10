"use client";

import { ArrowRightLeft, AlertTriangle, Ban, RefreshCw, Send } from "lucide-react";
import { formatStroops, type AssetConvertibility } from "@/lib/api/plan-adapters";
import { classicFloorFromQuote } from "@/lib/api/close-decisions";
import { convertFloorOf } from "@/lib/plan/asset-resolution";
import type { Network } from "@/config/networks";
import type { AssetDisposition } from "@/types/plan";
import { AddressField } from "@/components/ui/address-field";
import {
  isUsableTransferDestination,
  transferDestinationError,
} from "@/lib/plan/transfer-destination";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import type { DefaultTransfer, RefusedDefault } from "@/store/demolish";
import { ShortAddress } from "@/components/ui/short-address";
import { DECISION_TAGS, DecisionCard, type DecisionOption } from "@/components/ui/decision-card";
import { useLocale } from "@/lib/i18n/locale-context";
import { DECISIONS, type Holding } from "@/lib/i18n/messages/app/decisions";
import { PLAN } from "@/lib/i18n/messages/app/plan";

interface AssetDispositionCardProps {
  network: Network;
  item: AssetConvertibility;
  /** The disposition currently recorded for this asset, or undefined while unresolved. */
  disposition: AssetDisposition | undefined;
  /** The transfer destination recorded for this asset, if any. */
  transferDestination: string | undefined;
  /** The account the XLM is being merged into, offered as a one-click shortcut. Null until
   *  the user has entered one. */
  mergeDestination: string | null;
  onSetDisposition: (asset: string, disposition: AssetDisposition) => void;
  onSetTransferDestination: (asset: string, destination: string | null) => void;
  /** The transfer the default rule set for this asset, while it stands. */
  defaultTransfer?: DefaultTransfer;
  /** Why a default to the merge destination was taken back, shown while that is still the
   *  destination. */
  refusedDefault?: RefusedDefault;
  onCheckAgain?: (asset: string) => void;
}

/**
 * One balance-bearing asset's disposition.
 *
 * A convertible asset defaults to the swap and says so; a non-convertible one stays
 * unresolved (amber) until the user resolves it, which blocks proceeding in the meantime.
 * Either can instead be sent, as the asset, to another account.
 *
 * The transfer option is offered for both. For an asset with no swap route it is the only
 * choice that does not destroy the balance, which is precisely when a user is most likely to
 * want it.
 *
 * The convertible branch also honours a stored "issuer". Dispositions outlive a re-analyze, so
 * an asset answered "return to issuer" while it had no route can become convertible when one
 * appears - and rendering only transfer-or-swap there would have shown a green "Swap" badge and
 * "will be swapped to XLM" over a plan that burns the balance.
 */
export default function AssetDispositionCard({
  network,
  item,
  disposition,
  transferDestination,
  mergeDestination,
  onSetDisposition,
  onSetTransferDestination,
  defaultTransfer,
  refusedDefault,
  onCheckAgain,
}: AssetDispositionCardProps) {
  const locale = useLocale();
  const T = DECISIONS[locale].asset;
  const isTransfer = disposition === "transfer";
  const isIssuer = disposition === "issuer";
  // A transfer is only resolved once its destination is a usable address. Until then the asset
  // counts as unresolved, exactly like an unconfirmed return-to-issuer.
  const checking = isTransfer && defaultTransfer?.check === "pending";
  const transferReady =
    isTransfer && !checking && isUsableTransferDestination(transferDestination, network);
  // Without a floor there is no minimum to hold a swap to, so the swap is not offered and the
  // asset stays open until it is sent or returned (asset-resolution.ts).
  const swappable = item.convertible && convertFloorOf(item) !== undefined;
  /** Offered a swap the plan gives no quote for, and not yet sent or returned instead. */
  const unquoted = item.convertible && !swappable && !isTransfer && !isIssuer;
  const resolved = item.convertible
    ? isIssuer || transferReady || (swappable && !isTransfer)
    : isIssuer || transferReady;

  // Before the exit that pays it in, the balance is genuinely zero, and "0 AQUA will be swapped"
  // reads as a no-op rather than as the decision it is.
  const holding: Holding = {
    code: item.code,
    balance: item.balance,
    fromExit: item.arrivesFromExit === true,
  };

  // Two trustlines can share a code, so the issuer is what tells a real asset from a look-alike.
  const issuerLine = item.issuer ? (
    <p className="text-xs text-fg-subtle">
      {T.issuedBy}{" "}
      <ShortAddress value={item.issuer} label={PLAN[locale].issuerAddress(item.code)} />
    </p>
  ) : null;

  const clawbackNote = item.clawbackEnabled ? (
    <p className="mt-2 pl-7 text-xs leading-relaxed text-fg-muted">{T.clawback(item.code)}</p>
  ) : null;

  // One plain sentence of what happens to the balance, ahead of the choices.
  const outcomeText = isTransfer
    ? checking
      ? T.outcome.checking(item.code)
      : !transferReady
        ? T.outcome.transferOpen
        : defaultTransfer
          ? T.outcome.transferMerge(item.code)
          : T.outcome.transfer(item.code)
    : isIssuer
      ? T.outcome.issuer
      : item.convertible
        ? unquoted
          ? T.outcome.noQuote
          : item.quote
            ? T.outcome.convert(formatStroops(item.quote.estimatedReceive))
            : T.outcome.convertNoEstimate
        : item.dust
          ? T.outcome.dust
          : T.outcome.noRoute;
  const outcome = (
    <p className="mb-2 text-sm text-white" data-testid="asset-card-outcome">
      {outcomeText}
    </p>
  );

  // A default to the merge destination that its check refused, with the ways out. Worded from
  // the plan's code, never from the API's own text.
  const refusedHere =
    refusedDefault !== undefined &&
    mergeDestination !== null &&
    refusedDefault.destination === mergeDestination &&
    disposition === undefined;
  const refusedKey = refusedDefault?.code ?? null;
  const refusedLine =
    refusedKey === null
      ? T.refused.failed(item.code)
      : refusedKey in T.refused && refusedKey !== "generic" && refusedKey !== "failed"
        ? T.refused[refusedKey as keyof typeof T.refused](item.code)
        : T.refused.generic(item.code);
  const refusedNotice = refusedHere ? (
    <Callout
      tone="warning"
      icon={<AlertTriangle className="h-4 w-4" />}
      className="mb-2"
      data-testid="default-refused"
    >
      <span className="block">{refusedLine}</span>
      <span className="mt-1 block">{T.waysOut(item.code)}</span>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="mt-2"
        onClick={() => onCheckAgain?.(item.asset)}
        icon={<RefreshCw className="h-3.5 w-3.5" />}
      >
        {T.checkAgain}
      </Button>
    </Callout>
  ) : null;

  const transferOption: DecisionOption<AssetDisposition> = {
    value: "transfer",
    label: T.transfer(holding),
    tag: DECISION_TAGS.keep,
    notice: T.transferNotice(item.code),
    children: (
      <div className="space-y-1.5">
        <AddressField
          label={T.transferField(item.code)}
          hideLabel
          value={transferDestination ?? ""}
          onChange={(next) => onSetTransferDestination(item.asset, next || null)}
          error={
            transferDestination
              ? transferDestinationError(transferDestination, network, locale)
              : null
          }
          placeholder={T.transferPlaceholder(item.code)}
        />
        {/* A shortcut, not a constraint: the API takes any address per asset, and hiding that
            behind a single fixed destination would make the UI narrower than the contract. */}
        {isUsableTransferDestination(mergeDestination, network) &&
          transferDestination !== mergeDestination && (
            <button
              type="button"
              onClick={() => onSetTransferDestination(item.asset, mergeDestination)}
              className="text-label text-accent/90 underline-offset-2 hover:underline"
            >
              {T.sameAccount}
            </button>
          )}
      </div>
    ),
  };
  const issuerOption: DecisionOption<AssetDisposition> = {
    value: "issuer",
    label: T.issuer(holding),
    tag: DECISION_TAGS.giveUp,
  };
  const legend = T.legend(item.code);
  const choose = (next: AssetDisposition): void => onSetDisposition(item.asset, next);

  if (item.convertible) {
    const swapOption: DecisionOption<AssetDisposition> = {
      value: "convert",
      label: T.swap(holding),
      tag: DECISION_TAGS.recommended,
    };
    return (
      <DecisionCard
        legend={legend}
        options={[
          ...(swappable ? [swapOption] : []),
          transferOption,
          ...(isIssuer ? [issuerOption] : []),
        ]}
        value={disposition}
        onValueChange={choose}
        tone={resolved ? "success" : "warning"}
      >
        {outcome}
        {unquoted ? (
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-white">
                {item.code} <span className="text-fg-subtle">·</span>{" "}
                <span className="text-warning">{T.noQuote}</span>
              </p>
              {issuerLine}
              <p className="mt-1 text-xs leading-relaxed text-fg-muted">
                {T.noQuoteBody(item.code)}
              </p>
            </div>
          </div>
        ) : (
          <div className="flex items-start gap-3">
            {isTransfer || isIssuer ? (
              <Send className="mt-0.5 h-4 w-4 shrink-0 text-fg-muted" />
            ) : (
              <ArrowRightLeft className="mt-0.5 h-4 w-4 shrink-0 text-fg-muted" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-start justify-between gap-2">
                <p className="min-w-0 text-sm font-medium text-white">
                  {item.code} <span className="text-fg-subtle">→</span>{" "}
                  {isTransfer ? T.toAnotherAccount : isIssuer ? T.toIssuer : "XLM"}
                </p>
                <span className="shrink-0 text-xs text-fg-subtle" data-testid="asset-status">
                  {isTransfer ? T.badges.send : isIssuer ? T.badges.return : T.badges.swap}
                </span>
              </div>
              <p className="text-xs text-fg-muted">
                {isTransfer
                  ? T.sent(holding)
                  : isIssuer
                    ? T.returned(holding)
                    : T.swapped(holding) +
                      (item.quote
                        ? T.swapEstimate(
                            formatStroops(item.quote.estimatedReceive),
                            formatStroops(classicFloorFromQuote(item.quote.minAmountOut))
                          )
                        : T.noEstimate)}
              </p>
              {issuerLine}
            </div>
          </div>
        )}
        {clawbackNote}
      </DecisionCard>
    );
  }

  return (
    <DecisionCard
      legend={legend}
      options={[issuerOption, transferOption]}
      value={disposition}
      onValueChange={choose}
      tone={resolved ? "neutral" : "warning"}
    >
      {outcome}
      {refusedNotice}
      <div className="flex items-start gap-3" data-testid="no-route-heading">
        <Ban
          aria-hidden
          className={`mt-0.5 h-4 w-4 shrink-0 ${resolved ? "text-fg-muted" : "text-warning"}`}
        />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-white">
            {item.code} <span className="text-fg-subtle">·</span>{" "}
            <span className={resolved ? "text-fg-muted" : "text-warning"}>
              {item.dust ? T.dust : T.noRoute}
            </span>
          </p>
          {issuerLine}
          <p className="mt-1 text-xs leading-relaxed text-fg-muted">
            {item.dust ? T.dustBody(holding) : T.noRouteBody(holding)} {T.stuck}
          </p>
        </div>
      </div>
      {clawbackNote}
    </DecisionCard>
  );
}
