"use client";

import { useEffect, useState, type ReactElement } from "react";
import { AlertTriangle, CheckCircle } from "lucide-react";
import type { CosignStatus } from "@/hooks/useCloseExecution";
import { readCosignFile } from "@/lib/cosign/artifact";
import { UserFacingError } from "@/lib/utils/user-facing-error";
import { COSIGN_UNAVAILABLE } from "@/lib/cosign/merge";
import { fingerprintOf, IMPORT_FLOOR_SECONDS } from "@/lib/cosign/station-checks";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Card } from "@/components/ui/card";
import { Field, Input, Textarea } from "@/components/ui/field";
import { useLocale } from "@/lib/i18n/locale-context";
import { noticeText, type Notice } from "@/lib/i18n/notice";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";

interface Props {
  status: CosignStatus;
  requiredWeight: number;
  /** Adds a response's signatures; resolves to why it was refused, or null. */
  onImport: (text: string) => Notice | null;
  onContinue: () => void;
  onRebuild: () => void;
  /** Rebuilding signs the new step again here, so it needs a signer. */
  canRebuild: boolean;
  disabled: boolean;
}

/** Where the cosigner opens the station, on this same origin. */
const COSIGN_PATH = "/cosign";

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

function saveRequest(text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "lumenwipe-cosign-request.json";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/**
 * "Sign on another device" on the paused round (docs/multisig-cosigning.md Section 4): the request
 * to send, the fingerprint to read out, and the responses to bring back. The fingerprint is shown
 * here only, never in the request.
 */
export default function CosignExchange({
  status,
  requiredWeight,
  onImport,
  onContinue,
  onRebuild,
  canRebuild,
  disabled,
}: Props): ReactElement | null {
  const locale = useLocale();
  const T = EXECUTE[locale].cosign;
  const [now, setNow] = useState(nowSeconds);
  const [responseText, setResponseText] = useState("");
  const [importError, setImportError] = useState<Notice | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const [origin, setOrigin] = useState("");

  useEffect(() => {
    setOrigin(window.location.origin);
    const timer = setInterval(() => setNow(nowSeconds()), 1_000);
    return () => clearInterval(timer);
  }, []);

  const exported = status.export;
  if (!exported.available && exported.reason === COSIGN_UNAVAILABLE.notNormalization) return null;

  const secondsLeft = exported.available ? exported.maxTime - now : 0;
  const exportable = exported.available && secondsLeft >= IMPORT_FLOOR_SECONDS;
  const fingerprint = exported.available ? fingerprintOf(exported.hash) : "";

  const importResponse = (text: string): void => {
    const refusal = onImport(text);
    setImportError(refusal);
    if (refusal === null) setResponseText("");
  };

  const importFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    try {
      importResponse(await readCosignFile(file));
    } catch (err) {
      setImportError(err instanceof UserFacingError ? err.notice : { key: "fileUnreadable" });
    }
  };

  const copyRequest = async (request: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(request);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <Card className="flex flex-col gap-4 p-4" data-testid="cosign-exchange">
      <h3 className="text-base font-semibold text-fg">{T.title}</h3>
      {exported.available && exportable ? (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="text-fg-subtle">{T.fingerprint}</dt>
            <dd translate="no" data-testid="cosign-fingerprint" className="font-mono text-fg">
              {fingerprint.slice(0, 8)} {fingerprint.slice(8)}
            </dd>
            <dt className="text-fg-subtle">{T.timeLeft}</dt>
            <dd className="text-fg">{T.seconds(secondsLeft)}</dd>
          </dl>
          <p className="text-sm text-fg-muted">
            {T.tellLead}{" "}
            <span translate="no" className="font-mono-address break-all text-fg">
              {origin}
              {COSIGN_PATH}
            </span>{" "}
            {T.tellTail(secondsLeft)}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => saveRequest(exported.request)}>
              {T.save}
            </Button>
            <Button variant="secondary" onClick={() => void copyRequest(exported.request)}>
              {T.copy}
            </Button>
          </div>
          {copied !== null && (
            <p role="status" className="text-sm text-fg-muted">
              {copied ? T.copied : T.copyFailed}
            </p>
          )}
          <Field label={T.responseFile}>
            <Input
              type="file"
              accept="application/json,.json"
              disabled={disabled}
              onChange={(e) => void importFile(e.target.files?.[0])}
            />
          </Field>
          <Field label={T.paste}>
            <Textarea
              rows={3}
              value={responseText}
              spellCheck={false}
              disabled={disabled}
              onChange={(e) => setResponseText(e.target.value)}
              className="font-mono text-xs"
            />
          </Field>
          <Button
            variant="secondary"
            disabled={disabled || responseText.trim() === ""}
            onClick={() => importResponse(responseText)}
          >
            {T.add}
          </Button>
        </>
      ) : (
        <>
          <p className="text-sm text-fg-muted">
            {exported.available
              ? T.expiring
              : noticeText(
                  { key: "cosignUnavailable", params: { reason: exported.reason } },
                  locale
                )}
          </p>
          <Button variant="secondary" disabled={disabled || !canRebuild} onClick={onRebuild}>
            {T.rebuild}
          </Button>
          {!canRebuild && <p className="text-xs text-fg-subtle">{T.connectMaster}</p>}
        </>
      )}
      {importError && (
        <Callout tone="danger" icon={<AlertTriangle className="h-4 w-4" />}>
          {noticeText(importError, locale)}
        </Callout>
      )}
      <p role="status" className="text-sm text-fg">
        {T.collected(status.collectedWeight, requiredWeight)}
      </p>
      {status.ready && (
        <Callout tone="success" icon={<CheckCircle className="h-4 w-4" />}>
          <div className="flex flex-col gap-3">
            <span>{T.enough}</span>
            <Button disabled={disabled} onClick={onContinue}>
              {T.continue}
            </Button>
          </div>
        </Callout>
      )}
    </Card>
  );
}
