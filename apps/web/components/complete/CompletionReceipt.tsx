"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { v4 as uuidv4 } from "uuid";
import { AlertTriangle, CheckCircle, Download, ExternalLink, History } from "lucide-react";
import Link from "next/link";
import { useFocusOnMount } from "@/hooks/useFocusOnMount";
import { useReceivedLumens } from "@/hooks/useReceivedLumens";
import type { Network } from "@/config/networks";
import { explorerAccountUrl } from "@/config/networks";
import { useDemolishStore } from "@/store/demolish";
import { cleanupSession } from "@/lib/session/recovery";
import { saveHistory } from "@/lib/session/history";
import { allows } from "@/lib/journey/claims";
import { useJourneyState } from "@/lib/journey/use-journey-state";
import { buildReceiptRecord } from "@/lib/receipt/build-record";
import { downloadReceipt } from "@/lib/receipt/download";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import Receipt from "@/components/receipt/Receipt";
import ReceiptActions from "@/components/receipt/ReceiptActions";
import ReceiptExportActions from "@/components/receipt/ReceiptExportActions";
import { useLocale } from "@/lib/i18n/locale-context";
import { RECEIPT } from "@/lib/i18n/messages/app/receipt";

interface CompletionReceiptProps {
  network: Network;
  /** Called once a finished close's receipt is saved, with the id it was saved under. */
  onSaved?: (id: string) => void;
}

/** Where the receipt's write to this browser's history stands. */
export type SaveState = "saving" | "saved" | "failed";

export default function CompletionReceipt({ network, onSaved }: CompletionReceiptProps) {
  const T = RECEIPT[useLocale()].completion;
  const store = useDemolishStore();
  const { sourceAddress, sessionId } = store;

  const journey = useJourneyState();
  const closed = allows(journey, "account-closed");

  // A close without a session id still gets a receipt, under an id of its own for this visit.
  const [fallbackId] = useState(() => uuidv4());
  const [completedAt] = useState(() => new Date().toISOString());
  const receiptId = sessionId ?? fallbackId;
  const record = useMemo(
    () => buildReceiptRecord(store, { id: receiptId, network, completedAt }),
    [store, receiptId, network, completedAt]
  );

  const headingRef = useFocusOnMount<HTMLHeadingElement>();
  const [save, setSave] = useState<SaveState | null>(null);
  const attempted = useRef<string | null>(null);

  useEffect(() => {
    document.title = closed ? T.titleClosed : T.titleIncomplete;
  }, [closed, T]);

  useEffect(() => {
    if (!record || record.transactions.length === 0) return;
    const key = `${record.id}:${record.outcome}`;
    if (attempted.current === key) return;
    attempted.current = key;
    // Only a close that finished, with nothing left in flight, gives up its resumable session:
    // for anything less the session is the only way back into the close.
    const finished = record.outcome === "closed" && !journey.mayBeInFlight;
    setSave("saving");
    saveHistory(record)
      .then(
        () => {
          setSave("saved");
          if (record.outcome === "closed") onSaved?.(record.id);
        },
        (err: unknown) => {
          console.error("[receipt] save failed:", err);
          setSave("failed");
        }
      )
      .then(() => (finished && sessionId ? cleanupSession(sessionId) : undefined));
  }, [record, journey.mayBeInFlight, sessionId, onSaved]);

  // A saved receipt that moves to its own address is looked up there. This page asks only when it
  // stays: the save failed, or nothing moves it on.
  const { received, retry } = useReceivedLumens(record, {
    enabled: save === "failed" || (save === "saved" && !onSaved),
    persist: save === "saved",
  });
  const shown =
    record && received.state === "recorded" && record.receivedLumens === null
      ? { ...record, receivedLumens: received.lumens }
      : record;

  const banner = closed ? (
    <Callout
      tone="success"
      icon={<CheckCircle className="h-12 w-12" />}
      title={
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="mkt-display text-2xl font-bold text-white outline-none"
        >
          {T.closed}
        </h1>
      }
      className="flex-col items-center gap-3 p-6 text-center"
    >
      {T.closedBody}
    </Callout>
  ) : (
    <Callout
      tone="warning"
      announce="status"
      icon={<AlertTriangle className="h-12 w-12" />}
      title={
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="mkt-display text-2xl font-bold text-white outline-none"
        >
          {T.notFinished}
        </h1>
      }
      className="flex-col items-center gap-3 p-6 text-center"
      action={
        <Button asChild>
          <Link href={`/${network}`}>{T.resume}</Link>
        </Button>
      }
    >
      {T.incomplete(journey.confirmed, journey.total)}
    </Callout>
  );

  if (!shown) return banner;

  return (
    <Receipt record={shown} banner={banner} received={received} onRetryReceived={retry}>
      <div aria-live="polite">
        {save === "saving" && <p className="text-xs text-fg-muted">{T.saving}</p>}
        {save === "saved" && allows(journey, "receipt-saved") && (
          <Callout
            tone="info"
            announce={false}
            icon={<History className="h-4 w-4" />}
            className="p-3 text-xs"
          >
            {T.saved}
          </Callout>
        )}
      </div>

      <ReceiptExportActions record={shown} />

      {save === "failed" && (
        <Callout
          tone="warning"
          announce="alert"
          icon={<AlertTriangle className="h-4 w-4" />}
          className="p-3 text-xs"
          action={
            <Button size="sm" variant="secondary" onClick={() => downloadReceipt(shown, "json")}>
              <Download className="h-3.5 w-3.5" />
              {T.download}
            </Button>
          }
        >
          {T.saveFailed}
        </Callout>
      )}

      {!closed && sourceAddress && (
        <Button asChild variant="secondary" className="w-full">
          <Link
            href={explorerAccountUrl(network, sourceAddress)}
            target="_blank"
            rel="noopener noreferrer"
          >
            {T.viewAccount}
            <span className="sr-only">{T.newTab}</span>
            <ExternalLink className="h-3.5 w-3.5" aria-hidden />
          </Link>
        </Button>
      )}

      {closed && <ReceiptActions network={network} destinationAddress={shown.destinationAddress} />}
    </Receipt>
  );
}
