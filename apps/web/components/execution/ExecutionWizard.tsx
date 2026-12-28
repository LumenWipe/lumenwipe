"use client";

import { useRef, useEffect, useState, useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, CheckCircle, ExternalLink } from "lucide-react";
import { explorerAccountUrl, explorerTxUrl, type Network } from "@/config/networks";
import { useDemolishStore } from "@/store/demolish";
import {
  useCloseExecution,
  type PreAuthSubmission,
  type RunOptions,
} from "@/hooks/useCloseExecution";
import type { AccountSigner } from "@/types/account";
import { useWalletKitConnection } from "@/hooks/useWalletKitConnection";
import { useActiveSigner } from "@/hooks/useActiveSigner";
import { allows } from "@/lib/journey/claims";
import { routeForPhase } from "@/lib/journey/route-for-phase";
import { useJourneyState } from "@/lib/journey/use-journey-state";
import SecretKeyInput from "@/components/account-entry/SecretKeyInput";
import WalletConnectPanel, { OtherWalletChoice } from "@/components/wallet/WalletConnectPanel";
import PlanSidebar from "./PlanSidebar";
import UnconfirmedPanel from "./UnconfirmedPanel";
import ProgressIndicator from "./ProgressIndicator";
import MergeConfirmDialog from "./MergeConfirmDialog";
import PreSignPanel from "./PreSignPanel";
import SigningProgress from "./SigningProgress";
import CosignExchange from "./CosignExchange";
import StatusMessage from "@/components/a11y/StatusMessage";
import { SecretKeySigner, SignerReleasedError, type TransactionSigner } from "@/lib/stellar/signer";
import { signerStanding, signerStandingText } from "@/lib/stellar/signer-standing";
import { cosignRequirement, cosignStatement } from "@/lib/stellar/cosign-requirement";
import { relayRoute } from "@/lib/plan/destination-kind";
import { walletKitSigner } from "@/lib/wallet-kit/client";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils/cn";
import { PROGRESS_NOT_SAVED } from "@/lib/utils/user-error";
import { activeStepIndex, isStalled, progressLine } from "@/lib/execution/progress";
import { useElapsedSeconds } from "@/hooks/useElapsedSeconds";
import { useLocale } from "@/lib/i18n/locale-context";
import { noticeText } from "@/lib/i18n/notice";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";
import { REVIEW } from "@/lib/i18n/messages/app/review";
import { ANALYZE } from "@/lib/i18n/messages/app/analyze";
import { receiveFigure, reserveNote } from "@/components/plan/ExpectedReceiveBreakdown";
import { withFeeStroops } from "@/lib/plan/expected-receive";
import { totalFeeStroops } from "@/lib/plan/review-fees";
import { shortenAddress } from "@/components/ui/short-address";

/**
 * How long Retry waits for a wallet prompt that timed out to answer. The kit cannot close a
 * prompt, so retrying at once can open a second one on top of it; once it answers, or after this
 * long, Retry is offered again. An extension that never answers does not hold Retry back for good.
 */
export const STALE_PROMPT_HOLD_MS = 5_000;

interface ExecutionWizardProps {
  network: Network;
}

type SignMode = "wallet" | "secret-key";

