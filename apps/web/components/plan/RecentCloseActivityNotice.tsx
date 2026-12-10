"use client";

import { History } from "lucide-react";
import type { RecentCloseActivity } from "@lumenwipe/types";
import { Callout } from "@/components/ui/callout";
import { formatStartedAt } from "@/components/execution/ResumeBanner";
import { useLocale } from "@/lib/i18n/locale-context";
import { ANALYZE } from "@/lib/i18n/messages/app/analyze";

/** What the account's own recent transactions say when this browser holds no saved close of it:
 *  some removed entries the way a close does. Said, never acted on: the plan is read from the
 *  account as it is now either way. */
export default function RecentCloseActivityNotice({
  activity,
}: {
  activity: RecentCloseActivity | null | undefined;
}) {
  const locale = useLocale();
  if (!activity) return null;
  const T = ANALYZE[locale].resumed;
  return (
    <Callout
      tone="info"
      announce="status"
      icon={<History className="h-4 w-4" />}
      className="mb-4"
      title={T.recentTitle}
      data-testid="recent-close-activity"
    >
      {T.recentActivity(activity.transactions, formatStartedAt(activity.lastAt, locale))}
    </Callout>
  );
}
