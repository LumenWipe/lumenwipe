"use client";

import { use, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ShieldOff } from "lucide-react";
import type { Network } from "@/config/networks";
import AccountEntryForm from "@/components/account-entry/AccountEntryForm";
import ResumeBanner from "@/components/execution/ResumeBanner";
import { useSessionRecovery } from "@/hooks/useSessionRecovery";
import { deleteSettledSession } from "@/lib/session/store";
import { settleRecorded } from "@/lib/session/settle-unconfirmed";
import { interruptedCloseNotice } from "@/lib/session/recorded-progress";
import { resumeSavedClose } from "@/lib/session/resume";
import {
  CHECK_FAILED_NOTICE,
  CLOSE_FINISHED_NOTICE,
  STILL_UNCONFIRMED_NOTICE,
  UNCONFIRMED_NOTICE,
} from "@/lib/utils/user-error";
import { useDemolishStore } from "@/store/demolish";
import { Card, CardTitle, cardVariants } from "@/components/ui/card";
import { cn } from "@/lib/utils/cn";
import { useLocale } from "@/lib/i18n/locale-context";
import { noticeText, type Notice } from "@/lib/i18n/notice";
import { ENTRY } from "@/lib/i18n/messages/app/entry";

const RECORDED_NOTICES = {
  closed: CLOSE_FINISHED_NOTICE,
  failed: CHECK_FAILED_NOTICE,
  released: null,
};

export default function HomePage({ params }: { params: Promise<{ network: Network }> }) {
  const { network } = use(params);
  const router = useRouter();
  const locale = useLocale();
  const T = ENTRY[locale].home;
  const { session, checked, unreadable, clearSession, reload } = useSessionRecovery(network);
  const [recoveryNotice, setRecoveryNotice] = useState<Notice | null>(null);
  const [checking, setChecking] = useState(false);
  const [settled, setSettled] = useState(false);
  // Read once and cleared, so each is shown on the visit it was raised for and not again.
  const [interrupted] = useState(() => useDemolishStore.getState().executeInterrupted);
  const [reloadNotice] = useState(() => useDemolishStore.getState().reloadNotice);
  useEffect(() => {
    useDemolishStore.getState().setExecuteInterrupted(false);
    useDemolishStore.getState().setReloadNotice(null);
  }, []);
  const unconfirmed = session && !settled ? session.unconfirmed : undefined;

  async function handleCheck() {
    if (!session) return;
    setChecking(true);
    const outcome = await settleRecorded(session, network);
    setChecking(false);
    if (outcome === "unknown") return setRecoveryNotice(STILL_UNCONFIRMED_NOTICE);
    setRecoveryNotice(RECORDED_NOTICES[outcome]);
    if (outcome === "closed") clearSession();
    else setSettled(true);
  }

  function handleResume() {
    if (!session) return;
    // No phase and no plan: the close goes through a fresh analysis and its review again, and the
    // record's own id is kept, so the next review confirm updates it instead of starting another.
    resumeSavedClose(session, network);
    router.push(`/${network}/analyze?source=${encodeURIComponent(session.sourceAddress)}`);
  }

  async function handleDismiss() {
    if (!session || unconfirmed) return;
    if (await deleteSettledSession(session.id)) clearSession();
    else await reload();
  }

  return (
    <div className="max-w-2xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
      {reloadNotice && (
        <p role="status" className="mb-6 text-sm text-white/70">
          {noticeText(reloadNotice, locale)}
        </p>
      )}
      {checked && session && interrupted && (
        <p role="status" className="mb-2 text-sm text-white/70">
          {interruptedCloseNotice(session, locale)}
        </p>
      )}
      {/* Session recovery banner */}
      {recoveryNotice && (
        <p role="status" className="mb-6 text-sm text-white/70">
          {noticeText(recoveryNotice, locale)}
        </p>
      )}
      {checked && session && unconfirmed && !recoveryNotice && (
        <p className="mb-2 text-sm text-white/70">{noticeText(UNCONFIRMED_NOTICE, locale)}</p>
      )}
      {checked && unreadable && (
        <p role="status" className="mb-6 text-sm text-white/70">
          {ENTRY[locale].resume.unreadable}
        </p>
      )}
      {checked && session && (
        <ResumeBanner
          session={session}
          network={network}
          unconfirmed={Boolean(unconfirmed)}
          checking={checking}
          onCheck={() => void handleCheck()}
          onResume={handleResume}
          onDiscard={() => void handleDismiss()}
        />
      )}

      <div className="mb-8">
        <h1 className="mkt-display text-3xl sm:text-4xl font-extrabold tracking-tight mb-3 text-white text-balance">
          {T.title}
        </h1>
        <p className="text-fg-muted text-base leading-relaxed max-w-lg">{T.lede}</p>
      </div>

      <Card className="mb-6 p-6">
        {checked && session && (
          <CardTitle className="mb-5">{ENTRY[locale].resume.startDifferent}</CardTitle>
        )}
        <AccountEntryForm secondary={checked && session !== null} />
      </Card>

      {/* Standalone security utility, independent of closing an account. */}
      <Link
        href={`/${network}/allowances`}
        className={cn(
          cardVariants(),
          "flex items-center justify-between gap-3 px-4 py-3 text-sm transition-colors hover:bg-surface-raised"
        )}
      >
        <span className="flex items-center gap-2.5 min-w-0">
          <ShieldOff className="h-4 w-4 text-accent shrink-0" />
          <span className="min-w-0">
            <span className="block font-medium text-white">{T.allowances}</span>
            <span className="block text-xs text-fg-subtle">{T.allowancesBody}</span>
          </span>
        </span>
        <span className="shrink-0 text-fg-disabled">→</span>
      </Link>
    </div>
  );
}
