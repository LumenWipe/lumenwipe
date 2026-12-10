"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { Network } from "@/config/networks";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { useLocale } from "@/lib/i18n/locale-context";
import { ANALYZE } from "@/lib/i18n/messages/app/analyze";
import { recordedProgress } from "@/lib/session/recorded-progress";
import { findResumableElsewhere, resumeSavedClose } from "@/lib/session/resume";
import { shortAddr } from "@/lib/utils/short-id";
import type { SessionRecord } from "@/types/session";

/** A close of another account this browser saved, offered while `source` is analyzed, so a close
 *  left half done is not lost behind a new one. */
export default function OtherCloseNotice({
  network,
  source,
}: {
  network: Network;
  source: string;
}) {
  const router = useRouter();
  const locale = useLocale();
  const T = ANALYZE[locale].resumed;
  const [other, setOther] = useState<SessionRecord | null>(null);

  useEffect(() => {
    let live = true;
    void findResumableElsewhere(network, source).then((found) => {
      if (live) setOther(found);
    });
    return () => {
      live = false;
    };
  }, [network, source]);

  if (!other || other.sourceAddress === source) return null;

  function handleContinue() {
    if (!other) return;
    resumeSavedClose(other, network);
    router.push(`/${network}/analyze?source=${encodeURIComponent(other.sourceAddress)}`);
  }

  return (
    <Callout
      tone="info"
      announce={false}
      className="mb-4"
      title={T.otherTitle}
      data-testid="other-close"
      action={
        <Button variant="secondary" size="sm" onClick={handleContinue}>
          {T.continueThat}
        </Button>
      }
    >
      <p>
        {T.otherAccount} <span translate="no">{shortAddr(other.sourceAddress)}</span>
      </p>
      <p>{recordedProgress(other, locale).text}</p>
    </Callout>
  );
}
