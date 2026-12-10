"use client";

import { SE_EXPLORER_BASE, type Network } from "@/config/networks";
import { useLocale } from "@/lib/i18n/locale-context";
import { ANALYZE } from "@/lib/i18n/messages/app/analyze";
import { STEP_LABELS } from "@/lib/i18n/messages/app/steps";
import { recordedProgress } from "@/lib/session/recorded-progress";
import type { ResumedClose } from "@/store/demolish";
import type { StepType } from "@/types/plan";
import { Callout } from "@/components/ui/callout";
import { formatStartedAt } from "@/components/execution/ResumeBanner";

/** What a resumed close already did, as this browser recorded it, above the fresh plan. */
export default function ResumedCloseNotice({
  resumed,
  network,
}: {
  resumed: ResumedClose;
  network: Network;
}) {
  const locale = useLocale();
  const T = ANALYZE[locale].resumed;
  const done = resumed.completedSteps;
  return (
    <Callout
      tone="info"
      announce="status"
      className="mb-4"
      title={T.title(formatStartedAt(resumed.startedAt, locale))}
    >
      <p>{recordedProgress(resumed, locale).text}</p>
      {done.length > 0 ? (
        <>
          <p>{T.confirmed}</p>
          <ul className="mt-1 space-y-0.5">
            {done.map((step) => (
              <li key={step.txHash}>
                {STEP_LABELS[locale][step.type as StepType] ?? step.type}:{" "}
                <a
                  translate="no"
                  href={`${SE_EXPLORER_BASE[network]}/tx/${step.txHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="break-all font-mono text-xs text-accent hover:underline"
                >
                  {step.txHash}
                </a>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>{T.none}</p>
      )}
      <p className="mt-1">{T.reread}</p>
    </Callout>
  );
}
