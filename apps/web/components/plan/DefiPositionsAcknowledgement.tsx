"use client";

import { AlertTriangle } from "lucide-react";
import { Callout } from "@/components/ui/callout";
import { useLocale } from "@/lib/i18n/locale-context";
import { ANALYZE } from "@/lib/i18n/messages/app/analyze";

interface DefiPositionsAcknowledgementProps {
  sweepCompleted: boolean;
  positionsFound: boolean;
  acknowledged: boolean;
  onAcknowledgedChange: (acknowledged: boolean) => void;
}

/**
 * Shown only when the plan carries the API's `defi_positions_unavailable` blocker: OctoPos
 * could not confirm this account, and either the direct on-chain sweep did not complete or it
 * found nothing, or only positions this close exits, while the account holds trustlines its
 * zero-trustline leniency does not cover (they could in principle be anything). A human who
 * checked manually - e.g. on an explorer - can acknowledge that here; the answer travels to the
 * API (defiPositionsAcknowledgementToDecisions) exactly like the destination acknowledgement
 * above it, and the API re-checks it before ever building a transaction.
 */
export default function DefiPositionsAcknowledgement({
  sweepCompleted,
  positionsFound,
  acknowledged,
  onAcknowledgedChange,
}: DefiPositionsAcknowledgementProps) {
  const T = ANALYZE[useLocale()].defiAck;
  return (
    <Callout
      tone="warning"
      announce={false}
      icon={<AlertTriangle className="h-4 w-4" />}
      title={sweepCompleted ? T.titleSweep : T.titleUnconfirmed}
    >
      <div className="space-y-2">
        <p className="text-xs text-white/60">
          {sweepCompleted && positionsFound ? T.found : sweepCompleted ? T.none : T.incomplete}
        </p>
        <label className="flex cursor-pointer items-start gap-2 text-xs text-white/80">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(e) => onAcknowledgedChange(e.target.checked)}
            className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-accent"
          />
          {T.confirm}
        </label>
      </div>
    </Callout>
  );
}
