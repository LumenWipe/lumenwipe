"use client";

import { useState, type ReactElement } from "react";
import { Check, Copy } from "lucide-react";
import { useLocale } from "@/lib/i18n/locale-context";
import { UI } from "@/lib/i18n/messages/app/ui";

interface CopyButtonProps {
  /** Copied exactly as given. */
  value: string;
  /** What the value is, for the accessible name, e.g. "issuer address". */
  label: string;
  /** Also show "Copied" or "Could not copy" on screen, beside the button. */
  visibleFeedback?: boolean;
}

/** A button that copies `value`, and says whether that worked. */
export function CopyButton({
  value,
  label,
  visibleFeedback = false,
}: CopyButtonProps): ReactElement {
  const T = UI[useLocale()].copy;
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={copy}
        aria-label={T.button(label)}
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-fg-subtle hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        {status === "copied" ? (
          <Check className="h-3.5 w-3.5" aria-hidden />
        ) : (
          <Copy className="h-3.5 w-3.5" aria-hidden />
        )}
      </button>
      {visibleFeedback && status !== "idle" && (
        // The status region below already says it to assistive technology.
        <span aria-hidden="true" className="text-caption text-fg-subtle">
          {status === "copied" ? T.copied : T.failed}
        </span>
      )}
      <span role="status" className="sr-only">
        {status === "copied"
          ? T.copiedStatus(label)
          : status === "failed"
            ? T.failedStatus(label)
            : ""}
      </span>
    </>
  );
}