function shortKey(key: string): string {
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

export default function ExecutionWizard({ network }: ExecutionWizardProps) {
  const router = useRouter();
  const locale = useLocale();
  const T = EXECUTE[locale].wizard;
  const secretKeyRef = useRef<string>("");

  const executionPlan = useDemolishStore((s) => s.executionPlan);
  const destinationAddress = useDemolishStore((s) => s.destinationAddress);
  const sourceAddress = useDemolishStore((s) => s.sourceAddress);
  const expectedReceive = useDemolishStore((s) => s.expectedReceive);
  const mediatorRequired = useDemolishStore((s) => s.mediatorRequired);
  const phase = useDemolishStore((s) => s.phase);
  const journey = useJourneyState();
  const lastError = useDemolishStore((s) => s.lastError);
  const lastErrorReference = useDemolishStore((s) => s.lastErrorReference);
  const accountState = useDemolishStore((s) => s.accountState);
  const unconfirmedSubmission = useDemolishStore((s) => s.unconfirmedSubmission);
  const progressNotSaved = useDemolishStore((s) => s.progressNotSaved);
  const signingRun = useDemolishStore((s) => s.signingRun);
  const estimatedTransactionCount = useDemolishStore((s) => s.estimatedTransactionCount);
  const planTransactions = useDemolishStore((s) => s.planTransactions);

  const {
    run,
    progress,
    signatureStatus,
    cosign,
    importCosignResponse,
    discardCosignRound,
    signingPrompt,
    mergeConfirmation,
    confirmMerge,
    cancelMerge,
    submitPreAuthTransaction,
    checkUnconfirmed,
    retrySafe,
    stillUnconfirmed,
  } = useCloseExecution();
  const walletConnection = useWalletKitConnection(network, { recheckOnFocus: true });
  // Which input the picker shows. It never decides who signs: `activeSigner` does.
  const [mode, setMode] = useState<SignMode>("wallet");
  const signerPanelRef = useRef<HTMLDivElement>(null);
  const focusSignerPanel = useRef(false);
  useEffect(() => {
    if (!focusSignerPanel.current) return;
    focusSignerPanel.current = false;
    signerPanelRef.current?.querySelector<HTMLElement>("input, button:not([disabled])")?.focus();
  }, [mode]);
  // The one signer `execute()` uses, and the one the screen names. A wallet, a secret key and a
  // hash(x) preimage each become it the same way, so what is shown can never differ from what
  // signs. State holds only its kind and key; the signer itself is held outside React state.
  const {
    active: activeSigner,
    select: selectSigner,
    clear: dropSigner,
    endTurn,
    clearKind,
    current: heldSigner,
  } = useActiveSigner();
  // The hash of a pre-authorized transaction confirmed on this screen, kept on screen with its
  // explorer link across the views that follow.
  const [preAuthHash, setPreAuthHash] = useState<string | null>(null);
  // The close was last continued with no signer, after a pre-authorized transaction: Retry may
  // continue it the same way until a signer is used.
  const [continueWithoutSigner, setContinueWithoutSigner] = useState(false);
  // A pre-authorized transaction is being sent. Like a run, it holds every way to start
  // another signature until it settles; unlike a run, its panel stays on screen to show the
  // outcome next to the transaction pasted.
  const [submittingPreAuth, setSubmittingPreAuth] = useState(false);
  const [running, setRunning] = useState(false);
  // Lets the user step out of the "failed" view to reconnect a wallet or switch
  // to the secret-key path, without touching the store's `phase` - purely a
  // local UI override. Reset whenever a fresh attempt starts.
  const [changingSigner, setChangingSigner] = useState(false);

  // Who can sign, with what weight: the live round's signers once a round paused for weight, as
  // the run last read them from the network; before the first round, the account as reviewed. A
  // co-signer added after review, or a weight changed since, is judged by the live list.
  const standingSigners = useMemo<readonly AccountSigner[]>(
    () =>
      signatureStatus
        ? [...signatureStatus.remainingSigners, ...signatureStatus.contributed]
        : (accountState?.signers ?? []),
    [signatureStatus, accountState]
  );
  const canSign = useCallback(
    (key: string): boolean => signerStanding(key, standingSigners).kind === "signer",
    [standingSigners]
  );

  // Only ed25519 signers can ever be satisfied by a connected wallet - hash(x)/pre-auth-tx
  // signers use different strkey prefixes and could never equal a wallet's `G...` address.
  // Matches the criterion Task 2 already applies one layer down in useCloseExecution.ts
  // (membership in accountState.signers, not bare equality to sourceAddress) - for a
  // multisig account, a co-signer's public key is by definition never === sourceAddress,
  // so gating on that alone would leave a correctly-connected co-signer wallet permanently
  // unusable. For the common single-sig case, accountState.signers has just the one
  // master-key entry, so this degrades to exactly {sourceAddress} - unchanged behavior.
  const knownEd25519SignerKeys = new Set(
    (accountState?.signers ?? []).filter((s) => s.type === "ed25519_public_key").map((s) => s.key)
  );
  const walletAddressIsKnownSigner =
    walletConnection.address !== null && knownEd25519SignerKeys.has(walletConnection.address);
  const signerReady = activeSigner.kind !== "none";

  // Bumped whenever the screen drops its signer on purpose (Forget key, going back to the wallet, leaving
  // the screen, a finished close). A run captures it when it starts and stops before its next
  // signature once it changed, so a run never outlives the signer it was started with. A wallet
  // that only flickers out of use is left to the wallet's own check before each signature.
  const signerGeneration = useRef(0);

  const clearSigner = useCallback(() => {
    secretKeyRef.current = "";
    signerGeneration.current += 1;
    dropSigner();
  }, [dropSigner]);

  /** The check a run makes before each signature: the signer it started with is still the one. */
  const stillHeldCheck = useCallback(() => {
    const generation = signerGeneration.current;
    return async (): Promise<void> => {
      if (signerGeneration.current !== generation) throw new SignerReleasedError();
    };
  }, []);

  // The connected wallet, when it can sign here: a checked session (never a restored address
  // alone), a known signer on the account being closed (the source account's own key for
  // single-sig, or any co-signer for multisig - see walletAddressIsKnownSigner above), on this
  // page's network or confirmed by the user to be. A mismatch on any axis is surfaced by
  // WalletConnectPanel instead of being silently accepted or ignored.
  const usableWallet =
    walletConnection.address && walletAddressIsKnownSigner && walletConnection.verified
      ? walletConnection.address
      : null;
  // A check of the wallet still running holds signing until it settles or times out.
  const walletHeld = activeSigner.kind === "wallet" && walletConnection.checking;
  const walletSigner = useMemo(
    () =>
      usableWallet ? walletKitSigner(network, usableWallet, { fingerprintShown: true }) : null,
    [usableWallet, network]
  );
  // The wallet signer the screen names, read for rendering: the held signer is only read in
  // handlers and effects. The effect below makes the held signer this one whenever they differ.
  const activeWalletSigner =
    activeSigner.kind === "wallet" && walletSigner?.publicKey === activeSigner.id
      ? walletSigner
      : null;

  // The wallet becomes the active signer whenever nothing else is: on an explicit "Connect wallet"
  // click, on a session already connected during account entry, and again after a round that
  // reset the signer to none. A secret key or a preimage the user chose is never replaced by it,
  // and a wallet that stops being usable (disconnected, switched, stale, wrong network) stops
  // being the signer at once, as does one whose network answer arrives after its address.
  useEffect(() => {
    if (activeSigner.kind === "secret-key" || activeSigner.kind === "hash-x") return;
    if (walletSigner) {
      // With no signer, the wallet is picked up only in wallet mode: in secret-key mode the user is
      // choosing a key, and the screen names no signer until one is entered.
      const adopt =
        activeSigner.kind === "wallet" ? heldSigner()?.signer !== walletSigner : mode === "wallet";
      if (adopt) selectSigner("wallet", walletSigner);
    } else if (activeSigner.kind === "wallet") {
      dropSigner();
    }
  }, [activeSigner, walletSigner, mode, heldSigner, selectSigner, dropSigner]);

  // A round that still needs weight ends this signer's turn: whoever signs next is chosen again,
  // so the screen never keeps offering a signer that has just been used. A secret key is wiped;
  // a still-connected wallet is picked up again by the effect above, in wallet mode only.
  useEffect(() => {
    if (signatureStatus === null) return;
    secretKeyRef.current = "";
    // A fresh `none`, never the shared one: when the wallet was adopted in this same commit,
    // setting the very state this render started from would be skipped, and the wallet effect
    // above would not run again to pick the wallet back up.
    endTurn();
  }, [signatureStatus, endTurn]);

  // Wipe signing material when the wizard unmounts (navigation away).
  useEffect(() => () => clearSigner(), [clearSigner]);

  // On success, wipe signing material and advance to the completion screen.
  useEffect(() => {
    if (routeForPhase(phase) === "complete") {
      clearSigner();
      router.push(`/${network}/complete`);
    }
  }, [phase, network, router, clearSigner]);

  const forgetKey = clearSigner;

  // Entering a working secret key supersedes a connected wallet: exactly one signer is ever live,
  // so the picker can never disagree about which one `execute()` uses. An incomplete key only
  // clears a secret-key signer, never a wallet the user did not touch. Once the signer holds the
  // key, the raw string is dropped: the field is replaced by the loaded-key notice in the same
  // render, so nothing reads it again.
  const onSecretKeyValidityChange = useCallback(
    (valid: boolean) => {
      if (valid) {
        selectSigner("secret-key", new SecretKeySigner(secretKeyRef.current));
        secretKeyRef.current = "";
      } else {
        clearKind("secret-key");
      }
    },
    [selectSigner, clearKind]
  );

  const runWith = useCallback(
    async (signer: TransactionSigner | null, options?: RunOptions) => {
      if (running || submittingPreAuth) return;
      setChangingSigner(false);
      setRunning(true);
      try {
        // The engine re-reads on-chain state each round, so a retry after a failure
        // resumes: already-confirmed steps are not rebuilt or re-submitted.
        await run(signer, options);
      } finally {
        setRunning(false);
      }
    },
    [run, running, submittingPreAuth]
  );

  const execute = useCallback(async () => {
    // The held signer is the one the screen names: both are set and dropped together.
    const held = heldSigner();
    if (!held || walletHeld) return;
    // The same standing the screen shows, read again here: a key that cannot sign is never run,
    // whatever state the buttons were left in.
    if (!canSign(held.signer.publicKey)) return;
    setContinueWithoutSigner(false);
    const stillHeld = stillHeldCheck();
    // A wallet is checked again before each of its signatures in the run, not only now. Its own
    // check runs first, so a wallet that left is named as such.
    const walletCheck =
      held.kind === "wallet" ? walletConnection.beforeSigning(held.signer.publicKey) : null;
    await runWith(held.signer, {
      beforeSign: async () => {
        await walletCheck?.();
        await stillHeld();
      },
    });
  }, [heldSigner, walletHeld, canSign, runWith, walletConnection, stillHeldCheck]);

  // A pre-authorized transaction the network confirmed moves the close on by itself: the close
  // continues with no signer, which re-reads the account and either completes or pauses for the
  // next signature. It never sends anything, and a Retry of it never sends the pre-authorized
  // transaction again: only `run` is called again, never the submission.
  const submitPreAuth = useCallback(
    async (signer: AccountSigner, xdr: string): Promise<PreAuthSubmission> => {
      setSubmittingPreAuth(true);
      let result: PreAuthSubmission;
      try {
        result = await submitPreAuthTransaction(signer, xdr);
      } finally {
        setSubmittingPreAuth(false);
      }
      setPreAuthHash(result.hash);
      if (!result.closedAccount) {
        setContinueWithoutSigner(true);
        void runWith(null);
      }
      return result;
    },
    [submitPreAuthTransaction, runWith]
  );

  const retry = useCallback(async () => {
    if (activeSigner.kind === "none" && continueWithoutSigner) {
      await runWith(null);
      return;
    }
    await execute();
  }, [activeSigner, continueWithoutSigner, runWith, execute]);

  // A hash(x) signer's preimage has already been validated (HashXPreimageInput only calls
  // this with a confirmed match) - it becomes the active signer exactly like a connected
  // wallet or secret key would, and signs this round through the same run.
  const applyHashXPreimage = useCallback(
    (signer: TransactionSigner) => {
      selectSigner("hash-x", signer);
      // Named on screen either way; run only when the live round counts its weight.
      if (!canSign(signer.publicKey)) return;
      void runWith(signer, { beforeSign: stillHeldCheck() });
    },
    [selectSigner, canSign, runWith, stillHeldCheck]
  );

  // A run this mount did not start, as after a remount mid-run, still holds the close.
  // The store's flag also covers a pre-authorized submission, whose panel stays on screen.
  const inRun = running || (signingRun && !submittingPreAuth);
  // Nothing may start another signature while a run or a pre-authorized submission is in flight.
  const locked = running || submittingPreAuth;
  const busy = inRun || progress !== null;
  const elapsedSeconds = useElapsedSeconds(progress?.since ?? null);
  const line = progress ? progressLine(progress, locale) : T.working;
  const stalled =
    progress !== null &&
    mergeConfirmation === null &&
    isStalled(progress, progress.since + elapsedSeconds * 1000);
  const currentStep = activeStepIndex(executionPlan);
  const halted = inRun ? null : journey.halted;
  const pendingMoreSignatures = halted === "failed" && signatureStatus !== null;
  const failed = halted === "failed" && !changingSigner && !pendingMoreSignatures;
  const unconfirmed = journey.halted === "unconfirmed" && unconfirmedSubmission !== null;
  const view = busy
    ? "busy"
    : unconfirmed
      ? "unconfirmed"
      : pendingMoreSignatures
        ? "signatures"
        : failed
          ? "failed"
          : "setup";

  const headingRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const previousView = useRef(view);

  // After a wallet prompt timed out, Retry (or Add signature, when the partly signed round was
  // kept) waits for that prompt to answer or for STALE_PROMPT_HOLD_MS, whichever comes first, so
  // it does not stack a second prompt. The hold is read from the prompt itself at each render, so
  // a signer dropped and picked up again (the same instance, see walletKitSigner) is held again at
  // once, and only that prompt's release ends it.
  const stalePrompt =
    (view === "failed" || view === "signatures") && activeWalletSigner
      ? activeWalletSigner.stalePrompt()
      : null;
  const [releasedPrompt, setReleasedPrompt] = useState<Promise<void> | null>(null);
  useEffect(() => {
    if (!stalePrompt) return;
    let live = true;
    const release = (): void => {
      if (live) setReleasedPrompt(stalePrompt);
    };
    const timer = setTimeout(release, STALE_PROMPT_HOLD_MS);
    void stalePrompt.then(release);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [stalePrompt]);
  const retryHeld = stalePrompt !== null && releasedPrompt !== stalePrompt;

  // Focus follows a view swap only: the control that was clicked is unmounted by it, and focus
  // would otherwise drop to <body>. It never moves on first render, and never out of a field
  // the user is typing in.
  useEffect(() => {
    if (previousView.current === view) return;
    previousView.current = view;
    const active = document.activeElement;
    if (
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement ||
      active instanceof HTMLSelectElement
    ) {
      return;
    }
    if (view === "failed") {
      const retry = retryRef.current;
      (retry && !retry.disabled ? retry : alertRef.current)?.focus();
    } else {
      headingRef.current?.focus();
    }
  }, [view]);

  const statusMessage = busy
    ? stalled
      ? `${line} ${EXECUTE[locale].progress.stillWaiting}`
      : line
    : pendingMoreSignatures && signatureStatus
      ? T.moreSignatures(signatureStatus.accumulatedWeight, signatureStatus.requiredWeight)
      : "";

  if (executionPlan.length === 0 || !destinationAddress) {
    return <div className="text-center py-12 text-fg-subtle text-sm">{T.noPlan}</div>;
  }

  // Announced BEFORE the first signature, not discovered by failing after it. The
  // signing-progress panel only exists once a signature has fallen short, so a user who did
  // not know their account was multisig used to learn it the hard way: sign, then be told
  // more weight is needed. A close always carries a high-threshold operation (the merge, and
  // the signer cleanup when extra signers exist), so the account's high threshold is the
  // weight this close must gather.
  const signers = accountState?.signers ?? [];
  const multisigNotice =
    signers.length > 1 && signatureStatus === null
      ? {
          requiredWeight: accountState?.thresholds.high ?? 1,
          signers,
          transactionCount: estimatedTransactionCount,
          cosign:
            accountState &&
            cosignRequirement({
              account: accountState.address,
              signers,
              thresholds: accountState.thresholds,
              transactions: planTransactions,
              viaRelay: relayRoute(destinationAddress, network) === "relay",
            }),
        }
      : null;

  // A signer the account does not list, or lists with weight 0, can never add weight: signing is
  // held with the reason on screen before the user confirms, not refused after a prompt.
  // "Add signature" also only reaches a signer this transaction still needs. A signer that already
  // signed would only be asked to approve a prompt that adds nothing; the weight check after
  // signing stays the guard, this only keeps the screen from walking into it.
  const activeId = activeSigner.kind === "none" ? null : activeSigner.id;
  const standing = activeId ? signerStanding(activeId, standingSigners) : null;
  // A multisig close may need more than the high threshold, or the master key, before its first
  // round: only a round's own weight, or a single-key account, can say a key is enough alone.
  const requiredWeight = signatureStatus
    ? signatureStatus.requiredWeight
    : multisigNotice === null
      ? (accountState?.thresholds.high ?? 1)
      : null;
  // The review's own figure, so the two screens never disagree; a resumed close may have none.
  const totalFee = totalFeeStroops(executionPlan);
  const shownExpected =
    expectedReceive && totalFee !== null && !unconfirmed && !journey.mayBeInFlight
      ? withFeeStroops(expectedReceive, totalFee)
      : null;
  const figure = shownExpected ? receiveFigure(shownExpected) : null;
  const reserveLine = shownExpected ? reserveNote(shownExpected, locale) : null;
  const pickerShown = !busy && !unconfirmed && !failed;
  const signerBlockedReason =
    standing && standing.kind !== "signer"
      ? T.notASigner
      : signatureStatus &&
          activeId &&
          !signatureStatus.remainingSigners.some((s) => s.key === activeId)
        ? signatureStatus.contributed.some((s) => s.key === activeId)
          ? T.alreadySigned
          : T.notStillNeeded
        : null;
  const blockedReasonLine = signerBlockedReason && (
    <p id="signer-blocked-reason" className="text-xs text-warning">
      {signerBlockedReason}
    </p>
  );

  // The wallet reported signing with another account: offer the way out, not just Retry.
  const walletAccountMismatch =
    activeWalletSigner !== null && activeWalletSigner.mismatchedAccount() !== null;

  const activeSignerLine =
    activeSigner.kind === "none" ||
    (activeSigner.kind === "secret-key" && mode === "secret-key" && pickerShown) ? null : (
      <p data-testid="active-signer" className="text-xs text-fg-muted">
        {T.signingWith} {T.signerKinds[activeSigner.kind]}{" "}
        <span translate="no" className="font-mono-address text-white/80">
          {shortKey(activeSigner.id)}
        </span>
      </p>
    );

  const walletMismatchWarning =
    walletConnection.address && !walletAddressIsKnownSigner
      ? T.walletMismatch(
          `${walletConnection.address.slice(0, 4)}…${walletConnection.address.slice(-4)}`
        )
      : undefined;

  // Shared by both the "pending more signatures" branch and the normal, first-attempt
  // branch below - a second signer picks up mid-close via the exact same mode switch and
  // WalletConnectPanel/SecretKeyInput UI as the first, so the two call sites must never
  // drift apart into two implementations of the same picker.
  const renderSignerPicker = () => (
    <div role="group" aria-label={T.howToSign} className="space-y-3">
      <div ref={signerPanelRef}>
        {mode === "wallet" ? (
          <WalletConnectPanel
            connection={walletConnection}
            disabled={locked}
            mismatchWarning={walletMismatchWarning}
            signerKeys={walletMismatchWarning ? [...knownEd25519SignerKeys] : undefined}
            signingNetwork={network}
          />
        ) : activeSigner.kind === "secret-key" ? (
          <div
            data-testid="loaded-key"
            className={cn(
              "flex items-center justify-between gap-3 rounded-lg px-4 py-2.5 text-sm",
              standing?.kind === "signer" ? "bg-white/[0.04]" : "bg-warning/10 text-warning"
            )}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              {standing?.kind === "signer" ? (
                <CheckCircle aria-hidden="true" className="h-4 w-4 shrink-0 text-success" />
              ) : (
                <AlertCircle aria-hidden="true" className="h-4 w-4 shrink-0" />
              )}
              <div className="min-w-0">
                <p
                  data-testid="active-signer"
                  className={standing?.kind === "signer" ? "text-white" : undefined}
                >
                  {T.signingWithKey}{" "}
                  <span translate="no" className="font-mono-address">
                    {shortKey(activeSigner.id)}
                  </span>
                </p>
                {standing && (
                  <p
                    data-testid="key-standing"
                    className={cn(
                      "text-xs",
                      standing.kind === "signer" ? "text-fg-muted" : undefined
                    )}
                  >
                    {signerStandingText(standing, requiredWeight, locale)}
                  </p>
                )}
              </div>
            </div>
            <Button type="button" variant="ghost" size="sm" onClick={forgetKey} disabled={locked}>
              {T.forgetKey}
            </Button>
          </div>
        ) : (
          <SecretKeyInput
            secretKeyRef={secretKeyRef}
            onValidityChange={onSecretKeyValidityChange}
            disabled={locked}
          />
        )}
      </div>
      <p className="text-center text-sm text-fg-muted">{T.or}</p>
      <Button
        type="button"
        variant="secondary"
        className="w-full"
        disabled={locked}
        onClick={() => {
          const next: SignMode = mode === "wallet" ? "secret-key" : "wallet";
          focusSignerPanel.current = true;
          setMode(next);
          // Going back to the wallet drops an entered key, so an already-connected, matching
          // wallet is picked back up without another "Connect" click.
          if (next === "wallet" && activeSigner.kind === "secret-key") clearSigner();
        }}
      >
        {mode === "wallet" ? T.modes.key : T.modes.backToWallet}
      </Button>
    </div>
  );

  return (
    <div className="flex gap-5">
      {/* Asked by a run, a cosigned resume or a pre-authorized submission alike. */}
      {mergeConfirmation && (
        <MergeConfirmDialog
          confirmation={mergeConfirmation}
          onConfirm={confirmMerge}
          onCancel={cancelMerge}
        />
      )}
      {/* Sidebar */}
      <div className="w-52 shrink-0 hidden md:block">
        <div className="sticky top-20">
          <p className="mkt-eyebrow text-fg-subtle mb-3">{T.steps}</p>
          <PlanSidebar
            steps={executionPlan}
            currentIndex={currentStep}
            running={inRun}
            network={network}
          />
        </div>
      </div>

      {/* Main panel */}
      <div className="flex-1 min-w-0">
        <Card className="flex flex-col gap-5 p-6">
          <div>
            <h2
              ref={headingRef}
              tabIndex={-1}
              className="text-lg font-semibold text-white outline-none"
            >
              {T.heading}
            </h2>
            <p className="mt-1 text-sm text-fg-muted">{T.lede}</p>
          </div>

          <section
            aria-label={T.summary}
            data-testid="close-summary"
            className="flex flex-col gap-3 rounded-lg bg-white/[0.04] p-4 text-sm text-fg-muted"
          >
            {sourceAddress && (
              <p className="flex items-baseline justify-between gap-3">
                <span>{T.closing}</span>
                <span translate="no" className="font-mono-address text-white/80">
                  {shortenAddress(sourceAddress)}
                </span>
              </p>
            )}
            {figure && (
              <p data-testid="summary-receive">
                {REVIEW[locale].hero.receive}{" "}
                <span className="mkt-display block text-3xl font-bold text-value">
                  {figure.xlm} XLM
                </span>
                {figure.feesExceed && (
                  <span className="mt-1 block text-warning">
                    {ANALYZE[locale].estimate.feesExceed}
                  </span>
                )}
                {reserveLine && (
                  <span className="mt-1 block text-fg" data-testid="reserve-note">
                    {reserveLine}
                  </span>
                )}
              </p>
            )}
            <div>
              <p>{figure ? T.at : T.removed}</p>
              <p translate="no" className="mt-0.5 font-mono text-white/80 break-all">
                {destinationAddress}
              </p>
              {mediatorRequired && <p className="mt-1">{T.viaRelay}</p>}
              <a
                href={explorerAccountUrl(network, destinationAddress)}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-1 inline-flex items-center gap-1 text-accent hover:underline"
              >
                {T.viewDestination}
                <ExternalLink aria-hidden="true" className="h-3 w-3" />
                <span className="sr-only">{T.newTab}</span>
              </a>
            </div>
            <p className="text-danger-fg">
              {T.permanent} {T.verify}
            </p>
          </section>

          {progressNotSaved && (
            <Callout tone="warning" icon={<AlertCircle className="h-4 w-4" />}>
              {noticeText(PROGRESS_NOT_SAVED, locale)}
            </Callout>
          )}

          <StatusMessage message={statusMessage} />

          {!unconfirmed && activeSignerLine}

          {preAuthHash && (
            <Callout tone="success" announce={false} icon={<CheckCircle className="h-4 w-4" />}>
              {T.preAuthConfirmed}{" "}
              <span translate="no" className="font-mono-address break-all">
                {preAuthHash}
              </span>{" "}
              <a
                href={explorerTxUrl(network, preAuthHash)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-accent hover:underline"
              >
                {T.viewIt}
                <ExternalLink aria-hidden="true" className="h-3 w-3" />
                <span className="sr-only">{T.newTab}</span>
              </a>
            </Callout>
          )}

          {busy ? (
            <>
              <ProgressIndicator
                line={line}
                stalled={stalled}
                elapsedSeconds={elapsedSeconds}
                // A wallet on another device gives no sign here that its prompt arrived.
                showTimer={progress?.wait === "wallet-app" && mergeConfirmation === null}
              />
              {signingPrompt && <PreSignPanel prompt={signingPrompt} />}
            </>
          ) : unconfirmed ? (
            <UnconfirmedPanel
              hash={unconfirmedSubmission.hash}
              stillUnconfirmed={stillUnconfirmed}
              onCheck={() => void checkUnconfirmed()}
            />
          ) : pendingMoreSignatures ? (
            <div className="flex flex-col gap-4">
              {signatureStatus.notice && (
                <Callout tone="warning" icon={<AlertCircle className="h-4 w-4" />}>
                  {noticeText(signatureStatus.notice, locale)}
                </Callout>
              )}
              <SigningProgress
                status={signatureStatus}
                onApplyHashX={applyHashXPreimage}
                onSubmitPreAuthTx={submitPreAuth}
                network={network}
                disabled={locked}
              />
              {cosign && (
                <CosignExchange
                  status={cosign}
                  requiredWeight={signatureStatus.requiredWeight}
                  onImport={importCosignResponse}
                  onContinue={() => void runWith(null, { cosignedResume: true })}
                  onRebuild={() => {
                    discardCosignRound();
                    void execute();
                  }}
                  canRebuild={signerReady}
                  disabled={locked}
                />
              )}
              {renderSignerPicker()}
              {blockedReasonLine}
              <Button
                onClick={execute}
                disabled={
                  !signerReady || locked || walletHeld || retryHeld || signerBlockedReason !== null
                }
                aria-describedby={signerBlockedReason ? "signer-blocked-reason" : undefined}
                className="w-full"
              >
                {T.addSignature}
              </Button>
            </div>
          ) : failed ? (
            <div className="flex flex-col gap-3">
              <Callout
                ref={alertRef}
                tabIndex={-1}
                tone="danger"
                className="outline-none"
                icon={<AlertCircle className="h-4 w-4" />}
              >
                {lastError ? noticeText(lastError, locale) : T.failed}
                {lastErrorReference && (
                  <span className="mt-1 block text-xs text-fg-subtle">
                    {T.reference} {lastErrorReference}
                  </span>
                )}
              </Callout>
              {walletAccountMismatch && (
                <OtherWalletChoice
                  connection={walletConnection}
                  signerKeys={[...knownEd25519SignerKeys]}
                />
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setChangingSigner(true)}
                className="self-start"
              >
                {T.changeSigner}
              </Button>
              {blockedReasonLine}
              <Button
                ref={retryRef}
                onClick={retry}
                disabled={
                  !(signerReady || continueWithoutSigner) ||
                  locked ||
                  walletHeld ||
                  retryHeld ||
                  signerBlockedReason !== null
                }
                aria-describedby={signerBlockedReason ? "signer-blocked-reason" : undefined}
                className="w-full"
              >
                {T.retry}
              </Button>
              {retrySafe === true && allows(journey, "safe-to-retry") && (
                <p className="text-xs text-fg-subtle">{T.safeToRetry}</p>
              )}
            </div>
          ) : (
            <>
              {multisigNotice && (
                <Card data-testid="multisig-notice" className="flex flex-col gap-2 p-4">
                  {multisigNotice.cosign ? (
                    <>
                      <p data-testid="multisig-statement" className="text-sm text-white/70">
                        {cosignStatement(multisigNotice.cosign, locale).join(" ")}
                      </p>
                      <p className="text-sm text-white/70">
                        {T.multisigWeight(multisigNotice.requiredWeight)}
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="text-sm text-white/70">
                        {T.multisigWeight(multisigNotice.requiredWeight)} {T.multisigRules}
                      </p>
                      <p className="text-sm text-white/70">
                        {T.perTransaction(multisigNotice.transactionCount)}
                      </p>
                    </>
                  )}
                  <ul className="space-y-1">
                    {multisigNotice.signers.map((s) => (
                      <li
                        translate="no"
                        key={s.key}
                        className="font-mono-address text-xs text-fg-muted"
                      >
                        {s.key.slice(0, 8)}…{s.key.slice(-8)}{" "}
                        <span className="text-fg-subtle">{T.weight(s.weight)}</span>
                      </li>
                    ))}
                  </ul>
                </Card>
              )}
              {renderSignerPicker()}

              {blockedReasonLine}
              <Button
                variant="danger"
                onClick={execute}
                disabled={!signerReady || walletHeld || signerBlockedReason !== null}
                aria-describedby={signerBlockedReason ? "signer-blocked-reason" : undefined}
                className="w-full"
              >
                {T.execute}
              </Button>
            </>
          )}
        </Card>

        {/* Mobile step list */}
        <div className="md:hidden mt-5">
          <p className="mkt-eyebrow text-fg-subtle mb-2">{T.allSteps}</p>
          <PlanSidebar
            steps={executionPlan}
            currentIndex={currentStep}
            running={inRun}
            network={network}
          />
        </div>
      </div>
    </div>
  );
}
