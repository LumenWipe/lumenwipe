"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { exitExpectations } from "@/lib/stellar/exit-expectations";
import { FeeBumpTransaction, TransactionBuilder } from "@stellar/stellar-sdk";
import type { CloseTransaction } from "@lumenwipe/sdk";
import type { AccountState } from "@/types/account";
import type { AssetDisposition } from "@/types/plan";
import { NETWORK_PASSPHRASES } from "@/config/networks";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import {
  runClose,
  isSubmitRefused,
  resolveSubmission,
  submissionClosesAccount,
  CloseOutcomeUnknownError,
  CloseStateChangedError,
  CloseTransactionFailedError,
  InsufficientSignatureWeightError,
  type CloseProgressEvent,
  type PendingRound,
  type UnresolvedSubmission,
} from "@lumenwipe/sdk";
import { fetchCloseTransactions } from "@/lib/api/close-client";
import {
  chosenClassicConversions,
  chosenTokenConversions,
  chosenTokenTransfers,
  chosenTransfers,
  closeDecisions,
} from "@/lib/api/close-decisions";
import { poolWithdrawalExpectations, verifyCloseTransaction } from "@/lib/stellar/verify";
import { confirmedMemo, type ConfirmedMemo } from "@/lib/plan/memo-field";
import { memoLine } from "@/lib/plan/destination-kind";
import {
  answerMergeConfirmation,
  askMergeConfirmation,
  pendingMergeConfirmation,
  subscribeMergeConfirmation,
  MergeConfirmationCancelled,
  type MergeConfirmation,
} from "@/lib/execution/merge-confirmation";
import { intentFromXdr } from "@/lib/stellar/intent/serialize";
import { requiredSignatureWeight } from "@/lib/stellar/thresholds";
import { stepsCoveredBy } from "@/lib/stellar/covered-steps";
import { routeForPhase } from "@/lib/journey/route-for-phase";
import { verifyPreAuthTxHash } from "@/lib/stellar/pre-auth-tx";
import {
  assertMasterSignsSignerRemoval,
  assertPreimageRemovesItsSigner,
} from "@/lib/stellar/signing-guards";
import {
  accumulatedWeight,
  addedSigners,
  applyConfirmedTransaction,
  evaluateSignatureContributions,
  parseRoundSignerState,
  type SignerState,
} from "@/lib/stellar/signature-weight";
import { lookupViaApi, submitViaApi } from "@/lib/stellar/submit-via-api";
import { readAccount } from "@/lib/api/analyze-client";
import { parseCosignArtifact } from "@/lib/cosign/artifact";
import {
  assertStillSignable,
  COSIGN_REFUSED,
  cosignExport,
  envelopeWith,
  minimalSignatureSet,
  roundSignatures,
  verifyResponse,
  type CosignExport,
  type PoolSignature,
} from "@/lib/cosign/merge";
import {
  consumesSequenceOf,
  mergesAccount,
  submissionHash,
  submissionValidUntil,
} from "@/lib/stellar/submission";
import {
  closeOwner,
  ensureCloseSession,
  ownsStore,
  type CloseOwner,
} from "@/lib/session/close-record";
import { findUnresolved } from "@/lib/session/recovery";
import {
  clearUnconfirmedFor,
  confirmationOf,
  recordConfirmed,
  saveUnconfirmed,
} from "@/lib/session/store";
import { requestMediatorCosignature } from "@/lib/stellar/mediator";
import { mediatorAllowedFor } from "@/lib/exchange-registry";
import { requestFeeBumpSponsorship } from "@/lib/stellar/fee-bump-sponsor";
import { notifyStatsRefresh } from "@/lib/stats-events";
import {
  closeFailureMessage,
  closeRetryIsSafe,
  CLOSE_INTERRUPTED,
  HASH_NOT_KEPT,
  KEPT_ROUND_DECLINED,
  KEPT_ROUND_TIMED_OUT,
  NO_MERGE_CONFIRMED,
  NO_NEW_SIGNATURE,
  PENDING_ROUND_EXPIRED,
  MERGE_CONFIRM_EXPIRED,
  requestIdOf,
  SIGNED_NOT_APPROVED,
  UserFacingError,
  type CloseFailureStage,
} from "@/lib/utils/user-error";
import { toHex } from "@/lib/stellar/hex";
import { noticeText, type Notice } from "@/lib/i18n/notice";
import { signingPromptFor, type SigningPrompt } from "@/lib/execution/signing-prompt";
import {
  refusedTransferAsset,
  TransferDestinationRefusedError,
} from "@/lib/plan/transfer-destination";
import {
  HashXPreimageSigner,
  WALLET_CONNECT_WALLET_ID,
  WalletKitSigner,
  WalletSignerMismatchError,
  WalletSigningError,
  WalletSigningTimeoutError,
  type TransactionSigner,
} from "@/lib/stellar/signer";
import {
  confirmedTransactions,
  isConfirmation,
  positionOf,
  waitOf,
  type CloseProgress,
  type ProgressPosition,
  type ProgressWait,
} from "@/lib/execution/progress";
import type { AccountSigner } from "@/types/account";

/** A pre-authorized transaction that the network confirmed. */
export interface PreAuthSubmission {
  /** The hash of the pasted envelope, computed locally. */
  hash: string;
  /** It merged the account: the close is complete. */
  closedAccount: boolean;
}

export interface RunOptions {
  /** Runs right before each signature of the run; throwing stops the run with nothing signed or
   *  sent for that transaction. */
  beforeSign?: () => Promise<void>;
  /** Resumes the paused round onto the signatures merged from other devices: it goes on to be
   *  prepared and submitted with no signer when they meet its weight. */
  cosignedResume?: boolean;
}

export type { MergeConfirmation };

/** A confirmation that leaves less than this before the transaction's upper time bound is not
 *  signed: the wallet prompt and the submission need the rest. */
export const MERGE_CONFIRM_MARGIN_MS = 30_000;

/** Signing the paused round on other devices: what may be exported, and what has come back. */
export interface CosignStatus {
  export: CosignExport;
  /** Weight of the verified signatures collected so far, here and from responses. */
  collectedWeight: number;
  /** The attached set meets the round's weight: the round can continue without a signer. */
  ready: boolean;
}

/** Required vs. accumulated signing weight for the transaction that stopped a close, the
 *  signers whose signature on it already counts, and the account's known signers who haven't
 *  contributed yet - consumed by the multi-wallet-switch UI (issue #100) to let the user bring in
 *  another signer without re-deriving this state. Display only: the weight checks in `sign`
 *  re-evaluate the envelope itself. */
export interface SignatureStatus {
  requiredWeight: number;
  accumulatedWeight: number;
  contributed: AccountSigner[];
  remainingSigners: AccountSigner[];
  /** Why the round paused when it was not for weight alone: the wallet declined or did not
   *  answer, and the collected signatures were kept. Null on a plain weight pause. */
  notice: Notice | null;
}

/** The wallet itself refused or did not answer: neither changes the envelope or the account, so
 *  a partly signed round survives it. Only the typed decline (-4) counts, never a reading of the
 *  wallet's text. */
function walletStoppedSigning(err: unknown): boolean {
  return (
    err instanceof WalletSigningTimeoutError ||
    (err instanceof WalletSigningError && err.code === -4)
  );
}

/** A partly signed round past its upper time bound by this device's clock (or with none, which
 *  is never sent) can no longer land, so it is never resumed. */
function roundExpired(xdr: string, passphrase: string, now: number): boolean {
  const validUntil = submissionValidUntil(xdr, passphrase);
  return validUntil === null || validUntil * 1000 <= now;
}

