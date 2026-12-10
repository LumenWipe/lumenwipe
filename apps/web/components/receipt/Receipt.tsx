"use client";

import type { ReactNode } from "react";
import { Link2 } from "lucide-react";
import { explorerTxUrl, SV_EXPLORER_BASE } from "@/config/networks";
import { formatXlm } from "@/lib/utils/amounts";
import { shortHash } from "@/lib/utils/short-id";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { ExplorerLink } from "@/components/ui/explorer-link";
import { IdentifierDisplay } from "@/components/ui/identifier-display";
import ReceiptGroupRow from "@/components/receipt/ReceiptGroupRow";
import ReceiptHeadline, { receiptMemo } from "@/components/receipt/ReceiptHeadline";
import { MemoValue } from "@/components/ui/close-targets";
import type { ReceivedState } from "@/hooks/useReceivedLumens";
import type { ReceiptRecord } from "@/types/history";
import { receiptGroupView, transactionLabel } from "@/lib/receipt/groups";
import { useLocale } from "@/lib/i18n/locale-context";
import { EXPLORERS, RECEIPT } from "@/lib/i18n/messages/app/receipt";

interface ReceiptProps {
  record: ReceiptRecord;
  /** The heading block: the live close and a reopened receipt each state their own outcome. */
  banner: ReactNode;
  /** The XLM received, as far as it is known; a closed receipt leads with it. */
  received: ReceivedState;
  onRetryReceived: () => void;
  /** What follows the receipt: save status and actions. */
  children?: ReactNode;
}

/** The UTC time the close was recorded, or null when the record holds no valid one. */
function completedAtUtc(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 16).replace("T", " ");
}

function SummaryRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-sm">
      <span className="shrink-0 text-fg-muted">{label}</span>
      <span translate="no" className="min-w-0 text-right font-mono-address text-xs text-white/85">
        {children}
      </span>
    </div>
  );
}

/** A close's receipt, drawn only from its record, so the live screen and a reopened receipt
 *  show the same thing. Anything the record lacks reads "Not recorded", never a guess. */
export default function Receipt({
  record,
  banner,
  received,
  onRetryReceived,
  children,
}: ReceiptProps) {
  const locale = useLocale();
  const T = RECEIPT[locale].receipt;
  const svExplorerBase = SV_EXPLORER_BASE[record.network];
  const recordedAt = completedAtUtc(record.completedAt);
  const { groups, transactions: ledger, memo } = record;
  const closed = record.outcome === "closed";

  return (
    <div data-receipt className="space-y-6">
      {banner}

      {closed && <ReceiptHeadline record={record} received={received} onRetry={onRetryReceived} />}

      {groups === null ? (
        <Card className="p-4 text-sm">
          <p className="font-medium text-white/85">{T.whatWasDone}</p>
          <p className="mt-1 text-xs text-fg-muted">
            {T.notRecorded}: {T.groupsNotRecorded}
          </p>
        </Card>
      ) : (
        groups.length > 0 && (
          <Card className="overflow-hidden">
            <CardHeader>
              <CardTitle>{T.whatWasDone}</CardTitle>
            </CardHeader>
            <div className="divide-y divide-white/8">
              {groups.map((g) => (
                <ReceiptGroupRow key={g.type} group={receiptGroupView(g, locale)} />
              ))}
            </div>
          </Card>
        )
      )}

      {ledger.length > 0 && (
        <Card className="overflow-hidden">
          <CardHeader>
            <CardTitle>
              {ledger.length === 1 ? T.transaction : T.transactions(ledger.length)}
            </CardTitle>
          </CardHeader>
          <div className="divide-y divide-white/8">
            {ledger.map((tx) => {
              const label = transactionLabel(tx, locale);
              return (
                <div key={tx.txHash} className="flex items-start gap-2.5 px-4 py-3.5">
                  <Link2 aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-accent/70" />
                  <div className="min-w-0 flex-1 space-y-1">
                    <p
                      className="text-sm font-medium text-white/85"
                      // The API's own titles, shown only to a reader of the language they are in.
                      title={record.titlesLocale === locale ? tx.stepTitles.join(" · ") : undefined}
                    >
                      {label}
                    </p>
                    <IdentifierDisplay
                      value={tx.txHash}
                      kind="hash"
                      label={T.hashOf(label)}
                      className="text-xs text-fg-muted"
                    />
                    <p className="flex flex-wrap gap-x-3 print:hidden">
                      <ExplorerLink
                        href={explorerTxUrl(record.network, tx.txHash)}
                        target={T.transactionTarget(shortHash(tx.txHash))}
                      >
                        {EXPLORERS.stellarExpert}
                      </ExplorerLink>
                      <ExplorerLink
                        href={`${svExplorerBase}/tx/${encodeURIComponent(tx.txHash)}`}
                        target={T.transactionTarget(shortHash(tx.txHash))}
                      >
                        {EXPLORERS.stellarView}
                      </ExplorerLink>
                    </p>
                    <p data-print-only className="break-all text-xs">
                      {explorerTxUrl(record.network, tx.txHash)}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      <Card className="space-y-3 p-4">
        <SummaryRow label={T.source}>
          <IdentifierDisplay value={record.sourceAddress} kind="address" label={T.sourceLabel} />
        </SummaryRow>
        {!closed && (
          <SummaryRow label={T.destination}>
            <IdentifierDisplay
              value={record.destinationAddress}
              kind="address"
              label={T.destinationAddress}
            />
          </SummaryRow>
        )}
        {/* A closed receipt's headline shows the memo it recorded beside the destination. */}
        {(!closed || memo === null) && (
          <SummaryRow label={T.memo}>
            {memo === null ? (
              T.notRecorded
            ) : memo.text === null ? (
              T.noMemo
            ) : (
              <span className="text-sm" data-testid="receipt-memo">
                <MemoValue memo={receiptMemo(record)!} copyable />
              </span>
            )}
          </SummaryRow>
        )}
        <SummaryRow label={T.fees}>
          {record.feeLumens === null ? T.notRecorded : formatXlm(record.feeLumens)}
        </SummaryRow>
        <SummaryRow label={T.recorded}>
          {recordedAt === null ? T.notRecorded : T.utc(recordedAt)}
        </SummaryRow>
      </Card>

      {children}
    </div>
  );
}
