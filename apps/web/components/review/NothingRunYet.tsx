"use client";

import { Info } from "lucide-react";
import { Callout } from "@/components/ui/callout";
import { allows } from "@/lib/journey/claims";
import { useJourneyState } from "@/lib/journey/use-journey-state";
import { useLocale } from "@/lib/i18n/locale-context";
import { REVIEW } from "@/lib/i18n/messages/app/review";

/** That nothing of the close has run, said only while the journey makes it true: before the first
 *  signature, and never once a transaction may have been sent. */
export default function NothingRunYet() {
  const T = REVIEW[useLocale()];
  const journey = useJourneyState();
  if (!allows(journey, "nothing-run")) return null;
  return (
    <Callout tone="info" icon={<Info className="h-4 w-4" />} data-testid="nothing-run">
      {T.notRunYet}
    </Callout>
  );
}
