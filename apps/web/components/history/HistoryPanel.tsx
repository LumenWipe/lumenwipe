"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { X, Trash2, History, AlertTriangle } from "lucide-react";
import Link from "next/link";
import { explorerTxUrl, SV_EXPLORER_BASE } from "@/config/networks";
import { listHistory, deleteHistoryEntry } from "@/lib/session/history";
import { receiptPath } from "@/lib/receipt/href";
import { formatXlm } from "@/lib/utils/amounts";
import { shortHash } from "@/lib/utils/short-id";
import type { ReceiptRecord } from "@/types/history";
import { Dialog, DialogBody, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import ReceiptExportActions from "@/components/receipt/ReceiptExportActions";
import { ExplorerLink } from "@/components/ui/explorer-link";
import { IdentifierDisplay } from "@/components/ui/identifier-display";
import { formatDate } from "@/lib/i18n/format";
import { useLocale } from "@/lib/i18n/locale-context";
import { EXPLORERS, RECEIPT } from "@/lib/i18n/messages/app/receipt";
import { transactionLabel } from "@/lib/receipt/groups";

interface HistoryPanelProps {
  onClose: () => void;
}

type Load =
  { state: "loading" } | { state: "error" } | { state: "ready"; entries: ReceiptRecord[] };

export default function HistoryPanel({ onClose }: HistoryPanelProps) {
  const locale = useLocale();
  const T = RECEIPT[locale].history;
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleteFailed, setDeleteFailed] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const read = useCallback(() => {
    setLoad({ state: "loading" });
    listHistory().then(
      (entries) => setLoad({ state: "ready", entries }),
      (err: unknown) => {
        console.error("[history] load failed:", err);
        setLoad({ state: "error" });
      }
    );
  }, []);

  useEffect(read, [read]);

  async function handleDelete(id: string) {
    setConfirmDelete(null);
    try {
      await deleteHistoryEntry(id);
    } catch (err) {
      console.error("[history] delete failed:", err);
      setDeleteFailed(id);
      return;
    }
    setDeleteFailed(null);
    setLoad((prev) =>
      prev.state === "ready"
        ? { state: "ready", entries: prev.entries.filter((e) => e.id !== id) }
        : prev
    );
  }

  return (
    <Dialog side="right" onClose={onClose} initialFocusRef={closeRef}>
      <div className="flex items-center justify-between px-4 py-4 border-b border-white/10">
        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-accent" />
          <DialogTitle className="mkt-display font-bold text-base text-white">
            {T.title}
          </DialogTitle>
        </div>
        <button
          ref={closeRef}
          onClick={onClose}
          aria-label={T.close}
          className="text-fg-muted hover:text-white transition-colors"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <DialogBody>
        {load.state === "loading" && (
          <p className="text-sm text-fg-muted text-center py-12">{T.loading}</p>
        )}

        {load.state === "error" && (
          <div role="alert" className="text-center py-12 px-4 space-y-3">
            <AlertTriangle className="h-8 w-8 text-warning mx-auto" />
            <p className="text-sm text-white/85">{T.readFailed}</p>
            <p className="text-xs text-fg-subtle">{T.readFailedHint}</p>
            <button onClick={read} className="text-xs text-accent hover:underline">
              {T.tryAgain}
            </button>
          </div>
        )}

        {load.state === "ready" && load.entries.length === 0 && (
          <div className="text-center py-12 px-4">
            <History className="h-8 w-8 text-fg-muted/40 mx-auto mb-3" />
            <p className="text-sm text-fg-muted">{T.empty}</p>
            <p className="text-xs text-fg-subtle mt-1">{T.emptyHint}</p>
          </div>
        )}

        {load.state === "ready" &&
          load.entries.map((entry) => {
            const svExplorerBase = SV_EXPLORER_BASE[entry.network];
            const date = formatDate(locale, entry.completedAt, {
              year: "numeric",
              month: "short",
              day: "numeric",
            });

            return (
              <div key={entry.id} className="border-b border-white/8 px-4 py-4 space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs text-fg-muted mb-1">
                      {date} · {entry.network}
                      {entry.outcome === "incomplete" && T.notFinished}
                    </p>
                    <p className="text-xs text-white/80">
                      <IdentifierDisplay
                        value={entry.sourceAddress}
                        kind="address"
                        label={T.sourceLabel}
                      />
                    </p>
                    <p className="flex items-center gap-1 text-xs text-fg-muted">
                      <span aria-hidden="true">→</span>
                      <span className="sr-only">{T.to}</span>
                      <IdentifierDisplay
                        value={entry.destinationAddress}
                        kind="address"
                        label={T.destinationAddress}
                      />
                    </p>
                  </div>

                  {confirmDelete === entry.id ? (
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        onClick={() => handleDelete(entry.id)}
                        className="text-xs text-danger-fg hover:underline"
                      >
                        {T.confirm}
                      </button>
                      <button
                        onClick={() => setConfirmDelete(null)}
                        className="text-xs text-fg-muted hover:underline"
                      >
                        {T.cancel}
                      </button>
                    </div>
                  ) : (
                    <button
                      onClick={() => setConfirmDelete(entry.id)}
                      aria-label={T.delete}
                      className="text-fg-muted hover:text-danger-fg transition-colors shrink-0"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                {deleteFailed === entry.id && (
                  <p role="alert" className="text-xs text-danger-fg">
                    {T.deleteFailed}
                  </p>
                )}

                <p className="text-xs text-fg-muted">
                  {T.received}{" "}
                  <span className="text-white/80">
                    {entry.receivedLumens === null
                      ? T.notRecorded
                      : formatXlm(entry.receivedLumens)}
                  </span>
                </p>

                <div className="space-y-1">
                  {entry.transactions.map((receipt) => (
                    <div
                      key={receipt.txHash}
                      className="flex flex-wrap items-center justify-between gap-x-2 text-xs"
                    >
                      <span className="text-fg-muted">{transactionLabel(receipt, locale)}</span>
                      <span className="flex items-center gap-2">
                        <ExplorerLink
                          href={explorerTxUrl(entry.network, receipt.txHash)}
                          target={RECEIPT[locale].receipt.transactionTarget(
                            shortHash(receipt.txHash)
                          )}
                        >
                          {EXPLORERS.stellarExpert}
                        </ExplorerLink>
                        <ExplorerLink
                          href={`${svExplorerBase}/tx/${encodeURIComponent(receipt.txHash)}`}
                          target={RECEIPT[locale].receipt.transactionTarget(
                            shortHash(receipt.txHash)
                          )}
                        >
                          {EXPLORERS.stellarView}
                        </ExplorerLink>
                      </span>
                    </div>
                  ))}
                </div>

                <div className="flex items-center justify-between gap-2 text-xs">
                  <p className="text-fg-muted">
                    {T.fees} {entry.feeLumens === null ? T.notRecorded : formatXlm(entry.feeLumens)}
                    {entry.mediatorRequired && T.relay}
                  </p>
                  <Link
                    href={receiptPath(entry.network, entry.id)}
                    onClick={onClose}
                    className="shrink-0 text-accent hover:underline"
                  >
                    {T.open}
                    <span className="sr-only"> {T.of(date)}</span>
                  </Link>
                </div>

                <ReceiptExportActions record={entry} context={T.of(date)} />
              </div>
            );
          })}
      </DialogBody>

      <div className="border-t border-white/10 px-4 py-3">
        <DialogDescription className="text-xs text-fg-muted">{T.footer}</DialogDescription>
      </div>
    </Dialog>
  );
}
