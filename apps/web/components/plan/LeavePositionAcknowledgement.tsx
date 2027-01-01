"use client";

import { AlertTriangle } from "lucide-react";
import type { LeavablePosition } from "@/lib/api/plan-adapters";
import { Callout } from "@/components/ui/callout";
import { useLocale } from "@/lib/i18n/locale-context";
import { ANALYZE } from "@/lib/i18n/messages/app/analyze";
import { EXIT_MOVES_OTHER_FUNDS_CODE } from "@/lib/plan/resolvable-blockers";
import { CONTACT_EMAIL } from "@/lib/site/legal";

interface LeavePositionAcknowledgementProps {
  position: LeavablePosition;
  leftBehind: boolean;
  onLeftBehindChange: (leftBehind: boolean) => void;
}

/**
 * Shown for a DeFi position whose exit cannot be built. The merge is refused while it is open,
 * so the user either closes it in the protocol and analyzes again, or states here that they
 * choose to leave it with this address. The answer travels to the API
 * (positionsLeftBehindToDecisions), which honours it only while the exit still cannot be built.
 * A position whose exit could take other funds is never sent to its protocol, where signing it could
 * take the same. Its holder is asked to write to us first, because only leaving it is left.
 */
export default function LeavePositionAcknowledgement({
  position,
  leftBehind,
  onLeftBehindChange,
}: LeavePositionAcknowledgementProps) {
  const where = `${position.protocol} ${position.contract.slice(0, 4)}…${position.contract.slice(-4)}`;
  const T = ANALYZE[useLocale()].leaveAck;
  const value = position.usdValue === null ? T.unknownValue : T.value(position.usdValue);
  return (
    <Callout
      tone="warning"
      announce={false}
      icon={<AlertTriangle className="h-4 w-4" />}
      title={T.title(where, value)}
    >
      <div className="space-y-2">
        {position.reason && <p className="text-xs text-white/60">{position.reason}</p>}
        {position.code === EXIT_MOVES_OTHER_FUNDS_CODE ? (
          <p className="text-xs text-white/60">
            {T.writeFirst}{" "}
            <a
              href={`mailto:${CONTACT_EMAIL}`}
              className="text-accent underline underline-offset-4"
            >
              {CONTACT_EMAIL}
            </a>
          </p>
        ) : (
          <p className="text-xs text-white/60">{T.instead(position.protocol)}</p>
        )}
        <label className="flex cursor-pointer items-start gap-2 text-xs text-white/80">
          <input
            type="checkbox"
            checked={leftBehind}
            onChange={(e) => onLeftBehindChange(e.target.checked)}
            className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-pointer accent-accent"
          />
          {position.note}
        </label>
      </div>
    </Callout>
  );
}
