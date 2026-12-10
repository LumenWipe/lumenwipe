"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle, ExternalLink, Printer } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { Network } from "@/config/networks";
import { explorerAccountUrl, isValidNetwork } from "@/config/networks";
import { useFocusOnMount } from "@/hooks/useFocusOnMount";
import { useReceivedLumens } from "@/hooks/useReceivedLumens";
import { getHistory } from "@/lib/session/history";
import { receiptPath } from "@/lib/receipt/href";
import Receipt from "@/components/receipt/Receipt";
import ReceiptActions from "@/components/receipt/ReceiptActions";
import ReceiptExportActions from "@/components/receipt/ReceiptExportActions";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import type { ReceiptRecord } from "@/types/history";
import { useLocale } from "@/lib/i18n/locale-context";
import { RECEIPT } from "@/lib/i18n/messages/app/receipt";

type Load =
  | { state: "loading" }
  | { state: "found"; record: ReceiptRecord }
  | { state: "missing" }
  | { state: "error" };

/** A receipt reopened from this browser's history, read from IndexedDB only. Its id is a random
 *  one in the page address, linked to no account; the record itself never leaves the device. */
export default function SavedReceipt({ network, id }: { network: Network; id: string }) {
  const router = useRouter();
  const R = RECEIPT[useLocale()];
  const [load, setLoad] = useState<Load>({ state: "loading" });

  const read = useCallback(() => {
    setLoad({ state: "loading" });
    getHistory(id).then(
      // A record naming no network this app knows is not one it can show or link to.
      (record) =>
        setLoad(
          record && isValidNetwork(record.network)
            ? { state: "found", record }
            : { state: "missing" }
        ),
      (err: unknown) => {
        console.error("[receipt] read failed:", err);
        setLoad({ state: "error" });
      }
    );
  }, [id]);

  useEffect(read, [read]);

  const wrongNetwork = load.state === "found" && load.record.network !== network;
  // A receipt with no amount yet asks the ledger once, and keeps what it learns.
  const { received, retry } = useReceivedLumens(load.state === "found" ? load.record : null, {
    enabled: !wrongNetwork,
    persist: true,
  });
  useEffect(() => {
    if (load.state === "found" && wrongNetwork) {
      router.replace(receiptPath(load.record.network, load.record.id));
    }
  }, [load, wrongNetwork, router]);

  useEffect(() => {
    if (load.state === "found") {
      document.title =
        load.record.outcome === "closed" ? R.completion.titleClosed : R.completion.titleIncomplete;
    } else if (load.state !== "loading") {
      document.title = R.saved.title;
    }
  }, [load, R]);

  if (load.state === "loading" || wrongNetwork) {
    return <p className="py-12 text-center text-sm text-fg-muted">{R.saved.loading}</p>;
  }
  if (load.state === "error") return <ReadFailed onRetry={read} network={network} />;
  if (load.state === "missing") return <NotOnThisDevice network={network} />;

  // The amount the lookup found is in the files as soon as it is shown.
  const record =
    received.state === "recorded" && load.record.receivedLumens === null
      ? { ...load.record, receivedLumens: received.lumens }
      : load.record;
  return (
    <Receipt
      record={record}
      banner={<SavedBanner record={record} />}
      received={received}
      onRetryReceived={retry}
    >
      <p className="text-xs text-fg-muted print:hidden">{R.saved.keptHere}</p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 print:hidden">
        <Button size="sm" variant="secondary" onClick={() => window.print()}>
          <Printer className="h-3.5 w-3.5" aria-hidden />
          {R.saved.print}
        </Button>
        <ReceiptExportActions record={record} />
      </div>
      {record.outcome === "closed" && (
        <ReceiptActions network={record.network} destinationAddress={record.destinationAddress} />
      )}
    </Receipt>
  );
}

function Heading({ children }: { children: React.ReactNode }) {
  const ref = useFocusOnMount<HTMLHeadingElement>();
  return (
    <h1 ref={ref} tabIndex={-1} className="mkt-display text-2xl font-bold text-white outline-none">
      {children}
    </h1>
  );
}

/** The outcome as the receipt recorded it when the close page was reached. */
function SavedBanner({ record }: { record: ReceiptRecord }) {
  const R = RECEIPT[useLocale()];
  if (record.outcome === "closed") {
    return (
      <Callout
        tone="success"
        announce="status"
        icon={<CheckCircle className="h-12 w-12" />}
        title={<Heading>{R.completion.closed}</Heading>}
        className="flex-col items-center gap-3 p-6 text-center"
      >
        {R.saved.closedBody}
      </Callout>
    );
  }
  return (
    <Callout
      tone="warning"
      announce="status"
      icon={<AlertTriangle className="h-12 w-12" />}
      title={<Heading>{R.completion.notFinished}</Heading>}
      className="flex-col items-center gap-3 p-6 text-center"
      action={
        <Button asChild variant="secondary">
          <Link
            href={explorerAccountUrl(record.network, record.sourceAddress)}
            target="_blank"
            rel="noopener noreferrer"
          >
            {R.completion.viewAccount}
            <span className="sr-only">{R.completion.newTab}</span>
            <ExternalLink className="h-3.5 w-3.5" aria-hidden />
          </Link>
        </Button>
      }
    >
      {R.saved.incompleteBody}
    </Callout>
  );
}

function NotOnThisDevice({ network }: { network: Network }) {
  const T = RECEIPT[useLocale()].saved;
  return (
    <div className="space-y-4 text-center">
      <Heading>{T.notFound}</Heading>
      <p className="text-sm text-fg-muted">{T.notFoundBody}</p>
      <Button asChild variant="secondary">
        <Link href={`/${network}`}>{T.backToStart}</Link>
      </Button>
    </div>
  );
}

function ReadFailed({ network, onRetry }: { network: Network; onRetry: () => void }) {
  const T = RECEIPT[useLocale()].saved;
  return (
    <div className="space-y-4 text-center">
      <Heading>{T.readFailed}</Heading>
      <p className="text-sm text-fg-muted">{T.readFailedBody}</p>
      <div className="flex justify-center gap-3">
        <Button onClick={onRetry}>{T.tryAgain}</Button>
        <Button asChild variant="secondary">
          <Link href={`/${network}`}>{T.backToStart}</Link>
        </Button>
      </div>
    </div>
  );
}
