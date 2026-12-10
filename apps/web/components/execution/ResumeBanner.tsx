"use client";

import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { NETWORK_LABELS, type Network } from "@/config/networks";
import { recordedProgress } from "@/lib/session/recorded-progress";
import type { SessionRecord } from "@/types/session";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { useFocusWhenReachable } from "@/hooks/useFocusWhenReachable";
import { formatDate } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/locale";
import { useLocale } from "@/lib/i18n/locale-context";
import { ENTRY } from "@/lib/i18n/messages/app/entry";

function short(address: string): string {
  return `${address.slice(0, 6)}...${address.slice(-6)}`;
}

/** When the close started, in the app's language and the reader's time zone. */
export function formatStartedAt(iso: string, locale: Locale): string {
  return formatDate(locale, iso, { dateStyle: "medium", timeStyle: "short" });
}

interface ResumeBannerProps {
  session: SessionRecord;
  network: Network;
  /** A transaction of this close has an outcome nobody has settled yet. */
  unconfirmed: boolean;
  checking: boolean;
  onCheck: () => void;
  onResume: () => void;
  onDiscard: () => void;
}

/** How far the close got, as short as a button label can carry it. */
export function progressLabel(
  record: Pick<SessionRecord, "stepCount" | "currentStepIndex" | "completedSteps">,
  locale: Locale
): string {
  const T = ENTRY[locale].resume;
  return record.stepCount !== null
    ? T.progressSteps(record.currentStepIndex, record.stepCount)
    : T.progressTransactions(record.completedSteps.length);
}

/** The saved close this browser holds, with what it knows about it and the two ways on. Its
 *  primary action takes focus on arrival, or once the risk notice gives the page back: it is the
 *  page's first call to action. */
export default function ResumeBanner({
  session,
  network,
  unconfirmed,
  checking,
  onCheck,
  onResume,
  onDiscard,
}: ResumeBannerProps) {
  const locale = useLocale();
  const T = ENTRY[locale].resume;
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const primaryRef = useFocusWhenReachable<HTMLButtonElement>();

  return (
    <section
      aria-labelledby="resume-banner-title"
      className="mb-6 rounded-lg border border-accent/30 bg-accent/10 px-4 py-3 text-sm"
    >
      <h2 id="resume-banner-title" className="flex items-center gap-2 font-medium text-white">
        <RotateCcw aria-hidden="true" className="h-4 w-4 shrink-0 text-accent" />
        {T.title}
      </h2>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-fg-muted">
        <dt>{T.account}</dt>
        <dd translate="no" className="font-mono text-xs leading-5">
          {short(session.sourceAddress)}
        </dd>
        <dt>{T.destination}</dt>
        <dd className="min-w-0">
          <details>
            <summary className="cursor-pointer font-mono text-xs leading-5">
              <span translate="no">{short(session.destinationAddress)}</span>
              <span className="ml-2 font-sans text-accent">{T.showFull}</span>
            </summary>
            <p translate="no" className="mt-1 break-all font-mono text-xs">
              {session.destinationAddress}
            </p>
            {session.memo && (
              <p className="mt-1 text-xs">
                {T.memo} <span translate="no">{session.memo}</span>
              </p>
            )}
          </details>
        </dd>
        <dt>{T.network}</dt>
        <dd>{NETWORK_LABELS[network]}</dd>
        <dt>{T.started}</dt>
        <dd>
          <time dateTime={session.createdAt}>{formatStartedAt(session.createdAt, locale)}</time>
        </dd>
        <dt>{T.progress}</dt>
        <dd>{recordedProgress(session, locale).text}</dd>
      </dl>
      {!unconfirmed && <p className="mt-2 text-fg-muted">{T.explained}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        {unconfirmed ? (
          <Button ref={primaryRef} type="button" size="sm" onClick={onCheck} disabled={checking}>
            {T.checkAgain}
          </Button>
        ) : (
          <>
            <Button ref={primaryRef} type="button" onClick={onResume}>
              {T.resume(progressLabel(session, locale))}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setConfirmingDiscard(true)}
            >
              {T.discard}
            </Button>
          </>
        )}
      </div>
      {confirmingDiscard && (
        <Dialog onClose={() => setConfirmingDiscard(false)}>
          <div className="space-y-2 px-5 pt-5">
            <DialogTitle className="text-base font-semibold text-white">
              {T.discardTitle}
            </DialogTitle>
            <DialogDescription className="text-sm text-fg-muted">{T.discardBody}</DialogDescription>
          </div>
          <DialogFooter className="px-5 py-4 sm:justify-end">
            <Button type="button" variant="secondary" onClick={() => setConfirmingDiscard(false)}>
              {T.keep}
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={() => {
                setConfirmingDiscard(false);
                onDiscard();
              }}
            >
              {T.discardConfirm}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </section>
  );
}
