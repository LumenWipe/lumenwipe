"use client";

import { useState } from "react";
import { AlertTriangle, CheckCircle, Info, XCircle } from "lucide-react";
import { HashXPreimageSigner, type TransactionSigner } from "@/lib/stellar/signer";
import { verifyHashXPreimage, InvalidPreimageError } from "@/lib/stellar/hash-x";
import { cn } from "@/lib/utils/cn";
import type { AccountSigner } from "@/types/account";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useLocale } from "@/lib/i18n/locale-context";
import { noticeText, type Notice } from "@/lib/i18n/notice";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";

function shortAddr(addr: string): string {
  return `${addr.slice(0, 8)}…${addr.slice(-8)}`;
}

interface Props {
  signer: AccountSigner;
  disabled?: boolean;
  onApply: (signer: TransactionSigner) => void;
}

/**
 * Lets the user satisfy one hash(x) signer by pasting its preimage. A hash(x) signer's key IS
 * sha256(preimage) - there's no keypair a wallet could sign with, so this is the only way to
 * contribute its weight. Validates locally before ever constructing a signer; a mismatch is
 * shown inline and nothing is applied.
 */
export default function HashXPreimageInput({ signer, disabled, onApply }: Props) {
  const locale = useLocale();
  const T = EXECUTE[locale].hashX;
  const [value, setValue] = useState("");
  const [error, setError] = useState<Notice | null>(null);
  const [applied, setApplied] = useState(false);

  const submit = () => {
    setError(null);
    try {
      const preimage = verifyHashXPreimage(value, signer.key);
      setApplied(true);
      onApply(new HashXPreimageSigner(signer.key, preimage));
    } catch (err) {
      setError(
        err instanceof InvalidPreimageError ? { text: err.message } : { key: "preimageNotApplied" }
      );
    }
  };

  return (
    <Card className="flex flex-col gap-2 p-3">
      <p className="font-mono-address text-xs text-fg-muted">
        {shortAddr(signer.key)} <span className="text-fg-subtle">{T.weight(signer.weight)}</span>
      </p>
      <p className="flex items-start gap-1.5 text-xs text-fg-muted">
        <Info className="h-3.5 w-3.5 mt-0.5 shrink-0 text-fg-subtle" />
        {T.explain}
      </p>
      <p className="flex items-start gap-1.5 text-xs text-warning">
        <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
        {T.published}
      </p>
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
            setApplied(false);
          }}
          placeholder={T.placeholder}
          disabled={disabled || applied}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          className={cn(
            "flex-1 font-mono-address bg-black/30 border rounded-lg px-3 py-2 text-sm",
            "placeholder:text-fg-subtle",
            "disabled:opacity-50 disabled:cursor-not-allowed",
            error ? "border-danger" : "border-white/10"
          )}
        />
        <Button
          size="sm"
          type="button"
          onClick={submit}
          disabled={disabled || applied || value.trim().length === 0}
          className="shrink-0"
        >
          {T.apply}
        </Button>
      </div>
      {error && (
        <p className="flex items-center gap-1.5 text-xs text-danger-fg">
          <XCircle className="h-3.5 w-3.5 shrink-0" />
          {noticeText(error, locale)}
        </p>
      )}
      {applied && !error && (
        <p className="flex items-center gap-1.5 text-xs text-success">
          <CheckCircle className="h-3.5 w-3.5 shrink-0" />
          {T.matches}
        </p>
      )}
    </Card>
  );
}
