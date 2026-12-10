"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, ArrowLeft, Copy, ExternalLink, RotateCcw } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { SE_EXPLORER_BASE, type Network } from "@/config/networks";
import { allows } from "@/lib/journey/claims";
import { useJourneyState } from "@/lib/journey/use-journey-state";
import { useDemolishStore } from "@/store/demolish";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n/locale-context";
import { SHELL } from "@/lib/i18n/messages/app/shell";

interface ErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

function toNetwork(value: string | string[] | undefined): Network {
  return value === "mainnet" ? "mainnet" : "testnet";
}

export default function NetworkError({ error, reset }: ErrorProps) {
  const T = SHELL[useLocale()].error;
  const params = useParams<{ network?: string }>();
  const network = toNetwork(params?.network);
  const journey = useJourneyState();
  const sourceAddress = useDemolishStore((s) => s.sourceAddress);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    console.error("[network] unhandled error:", error);
  }, [error]);

  const mayBeSent = !allows(journey, "nothing-sent");
  const home = `/${network}`;

  async function copyRef(): Promise<void> {
    try {
      await navigator.clipboard.writeText(error.digest ?? "");
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const tryAgain = (
    <Button
      variant={mayBeSent ? "ghost" : "primary"}
      onClick={reset}
      icon={<RotateCcw className="h-3.5 w-3.5" />}
    >
      {T.tryAgain}
    </Button>
  );

  return (
    <div className="flex min-h-[60vh] items-center justify-center px-5">
      <div className="w-full max-w-sm text-center space-y-5">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-warning/10">
          <AlertTriangle className="h-6 w-6 text-warning" />
        </div>

        <div className="space-y-1.5">
          <h2 className="text-base font-semibold text-white">{T.title}</h2>
          <p className="text-sm text-white/60 leading-relaxed">
            {mayBeSent ? T.maySent : T.nothingSent}
          </p>
          {error.digest && (
            <p className="mkt-mono flex items-center justify-center gap-1.5 pt-1 text-caption text-white/60">
              {T.reference} {error.digest}
              <button
                onClick={copyRef}
                aria-label={T.copyReference}
                className="rounded p-1 text-white/60 transition-colors hover:text-white"
              >
                <Copy className="h-3 w-3" />
              </button>
              {copied && <span role="status">{T.copied}</span>}
            </p>
          )}
        </div>

        <div className="flex flex-wrap justify-center gap-3">
          {!mayBeSent && tryAgain}
          {mayBeSent && (
            <Button asChild>
              <Link href={home}>{T.resume}</Link>
            </Button>
          )}
          {mayBeSent && sourceAddress && (
            <Button asChild variant="secondary">
              <a
                href={`${SE_EXPLORER_BASE[network]}/account/${sourceAddress}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                {T.viewAccount}
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </Button>
          )}
          <Button asChild variant="secondary">
            <Link href={home}>
              <ArrowLeft className="h-3.5 w-3.5" />
              {T.home}
            </Link>
          </Button>
          {mayBeSent && tryAgain}
        </div>
      </div>
    </div>
  );
}
