"use client";

import type { ReactElement } from "react";
import { Card } from "@/components/ui/card";
import { hashFingerprint, type SigningPrompt } from "@/lib/execution/signing-prompt";
import { signingGuidance } from "@/lib/wallet-kit/signing-guidance";
import { useLocale } from "@/lib/i18n/locale-context";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";

/**
 * Beside a wallet's prompt: what that wallet is being asked to sign, read from the very envelope
 * handed to it, so the user can compare the two before approving.
 */
export default function PreSignPanel({ prompt }: { prompt: SigningPrompt }): ReactElement {
  const locale = useLocale();
  const T = EXECUTE[locale].preSign;
  return (
    <Card data-testid="pre-sign-panel" className="flex flex-col gap-2 p-4 text-sm">
      <p className="font-medium text-fg">{T.title}</p>
      <p className="text-fg-muted">{signingGuidance(prompt.walletId, locale)}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        {prompt.summary && (
          <>
            <dt className="text-fg-subtle">{T.destination}</dt>
            {prompt.summary.mergeDestination ? (
              <dd
                translate="no"
                data-testid="pre-sign-destination"
                className="font-mono-address break-all text-fg"
              >
                {prompt.summary.mergeDestination}
              </dd>
            ) : (
              <dd data-testid="pre-sign-destination" className="text-fg">
                {T.noMerge}
              </dd>
            )}
            <dt className="text-fg-subtle">{T.operations}</dt>
            <dd data-testid="pre-sign-operations" className="text-fg">
              {prompt.summary.operationCount}
            </dd>
          </>
        )}
        <dt className="text-fg-subtle">{T.hash}</dt>
        <dd translate="no" data-testid="pre-sign-hash" className="font-mono text-fg">
          {hashFingerprint(prompt.hash)}
        </dd>
      </dl>
      <p className="text-xs text-fg-subtle">{T.hashNote}</p>
    </Card>
  );
}
