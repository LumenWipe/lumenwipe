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
import { Tabs, type TabItem } from "@/components/ui/tabs";
import { useLocale } from "@/lib/i18n/locale-context";
import { ENTRY } from "@/lib/i18n/messages/app/entry";

type EntryMode = "wallet" | "address";

const ENTRY_MODES: readonly EntryMode[] = ["wallet", "address"];

/** `secondary` when the page offers a saved close to resume first: this starts a different one. */
export default function AccountEntryForm({ secondary = false }: { secondary?: boolean } = {}) {
  const router = useRouter();
  const T = ENTRY[useLocale()].form;
  const modes: readonly TabItem<EntryMode>[] = ENTRY_MODES.map((value) => ({
    value,
    label: T.modes[value],
  }));
  const network = useNetworkStore((s) => s.network);
  const { setPhase, initSession } = useDemolishStore();
  const walletConnection = useWalletKitConnection(network);

  const [mode, setMode] = useState<EntryMode>("wallet");
  const [pastedSource, setPastedSource] = useState("");
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Only a checked wallet session names the account: a restored address alone is not.
  const source =
    mode === "wallet"
      ? walletConnection.status === "connected"
        ? (walletConnection.address ?? "")
        : ""
      : pastedSource;
  const canProceed =
    isValidGAddress(source) && !(mode === "wallet" && walletConnection.network === "no");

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
    <div className="space-y-6">
      <div className="space-y-1.5">
        <p className="text-sm font-medium text-white">
          {T.account}
          <span aria-hidden="true" className="text-danger-fg ml-1">
            *
          </span>
        </p>

        <Tabs label={T.modesLabel} items={modes} value={mode} onValueChange={setMode}>
          {mode === "wallet" ? (
            <WalletConnectPanel connection={walletConnection} disabled={analyzing} />
          ) : (
            <AddressField
              label={T.account}
              hideLabel
              required
              value={pastedSource}
              onChange={setPastedSource}
              placeholder={T.placeholder}
            />
          )}
        </Tabs>

        <p className="text-xs text-fg-muted">{T.explainer}</p>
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
    </div>
  );
}
