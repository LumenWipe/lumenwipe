"use client";

import { Fragment } from "react";
import type { ExpectedReceive, ExitTargetRef } from "@/lib/plan/expected-receive";
import { formatStroops } from "@/lib/api/plan-adapters";
import { PROTOCOL_LABELS } from "@/lib/plan/describe-position";
import { shortAddr } from "@/lib/utils/short-id";
import type { Locale } from "@/lib/i18n/locale";
import { useLocale } from "@/lib/i18n/locale-context";
import { ANALYZE } from "@/lib/i18n/messages/app/analyze";

/** The figure as shown: never below zero, with a flag for when the fees are more than the
 *  balance would cover. */
export function receiveFigure(expected: ExpectedReceive): { xlm: string; feesExceed: boolean } {
  const negative = expected.totalStroops.startsWith("-");
  return { xlm: negative ? "0" : formatStroops(expected.totalStroops), feesExceed: negative };
}

export function reserveNote(expected: ExpectedReceive, locale: Locale): string | null {
  // Only the account's own XLM can carry the reserve: a swap paying more in does not.
  const exit = BigInt(expected.exitStroops);
  const own =
    BigInt(expected.balanceStroops) -
    BigInt(expected.feeStroops) +
    (exit < BigInt(0) ? exit : BigInt(0));
  const reserve = BigInt(expected.reserveStroops);
  const shown = reserve < own ? reserve : own;
  if (shown <= BigInt(0)) return null;
  return ANALYZE[locale].estimate.includesReserve(formatStroops(shown.toString()));
}

export function estimateNote(expected: ExpectedReceive, locale: Locale): string {
  const T = ANALYZE[locale].estimate;
  const parts = [T.base];
  const poolOnly =
    expected.swapStroops === "0" && expected.claimStroops === "0" && expected.exitStroops === "0";
  if (expected.estimated && !(poolOnly && expected.poolStroops !== "0")) {
    parts.push(T.swaps);
  }
  if (expected.poolStroops !== "0") {
    parts.push(T.pools);
  }
  if (expected.unquotedSwaps > 0) {
    parts.push(T.unquoted(expected.unquotedSwaps));
  }
  if (expected.flaggedSwaps > 0) {
    parts.push(T.flagged(expected.flaggedSwaps));
  }
  if (expected.uncomputedExits.length > 0) {
    parts.push(T.uncomputedExits(exitNames(expected.uncomputedExits, locale)));
  } else if (expected.leavesOutDefiExits) {
    parts.push(T.defiExits);
  }
  return parts.join(" ");
}

function exitNames(exits: readonly ExitTargetRef[], locale: Locale): string {
  const T = ANALYZE[locale].estimate;
  return T.exitsJoin(
    exits.map(({ protocol, contract }) =>
      T.exitName(PROTOCOL_LABELS[protocol], shortAddr(contract))
    )
  );
}

function signedLine(stroops: string): string {
  return stroops.startsWith("-")
    ? `- ${formatStroops(stroops.slice(1))} XLM`
    : `+ ${formatStroops(stroops)} XLM`;
}

interface ExpectedReceiveBreakdownProps {
  expected: ExpectedReceive;
  /** Adds a closing line with the total the lines add up to. */
  showTotal?: boolean;
}

/** The lines the expected figure is the sum of, in stroops. */
export function ExpectedReceiveBreakdown({
  expected,
  showTotal = false,
}: ExpectedReceiveBreakdownProps) {
  const T = ANALYZE[useLocale()].estimate.lines;
  const lines = [
    { label: T.balance, value: `${formatStroops(expected.balanceStroops)} XLM` },
    { label: T.fees, value: `- ${formatStroops(expected.feeStroops)} XLM` },
    ...(expected.swapStroops !== "0"
      ? [{ label: T.swaps, value: `+ ${formatStroops(expected.swapStroops)} XLM` }]
      : []),
    ...(expected.poolStroops !== "0"
      ? [{ label: T.pools, value: `+ ${formatStroops(expected.poolStroops)} XLM` }]
      : []),
    ...(expected.exitStroops !== "0"
      ? [{ label: T.exits, value: signedLine(expected.exitStroops) }]
      : []),
    ...(expected.claimStroops !== "0"
      ? [{ label: T.claims, value: `+ ${formatStroops(expected.claimStroops)} XLM` }]
      : []),
  ];

  return (
    <dl className="space-y-1 text-xs">
      {lines.map(({ label, value }, i) => (
        <Fragment key={label}>
          <div className="flex justify-between gap-3">
            <dt className="text-fg-muted">{label}</dt>
            <dd translate="no" className="mkt-mono text-white/80">
              {value}
            </dd>
          </div>
          {i === 0 && (
            <div className="flex justify-between gap-3 pl-3">
              <dt className="text-fg-subtle">{T.reserves}</dt>
              <dd translate="no" className="mkt-mono text-fg-subtle">
                {formatStroops(expected.reserveStroops)} XLM
              </dd>
            </div>
          )}
        </Fragment>
      ))}
      {showTotal && (
        <div
          className="flex justify-between gap-3 border-t border-white/10 pt-1"
          data-testid="net-estimate-total"
        >
          <dt className="font-medium text-white/80">{T.total}</dt>
          <dd translate="no" className="mkt-mono font-semibold text-value">
            {receiveFigure(expected).xlm} XLM
          </dd>
        </div>
      )}
    </dl>
  );
}
