"use client";

import { useId, useState, type ClipboardEvent } from "react";
import { AlertTriangle, CheckCircle } from "lucide-react";
import type { Network } from "@/config/networks";
import { containsSecretKey, isValidGAddress } from "@/lib/utils/validation";
import {
  activeRegistry,
  isCexAddress,
  isRegistryUsable,
  memoTypeInDispute,
} from "@/lib/exchange-registry";
import {
  memoField,
  refusesIdMemoEdit,
  TEXT_MEMO_MAX_BYTES,
  type ChosenMemoType,
} from "@/lib/plan/memo-field";
import { relayRoute } from "@/lib/plan/destination-kind";
import type { DestinationChoice } from "@/lib/plan/open-items";
import { REPO_URL } from "@/lib/site/trust";
import { AddressField } from "@/components/ui/address-field";
import { Field, Input } from "@/components/ui/field";
import { Callout } from "@/components/ui/callout";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n/locale-context";
import { ADDRESS } from "@/lib/i18n/messages/address";
import { DESTINATION } from "@/lib/i18n/messages/app/destination";
import { COMMON } from "@/lib/i18n/messages/common";

interface DestinationInputProps {
  network: Network;
  destination: string;
  onDestinationChange: (value: string) => void;
  memo: string;
  onMemoChange: (value: string) => void;
  /** The memo type for a destination the bundled registry does not list; a bundled one uses its
   *  own. */
  memoType: ChosenMemoType;
  onMemoTypeChange: (type: ChosenMemoType) => void;
  /** Whether `memoType` was picked for this destination. An exchange only the served registry
   *  lists shows no type as picked until it is. */
  memoTypeChosen: boolean;
  source: string;
  /**
   * True when the user has confirmed they control an unrecognized destination. Both of these
   * are required, not optional: this component is the only place the risk is explained, and an
   * optional prop a future call site forgets would silently restore the fail-open default this
   * exists to close. Omitting them is a type error, not a silent downgrade.
   */
  acknowledged: boolean;
  onAcknowledgedChange: (acknowledged: boolean) => void;
  /** Null until the user says whether the address is their own wallet or an exchange. */
  choice: DestinationChoice | null;
  onChoiceChange: (choice: DestinationChoice) => void;
  onSendToWallet: () => void;
}

export const EXCHANGE_REQUEST_URL = `${REPO_URL}/issues/new?template=exchange_request.md`;

/**
 * Destination address + optional/required memo, on the plan from its first paint.
 * Surfaces the exchange memo requirement from the registry and the
 * source-equals-destination warning.
 */
