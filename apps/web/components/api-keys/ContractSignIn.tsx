"use client";

import { useState, type FormEvent, type ReactElement } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Field, Input, Textarea } from "@/components/ui/field";
import { NETWORK_LABELS, type Network } from "@/config/networks";
import {
  IntegratorRequestError,
  requestContractChallenge,
  type ContractChallenge,
} from "@/lib/integrator/client";
import { accountEntryXdr, withSignedEntry } from "@/lib/integrator/contract-sign-in";
import { WalletSignInError } from "@/lib/integrator/wallet-sign-in";
import { useLocale } from "@/lib/i18n/locale-context";
import { API_KEYS, type ContractSignInProblem } from "@/lib/i18n/messages/app/api-keys";
import { noticeText, type Notice } from "@/lib/i18n/notice";

/** A refusal this form words, or the API's own message, shown as it arrived. */
type Refusal = { problem: ContractSignInProblem } | { api: Notice };

export interface ContractSignInProps {
  disabled: boolean;
  /** Fills the account in, after a wallet or Pollar could not sign for it. */
  initial?: { address: string; network: Network } | null;
  onSignIn: (network: Network, address: string, authorizationEntries: string) => Promise<void>;
}

function refusalOf(e: unknown): Refusal {
  if (e instanceof WalletSignInError) return { problem: "mismatch" };
  if (e instanceof IntegratorRequestError) {
    return e.code === "contract_sign_in_unavailable"
      ? { problem: "unavailable" }
      : { api: e.notice };
  }
  return { problem: "other" };
}

/**
 * Contract-account sign-in by hand: the page fetches the challenge, the visitor signs the
 * account's entry with whatever controls the account, and pastes it back. Nothing here signs.
 */
export default function ContractSignIn({
  disabled,
  initial,
  onSignIn,
}: ContractSignInProps): ReactElement {
  const locale = useLocale();
  const T = API_KEYS[locale].contract;
  const [address, setAddress] = useState(initial?.address ?? "");
  const [network, setNetwork] = useState<Network>(initial?.network ?? "mainnet");
  const [challenge, setChallenge] = useState<ContractChallenge | null>(null);
  const [signed, setSigned] = useState("");
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const error =
    refusal && ("api" in refusal ? noticeText(refusal.api, locale) : T.problems[refusal.problem]);
  const [busy, setBusy] = useState(false);

  const account = address.trim();

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setRefusal(null);
    try {
      await action();
    } catch (e) {
      setRefusal(refusalOf(e));
    } finally {
      setBusy(false);
    }
  }

  const getChallenge = (event: FormEvent) => {
    event.preventDefault();
    if (!StrKey.isValidContract(account)) {
      setRefusal({ problem: "address" });
      return;
    }
    void run(async () => {
      setChallenge(await requestContractChallenge(network, account));
      setSigned("");
    });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!challenge) return;
    void run(() => onSignIn(network, account, withSignedEntry(challenge, account, signed)));
  };

  if (challenge) {
    return (
      <form noValidate className="space-y-3" onSubmit={submit}>
        <p className="text-sm text-white/65">
          {T.instructions(account, network, challenge.validUntilLedger)}
        </p>
        <div className="flex items-start gap-2">
          <code
            translate="no"
            className="mkt-mono block max-h-32 min-w-0 flex-1 overflow-y-auto break-all rounded-control bg-black/30 p-3 text-xs text-white/90"
          >
            {accountEntryXdr(challenge, account)}
          </code>
          <CopyButton value={accountEntryXdr(challenge, account)} label={T.entry} />
        </div>
        <Field label={T.signed} helper={T.signedHelper} error={error ?? undefined}>
          <Textarea
            rows={4}
            spellCheck={false}
            value={signed}
            onChange={(event) => setSigned(event.target.value)}
          />
        </Field>
        <div className="flex flex-wrap gap-3">
          <Button
            type="submit"
            variant="secondary"
            loading={busy}
            disabled={disabled || busy || !signed.trim()}
          >
            {busy ? T.checking : T.signIn}
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={disabled || busy}
            onClick={() => {
              setChallenge(null);
              setRefusal(null);
            }}
          >
            {T.startOver}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <form noValidate className="space-y-3" onSubmit={getChallenge}>
      <Field label={T.account} helper={T.accountHelper} error={error ?? undefined}>
        <Input
          spellCheck={false}
          autoComplete="off"
          value={address}
          onChange={(event) => setAddress(event.target.value)}
        />
      </Field>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-fg">{T.network}</legend>
        <div className="flex flex-wrap gap-4">
          {(["mainnet", "testnet"] as const).map((value) => (
            <label key={value} className="flex items-center gap-2 text-sm text-white/80">
              <input
                type="radio"
                name="contract-sign-in-network"
                value={value}
                checked={network === value}
                onChange={() => setNetwork(value)}
              />
              {NETWORK_LABELS[value]}
            </label>
          ))}
        </div>
      </fieldset>
      <Button type="submit" variant="secondary" loading={busy} disabled={disabled || busy}>
        {busy ? T.getting : T.getChallenge}
      </Button>
    </form>
  );
}
