import { ExternalLink } from "lucide-react";
import { explorerTxUrl, isValidNetwork } from "@/config/networks";
import type { ReceivedState } from "@/hooks/useReceivedLumens";
import { formatLumensExact } from "@/lib/utils/amounts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FullAddress } from "@/components/ui/full-address";
import type { ReceiptRecord } from "@/types/history";
import { useLocale } from "@/lib/i18n/locale-context";
import { RECEIPT } from "@/lib/i18n/messages/app/receipt";

interface ReceiptHeadlineProps {
  record: ReceiptRecord;
  received: ReceivedState;
  onRetry: () => void;
}

/** What a closed receipt leads with: the XLM the destination received, and where it went. */
export default function ReceiptHeadline({ record, received, onRetry }: ReceiptHeadlineProps) {
  const T = RECEIPT[useLocale()].headline;
  return (
    <Card className="space-y-4 p-4">
      <div aria-live="polite">
        <Amount record={record} received={received} onRetry={onRetry} />
      </div>
      <div className="space-y-1.5">
        <p className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
          {T.destination}
          {record.mediatorRequired && <Badge>{T.viaRelay}</Badge>}
        </p>
        <FullAddress
          value={record.destinationAddress}
          label={T.destinationAddress}
          className="text-sm text-white/85"
        />
      </div>
    </Card>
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
        <ul className="space-y-1">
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