async function keepDurably(owner: CloseOwner, submission: UnresolvedSubmission): Promise<boolean> {
  try {
    const sessionId = await ensureCloseSession(owner);
    return sessionId !== null && ownsStore(owner) && (await saveUnconfirmed(sessionId, submission));
  } catch (err) {
    console.error("[session] could not keep the unconfirmed hash:", err);
    return false;
  }
}

function assertStillOwns(owner: CloseOwner): void {
  if (!ownsStore(owner)) throw new UserFacingError(CLOSE_INTERRUPTED);
}

/** Remembers an unsettled transaction across a refresh, before it is sent: with the hash only in
 *  memory a refresh would walk around the hold, so a failed save stops the send. Clearing never
 *  stops anything: the transaction settled, and a stale record costs one extra lookup. Every write
 *  is for `owner`, and the store is touched only while it still holds that close. */
async function recordSubmission(
  owner: CloseOwner,
  submission: UnresolvedSubmission | null
): Promise<void> {
  const { setUnconfirmedSubmission } = useDemolishStore.getState();
  if (submission) {
    if (!(await keepDurably(owner, submission))) throw new UserFacingError(HASH_NOT_KEPT);
    setUnconfirmedSubmission(submission);
    return;
  }
  if (ownsStore(owner)) setUnconfirmedSubmission(null);
  try {
    await clearUnconfirmedFor(owner.network, owner.source);
  } catch (err) {
    console.error("[session] could not clear the unconfirmed hash:", err);
  }
}

/** Records a confirmed transaction in the saved close the run started with, never another one.
 *  It never stops the close: a failed write, or a record another tab dismissed, only shows a
 *  notice. Called after the store marked the transaction's steps. */
function recordProgress(
  owner: CloseOwner,
  recordId: string | null,
  covers: readonly string[],
  txHash: string
): void {
  const plan = ownsStore(owner) ? useDemolishStore.getState().executionPlan : null;
  const open = plan?.findIndex((s) => s.status !== "confirmed") ?? -1;
  const confirmation = confirmationOf(
    covers,
    txHash,
    plan ? (open === -1 ? plan.length : open) : null
  );
  const written = recordId ? recordConfirmed(recordId, confirmation) : Promise.resolve(false);
  void written
    .catch((err: unknown) => {
      console.error("[session] could not record the confirmed transaction:", err);
      return false;
    })
    .then((saved) => {
      if (!saved && ownsStore(owner)) useDemolishStore.getState().setProgressNotSaved(true);
    });
}

/** The close already completed: no later failure is set over it. */
function closeFinished(): boolean {
  return routeForPhase(useDemolishStore.getState().phase) === "complete";
}

/** What the signer's prompt is, for the progress line. */
function signingWait(signer: TransactionSigner): ProgressWait {
  if (signer instanceof WalletKitSigner) {
    return signer.walletId === WALLET_CONNECT_WALLET_ID ? "wallet-app" : "wallet";
  }
  if (signer instanceof HashXPreimageSigner) return "preimage";
  return "key";
}

export const PLAN_CHANGED_NOTICE: Notice = { key: "planChanged" };

/**
 * Drives a full close against the API: the browser fetches unsigned transactions round by
 * round, VERIFIES each one against the user's own choices before signing (the trust anchor),
 * signs via the given signer (co-signing the mediator forward payment when needed), submits
 * through the proxy, and marks the plan steps each transaction covers as confirmed. The
 * account state is re-read server-side every round, so an interrupted close resumes by
 * simply running again.
 */

