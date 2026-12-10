import { ExternalLink } from "lucide-react";
import { explorerTxUrl, isValidNetwork } from "@/config/networks";
import type { ReceivedState } from "@/hooks/useReceivedLumens";
import { formatLumensExact } from "@/lib/utils/amounts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CloseTargets } from "@/components/ui/close-targets";
import { destinationKind, memoLine, type MemoLine } from "@/lib/plan/destination-kind";
import { closingHashes } from "@/lib/receipt/received";
import type { ReceiptRecord } from "@/types/history";
import { useLocale } from "@/lib/i18n/locale-context";
import { RECEIPT } from "@/lib/i18n/messages/app/receipt";

interface ReceiptHeadlineProps {
  record: ReceiptRecord;
  received: ReceivedState;
  onRetry: () => void;
}

/** What a closed receipt leads with: the XLM the destination received, where it went with the memo
 *  it carried, and the transaction that credited it. */
export default function ReceiptHeadline({ record, received, onRetry }: ReceiptHeadlineProps) {
  const T = RECEIPT[useLocale()].headline;
  return (
    <Card className="space-y-4 p-4">
      <div aria-live="polite">
        <Amount record={record} received={received} onRetry={onRetry} />
      </div>
      <CloseTargets
        destination={record.destinationAddress}
        destinationHeading={T.sentTo}
        memo={receiptMemo(record)}
        destinationExtra={record.mediatorRequired && <Badge>{T.viaRelay}</Badge>}
      />
      <Credited record={record} />
    </Card>
  );
}

/** The memo as the record kept it; null when the record did not keep one. */
export function receiptMemo(record: ReceiptRecord): MemoLine | null {
  if (record.memo === null) return null;
  const { text, type } = record.memo;
  return memoLine(text === null ? null : { memo: text, memoType: type ?? "text" });
}

/** The exchange a relay close paid, by the bundled registry; null when it no longer lists it. */
function exchangeName(record: ReceiptRecord): string | null {
  if (!isValidNetwork(record.network)) return null;
  const kind = destinationKind(record.destinationAddress, record.network, {
    acknowledgedFor: null,
  });
  return kind.kind === "exchange" ? kind.name : null;
}

/**
 * The transaction that credited the destination. Through the relay, the merge into the relay and
 * its payment on to the exchange are one atomic transaction, so that one link holds both, and the
 * sentence says to look for the payment rather than at the relay's balance.
 */
function Credited({ record }: { record: ReceiptRecord }) {
  const T = RECEIPT[useLocale()].headline;
  const hashes = closingHashes(record);
  if (hashes === null || !isValidNetwork(record.network)) return null;
  const network = record.network;
  const name = record.mediatorRequired ? exchangeName(record) : null;
  const label = record.mediatorRequired
    ? name === null
      ? T.paymentLinkUnnamed
      : T.paymentLink(name)
    : T.mergeLink;
  return (
    <div className="space-y-1.5" data-testid="credited">
      {record.mediatorRequired && (
        <p className="text-sm text-fg-muted">
          {name === null ? T.relayNoteUnnamed : T.relayNote(name)}
        </p>
      )}
      <ul className="space-y-1 print:hidden">
        {hashes.map((hash) => (
          <li key={hash}>
            <a
              href={explorerTxUrl(network, hash)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-sm text-accent hover:underline"
            >
              {label}
              <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span className="sr-only">{T.newTab}</span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Amount({ record, received, onRetry }: ReceiptHeadlineProps) {
  const T = RECEIPT[useLocale()].headline;
  if (received.state === "loading") {
    return <p className="text-sm text-fg-muted">{T.reading}</p>;
  }
  if (received.state === "unavailable" || received.state === "failed") {
    return (
      <div className="space-y-2">
        <p className="text-sm font-medium text-white/85">{T.unavailable}</p>
        <ul className="space-y-1 print:hidden">
          {received.hashes.map((hash) => (
            <li key={hash}>
              {/* A record naming no known network has no explorer to link to: the hash alone. */}
              {isValidNetwork(record.network) ? (
                <a
                  translate="no"
                  href={explorerTxUrl(record.network, hash)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex max-w-full items-start gap-1 break-all font-mono-address text-xs text-accent hover:underline"
                >
                  {hash}
                  <ExternalLink className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
                  <span className="sr-only">{T.newTab}</span>
                </a>
              ) : (
                <span translate="no" className="break-all font-mono-address text-xs text-white/85">
                  {hash}
                </span>
              )}
            </li>
          ))}
        </ul>
        {received.state === "failed" && (
          <Button size="sm" variant="secondary" onClick={onRetry}>
            {T.tryAgain}
          </Button>
        )}
      </div>
    );
  }
  const amount = received.state === "recorded" ? formatLumensExact(received.lumens) : null;
  if (amount === null) {
    return <p className="text-sm text-fg-muted">{T.notRecorded}</p>;
  }
  return <p className="mkt-display text-2xl font-bold text-value">{T.received(amount)}</p>;
}
