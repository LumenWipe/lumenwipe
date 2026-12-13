"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, AlertTriangle } from "lucide-react";
import { isValidGAddress } from "@/lib/utils/validation";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import { useWalletKitConnection } from "@/hooks/useWalletKitConnection";
import { AddressField } from "@/components/ui/address-field";
import WalletConnectPanel from "@/components/wallet/WalletConnectPanel";
import { findUnresolved } from "@/lib/session/recovery";
import { findResumableFor, resumeSavedClose } from "@/lib/session/resume";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { useLocale } from "@/lib/i18n/locale-context";
import { ENTRY } from "@/lib/i18n/messages/app/entry";

function shortKey(key: string): string {
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/** `secondary` when the page offers a saved close to resume first: this starts a different one. */
export default function AccountEntryForm({ secondary = false }: { secondary?: boolean } = {}) {
  const router = useRouter();
  const locale = useLocale();
  const T = ENTRY[locale].form;
  const W = ENTRY[locale].wallet;
  const network = useNetworkStore((s) => s.network);
  const { setPhase, initSession } = useDemolishStore();
  const walletConnection = useWalletKitConnection(network);

  const [typed, setTyped] = useState("");
  // Typing in the field, or choosing to, takes the account off the wallet until it is chosen again.
  const [detached, setDetached] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Only a checked wallet session names the account: a restored address alone is not.
  const walletAddress =
    walletConnection.status === "connected" ? (walletConnection.address ?? null) : null;
  const fromWallet = walletAddress !== null && !detached;
  const source = fromWallet ? walletAddress : typed;
  const canProceed = isValidGAddress(source) && !(fromWallet && walletConnection.network === "no");

  function handleType(value: string): void {
    setTyped(value);
    setDetached(true);
  }

  async function handleAnalyze() {
    if (!canProceed) return;
    setAnalyzing(true);
    setError(null);

    try {
      // The account may be gone with its merge unconfirmed: the gate on /analyze settles that.
      if (!(await findUnresolved(network, source))) {
        // A close of this account already saved here is continued, never started a second time.
        const saved = await findResumableFor(network, source);
        if (saved) {
          resumeSavedClose(saved, network);
        } else {
          initSession();
          setPhase("ANALYZING");
        }
      }
      router.push(`/${network}/analyze?source=${source}`);
    } catch {
      setError(T.networkFailed);
    } finally {
      setAnalyzing(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <AddressField
          label={T.account}
          required
          value={source}
          onChange={handleType}
          placeholder={T.placeholder}
          disabled={analyzing}
        />
        {fromWallet && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span className="text-success">{T.fromWallet}</span>
            <button
              type="button"
              onClick={() => void walletConnection.disconnect()}
              className="text-fg-muted underline-offset-2 hover:text-white hover:underline"
            >
              {W.disconnect}
            </button>
          </div>
        )}
        {fromWallet && walletConnection.network === "no" && (
          <p className="flex items-start gap-1.5 text-sm text-warning">
            <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
            {W.wrongNetwork}
          </p>
        )}
      </div>

      {error && (
        <Callout tone="danger" icon={<AlertTriangle className="h-4 w-4" />}>
          {error}
        </Callout>
      )}

      <Button
        onClick={handleAnalyze}
        disabled={!canProceed || analyzing}
        loading={analyzing}
        variant={secondary ? "secondary" : "primary"}
        className="w-full"
        iconEnd={<ArrowRight className="h-4 w-4" />}
      >
        {analyzing ? T.analyzing : T.analyze}
      </Button>

      {!fromWallet && (
        <>
          <p className="text-center text-sm text-fg-muted">{T.or}</p>
          {walletAddress !== null ? (
            <Button
              type="button"
              variant="secondary"
              className="w-full"
              disabled={analyzing}
              onClick={() => setDetached(false)}
            >
              {T.takeWallet(shortKey(walletAddress))}
            </Button>
          ) : (
            <WalletConnectPanel
              connection={walletConnection}
              disabled={analyzing}
              variant="secondary"
              onConnect={() => setDetached(false)}
            />
          )}
        </>
      )}

      <p className="text-sm text-fg-muted">
        <span className="font-medium text-white">{T.safeLead}</span> {T.safeBody}
      </p>
    </div>
  );
}
