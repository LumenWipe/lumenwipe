"use client";

import type { ReactNode } from "react";
import type { AssetOutcome } from "@/lib/plan/asset-outcomes";
import type { ExpectedReceive } from "@/lib/plan/expected-receive";
import { formatStroops } from "@/lib/api/plan-adapters";
import {
  ExpectedReceiveBreakdown,
  estimateNote,
  receiveFigure,
} from "@/components/plan/ExpectedReceiveBreakdown";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { useLocale } from "@/lib/i18n/locale-context";
import { ANALYZE } from "@/lib/i18n/messages/app/analyze";
import { REVIEW, type ReviewCopy } from "@/lib/i18n/messages/app/review";
import { FullAddress } from "@/components/ui/full-address";
import { Callout } from "@/components/ui/callout";

interface AssetOutcomeTableProps {
  rows: AssetOutcome[];
  /** Null when the amount cannot be estimated: no usable plan fee, or a step fee that cannot be
   *  read. The rows still render. */
  expected: ExpectedReceive | null;
}

function holding(row: AssetOutcome): string {
  return row.amount === null ? row.code : `${row.amount} ${row.code}`;
}

function outcome(T: ReviewCopy["outcomes"], row: AssetOutcome): ReactNode {
  switch (row.action) {
    case "convert":
      return row.minimumStroops === null
        ? T.convertNoMinimum
        : T.convert(formatStroops(row.minimumStroops));
    case "transfer":
      return row.destination === null ? (
        T.transferNone
      ) : (
        <>
          {T.sentTo}{" "}
          <FullAddress
            value={row.destination}
            label={T.transferDestination(row.code)}
            className="text-white/80"
          />
        </>
      );
    case "issuer":
      return T.issuer(holding(row));
    case "leave":
      return T.leave(holding(row));
    case "claim":
      return row.claimedStroops === null
        ? T.claimInto
        : T.claimed(formatStroops(row.claimedStroops));
    case "forfeit":
      return T.forfeit(holding(row));
    case "undecided":
      return T.undecided;
  }
}

/** What happens to each asset, from the user's own answers, and the sum it leads to. */
export default function AssetOutcomeTable({ rows, expected }: AssetOutcomeTableProps) {
  const locale = useLocale();
  const T = REVIEW[locale].outcomes;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{T.title}</CardTitle>
      </CardHeader>
      {rows.length > 0 && (
        <ul aria-label={T.title} className="divide-y divide-white/8 px-4">
          {rows.map((row) => (
            <li key={row.key} className="py-3" data-testid="asset-outcome">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-medium text-white/90">
                  {row.kind === "claim" ? T.claimable(holding(row)) : holding(row)}
                </span>
                {row.symbolFromContract && (
                  <span className="text-xs text-fg-subtle">{T.symbolFromContract}</span>
                )}
                {row.givenUp && <Badge tone="danger">{T.givenUp}</Badge>}
                {row.amount === null && row.kind !== "claim" && (
                  <span className="text-xs text-fg-subtle">{T.arrives}</span>
                )}
              </div>
              {row.issuer && (
                <p className="text-xs text-fg-subtle">
                  {T.issuedBy}{" "}
                  <FullAddress
                    value={row.issuer}
                    label={T.issuerAddress(row.code)}
                    className="text-white/70"
                  />
                </p>
              )}
              {row.contract && (
                <p className="text-xs text-fg-subtle">
                  {T.contract}{" "}
                  <FullAddress
                    value={row.contract}
                    label={T.contractAddress(row.code)}
                    className="text-white/70"
                  />
                </p>
              )}
              <p
                className={
                  row.givenUp ? "mt-1 text-sm text-danger-fg" : "mt-1 text-sm text-fg-muted"
                }
                data-testid="asset-outcome-action"
              >
                {outcome(T, row)}
              </p>
            </li>
          ))}
        </ul>
      )}
      {expected === null ? (
        <p
          className="border-t border-white/10 px-4 py-3 text-sm text-fg-muted"
          data-testid="net-estimate"
        >
          {T.noEstimate}
        </p>
      ) : (
        <div className="space-y-2 border-t border-white/10 px-4 py-3" data-testid="net-estimate">
          <ExpectedReceiveBreakdown expected={expected} showTotal />
          {receiveFigure(expected).feesExceed && (
            <Callout tone="warning" announce={false}>
              {ANALYZE[locale].estimate.feesExceed}
            </Callout>
          )}
          <p className="text-xs text-fg-subtle">
            {T.how} {estimateNote(expected, locale)}
          </p>
        </div>
      )}
    </Card>
  );
}
