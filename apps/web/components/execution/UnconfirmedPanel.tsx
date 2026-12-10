"use client";

import { Clock } from "lucide-react";
import { STILL_UNCONFIRMED_NOTICE, UNCONFIRMED_NOTICE } from "@/lib/utils/user-error";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { useLocale } from "@/lib/i18n/locale-context";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";
import { noticeText } from "@/lib/i18n/notice";

interface UnconfirmedPanelProps {
  hash: string;
  stillUnconfirmed: boolean;
  onCheck: () => void;
}

/** A transaction whose outcome is unknown: not failed, not done, and nothing to sign or retry. */
export default function UnconfirmedPanel({
  hash,
  stillUnconfirmed,
  onCheck,
}: UnconfirmedPanelProps) {
  const locale = useLocale();
  const T = EXECUTE[locale].unconfirmed;
  return (
    <div className="flex flex-col gap-3" data-testid="unconfirmed-panel">
      <Callout tone="warning" announce="status" icon={<Clock className="h-4 w-4" />}>
        {noticeText(stillUnconfirmed ? STILL_UNCONFIRMED_NOTICE : UNCONFIRMED_NOTICE, locale)}
      </Callout>
      <p className="text-xs text-fg-subtle">
        {T.hash}{" "}
        <span translate="no" className="font-mono break-all text-white/70">
          {hash}
        </span>
      </p>
      <Button onClick={onCheck} className="w-full">
        {T.checkAgain}
      </Button>
    </div>
  );
}
