"use client";

import { useState } from "react";
import { AlertTriangle, CheckCircle, Info, XCircle } from "lucide-react";
import { NETWORK_PASSPHRASES, type Network } from "@/config/networks";
import type { PreAuthSubmission } from "@/hooks/useCloseExecution";
import {
  operationLabel,
  summarizeTransaction,
  validityText,
  type TransactionSummary,
} from "@/lib/stellar/intent/describe";
import { cn } from "@/lib/utils/cn";
import { toUserMessage } from "@/lib/utils/user-error";
import type { AccountSigner } from "@/types/account";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Card } from "@/components/ui/card";
import { MemoValue } from "@/components/ui/close-targets";
import { MergeConfirmationCancelled } from "@/lib/execution/merge-confirmation";
import { useLocale } from "@/lib/i18n/locale-context";
import { noticeText, type Notice } from "@/lib/i18n/notice";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";

function shortAddr(addr: string): string {
  return `${addr.slice(0, 8)}…${addr.slice(-8)}`;
}

interface Props {
  signer: AccountSigner;
  network: Network;
  disabled?: boolean;
  onSubmit: (signer: AccountSigner, xdr: string) => Promise<PreAuthSubmission>;
}

/**
 * Lets the user satisfy one pre-auth-tx signer by pasting the exact transaction they
 * pre-authorized in advance. A pre-auth-tx signer's key is the HASH of that one specific
 * transaction - it contributes weight only when that exact transaction is submitted, never by
 * signing anything now, so this is structurally different from every other signer type in the
 * app. This is also the one path where the transaction under review was never built or
 * verified by LumenWipe the way the rest of the flow's transactions are - the persistent
 * warning below is not dismissible, and is always shown whenever this input is rendered.
 *
 * Submitting takes two clicks: the first decodes the pasted transaction and lists what it does
 * (source, every operation, the merge destination, the memo); only the second submits it. The
 * list is for the user's review and replaces none of the checks made before it is sent.
 */
export default function PreAuthTxInput({ signer, network, disabled, onSubmit }: Props) {
  const locale = useLocale();
  const T = EXECUTE[locale].preAuth;
  const [value, setValue] = useState("");
  const [error, setError] = useState<Notice | null>(null);
  const [summary, setSummary] = useState<TransactionSummary | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  const review = () => {
    setError(null);
    try {
      setSummary(summarizeTransaction(value.trim(), NETWORK_PASSPHRASES[network]));
    } catch {
      setError({ key: "preAuthUnreadable" });
    }
  };

  const submit = async () => {
    setError(null);
    setSubmitting(true);
    try {
      await onSubmit(signer, value.trim());
      setSubmitted(true);
    } catch (err) {
      // Cancelled at the merge confirmation: nothing was sent, and nothing went wrong.
      if (err instanceof MergeConfirmationCancelled) return;
      setError(toUserMessage(err, "execute"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card className="flex flex-col gap-2 p-3">
      <p translate="no" className="font-mono-address text-xs text-fg-muted">
        {shortAddr(signer.key)} <span className="text-fg-subtle">{T.weight(signer.weight)}</span>
      </p>
      <p className="flex items-start gap-1.5 text-xs text-fg-muted">
        <Info className="h-3.5 w-3.5 mt-0.5 shrink-0 text-fg-subtle" />
        {T.explain}
      </p>
      <Callout
        tone="warning"
        announce={false}
        icon={<AlertTriangle className="h-3.5 w-3.5" />}
        className="gap-1.5 p-2.5 text-xs"
      >
        {T.notVerified}
      </Callout>
      <textarea
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          setError(null);
          setSummary(null);
          setSubmitted(false);
        }}
        aria-label={T.xdrLabel}
        placeholder={T.placeholder}
        disabled={disabled || submitting || submitted}
        spellCheck={false}
        autoCorrect="off"
        rows={4}
        className={cn(
          "w-full font-mono-address bg-black/30 border rounded-lg px-3 py-2 text-xs",
          "placeholder:text-fg-subtle",
          "disabled:opacity-50 disabled:cursor-not-allowed",
          error ? "border-danger" : "border-white/10"
        )}
      />
      {summary === null ? (
        <Button
          size="sm"
          type="button"
          onClick={review}
          disabled={disabled || value.trim().length === 0}
          className="self-start shrink-0"
        >
          {T.review}
        </Button>
      ) : (
        <>
          <section
            aria-label={T.does}
            className="flex flex-col gap-1.5 rounded-lg border border-white/10 p-2.5 text-xs text-fg-muted"
          >
            <p>
              {T.source}{" "}
              <span translate="no" className="font-mono-address break-all text-white/80">
                {summary.source}
              </span>
            </p>
            <p>{T.operations(summary.operations.length)}</p>
            <ol aria-label={T.operationsLabel} className="list-decimal space-y-1 pl-5">
              {summary.operations.map((op, i) => (
                <li key={i} className="break-all">
                  {operationLabel(op, locale)}
                  {op.source !== summary.source && (
                    <span className="text-fg-subtle">{T.actingAs(op.source)}</span>
                  )}
                </li>
              ))}
            </ol>
            <p>
              {T.mergeDestination}{" "}
              {summary.mergeDestination ? (
                <span translate="no" className="font-mono-address break-all text-white/80">
                  {summary.mergeDestination}
                </span>
              ) : (
                T.noMerge
              )}
            </p>
            <p>
              {T.memo} <MemoValue memo={summary.memo} />
            </p>
            <p>{T.fee(summary.feeXlm)}</p>
            <p>{T.sequence(summary.sequence)}</p>
            <p>{T.valid(validityText(summary.validity, locale))}</p>
          </section>
          {!submitted && (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                type="button"
                onClick={submit}
                disabled={disabled || submitting}
                loading={submitting}
                className="shrink-0"
              >
                {submitting ? T.submitting : T.submit}
              </Button>
              <Button
                size="sm"
                type="button"
                variant="ghost"
                onClick={() => setSummary(null)}
                disabled={submitting}
              >
                {T.back}
              </Button>
            </div>
          )}
        </>
      )}
      {error && (
        <p className="flex items-center gap-1.5 text-xs text-danger-fg">
          <XCircle className="h-3.5 w-3.5 shrink-0" />
          {noticeText(error, locale)}
        </p>
      )}
      {submitted && !error && (
        <p className="flex items-center gap-1.5 text-xs text-success">
          <CheckCircle className="h-3.5 w-3.5 shrink-0" />
          {T.confirmed}
        </p>
      )}
    </Card>
  );
}
