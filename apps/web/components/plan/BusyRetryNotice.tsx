"use client";

import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { busyRetryNotice } from "@/lib/utils/user-error";
import { useLocale } from "@/lib/i18n/locale-context";
import { ANALYZE } from "@/lib/i18n/messages/app/analyze";
import { noticeText } from "@/lib/i18n/notice";

interface BusyRetryNoticeProps {
  seconds: number | null;
  onStop: () => void;
}

/** The wait before an automatic retry, which the user can stop to get the busy answer now. */
export default function BusyRetryNotice({ seconds, onStop }: BusyRetryNoticeProps) {
  const locale = useLocale();
  const T = ANALYZE[locale].busy;
  if (seconds === null) return null;
  return (
    <Callout
      tone="info"
      announce="status"
      data-testid="busy-retry"
      action={
        <Button variant="secondary" size="sm" onClick={onStop}>
          {T.stop}
        </Button>
      }
    >
      {noticeText(busyRetryNotice(seconds), locale)}
    </Callout>
  );
}