export function useCloseExecution() {
  const network = useNetworkStore((s) => s.network);
  const sourceAddress = useDemolishStore((s) => s.sourceAddress);
  const destinationAddress = useDemolishStore((s) => s.destinationAddress);
  const memo = useDemolishStore((s) => s.memo);
  const memoType = useDemolishStore((s) => s.memoType);
  const markCoveredConfirmed = useDemolishStore((s) => s.markCoveredConfirmed);
  const markCoveredStatus = useDemolishStore((s) => s.markCoveredStatus);
  const setPhase = useDemolishStore((s) => s.setPhase);
  const setLastError = useDemolishStore((s) => s.setLastError);
  const discardPlan = useDemolishStore((s) => s.discardPlan);
  const clearPlanHash = useDemolishStore((s) => s.clearPlanHash);

  const [progress, setProgress] = useState<CloseProgress | null>(null);
  const [signatureStatus, setSignatureStatus] = useState<SignatureStatus | null>(null);
  // The transaction a wallet is asked to sign right now, shown beside its prompt; null otherwise.
  const [signingPrompt, setSigningPrompt] = useState<SigningPrompt | null>(null);
  const [retrySafe, setRetrySafe] = useState<boolean | null>(null);
  const [stillUnconfirmed, setStillUnconfirmed] = useState(false);
  // Whether the transaction in flight carries a preimage: refused or failed, it was still sent.
  const carriedPreimageRef = useRef(false);
  // Survives across separate run() calls on the same hook instance (unlike state, a ref
  // update doesn't itself trigger a re-render) so a second signer resumes onto the exact
  // partially-signed envelope the first signer left behind, instead of re-fetching and
  // discarding that signature.
  const pendingRoundRef = useRef<PendingRound | null>(null);
  // The signers and thresholds the current round is signed against. A round can remove signers
  // and lower thresholds, so it follows each round's own read and each confirmed transaction,
  // and survives a pause so a resumed round is judged against the same state.
  const signerStateRef = useRef<SignerState | null>(null);
  const signerStateForRef = useRef<string | null>(null);
  // Every verified signature collected for the paused round, by its pinned hash. The envelope
  // carries only the minimal set drawn from it.
  const cosignPoolRef = useRef<{ hash: string; pool: PoolSignature[] } | null>(null);
  // The pinned hash of the paused round whose envelope carries signatures merged from other
  // devices. Whatever run resumes that round checks it live first and looks up its inner hash.
  const mergedHashRef = useRef<string | null>(null);
  const [cosign, setCosign] = useState<CosignStatus | null>(null);
  const mergeConfirmation = useSyncExternalStore(
    subscribeMergeConfirmation,
    pendingMergeConfirmation,
    () => null
  );
  // The close whose merge was confirmed, as network, source, destination and memo. In memory
  // only, so a reloaded page asks again, and a resumed or retried round of the same close does not.
  const mergeConfirmedForRef = useRef<string | null>(null);
  // What a paused round shows, read when a run starts so a cancelled confirmation can put it back.
  const signatureStatusRef = useRef<SignatureStatus | null>(null);
  const cosignRef = useRef<CosignStatus | null>(null);
  useEffect(() => {
    signatureStatusRef.current = signatureStatus;
    cosignRef.current = cosign;
  }, [signatureStatus, cosign]);

  // Asked once per close, of the exact bytes verify() approved, before any signer or the network
  // sees them. Decided by what the transaction does, never by the plan steps it is said to cover.
  const confirmMergeIfMerging = useCallback(
    async (ask: {
      xdr: string;
      passphrase: string;
      owner: CloseOwner;
      network: string;
      source: string;
      destination: string;
      memo: ConfirmedMemo | null;
      action: MergeConfirmation["action"];
    }): Promise<void> => {
      const { xdr, passphrase, memo } = ask;
      if (!mergesAccount(xdr, passphrase, ask.source)) return;
      const key = [ask.network, ask.source, ask.destination, memo?.memoType, memo?.memo].join(":");
      if (mergeConfirmedForRef.current === key) return;
      const askedAt = Date.now();
      const confirmed = await askMergeConfirmation({
        account: ask.source,
        destination: ask.destination,
        memo: memoLine(memo),
        action: ask.action,
      });
      setProgress((current) => current && { ...current, since: Date.now() });
      assertStillOwns(ask.owner);
      if (!confirmed) throw new MergeConfirmationCancelled();
      mergeConfirmedForRef.current = key;
      // Only the time the confirmation itself took is held against it: a device clock that
      // already read the transaction as late when it was asked is left to the network, which
      // names a wrong clock when it refuses.
      const validUntil = submissionValidUntil(xdr, passphrase);
      const leftAt = (at: number): number =>
        validUntil === null ? Number.POSITIVE_INFINITY : validUntil * 1000 - at;
      if (
        leftAt(askedAt) >= MERGE_CONFIRM_MARGIN_MS &&
        leftAt(Date.now()) < MERGE_CONFIRM_MARGIN_MS
      ) {
        throw new UserFacingError(MERGE_CONFIRM_EXPIRED);
      }
    },
    []
  );

  const confirmMerge = useCallback(() => answerMergeConfirmation(true), []);
  const cancelMerge = useCallback(() => answerMergeConfirmation(false), []);
  // A page that goes away while asking leaves the run waiting on nobody: it is cancelled.
  useEffect(() => () => answerMergeConfirmation(false), []);

  // Moves the progress line to `wait`. The clock behind the elapsed line restarts only when what
  // is waited on changes, never on a re-render or a repeated report of the same wait.
  const showProgress = useCallback(
    (wait: ProgressWait | null, position: ProgressPosition | null = null): void => {
      setProgress((current) => {
        if (wait === null) return null;
        if (
          current?.wait === wait &&
          current.position?.n === position?.n &&
          current.position?.total === position?.total &&
          current.position?.atLeast === position?.atLeast
        ) {
          return current;
        }
        return { wait, position, since: Date.now() };
      });
    },
    []
  );

  const run = useCallback(
    // `signer` null re-reads the account and builds the next round without asking anyone to sign,
    // as after a pre-authorized transaction: every transaction needs weight 1 or more, so such a
    // run always pauses for a signer and can never submit anything.
    async (signer: TransactionSigner | null, options: RunOptions = {}): Promise<void> => {
      // One run per close: a page remounted mid-run has lost its own record of the first.
      if (useDemolishStore.getState().signingRun) return;
      if (!sourceAddress || !destinationAddress) {
        // Both guards below run before the try/catch that normally clears this pending
        // state on an unrelated failure - without clearing it here too, a paused
        // ("needs another signer") panel would stay stuck on screen forever with no
        // indication anything went wrong, since ExecutionWizard only renders `lastError`
        // once `signatureStatus` is cleared.
        pendingRoundRef.current = null;
        setSignatureStatus(null);
        setLastError({ key: "missingInputs" });
        setPhase("STEP_FAILED");
        return;
      }

      // A valid signer is any key the account actually recognizes - for a single-sig account
      // that's just the master key (itself listed in accountState.signers, per
      // apps/api/src/lib/stellar/account.ts), for a multisig account it's any co-signer.
      const snapshot = useDemolishStore.getState().accountState;
      const snapshotState: SignerState = {
        signers: snapshot?.signers ?? [],
        thresholds: snapshot?.thresholds ?? { low: 0, med: 1, high: 1 },
      };
      const stateFor = `${network}:${sourceAddress}`;
      if (signerStateForRef.current !== stateFor) {
        pendingRoundRef.current = null;
        signerStateRef.current = null;
        signerStateForRef.current = stateFor;
      }
      if (!signerStateRef.current) signerStateRef.current = snapshotState;
      const passphrase = NETWORK_PASSPHRASES[network];
      // A kept round that ran out of time is dropped before anyone is asked to sign it again.
      if (
        pendingRoundRef.current &&
        roundExpired(pendingRoundRef.current.xdr, passphrase, Date.now())
      ) {
        pendingRoundRef.current = null;
        setSignatureStatus(null);
        setLastError(PENDING_ROUND_EXPIRED);
        setPhase("STEP_FAILED");
        return;
      }
      const resuming = pendingRoundRef.current !== null;
      const knownSigners = (resuming ? signerStateRef.current : snapshotState).signers;
      if (signer && !knownSigners.some((s) => s.key === signer.publicKey)) {
        pendingRoundRef.current = null;
        setSignatureStatus(null);
        setLastError({
          key:
            resuming && snapshotState.signers.some((s) => s.key === signer.publicKey)
              ? "signerRemoved"
              : "signerUnknown",
        });
        setPhase("STEP_FAILED");
        return;
      }

      // The round this run resumes, and whether the wallet itself stopped signing that very
      // envelope: only then does the round survive the failure (see the catch below).
      const resumedRound = pendingRoundRef.current;
      const cosignedRound =
        resumedRound?.approvedHash !== undefined &&
        mergedHashRef.current === resumedRound.approvedHash
          ? resumedRound
          : null;
      // Set once the merged round reaches preparation, so only its own failure is looked up by
      // its inner hash; `liveCheckRefused` when the live read is what stopped it.
      let cosignedInFlight = false;
      let liveCheckRefused = false;
      let walletStoppedResume = false;
      const initialSignerState = signerStateRef.current;
      const roundSignerState = (): SignerState => signerStateRef.current ?? initialSignerState;
      // The network needs at least one matching signature even where a threshold is 0.
      const requiredFor = (tx: CloseTransaction): number =>
        Math.max(
          1,
          requiredSignatureWeight(
            intentFromXdr(tx.xdr, passphrase).operations,
            roundSignerState().thresholds
          )
        );
      // Read dispositions/selections live so a mid-flow re-decision is honored.
      const claimableBalanceSelections = useDemolishStore.getState().claimableBalanceSelections;
      const accountState = useDemolishStore.getState().accountState;
      const decisions = closeDecisions(
        useDemolishStore.getState(),
        sourceAddress,
        destinationAddress,
        (accountState?.sorobanTokens?.tokens ?? []).map((tk) => tk.contract)
      );
      // The set of assets the user themselves chose to add a trustline for, to claim an
      // otherwise-unreachable balance - verify()'s only basis for allowing a raised (non-
      // removal) change_trust op. Sourced from the user's own decisions, never the API.
      const claimTrustlineAssets = Object.entries(claimableBalanceSelections)
        .filter(([, selection]) => selection === "add_trustline_then_claim")
        .map(([balanceId]) => {
          const balance = useDemolishStore
            .getState()
            .accountState?.claimableBalances.find((b) => b.id === balanceId);
          return balance?.asset ?? null;
        })
        .filter((asset): asset is string => asset !== null);

      // Set with the check above, before any await, so a leave during the reads below clears it.
      useDemolishStore.getState().setSigningRun(true);
      setPhase("STEP_EXECUTING");
      // A retry starts with a clean list. A step left submitted keeps it: it may be on the ledger.
      useDemolishStore.getState().resetUnsettledSteps();
      const kept = {
        status: signatureStatusRef.current,
        cosign: cosignRef.current,
        error: useDemolishStore.getState().lastError,
      };
      setSignatureStatus(null);
      setCosign(null);
      setRetrySafe(true);
      setStillUnconfirmed(false);
      carriedPreimageRef.current = false;
      const flight = { stage: "before-submit" as CloseFailureStage };
      // The transaction the loop is on, for the steps it marks. Display only: nothing that is
      // verified, signed or sent is read from here.
      let inFlight: CloseTransaction | null = null;
      // Numbering for the progress line, counted across retries and resumes (see positionOf).
      let confirmedBefore: number | null = null;
      let confirmedInRun = 0;
      let position: ProgressPosition | null = null;
      const signerWait: ProgressWait = signer ? signingWait(signer) : "checking";
      // A submission left over from an earlier attempt is settled by runClose before anything
      // else. Confirmed, it reaches onResolved; failed, it is thrown; expired, it says nothing, so
      // the first event of the run is where it is known to have expired.
      // Read just before runClose, once the saved record below has been put in the store.
      let leftOver: UnresolvedSubmission | null = null;
      let leftOverOpen = false;
      const onProgressEvent = (event: CloseProgressEvent): void => {
        if (!ownsStore(owner)) return;
        const expired = leftOverOpen ? leftOver : null;
        if (expired) {
          leftOverOpen = false;
          // Expired without landing: those steps are waiting again, not sent.
          markCoveredStatus(expired.covers, expired.coversTargets, "pending");
        }
        const wait = waitOf(event, signerWait);
        if (!("txIndex" in event)) {
          position = null;
          showProgress(wait);
          return;
        }
        confirmedBefore ??= confirmedTransactions(useDemolishStore.getState().executionPlan);
        if (isConfirmation(event)) confirmedInRun += 1;
        position = positionOf(event, confirmedBefore, confirmedInRun);
        // A null wait (submitting) is said by prepare and submit below.
        if (wait !== null) showProgress(wait, position);
      };
      const owner = closeOwner(network, sourceAddress);
      // The memo and type the request asks for are the ones every transaction is verified against.
      const sentMemo = confirmedMemo(destinationAddress, network, memo, memoType);
      const confirmMergeOnce = (xdr: string, action: MergeConfirmation["action"]) =>
        confirmMergeIfMerging({
          xdr,
          passphrase,
          owner,
          network,
          source: sourceAddress,
          destination: destinationAddress,
          memo: sentMemo,
          action,
        });
      // Saved by an earlier page load: until it settles, this account signs nothing new.
      const recorded = await findUnresolved(network, sourceAddress);
      if (recorded?.unconfirmed && !useDemolishStore.getState().unconfirmedSubmission) {
        useDemolishStore.getState().setUnconfirmedSubmission(recorded.unconfirmed);
      }
      try {
        // Found here, before a signature or a sponsorship is spent on a send that could not start.
        const recordId = await ensureCloseSession(owner).catch(() => {
          throw new UserFacingError(HASH_NOT_KEPT);
        });
        leftOver = useDemolishStore.getState().unconfirmedSubmission;
        leftOverOpen = leftOver !== null;
        const { mergeConfirmed } = await runClose(
          {
            planHash: useDemolishStore.getState().planHash ?? undefined,
            getTransactions: async ({ planHash }) => {
              // Before every round, so a registry that changed since the review stops the close
              // between rounds, with nothing of the next one fetched or signed.
              const live = useDemolishStore.getState();
              const refused = refusedTransferAsset(
                live.assetDispositions,
                live.transferDestinations,
                network
              );
              if (refused !== null) throw new TransferDestinationRefusedError(refused);
              const batch = await fetchCloseTransactions(
                {
                  source: sourceAddress,
                  destination: destinationAddress,
                  decisions,
                  memo: sentMemo?.memo,
                  // The type checked on the plan page goes with the memo, so an id memo to an
                  // unlisted wallet is not sent as text. A listed exchange's type is checked again.
                  memoType:
                    sentMemo?.memoType === "text" || sentMemo?.memoType === "id"
                      ? sentMemo.memoType
                      : undefined,
                  planHash,
                },
                network
              );
              signerStateRef.current =
                parseRoundSignerState(batch.sourceAccount) ?? signerStateRef.current;
              return batch;
            },
            verify: (tx: CloseTransaction) => {
              inFlight = tx;
              return verifyCloseTransaction({
                unsignedXdr: tx.xdr,
                network,
                expected: {
                  source: sourceAddress,
                  destination: destinationAddress,
                  // The floor under the forwarded amount. Empty defaults fail closed: with no
                  // balance read, any forward is judged short rather than trusted.
                  nativeBalance: accountState?.nativeBalanceLumens ?? "0",
                  memo: sentMemo?.memo ?? null,
                  memoType: sentMemo?.memoType ?? null,
                  claimTrustlineAssets,
                  // Empty defaults fail closed: if account state somehow wasn't loaded by
                  // execution time, a set_options op touching any signer is rejected rather
                  // than trusted.
                  accountSigners: accountState?.signers ?? [],
                  accountThresholds: accountState?.thresholds ?? { low: 0, med: 1, high: 1 },
                  transfers: chosenTransfers(
                    useDemolishStore.getState().assetDispositions,
                    useDemolishStore.getState().transferDestinations,
                    accountState,
                    claimableBalanceSelections
                  ),
                  tokenTransfers: chosenTokenTransfers(
                    useDemolishStore.getState().assetDispositions,
                    useDemolishStore.getState().transferDestinations,
                    accountState
                  ),
                  classicConversions: chosenClassicConversions(
                    useDemolishStore.getState().assetDispositions,
                    useDemolishStore.getState().classicConversionFloors
                  ),
                  tokenConversions: chosenTokenConversions(
                    useDemolishStore.getState().assetDispositions,
                    useDemolishStore.getState().tokenConversionFloors,
                    accountState
                  ),
                  ...exitExpectations(accountState, network),
                  poolWithdrawals: poolWithdrawalExpectations(accountState),
                  sponsoredEntries: accountState?.sponsoredEntries ?? [],
                },
              });
            },
            // With no signer the bar is out of reach on purpose: such a run only reads and
            // pauses, and never submits, even a resumed envelope that already carries weight.
            // The one exception is the round merged from other devices, resumed for that.
            requiredWeight: (tx: CloseTransaction) =>
              signer || (options.cosignedResume === true && tx === cosignedRound?.tx)
                ? requiredFor(tx)
                : Number.POSITIVE_INFINITY,
            transactionHash: (xdr: string) =>
              toHex(TransactionBuilder.fromXdr(xdr, passphrase).hash()),
            sign: async (tx: CloseTransaction, xdr: string) => {
              assertStillOwns(owner);
              inFlight = tx;
              // Computed from the exact XDR verify() approved, before any signer touches it -
              // the anchor for the checks below. The hash covers only the transaction body
              // (source, ops, sequence, memo, fee), never signatures, so it stays valid
              // whether taken before or after signing.
              const approvedHash = toHex(TransactionBuilder.fromXdr(xdr, passphrase).hash());
              // On a fresh envelope this is 0. On a RESUMED envelope it already carries a
              // prior signer's contribution - captured here (not just "length === 0" on the
              // result) so a signer who does nothing, OR re-signs with a key that already
              // contributed, is caught below rather than silently passing. Weight, not raw
              // signature count: Transaction.sign() unconditionally appends a decorated
              // signature even for an already-used key (stellar-sdk doesn't dedupe), so a
              // same-key re-sign would still increase signature count while contributing
              // nothing new - evaluateSignatureContributions dedupes by signer key, so weight
              // only goes up when a signer that hadn't yet contributed actually does. Both
              // sides of the comparison below are evaluated against this one signer list.
              const roundSigners = roundSignerState().signers;
              const preSignContributions = evaluateSignatureContributions(
                xdr,
                passphrase,
                roundSigners
              );
              const preSignWeight = accumulatedWeight(preSignContributions);
              // A key the round no longer lists would add a signature the network refuses as
              // extra, so it is not asked to sign; the round pauses for a current signer.
              // With no signer at all, the round pauses the same way: nobody is asked.
              if (!signer) return { xdr, weight: preSignWeight };
              const ownSigner = roundSigners.find((s) => s.key === signer.publicKey);
              if (!ownSigner) return { xdr, weight: preSignWeight };
              assertPreimageRemovesItsSigner(xdr, passphrase, sourceAddress, signer.publicKey);
              await confirmMergeOnce(xdr, "sign");
              // The signer's own live check, at each signature of the run and not only at its
              // start: a wallet session that changed since stops here, before it is asked.
              await options.beforeSign?.();
              markCoveredStatus(tx.covers, tx.coversTargets, "signing");
              // A wallet shows its own prompt: the screen shows the same envelope beside it, by
              // the hash already taken from it, so the two can be compared.
              if (signer instanceof WalletKitSigner) {
                setSigningPrompt(signingPromptFor(signer.walletId, xdr, passphrase, approvedHash));
              }
              let signedXdr: string;
              try {
                signedXdr = await signer.sign(xdr, passphrase);
              } catch (err) {
                // Tagged here, and only for the wallet's own decline or timeout on the resumed
                // envelope: every check after signing, and a later transaction of this run,
                // still clears the round.
                if (
                  resumedRound !== null &&
                  tx === resumedRound.tx &&
                  xdr === resumedRound.xdr &&
                  walletStoppedSigning(err)
                ) {
                  walletStoppedResume = true;
                }
                throw err;
              } finally {
                setSigningPrompt(null);
              }

              // A connected wallet (WalletKitSigner) is a black box outside this app's trust
              // boundary - unlike SecretKeySigner, which signs by parsing this exact xdr and
              // re-serializing it (so its output can never diverge in body), an external signer
              // could in principle return a signature over a different transaction, or no
              // signature at all. Assert both before trusting the result any further.
              const signedTx = TransactionBuilder.fromXdr(signedXdr, passphrase);
              if (toHex(signedTx.hash()) !== approvedHash) {
                throw new UserFacingError(SIGNED_NOT_APPROVED);
              }

              // Evaluated after the hash check, so every signature counted here is over the
              // approved hash.
              const contributions = evaluateSignatureContributions(
                signedXdr,
                passphrase,
                roundSigners
              );
              // The new signature must be the named signer's own. Weight alone would accept a
              // wallet that reports no address and signs with another of the account's signer
              // keys, and the screen would count that signature as the named key's. Only ed25519
              // signers are held to this: a hash(x) signer is not a key that signs, and keeps the
              // preimage guard above and the weight check below. A call that also adds another
              // account key next to its own is accepted: both signatures are real and verified.
              const added = addedSigners(preSignContributions, contributions);
              if (
                ownSigner.type === "ed25519_public_key" &&
                !added.some((s) => s.key === ownSigner.key)
              ) {
                const signedWith = added.find((s) => s.type === "ed25519_public_key");
                if (signedWith) {
                  throw new WalletSignerMismatchError(
                    signer instanceof WalletKitSigner ? signer.walletId : null,
                    ownSigner.key,
                    signedWith.key
                  );
                }
                throw new UserFacingError(NO_NEW_SIGNATURE);
              }
              const weight = accumulatedWeight(contributions);
              if (weight <= preSignWeight) throw new UserFacingError(NO_NEW_SIGNATURE);
              return { xdr: signedXdr, weight };
            },
            prepare: async (tx: CloseTransaction, xdr: string) => {
              let finalXdr = xdr;
              // Signatures from other devices count only against the signers the account has
              // now: one could have changed them without using this transaction's sequence.
              if (tx === cosignedRound?.tx) {
                // Signed on other devices, so this is the last stop before it is sent.
                await confirmMergeOnce(xdr, "send");
                cosignedInFlight = true;
                showProgress("checking", position);
                const live = await readAccount(network, sourceAddress);
                const state = parseRoundSignerState(live);
                try {
                  if (!state)
                    throw new UserFacingError({
                      key: "cosignRefused",
                      params: { reason: COSIGN_REFUSED.signersChanged },
                    });
                  assertStillSignable({
                    envelopeXdr: xdr,
                    passphrase,
                    account: sourceAddress,
                    live: { sequence: live.sequence, ...state },
                  });
                } catch (refusal) {
                  liveCheckRefused = true;
                  throw refusal;
                }
              }
              carriedPreimageRef.current = evaluateSignatureContributions(
                xdr,
                passphrase,
                roundSignerState().signers
              ).some((c) => c.contributed && c.signer.type === "hash_x");
              assertMasterSignsSignerRemoval(xdr, passphrase, sourceAddress);

              // A merge through the shared mediator is one atomic transaction: the user
              // signed the merge; the backend co-signs the mediator's forward payment. It
              // cannot change destination or amount, so funds can never be diverted. Decided
              // from the bundled registry, as `verify()` decides it, never from the store: a
              // restored session can carry a stale value, and the store is for display.
              if (mediatorAllowedFor(destinationAddress, network) && tx.covers.includes("MERGE")) {
                showProgress("relay", position);
                // Defense-in-depth: the mediator may ONLY add its signature - assert it did not
                // alter the body, and that it actually added one, before submit.
                const approvedHash = toHex(TransactionBuilder.fromXdr(xdr, passphrase).hash());
                const preCosignCount = TransactionBuilder.fromXdr(xdr, passphrase).signatures
                  .length;
                const cosignedXdr = await requestMediatorCosignature(xdr, network);
                const cosigned = TransactionBuilder.fromXdr(cosignedXdr, passphrase);
                if (toHex(cosigned.hash()) !== approvedHash) {
                  throw new UserFacingError({ key: "cosignedMismatch" });
                }
                if (cosigned.signatures.length <= preCosignCount) {
                  throw new UserFacingError({ key: "relayNoSignature" });
                }
                finalXdr = cosignedXdr;
              }

              // The account cannot pay this transaction's own fee without dropping below its
              // reserve (architecture.md §8.1) - the API built it with fee zero and flagged it;
              // wrap it in a sponsored fee-bump envelope before submitting, done last, after
              // every signature the inner transaction needs (the user's own, and the mediator's
              // co-sign above, when both apply) - wrapping never touches the inner transaction,
              // but the inner transaction has to be complete before there is anything to wrap.
              if (tx.needsSponsoredFee) {
                showProgress("sponsor", position);
                const approved = TransactionBuilder.fromXdr(finalXdr, passphrase);
                const approvedHash = toHex(approved.hash());
                const approvedSignatureCount = approved.signatures.length;
                const sponsoredXdr = await requestFeeBumpSponsorship(finalXdr, network);
                const sponsored = TransactionBuilder.fromXdr(sponsoredXdr, passphrase);
                // Defense-in-depth, matching the mediator co-sign above: the sponsor may only
                // wrap the exact transaction it was handed and add its own signature over the
                // envelope - never alter what the inner transaction does. The hash check alone
                // only covers the transaction body (source, ops, sequence, memo, fee, timebounds)
                // - it says nothing about the inner transaction's own signatures, which the hash
                // never covers - so the signature count is checked separately to catch a sponsor
                // that reconstructs the same body but drops the signatures already on it.
                if (!(sponsored instanceof FeeBumpTransaction)) {
                  throw new UserFacingError({ key: "sponsorNoFeeBump" });
                }
                if (toHex(sponsored.innerTransaction.hash()) !== approvedHash) {
                  throw new UserFacingError({ key: "sponsoredMismatch" });
                }
                if (sponsored.innerTransaction.signatures.length < approvedSignatureCount) {
                  throw new UserFacingError({ key: "sponsorDroppedSignature" });
                }
                if (sponsored.signatures.length === 0) {
                  throw new UserFacingError({ key: "sponsorNoSignature" });
                }
                finalXdr = sponsoredXdr;
              }

              // A transaction with no end could land at any time, so it could never be given up on.
              if (submissionValidUntil(finalXdr, passphrase) === null) {
                throw new UserFacingError({ key: "noTimeLimit" });
              }
              return finalXdr;
            },
            submit: async (tx: CloseTransaction, xdr: string) => {
              assertStillOwns(owner);
              showProgress("network", position);
              flight.stage = "submitted";
              markCoveredStatus(tx.covers, tx.coversTargets, "submitted");
              const { txHash } = await submitViaApi(xdr, network);
              return txHash;
            },
            reconcile: {
              hashOf: (xdr) => submissionHash(xdr, passphrase),
              closesAccount: (xdr) => mergesAccount(xdr, passphrase, sourceAddress),
              validUntil: (xdr) => submissionValidUntil(xdr, passphrase),
              lookup: (hash) => lookupViaApi(hash, network),
              onSubmission: (submission) => recordSubmission(owner, submission),
              unresolved: leftOver ?? undefined,
              onResolved: (submission) => {
                leftOverOpen = false;
                if (ownsStore(owner)) {
                  clearPlanHash();
                  markCoveredConfirmed(
                    submission.covers,
                    submission.hash,
                    submission.needsSponsoredFee,
                    submission.coversTargets
                  );
                }
                recordProgress(owner, recordId, submission.covers, submission.hash);
              },
            },
            onConfirmed: (tx, hash) => {
              if (ownsStore(owner)) {
                carriedPreimageRef.current = false;
                cosignedInFlight = false;
                clearPlanHash();
                markCoveredConfirmed(tx.covers, hash, tx.needsSponsoredFee, tx.coversTargets);
                // A step the API named but the confirmed envelope did not carry out (a merge
                // the client did not parse) is not confirmed, and no longer in flight.
                if (inFlight) markCoveredStatus(inFlight.covers, inFlight.coversTargets, "pending");
                inFlight = null;
                signerStateRef.current = applyConfirmedTransaction(
                  roundSignerState(),
                  tx.xdr,
                  passphrase,
                  intentFromXdr(tx.xdr, passphrase).operations,
                  sourceAddress
                );
                if (tx.covers.includes("MERGE") || tx.covers.includes("CLOSE_ACCOUNT")) {
                  notifyStatsRefresh();
                }
                flight.stage = "before-submit";
              }
              recordProgress(owner, recordId, tx.covers, hash);
            },
            onProgressEvent,
          },
          pendingRoundRef.current ?? undefined
        );
        if (!ownsStore(owner)) return;
        pendingRoundRef.current = null; // full success - nothing left to resume
        signerStateRef.current = null;
        signerStateForRef.current = null;
        if (mergeConfirmed) {
          setPhase("COMPLETE");
        } else if (!closeFinished()) {
          setLastError(NO_MERGE_CONFIRMED);
          setPhase("STEP_FAILED");
        }
      } catch (err) {
        // The store holds another account now: nothing of this run belongs on its screen.
        if (!ownsStore(owner)) return;
        // Cancelled before anything was signed: back to the wizard, a kept round still kept.
        if (err instanceof MergeConfirmationCancelled) {
          if (pendingRoundRef.current !== null && kept.status !== null) {
            setSignatureStatus(kept.status);
            setCosign(kept.cosign);
            setLastError(kept.error);
            setPhase("STEP_FAILED");
          } else {
            setLastError(null);
            setPhase("STEP_EXECUTING");
          }
          return;
        }
        // The close completed meanwhile (a pre-authorized merge): a failure no longer applies.
        if (closeFinished()) return;
        // The transaction that stopped the run. A failure found by hash names its own, which may
        // be a left-over from an earlier attempt that this run never verified.
        const stopped: Pick<CloseTransaction, "covers" | "coversTargets"> | null =
          err instanceof CloseTransactionFailedError
            ? err.submission
            : (inFlight as CloseTransaction | null);
        // Paused for another signer, not failed: the panel below the steps says what is needed,
        // and the next run resumes this exact envelope.
        const pauseFor = (pending: PendingRound, notice: Notice | null): void => {
          markCoveredStatus(pending.tx.covers, pending.tx.coversTargets, "pending");
          pendingRoundRef.current = pending;
          const contributions = evaluateSignatureContributions(
            pending.xdr,
            passphrase,
            roundSignerState().signers
          );
          setSignatureStatus({
            requiredWeight: pending.requiredWeight,
            accumulatedWeight: pending.accumulatedWeight,
            contributed: contributions.filter((c) => c.contributed).map((c) => c.signer),
            remainingSigners: contributions.filter((c) => !c.contributed).map((c) => c.signer),
            notice,
          });
          setLastError(
            notice ?? {
              key: "weightNeeded",
              params: { weight: Math.max(0, pending.requiredWeight - pending.accumulatedWeight) },
            }
          );
          setPhase("STEP_FAILED");
          if (cosignPoolRef.current?.hash !== pending.approvedHash) cosignPoolRef.current = null;
          if (mergedHashRef.current !== pending.approvedHash) mergedHashRef.current = null;
          setCosign({
            export: cosignExport({
              round: pending,
              network,
              account: sourceAddress,
              signers: roundSignerState().signers,
              passphrase,
              nowSeconds: Math.floor(Date.now() / 1000),
            }),
            collectedWeight: pending.accumulatedWeight,
            ready: false,
          });
        };
        // A round signed on other devices can be submitted by anyone holding its signatures, and
        // without the fee bump, under its inner hash: that hash is looked up before reporting,
        // also when the live read found its sequence number already used.
        if (
          cosignedInFlight &&
          cosignedRound?.approvedHash !== undefined &&
          (liveCheckRefused ||
            err instanceof CloseTransactionFailedError ||
            err instanceof CloseOutcomeUnknownError ||
            (flight.stage === "submitted" && isSubmitRefused(err)))
        ) {
          const inner = cosignedRound.approvedHash;
          const found = await lookupViaApi(inner, network).catch(() => null);
          if (found?.hash === inner && found.status === "confirmed") {
            await recordSubmission(owner, null);
            if (!ownsStore(owner)) return;
            const tx = cosignedRound.tx;
            clearPlanHash();
            markCoveredConfirmed(tx.covers, inner, tx.needsSponsoredFee, tx.coversTargets);
            recordProgress(owner, useDemolishStore.getState().sessionId, tx.covers, inner);
            signerStateRef.current = applyConfirmedTransaction(
              roundSignerState(),
              tx.xdr,
              passphrase,
              intentFromXdr(tx.xdr, passphrase).operations,
              sourceAddress
            );
            pendingRoundRef.current = null;
            cosignPoolRef.current = null;
            mergedHashRef.current = null;
            setSignatureStatus(null);
            setLastError(null);
            setPhase("STEP_EXECUTING");
            return;
          }
        }
        if (err instanceof InsufficientSignatureWeightError) {
          // The weight the transaction really needs, also after a run with no signer.
          pauseFor({ ...err.pending, requiredWeight: requiredFor(err.pending.tx) }, null);
          return;
        }
        if (
          err instanceof CloseOutcomeUnknownError ||
          useDemolishStore.getState().unconfirmedSubmission
        ) {
          pendingRoundRef.current = null;
          setSignatureStatus(null);
          setLastError(null);
          setPhase("STEP_UNCONFIRMED");
          return;
        }
        // The wallet declined or did not answer on the resumed envelope: neither changes the
        // envelope or the account, so the signatures already on it are kept for the next attempt,
        // which signs and checks it like any resume. One already past its time limit is not.
        if (
          walletStoppedResume &&
          resumedRound !== null &&
          !roundExpired(resumedRound.xdr, passphrase, Date.now())
        ) {
          pauseFor(
            resumedRound,
            err instanceof WalletSigningTimeoutError ? KEPT_ROUND_TIMED_OUT : KEPT_ROUND_DECLINED
          );
          return;
        }
        if (err instanceof CloseStateChangedError) {
          pendingRoundRef.current = null;
          signerStateRef.current = null;
          signerStateForRef.current = null;
          setSignatureStatus(null);
          discardPlan(PLAN_CHANGED_NOTICE);
          return;
        }
        if (err instanceof TransferDestinationRefusedError) {
          pendingRoundRef.current = null;
          setSignatureStatus(null);
          discardPlan({ key: "transferDestinationRefused" });
          return;
        }
        // A non-weight failure (network error, verify rejection) invalidates any resumable
        // state - retrying should start clean, not silently reuse a possibly-stale envelope.
        // Clearing signatureStatus too ensures the UI falls through to the "failed" branch
        // (which renders lastError) instead of re-rendering the "pending more signatures"
        // panel with no explanation of what went wrong.
        pendingRoundRef.current = null;
        setSignatureStatus(null);
        const failedAt: CloseFailureStage =
          err instanceof CloseTransactionFailedError ||
          (flight.stage === "submitted" && isSubmitRefused(err))
            ? "refused"
            : flight.stage;
        const carried = carriedPreimageRef.current;
        // A refusal of a transaction this device's clock already called expired: a clock set
        // wrong makes every transaction look that way, and the network refuses it as tx_too_late.
        const validUntil =
          err instanceof CloseTransactionFailedError
            ? err.submission.validUntil
            : inFlight
              ? submissionValidUntil((inFlight as CloseTransaction).xdr, passphrase)
              : null;
        const clockPastExpiry =
          failedAt === "refused" && validUntil !== null && Date.now() > validUntil * 1000;
        const message = closeFailureMessage(
          err,
          failedAt,
          useDemolishStore.getState().executionPlan,
          carried,
          clockPastExpiry
        );
        // Sent and not refused, the transaction may still land: its steps stay submitted, never
        // failed. Every other stage is a transaction that did not, or will not, take effect.
        if (stopped && failedAt !== "submitted") {
          markCoveredStatus(
            stopped.covers,
            stopped.coversTargets,
            "failed",
            noticeText(message, "en")
          );
        }
        setRetrySafe(closeRetryIsSafe(err, failedAt, carried));
        setLastError(message, requestIdOf(err));
        setPhase("STEP_FAILED");
      } finally {
        showProgress(null);
        if (ownsStore(owner)) useDemolishStore.getState().setSigningRun(false);
      }
    },
    [
      network,
      sourceAddress,
      destinationAddress,
      memo,
      memoType,
      markCoveredConfirmed,
      markCoveredStatus,
      showProgress,
      setPhase,
      setLastError,
      discardPlan,
      clearPlanHash,
      confirmMergeIfMerging,
    ]
  );

  // Settles the unknown transaction by its hash alone: nothing is signed or sent, so a check can
  // never change what happens on the ledger.
  const checkUnconfirmed = useCallback(async (): Promise<void> => {
    const {
      unconfirmedSubmission: submission,
      sourceAddress: source,
      sessionId,
    } = useDemolishStore.getState();
    if (!submission || !source) return;
    const owner = closeOwner(network, source);
    showProgress("checking");
    setStillUnconfirmed(false);
    const settled = await resolveSubmission(submission, (hash) => lookupViaApi(hash, network));
    showProgress(null);
    if (settled.outcome === "unknown") {
      setStillUnconfirmed(ownsStore(owner));
      return;
    }
    await recordSubmission(owner, null);
    if (!ownsStore(owner)) return;
    if (settled.outcome === "expired") {
      markCoveredStatus(submission.covers, submission.coversTargets, "pending");
      setPhase("STEP_EXECUTING");
      return;
    }
    if (settled.outcome === "failed") {
      const carried = carriedPreimageRef.current;
      const failure = new CloseTransactionFailedError(submission, settled.message);
      markCoveredStatus(submission.covers, submission.coversTargets, "failed");
      setRetrySafe(closeRetryIsSafe(failure, "refused", carried));
      setLastError(
        closeFailureMessage(failure, "refused", useDemolishStore.getState().executionPlan, carried)
      );
      setPhase("STEP_FAILED");
      return;
    }
    clearPlanHash();
    markCoveredConfirmed(
      submission.covers,
      submission.hash,
      submission.needsSponsoredFee,
      submission.coversTargets
    );
    recordProgress(owner, sessionId, submission.covers, submission.hash);
    if (submissionClosesAccount(submission)) {
      notifyStatsRefresh();
      setPhase("COMPLETE");
    } else {
      setPhase("STEP_EXECUTING");
    }
  }, [
    network,
    markCoveredConfirmed,
    markCoveredStatus,
    showProgress,
    setPhase,
    setLastError,
    clearPlanHash,
  ]);

  // Satisfies a pre-auth-tx signer: unlike every other signing path, the transaction here was
  // never built by the API - it's the user's own, already-fully-authorized transaction, whose
  // hash IS the signer's key (see docs on verifyPreAuthTxHash). It cannot be merged onto
  // whatever the round loop currently has pending (different sequence number/operations each
  // round), so it bypasses close-engine.ts entirely and goes straight to /submit. It does not
  // touch signatureStatus or start a run itself: the caller continues the close afterward with
  // `run`, which re-reads the account, so any work this submission completed is simply absent
  // from the next round. A partly signed round survives it unless the submission provably used
  // up that round's sequence number, and a submission that merged the account completes the
  // close here.
  const submitPreAuthTransaction = useCallback(
    async (signer: AccountSigner, xdr: string): Promise<PreAuthSubmission> => {
      if (!sourceAddress || !destinationAddress) {
        throw new UserFacingError({ key: "missingInputs" });
      }

      const passphrase = NETWORK_PASSPHRASES[network];
      verifyPreAuthTxHash(xdr, passphrase, signer.key);
      const sentMemo = confirmedMemo(destinationAddress, network, memo, memoType);

      const claimableBalanceSelections = useDemolishStore.getState().claimableBalanceSelections;
      const accountState = useDemolishStore.getState().accountState;
      const claimTrustlineAssets = Object.entries(claimableBalanceSelections)
        .filter(([, selection]) => selection === "add_trustline_then_claim")
        .map(([balanceId]) => {
          const balance = useDemolishStore
            .getState()
            .accountState?.claimableBalances.find((b) => b.id === balanceId);
          return balance?.asset ?? null;
        })
        .filter((asset): asset is string => asset !== null);

      // Every assertCloseIntent check is a self-contained structural assertion (only removals,
      // no signer added/empowered, merge only to an allowed destination, memo integrity, no
      // unrecognized op) rather than a comparison against a per-step "expected operation list"
      // the API would otherwise supply - so all of them apply unmodified to a transaction the
      // API never built. What this cannot check is the transaction's PROVENANCE (whether the
      // user really authorized it, on purpose, for this close) - that's why this path also
      // requires the persistent UI warning, not a code-level check.
      verifyCloseTransaction({
        unsignedXdr: xdr,
        preAuthorized: true,
        network,
        expected: {
          source: sourceAddress,
          destination: destinationAddress,
          nativeBalance: accountState?.nativeBalanceLumens ?? "0",
          memo: sentMemo?.memo ?? null,
          memoType: sentMemo?.memoType ?? null,
          claimTrustlineAssets,
          accountSigners: accountState?.signers ?? [],
          accountThresholds: accountState?.thresholds ?? { low: 0, med: 1, high: 1 },
          transfers: chosenTransfers(
            useDemolishStore.getState().assetDispositions,
            useDemolishStore.getState().transferDestinations,
            accountState,
            claimableBalanceSelections
          ),
          tokenTransfers: chosenTokenTransfers(
            useDemolishStore.getState().assetDispositions,
            useDemolishStore.getState().transferDestinations,
            accountState
          ),
          classicConversions: chosenClassicConversions(
            useDemolishStore.getState().assetDispositions,
            useDemolishStore.getState().classicConversionFloors
          ),
          tokenConversions: chosenTokenConversions(
            useDemolishStore.getState().assetDispositions,
            useDemolishStore.getState().tokenConversionFloors,
            accountState
          ),
          ...exitExpectations(accountState, network),
          poolWithdrawals: poolWithdrawalExpectations(accountState),
          sponsoredEntries: accountState?.sponsoredEntries ?? [],
        },
      });

      const owner = closeOwner(network, sourceAddress);
      // Sent with no signature of this device, so this is the last stop before the merge goes.
      await confirmMergeIfMerging({
        xdr,
        passphrase,
        owner,
        network,
        source: sourceAddress,
        destination: destinationAddress,
        memo: sentMemo,
        action: "send",
      });

      // The hash of the exact envelope pasted and verified, computed here, as every confirmed
      // hash of the close is. Its outcome is only ever settled by this hash.
      const hash = submissionHash(xdr, passphrase);
      const covered = stepsCoveredBy(xdr, passphrase, sourceAddress);
      // Kept like any submission of the close while its outcome is open: with the steps that need
      // no target (a record holds one target list for all its steps; the rest are read again).
      const submission: UnresolvedSubmission = {
        hash,
        covers: [...new Set(covered.filter((s) => !s.target).map((s) => s.type))],
        validUntil: submissionValidUntil(xdr, passphrase),
      };
      const unsettled = new UserFacingError({ key: "mayBeOnNetwork", params: { hash } });
      // A run of the close and this submission never overlap: each holds the store's one flag.
      if (useDemolishStore.getState().signingRun) {
        throw new UserFacingError({ key: "stepStillRunning" });
      }
      useDemolishStore.getState().setSigningRun(true);
      try {
        // Saved before it is sent, so a refresh or a lost answer still holds new signing until
        // the hash settles (Check again), as for every other transaction of the close.
        await recordSubmission(owner, submission);
        let reported: string;
        try {
          ({ txHash: reported } = await submitViaApi(xdr, network));
        } catch (err) {
          if (isSubmitRefused(err)) {
            await recordSubmission(owner, null);
            throw err;
          }
          if (ownsStore(owner)) setPhase("STEP_UNCONFIRMED");
          throw unsettled;
        }
        // The store may hold another account by now: nothing of this one is written into it.
        if (!ownsStore(owner)) throw new UserFacingError(CLOSE_INTERRUPTED);
        // As in the engine, a hash the API answers with is compared and never adopted: an answer
        // for another transaction confirms nothing, so the outcome is left to Check again.
        if (reported !== hash) {
          setPhase("STEP_UNCONFIRMED");
          throw unsettled;
        }
        await recordSubmission(owner, null);
        if (!ownsStore(owner)) throw new UserFacingError(CLOSE_INTERRUPTED);
        useDemolishStore.getState().clearPlanHash();
        if (signerStateRef.current && signerStateForRef.current === `${network}:${sourceAddress}`) {
          signerStateRef.current = applyConfirmedTransaction(
            signerStateRef.current,
            xdr,
            passphrase,
            intentFromXdr(xdr, passphrase).operations,
            sourceAddress
          );
        }
        // A partly signed round is kept unless this transaction provably used up its sequence
        // number: same source account, and a sequence at or past the round's. Such a round can
        // never land, so resuming it would only ask the next signer for a dead transaction.
        const pending = pendingRoundRef.current;
        if (pending && consumesSequenceOf(xdr, pending.xdr, passphrase)) {
          pendingRoundRef.current = null;
        }
        // Every step its operations carried out, each one only for its own asset or contract.
        for (const step of covered) {
          markCoveredConfirmed([step.type], hash, false, step.target ? [step.target] : undefined);
        }
        const coveredTypes = [...new Set(covered.map((s) => s.type))];
        recordProgress(owner, useDemolishStore.getState().sessionId, coveredTypes, hash);
        // A pre-authorized merge of the account closes it: judged from its own operations.
        if (mergesAccount(xdr, passphrase, sourceAddress)) {
          pendingRoundRef.current = null;
          notifyStatsRefresh();
          setPhase("COMPLETE");
          return { hash, closedAccount: true };
        }
        return { hash, closedAccount: false };
      } finally {
        if (ownsStore(owner)) useDemolishStore.getState().setSigningRun(false);
      }
    },
    [
      network,
      sourceAddress,
      destinationAddress,
      memo,
      memoType,
      markCoveredConfirmed,
      setPhase,
      confirmMergeIfMerging,
    ]
  );

  // Adds the signatures of a response to the paused round. Returns why it was refused, or null.
  const importCosignResponse = useCallback(
    (text: string): Notice | null => {
      const round = pendingRoundRef.current;
      const state = signerStateRef.current;
      if (!round?.approvedHash || !state || !sourceAddress) {
        return { key: "noPausedStep" };
      }
      if (useDemolishStore.getState().signingRun) {
        return { key: "stepRunning" };
      }
      const passphrase = NETWORK_PASSPHRASES[network];
      if (roundExpired(round.xdr, passphrase, Date.now())) return PENDING_ROUND_EXPIRED;
      try {
        const artifact = parseCosignArtifact(text, "response");
        const held =
          cosignPoolRef.current?.hash === round.approvedHash
            ? cosignPoolRef.current.pool
            : roundSignatures(round, state.signers, passphrase);
        const added = verifyResponse({
          artifact,
          round,
          network,
          account: sourceAddress,
          signers: state.signers,
          passphrase,
          pool: held,
        });
        const pool = [...held, ...added];
        const set = minimalSignatureSet(pool, round.requiredWeight, [sourceAddress]);
        cosignPoolRef.current = { hash: round.approvedHash, pool };
        let collectedWeight = pool.reduce((sum, s) => sum + s.weight, 0);
        if (set) {
          const merged = envelopeWith(
            round.xdr,
            set.map((s) => s.signature)
          );
          const contributions = evaluateSignatureContributions(merged, passphrase, state.signers);
          collectedWeight = accumulatedWeight(contributions);
          pendingRoundRef.current = { ...round, xdr: merged, accumulatedWeight: collectedWeight };
          mergedHashRef.current = round.approvedHash;
          setSignatureStatus(
            (current) =>
              current && {
                ...current,
                accumulatedWeight: collectedWeight,
                contributed: contributions.filter((c) => c.contributed).map((c) => c.signer),
                remainingSigners: contributions.filter((c) => !c.contributed).map((c) => c.signer),
              }
          );
        }
        setCosign(
          (current) =>
            current && {
              ...current,
              collectedWeight,
              ready: set !== null && collectedWeight >= round.requiredWeight,
            }
        );
        return null;
      } catch (err) {
        if (err instanceof UserFacingError) return err.notice;
        console.error("[cosign] could not read the response:", err);
        return { key: "responseUnreadable" };
      }
    },
    [network, sourceAddress]
  );

  // Drops the paused round and what was collected for it, before it is built again.
  const discardCosignRound = useCallback((): void => {
    pendingRoundRef.current = null;
    cosignPoolRef.current = null;
    mergedHashRef.current = null;
    setSignatureStatus(null);
    setCosign(null);
  }, []);

  return {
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
  };
}
