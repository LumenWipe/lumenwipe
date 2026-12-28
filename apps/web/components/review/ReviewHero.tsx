"use client";

import { ExternalLink } from "lucide-react";
import { SE_EXPLORER_BASE, type Network } from "@/config/networks";
import type { ExpectedReceive } from "@/lib/plan/expected-receive";
import type { DestinationKind, MemoLine } from "@/lib/plan/destination-kind";
import { receiveFigure, reserveNote } from "@/components/plan/ExpectedReceiveBreakdown";
import { useLocale } from "@/lib/i18n/locale-context";
import { ANALYZE } from "@/lib/i18n/messages/app/analyze";
import { REVIEW, type ReviewCopy } from "@/lib/i18n/messages/app/review";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CloseTargets } from "@/components/ui/close-targets";

interface ReviewHeroProps {
  network: Network;
  source: string;
  destination: string;
  kind: DestinationKind;
  memo: MemoLine;
  /** Null when the plan carried no usable fee estimate. */
  expected: ExpectedReceive | null;
}

function ExplorerLink({
  network,
  address,
  label,
}: {
  network: Network;
  address: string;
  label: string;
}) {
  const T = REVIEW[useLocale()].hero;
  return (
    <Button asChild variant="ghost" size="sm">
      <a
        href={`${SE_EXPLORER_BASE[network]}/account/${address}`}
        target="_blank"
        rel="noopener noreferrer"
      >
        <ExternalLink className="h-3.5 w-3.5" aria-hidden />
        {T.explorer}
        <span className="sr-only">{T.explorerOf(label)}</span>
      </a>
    </Button>
  );
}

function kindLine(T: ReviewCopy["hero"], kind: DestinationKind): string {
  switch (kind.kind) {
    case "exchange":
      if (kind.route === "refused") return T.exchangeRefused(kind.name);
      return [
        T.exchange(kind.name),
        kind.memoRequired ? T.memoRequired : T.noMemoRequired,
        kind.route === "relay" ? T.viaRelay : T.straight,
      ].join(", ");
    case "confirmed-wallet":
      return T.confirmedWallet;
    case "wallet":
      return T.wallet;
  }
}

/** The facts the consent is about, first: who is closed, where the balance goes, with what memo
 *  and how much. Every value is the user's own input. */
export default function ReviewHero({
  network,
  source,
  destination,
  kind,
  memo,
  expected,
}: ReviewHeroProps) {
  const locale = useLocale();
  const T = REVIEW[locale].hero;
  const feesExceed = ANALYZE[locale].estimate.feesExceed;
  const reserveLine = expected ? reserveNote(expected, locale) : null;
  return (
    <Card className="space-y-4 p-4" data-testid="review-hero">
      <CloseTargets
        source={source}
        destination={destination}
        destinationHeading={T.sendingTo}
        memo={memo}
        sourceExtra={<ExplorerLink network={network} address={source} label={T.accountClosed} />}
        destinationExtra={
          <ExplorerLink network={network} address={destination} label={T.destination} />
        }
        destinationNote={
          <>
            <p className="mt-1 text-xs text-fg-muted" data-testid="destination-kind">
              {kindLine(T, kind)}
            </p>
            {kind.kind === "exchange" && (
              <p className="text-xs text-fg-subtle">{T.lastChecked(kind.lastVerified)}</p>
            )}
          </>
        }
      />

      <div data-testid="hero-receive">
        {expected ? (
          <p className="text-sm text-fg-muted">
            {T.receive}{" "}
            <span className="mkt-display block text-3xl font-bold text-value">
              {receiveFigure(expected).xlm} XLM
            </span>
            {receiveFigure(expected).feesExceed && (
              <span className="mt-1 block text-warning">{feesExceed}</span>
            )}
            {reserveLine && (
              <span className="mt-1 block text-fg" data-testid="reserve-note">
                {reserveLine}
              </span>
            )}
          </p>
        ) : (
          <p className="text-sm text-fg-muted">{T.noEstimate}</p>
        )}
      </div>
    </Card>
  );
}
