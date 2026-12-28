"use client";

import type { AccountState } from "@/types/account";
import type { ExpectedReceive } from "@/lib/plan/expected-receive";
import { formatStroops } from "@/lib/api/plan-adapters";
import AccountContents from "@/components/plan/AccountContents";
import {
  ExpectedReceiveBreakdown,
  estimateNote,
  reserveNote,
} from "@/components/plan/ExpectedReceiveBreakdown";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { FullAddress } from "@/components/ui/full-address";
import { useLocale } from "@/lib/i18n/locale-context";
import { ANALYZE } from "@/lib/i18n/messages/app/analyze";

interface AccountSummaryCardProps {
  account: AccountState;
  destinationAddress: string | null;
  /** Null when no plan estimate is at hand; the counts still render. */
  expected: ExpectedReceive | null;
}

export default function AccountSummaryCard({
  account,
  destinationAddress,
  expected,
}: AccountSummaryCardProps) {
  const locale = useLocale();
  const T = ANALYZE[locale].summary;
  const reserveLine = expected ? reserveNote(expected, locale) : null;
  return (
    <Card className="overflow-hidden">
      <CardHeader className="flex items-center justify-between">
        <CardTitle>{T.title}</CardTitle>
        <span
          translate="no"
          className="font-mono-address text-fg-muted text-xs truncate max-w-[200px]"
        >
          {account.address.slice(0, 8)}...{account.address.slice(-8)}
        </span>
      </CardHeader>

      {expected && (
        <div className="px-4 pb-4" data-testid="expected-receive">
          <p className="text-sm text-fg-muted">
            {T.receive}{" "}
            <span className="mkt-display block text-3xl font-bold tabular-nums text-value">
              {formatStroops(expected.totalStroops)} XLM
            </span>{" "}
            {destinationAddress ? (
              <>
                {T.at}{" "}
                <FullAddress
                  value={destinationAddress}
                  label={T.destinationAddress}
                  className="text-white/70"
                />
              </>
            ) : (
              T.atLater
            )}
          </p>
          {reserveLine && (
            <p className="mt-1 text-sm text-fg" data-testid="reserve-note">
              {reserveLine}
            </p>
          )}
          <p className="mt-1 text-xs text-fg-subtle">{estimateNote(expected, locale)}</p>
          <div className="mt-3">
            <ExpectedReceiveBreakdown expected={expected} />
          </div>
        </div>
      )}

      <AccountContents account={account} className="border-t border-white/10" />
    </Card>
  );
}
