"use client";

import type { ReactElement, ReactNode } from "react";
import { memoSegments, type MemoLine } from "@/lib/plan/destination-kind";
import { useLocale } from "@/lib/i18n/locale-context";
import { UI } from "@/lib/i18n/messages/app/ui";
import { cn } from "@/lib/utils/cn";
import { CopyButton } from "./copy-button";
import { FullAddress } from "./full-address";

interface MemoValueProps {
  memo: MemoLine;
  /** Adds a button that copies the memo exactly as it goes on chain. */
  copyable?: boolean;
}

/** The memo exactly as it goes on chain, isolated from the text around it, never truncated. A
 *  control or format character is shown as its code point, and a text memo carries its byte count. */
export function MemoValue({ memo, copyable = false }: MemoValueProps): ReactElement {
  const T = UI[useLocale()].closeTargets;
  if (memo.value === null) return <>{T.memoNone}</>;
  return (
    <>
      {memo.label}:{" "}
      <bdi translate="no" className="font-mono-address whitespace-pre-wrap break-all">
        {memoSegments(memo.value).map((segment, i) =>
          segment.escaped ? (
            <span key={i} className="text-warning" data-testid="memo-escape">
              {segment.text}
            </span>
          ) : (
            <span key={i}>{segment.text}</span>
          )
        )}
      </bdi>
      {memo.bytes !== null && (
        <span className="text-xs text-fg-subtle"> {T.bytes(memo.bytes)}</span>
      )}
      {copyable && (
        <span className="ml-1 inline-flex align-middle">
          <CopyButton value={memo.value} label={T.memoCopy} />
        </span>
      )}
    </>
  );
}

interface CloseTargetsProps {
  /** The account being closed; omitted where only the destination is shown. */
  source?: string;
  destination: string;
  /** What the destination row is headed with: where the balance goes, or where it went. */
  destinationHeading: string;
  /** Null leaves the memo row out. */
  memo: MemoLine | null;
  sourceExtra?: ReactNode;
  destinationExtra?: ReactNode;
  /** Shown under the destination, such as what kind of destination it is. */
  destinationNote?: ReactNode;
  className?: string;
}

/** The two addresses and the memo a person checks before an irreversible close, each in full, at
 *  body size, with a button that copies it exactly. */
export function CloseTargets({
  source,
  destination,
  destinationHeading,
  memo,
  sourceExtra,
  destinationExtra,
  destinationNote,
  className,
}: CloseTargetsProps): ReactElement {
  const T = UI[useLocale()].closeTargets;
  return (
    <dl className={cn("space-y-3", className)} data-testid="close-targets">
      {source !== undefined && (
        <div>
          <dt className="text-xs text-fg-subtle">{T.closing}</dt>
          <dd className="flex flex-wrap items-center gap-x-2" data-testid="close-source">
            <FullAddress
              value={source}
              label={T.accountClosed}
              className="text-base text-white/85"
            />
            {sourceExtra}
          </dd>
        </div>
      )}
      <div>
        <dt className="text-xs text-fg-subtle">{destinationHeading}</dt>
        <dd data-testid="close-destination">
          <div className="flex flex-wrap items-center gap-x-2">
            <FullAddress
              value={destination}
              label={T.destinationAddress}
              className="text-base text-white"
            />
            {destinationExtra}
          </div>
          {destinationNote}
        </dd>
      </div>
      {memo !== null && (
        <div>
          <dt className="text-xs text-fg-subtle">{T.memo}</dt>
          <dd className="min-w-0 text-base text-white/85" data-testid="memo-line">
            <MemoValue memo={memo} copyable />
          </dd>
        </div>
      )}
    </dl>
  );
}