export default function DestinationInput({
  network,
  destination,
  onDestinationChange,
  memo,
  onMemoChange,
  memoType: chosenMemoType,
  onMemoTypeChange,
  memoTypeChosen,
  source,
  acknowledged,
  onAcknowledgedChange,
  choice,
  onChoiceChange,
  onSendToWallet,
}: DestinationInputProps) {
  const locale = useLocale();
  const T = DESTINATION[locale];
  const acknowledgeHintId = useId();
  const choiceName = useId();
  const field = memoField(destination, network, memo, chosenMemoType, memoTypeChosen);
  const memoRequired = field.required;
  const memoType = field.type;
  const [memoTouched, setMemoTouched] = useState(false);
  const [idEditRefused, setIdEditRefused] = useState(false);
  // Only that a key was refused is kept, never the key.
  const [memoSecretRefused, setMemoSecretRefused] = useState(false);
  const memoError = memoSecretRefused
    ? ADDRESS[locale].problems["secret-key"]
    : idEditRefused
      ? T.memoProblem({ kind: "id-digits" })
      : memoTouched && field.error
        ? T.memoProblem(field.error)
        : null;

  // The whole-key check only: unlike an address, a memo may well start with S.
  function refuseMemoSecret(): void {
    setMemoSecretRefused(true);
    setIdEditRefused(false);
    onMemoChange("");
  }

  function handleMemoPaste(e: ClipboardEvent<HTMLInputElement>): void {
    if (containsSecretKey(e.clipboardData?.getData("text") ?? "")) {
      e.preventDefault();
      refuseMemoSecret();
    }
  }

  function handleMemoChange(next: string): void {
    if (containsSecretKey(next)) {
      refuseMemoSecret();
      return;
    }
    setMemoSecretRefused(false);
    if (memoType === "id" && refusesIdMemoEdit(next)) {
      setIdEditRefused(true);
      return;
    }
    setIdEditRefused(false);
    onMemoChange(next);
  }

  // The registry lists a curated set of exchange deposit addresses; it cannot tell a personal
  // wallet from an exchange address it simply has not been told about. Merging straight into an
  // exchange deposit address is unrecoverable - exchanges credit payments carrying a memo and
  // cannot credit an account merge - so an address we do not recognize is confirmed by the only
  // party who knows where it came from, rather than assumed safe.
  const validAddress = isValidGAddress(destination);
  const listed = validAddress && isCexAddress(destination, network);
  const needsAcknowledgement = choice === "wallet" && validAddress && !listed;
  const exchangeName = field.exchangeName ?? "";
  return (
    <div className="space-y-4">
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-fg">{T.question}</legend>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {(["wallet", "exchange"] as const).map((value) => (
            <label
              key={value}
              className="flex min-h-11 cursor-pointer items-start gap-2 rounded-control border border-line-strong px-3 py-2.5 text-sm text-fg has-checked:border-accent has-checked:bg-accent/10"
            >
              <input
                data-jump={value === "wallet" ? "destination-choice" : undefined}
                type="radio"
                name={choiceName}
                value={value}
                checked={choice === value}
                onChange={() => onChoiceChange(value)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
              />
              <span>
                <span className="block font-semibold">{T.choices[value].label}</span>
                <span className="block text-xs text-fg-muted">{T.choices[value].examples}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <AddressField
        label={
          choice === "wallet"
            ? T.walletAddress
            : choice === "exchange"
              ? T.exchangeAddress
              : T.address
        }
        value={destination}
        onChange={onDestinationChange}
        placeholder={T.placeholder}
        helper={
          choice === "wallet"
            ? T.walletHelper
            : choice === "exchange"
              ? T.exchangeHelper
              : undefined
        }
        required
      />

      {choice === "exchange" && listed && (
        <p
          data-testid="destination-recognized"
          role="status"
          className="flex items-start gap-2 rounded-lg bg-white/[0.04] px-3 py-2.5 text-sm text-fg"
        >
          <CheckCircle className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
          {T.recognized(exchangeName)}
        </p>
      )}

      {choice === "exchange" && validAddress && !listed && (
        <Callout
          tone="warning"
          announce="status"
          icon={<AlertTriangle className="h-4 w-4" />}
          title={T.unknownExchange}
        >
          <div className="space-y-3">
            <ol className="list-decimal space-y-1 pl-5 text-xs text-fg-muted">
              {T.unknownExchangeSteps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            <Button
              data-jump="destination-send-to-wallet"
              variant="secondary"
              onClick={onSendToWallet}
            >
              {T.sendToWallet}
            </Button>
            <a
              href={EXCHANGE_REQUEST_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="block text-xs text-accent underline underline-offset-2"
            >
              {T.requestExchange}
              <span className="sr-only">{COMMON[locale].newTab}</span>
            </a>
          </div>
        </Callout>
      )}

      {choice === "wallet" && listed && (
        <Callout
          tone="warning"
          announce="status"
          icon={<AlertTriangle className="h-4 w-4" />}
          title={T.exchangeAsWallet(exchangeName)}
        >
          <div className="space-y-3">
            <p className="text-xs text-fg-muted">{T.exchangeAsWalletBody(exchangeName)}</p>
            <Button
              data-jump="destination-switch-to-exchange"
              variant="secondary"
              onClick={() => onChoiceChange("exchange")}
            >
              {T.switchToExchange(exchangeName)}
            </Button>
          </div>
        </Callout>
      )}

      {choice === "exchange" && listed && !field.typeFixed && (
        <fieldset className="space-y-1.5">
          <legend className="text-sm font-medium text-fg">{T.memoType}</legend>
          <p className="text-xs text-fg-subtle">{T.memoTypeServed(exchangeName)}</p>
          <div className="flex gap-4">
            {(["text", "id"] as const).map((value) => (
              <label
                key={value}
                className="flex cursor-pointer items-center gap-2 text-xs text-white/80"
              >
                <input
                  data-jump={value === "text" ? "destination-memo-type" : undefined}
                  type="radio"
                  name="destination-memo-type"
                  value={value}
                  checked={field.typeChosen && chosenMemoType === value}
                  onChange={() => {
                    setIdEditRefused(false);
                    onMemoTypeChange(value);
                  }}
                  className="h-3.5 w-3.5 cursor-pointer accent-accent"
                />
                {T.memoTypes[value]}
              </label>
            ))}
          </div>
          {field.fact === "type-mismatch" && (
            <p role="alert" className="text-xs text-danger-fg">
              {T.typeMismatch(
                field.exchangeName ?? "",
                field.servedType === "id" ? "id" : "text",
                field.type === "id" ? "id" : "text"
              )}
            </p>
          )}
        </fieldset>
      )}

      {choice === "exchange" && listed && (
        <Field
          label={
            <>
              {T.memo}
              {!memoRequired && (
                <span className="ml-1 font-normal text-fg-muted">{T.optional}</span>
              )}
            </>
          }
          required={memoRequired}
          error={memoError}
          helper={
            <div className="space-y-1.5">
              {memoType === "text" && (
                <p className="text-xs text-fg-subtle">
                  {T.bytes(field.bytes, TEXT_MEMO_MAX_BYTES)}
                </p>
              )}
              {memoRequired ? (
                <>
                  <p className="text-xs text-warning">
                    {field.listing === "served"
                      ? T.requiresMemo(field.exchangeName ?? "")
                      : T.requiresTypedMemo(field.exchangeName ?? "", memoType)}
                  </p>
                  {/* The age of the rule, next to the rule. A memo requirement is data about the
                    outside world that changes without telling us, and this is the last screen
                    before something irreversible - so the user can see how old the thing they are
                    relying on is, and whether it came from the API or from the bundled floor. */}
                  <p className="text-label text-fg-subtle">
                    {T.rulesVerified(activeRegistry().lastVerified, !activeRegistry().served)}
                  </p>
                </>
              ) : (
                <p className="text-xs text-fg-subtle">{T.memoOptional}</p>
              )}
              {/* Outside the memo branch on purpose. Keyed on "is this a listed exchange", the same
                condition that disables the button - nesting it under requiresMemo meant a listed
                exchange with no memo requirement produced a disabled button and no message
                anywhere on the page. */}
              {isCexAddress(destination, network) && !isRegistryUsable() && (
                <p role="alert" className="text-xs text-danger-fg">
                  {T.rulesExpired(activeRegistry().validUntil)}
                </p>
              )}
              {isCexAddress(destination, network) &&
                isRegistryUsable() &&
                memoTypeInDispute(destination) && (
                  <p role="alert" className="text-xs text-danger-fg">
                    {T.memoDisputed(field.exchangeName ?? "")}
                  </p>
                )}
            </div>
          }
        >
          <Input
            data-jump="destination-memo"
            type="text"
            inputMode={memoType === "id" ? "numeric" : undefined}
            value={memo}
            onChange={(e) => handleMemoChange(e.target.value)}
            onPaste={handleMemoPaste}
            onBlur={() => setMemoTouched(true)}
            placeholder={memoType === "id" ? T.memoPlaceholderId : T.memoPlaceholderText}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
      )}

      {choice === "exchange" && listed && relayRoute(destination, network) === "relay" && (
        <p className="text-xs text-fg-muted">{T.viaRelay(exchangeName)}</p>
      )}

      {needsAcknowledgement && (
        <div className="space-y-1">
          <label className="flex cursor-pointer items-start gap-2 text-sm text-fg">
            <input
              data-jump="destination-acknowledge"
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => onAcknowledgedChange(e.target.checked)}
              aria-describedby={acknowledgeHintId}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-accent"
            />
            {T.acknowledge}
          </label>
          <p id={acknowledgeHintId} className="pl-6 text-xs text-fg-muted">
            {T.acknowledgeHint}
          </p>
        </div>
      )}

      {source && destination && source === destination && (
        <Callout tone="warning" icon={<AlertTriangle className="h-4 w-4" />}>
          {T.sameAddress}
        </Callout>
      )}
    </div>
  );
}
