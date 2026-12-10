"use client";

import { allows } from "@/lib/journey/claims";
import { useJourneyState } from "@/lib/journey/use-journey-state";
import { useLocale } from "@/lib/i18n/locale-context";
import { DECISIONS } from "@/lib/i18n/messages/app/decisions";

/** What the decision screens are for, above the first decision: that nothing is sent before the
 *  signature, said only where the close's journey makes it true, and how many answers are left. */
export default function DecisionsIntro({ remaining }: { remaining: number }) {
  const T = DECISIONS[useLocale()].intro;
  const journey = useJourneyState();
  const promise = allows(journey, "sent-only-when-signed")
    ? T.sentOnlyWhenSigned
    : allows(journey, "more-sent-only-when-signed")
      ? T.moreSentOnlyWhenSigned
      : null;
  return (
    <div className="space-y-1 text-sm text-fg-muted" data-testid="decisions-intro">
      <p>
        {T.lead}
        {promise && ` ${promise}`}
      </p>
      <p className="font-medium text-white/85">{T.left(remaining)}</p>
    </div>
  );
}
