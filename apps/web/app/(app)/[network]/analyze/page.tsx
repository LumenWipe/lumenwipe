"use client";

import { use, useEffect, useRef, useState, useCallback } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Loader2, AlertTriangle, ArrowLeft } from "lucide-react";
import Link from "next/link";
import type { PlanResponse } from "@lumenwipe/sdk";
import type { ExitPayoutEstimate } from "@lumenwipe/types";
import type { Network } from "@/config/networks";
import type { AccountState } from "@/types/account";
import type { PlanBlocker } from "@/types/plan";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import { fetchClosePlan } from "@/lib/api/close-client";
import { loadAnalysis, readAccount, type ClaimAnswers } from "@/lib/api/analyze-client";
import { claimAskedAhead, type AnswersAhead } from "@/lib/api/ask-ahead";
import type { BusyRetryOptions } from "@/lib/api/busy-retry";
import { useBusyWait } from "@/hooks/useBusyWait";
import BusyRetryNotice from "@/components/plan/BusyRetryNotice";
import {
  claimAnswersKey,
  claimableSelectionsToDecisions,
  defiPositionsAcknowledgementToDecisions,
  issuerSupplyAcknowledgementToDecisions,
  discoveredTokensToDecisions,
  positionsLeftBehindToDecisions,
} from "@/lib/api/close-decisions";
import {
  defaultTransferDecisions,
  defaultTransfersKey,
  settleDefaultsFrom,
} from "@/lib/plan/default-transfer";
import { loadServedRegistry } from "@/lib/exchange-registry";
import {
  decisionPointsToClaimableBalances,
  decisionPointsToConversions,
  exitPayoutsOf,
  planFeeStroopsOf,
  decisionPointsToLeavablePositions,
  type AssetConvertibility,
  type ClaimableBalanceDecision,
  type LeavablePosition,
} from "@/lib/api/plan-adapters";
import PlanView from "@/components/plan/PlanView";
import ResumedCloseNotice from "@/components/plan/ResumedCloseNotice";
import OtherCloseNotice from "@/components/plan/OtherCloseNotice";
import RecentCloseActivityNotice from "@/components/plan/RecentCloseActivityNotice";
import { adoptSavedClose } from "@/lib/session/resume";
import { clearRecordsOfGoneAccount } from "@/lib/session/recovery";
import StatusMessage from "@/components/a11y/StatusMessage";
import { useFocusOnMount } from "@/hooks/useFocusOnMount";
import { useKeepDecisions } from "@/hooks/useKeepDecisions";
import { usePageAhead } from "@/hooks/usePageAhead";
import { readDecisions, type DecisionSnapshot } from "@/lib/session/decision-snapshot";
import {
  holdsNoDecisions,
  restoreAssetDecisions,
  restoreInputs,
  snapshotOfSaved,
} from "@/lib/session/restore-decisions";
import {
  CHOICES_RESTORED,
  CLOSE_CHOICES_RESTORED,
  CONFIRMATIONS_ASKED_AGAIN,
  changedAssetsNotice,
  choicesResetNotice,
  ANALYZE_STATE_CHANGED,
  GONE_RECORD_CLEARED,
  isAccountGone,
  isStateChanged,
  toUserMessage,
  isPlanSuperseded,
} from "@/lib/utils/user-error";
import { blockersWithholdingAssets } from "@/lib/plan/resolvable-blockers";
import { convertFloorOf } from "@/lib/plan/asset-resolution";
import { REPLAN_DELAY_MS } from "@/lib/plan/replan-delay";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/callout";
import type { Locale } from "@/lib/i18n/locale";
import { appLocale } from "@/lib/i18n/app-locale";
import { useLocale } from "@/lib/i18n/locale-context";
import { noticeText, type Notice } from "@/lib/i18n/notice";
import { relocalizesOnSwitch } from "@/lib/plan/relocalize";
import { ANALYZE, type AnalyzeStatus } from "@/lib/i18n/messages/app/analyze";

/** Everything a plan request is answering. A change re-plans; the account is not read again. */
function planAnswersKey(state: ReturnType<typeof useDemolishStore.getState>): string {
  return [
    claimAnswersKey(state.claimableBalanceSelections),
    state.defiPositionsAcknowledgedFor,
    state.issuerSupplyAcknowledgedFor,
    state.positionsLeftBehind.join(","),
    defaultTransfersKey(state.transferDefaults),
  ].join("#");
}

function planFailureText(err: unknown): Notice {
  return isStateChanged(err) ? ANALYZE_STATE_CHANGED : toUserMessage(err, "analyze");
}

/** How an asset is named in a notice: its code, or a token's symbol. */
function assetName(account: AccountState, asset: string): string {
  const token = account.sorobanTokens?.tokens.find((t) => t.contract === asset);
  if (token) return token.symbol ?? `${asset.slice(0, 4)}...${asset.slice(-4)}`;
  return asset.split(":")[0] ?? asset;
}

export default function AnalyzePage({ params }: { params: Promise<{ network: Network }> }) {
  const { network: routeNetwork } = use(params);
  const router = useRouter();
  const searchParams = useSearchParams();
  const locale = useLocale();
  const T = ANALYZE[locale].page;

  const source = searchParams.get("source");

  const { setAccountState, sourceAddress, planChangedNotice, resumedClose } = useDemolishStore();
  // A reload starts on the default network until the layout syncs it, and that sync resets the
  // store: restoring before it would be undone.
  const networkReady = useNetworkStore((s) => s.network) === routeNetwork;
  const answersKey = useDemolishStore(planAnswersKey);

  const [account, setAccount] = useState<AccountState | null>(null);
  const [conversions, setConversions] = useState<AssetConvertibility[]>([]);
  const [claimableBalanceDecisions, setClaimableBalanceDecisions] = useState<
    ClaimableBalanceDecision[]
  >([]);
  const [leavablePositions, setLeavablePositions] = useState<LeavablePosition[]>([]);
  const [blockers, setBlockers] = useState<PlanBlocker[]>([]);
  const [planFeeStroops, setPlanFeeStroops] = useState<string | null>(null);
  const [exitPayouts, setExitPayouts] = useState<ExitPayoutEstimate | null>(null);
  const [loading, setLoading] = useState(true);
  // Kept apart from `loading`, which swaps the whole page for a spinner. Answering a claim
  // re-plans, and blanking the page under someone who just clicked a radio button loses their
  // scroll position and reads as a crash. The panel's own refresh indicator is enough.
  const [replanning, setReplanning] = useState(false);
  const [error, setError] = useState<Notice | null>(null);
  // Which plan request failed after a plan was already on screen: that plan may not answer the
  // latest choices, so it is not reviewed until a retry succeeds.
  const [staleFrom, setStaleFrom] = useState<"replan" | "reload" | null>(null);
  const [status, setStatus] = useState<AnalyzeStatus | null>(null);
  const [changedAssets, setChangedAssets] = useState<string[]>([]);
  const [goneRecordCleared, setGoneRecordCleared] = useState(false);
  const [askedAgain, setAskedAgain] = useState(false);
  // Taken from the store once and cleared there, so it belongs to this visit and is not shown
  // again on the next page.
  const [reloadNotice, setReloadNotice] = useState(() => useDemolishStore.getState().reloadNotice);
  useEffect(() => {
    useDemolishStore.getState().setReloadNotice(null);
  }, []);
  const [keeping, setKeeping] = useState(false);
  // Asset answers wait for the fresh read: one is put back only for an asset it still describes.
  // `fromRecord` when they came from a resumed close's record rather than this tab.
  const pendingRestore = useRef<{ snapshot: DecisionSnapshot; fromRecord: boolean } | null>(null);
  // Only the first load of a source moves focus; a re-plan must not pull it off the control
  // the user just answered.
  const headingRef = useFocusOnMount<HTMLHeadingElement>(!loading && account !== null);

  const effectiveSource = source ?? sourceAddress;
  // Both refs are per SOURCE, not per mount: navigating to a different account must show the
  // full-page load state again instead of the previous account's plan, briefly gated by the
  // new account's data.
  const loadedSource = useRef<string | null>(null);
  // Monotonic guard for overlapping re-plans. Answering two claim cards quickly starts two
  // fetches; without this, whichever response lands LAST wins the screen - which can be the
  // plan for the abandoned answers, on the consent surface of an irreversible close. Only the
  // newest request may write state.
  const fetchSeq = useRef(0);

  // Apart from fetchSeq: a re-plan replaces the plan a refresh was fetching, not its account.
  const accountSeq = useRef(0);
  // Null until an account is on screen: a failed first read has nothing to re-plan.
  const knownTokens = useRef<string[] | null>(null);
  const plannedAnswers = useRef<string | null>(null);
  // The language the latest plan was asked for in: its blockers and cards read in it.
  const askedLocale = useRef<Locale | null>(null);
  const replanInFlight = useRef(false);
  // When an answer last changed the plan, and whether one is waiting out the pause after it.
  const answeredAt = useRef(-Infinity);
  const replanDue = useRef(false);
  const readTarget = useRef<string | null>(null);
  const { seconds: busySeconds, reporter, stopSignal, stop: stopWaiting } = useBusyWait();
  // A newer request of the same kind ends the older one's wait for a busy service. A re-plan
  // leaves a reload's alone: that reload still reads the account.
  const reloadWait = useRef<AbortController | null>(null);
  const replanWait = useRef<AbortController | null>(null);
  const waitFor = useCallback(
    (owner: AbortController): BusyRetryOptions => ({
      signal: owner.signal,
      stop: stopSignal(),
      onWait: reporter(),
    }),
    [reporter, stopSignal]
  );

  const requestPlan = useCallback(
    (
      answers: ClaimAnswers,
      tokens: readonly string[] = [],
      busy?: BusyRetryOptions,
      ahead?: AnswersAhead | null
    ): Promise<PlanResponse> => {
      const state = useDemolishStore.getState();
      plannedAnswers.current = planAnswersKey(state);
      const locale = appLocale();
      askedLocale.current = locale;
      const planSource = effectiveSource as string;
      const body = {
        source: planSource,
        decisions: [
          ...discoveredTokensToDecisions(tokens),
          ...claimableSelectionsToDecisions(answers),
          ...defiPositionsAcknowledgementToDecisions(
            state.defiPositionsAcknowledgedFor,
            planSource
          ),
          ...issuerSupplyAcknowledgementToDecisions(state.issuerSupplyAcknowledgedFor, planSource),
          ...positionsLeftBehindToDecisions(state.positionsLeftBehind, planSource),
          ...defaultTransferDecisions(state.transferDefaults),
        ],
      };
      const answered = ahead ? () => ahead.plan(body, locale) : undefined;
      return fetchClosePlan(body, routeNetwork, busy?.signal, busy, locale, answered);
    },
    [effectiveSource, routeNetwork]
  );

  const showPlan = useCallback((plan: PlanResponse): void => {
    useDemolishStore.getState().reconcileWithPlanBlockers(plan.blockers);
    // The defaults this plan was asked with are settled from its own transfer blockers, and only
    // while the answers it was asked for are still the current ones. Their blockers are said on
    // their cards, never in the plan's list.
    const state = useDemolishStore.getState();
    const current = plannedAnswers.current === planAnswersKey(state);
    if (current) settleDefaultsFrom(plan.blockers, state.transferDefaults);
    const defaulted = (b: PlanResponse["blockers"][number]): boolean =>
      b.asset !== undefined && b.destination === state.transferDefaults[b.asset]?.destination;
    setBlockers(
      plan.blockers
        .filter((b) => !defaulted(b))
        .map((b) => ({ message: b.message, helpUrl: b.helpUrl, code: b.code }))
    );
    // Hard blockers only. A blocker the user can answer right here must not hide the cards
    // that answer it - and it must not hide the ASSET cards either, which is what a bare
    // `blockers.length === 0` did: one unresolved claimable balance emptied the list of every
    // balance-bearing asset, and `conversions.every(...)` on an empty array then reported them
    // all resolved. That combination let a real account reach the review and be refused
    // for decisions it had never been shown.
    const conversions =
      blockersWithholdingAssets(plan.blockers).length === 0
        ? decisionPointsToConversions(plan)
        : [];
    // A stored or restored "convert" for an asset this plan gives no floor for would be refused
    // at review: it goes, and the asset is asked again. Only assets the plan lists are touched.
    useDemolishStore
      .getState()
      .pruneUnflooredConverts(
        conversions.filter((c) => convertFloorOf(c) === undefined).map((c) => c.asset)
      );
    setConversions(conversions);
    setPlanFeeStroops(planFeeStroopsOf(plan));
    setExitPayouts(exitPayoutsOf(plan));
    // Unlike other blockers, an unresolved claimable balance is resolvable right here - the
    // decision itself is what clears it - so it must render regardless of blocker state, or
    // the user could never reach the card that resolves it.
    const claims = decisionPointsToClaimableBalances(plan);
    // A stored or restored answer this plan no longer offers would be refused at build, after
    // review: it goes, and its balance is asked again.
    useDemolishStore
      .getState()
      .pruneClaimSelectionsToOffered(
        Object.fromEntries(claims.map((b) => [b.balanceId, b.offered]))
      );
    setClaimableBalanceDecisions(claims);
    // Like the claim cards, these answer a blocker, so they render whatever else blocks.
    const leavable = decisionPointsToLeavablePositions(plan);
    setLeavablePositions(leavable);
    useDemolishStore.getState().prunePositionsLeftBehind(leavable.map((p) => p.decisionId));
  }, []);

  const reload = useCallback(async () => {
    if (!effectiveSource) {
      router.push(`/${routeNetwork}`);
      return;
    }

    const firstLoad = loadedSource.current !== effectiveSource;
    if (firstLoad) {
      knownTokens.current = null;
      setLoading(true);
    } else {
      setReplanning(true);
      setStatus("updating");
    }
    setError(null);
    const seq = ++fetchSeq.current;
    const isStale = () => fetchSeq.current !== seq;
    const reading = ++accountSeq.current;
    replanWait.current?.abort();
    reloadWait.current?.abort();
    const waits = new AbortController();
    reloadWait.current = waits;
    const ahead = claimAskedAhead(routeNetwork, effectiveSource);

    // Set when the account read itself failed, so its own message survives the catch below
    // instead of being flattened into the generic one.
    let accountError: Notice | null = null;

    try {
      const { plan } = await loadAnalysis({
        fetchAccount: () =>
          readAccount(
            routeNetwork,
            effectiveSource,
            undefined,
            waitFor(waits),
            ahead?.account
          ).catch((err: unknown) => {
            accountError = toUserMessage(err, "analyze");
            throw err;
          }),
        // The API derives blockers and per-asset convertibility (via server-side path
        // finding) from a plan built with no destination yet. The final plan is requested
        // with the destination + decisions when the user asks to review the full plan.
        //
        // The claim answers go with it, and re-planning on a change is what makes the second
        // decision reachable: choosing to add a trustline and claim puts an asset in the account
        // that no trustline represents yet, and only the API knows whether it has a conversion
        // route. Without this the caller was never asked what to do with it, and the close
        // dead-ended a round after the claim had already run.
        //
        // The DeFi-positions acknowledgement goes with it too, for the same reason: checking
        // PlanView's box re-plans so the API's real, downgraded blocker code comes back instead
        // of leaving the page showing the hard-blocking one it just answered.
        // `tokens` is empty on the first call - it runs alongside the account read, so nothing
        // is known yet - and carries what the account turned out to hold on the re-plan
        // loadAnalysis makes when the first plan could not have known about them.
        fetchPlan: (answers, tokens) => requestPlan(answers, tokens, waitFor(waits), ahead),
        // Loaded here, not at signing time: verify() is synchronous and runs immediately before
        // the signature, so it cannot await a fetch at that moment. A failure leaves the bundled
        // floor in place; whether that floor may be relied on is decided separately by its own
        // expiry, not by whether this call happened to succeed.
        loadRegistry: () => loadServedRegistry(ahead?.registry),
        readAnswers: () => useDemolishStore.getState().claimableBalanceSelections,
        applyAccount: (accountData) => {
          if (accountSeq.current !== reading) return;
          knownTokens.current = (accountData.sorobanTokens?.tokens ?? []).map((t) => t.contract);
          setAccount(accountData);
          setAccountState(accountData);
          const restoring = pendingRestore.current;
          if (restoring?.snapshot.source === accountData.address) {
            pendingRestore.current = null;
            const changed = restoreAssetDecisions(restoring.snapshot, accountData);
            setChangedAssets(changed.map((asset) => assetName(accountData, asset)));
            // A resumed close's notice already says every confirmation is asked again.
            const hasPositions = (accountData.defiPositions?.positions.length ?? 0) > 0;
            setAskedAgain(hasPositions && !restoring.fromRecord);
          }
        },
      });
      if (isStale()) return;
      showPlan(plan);
      setStaleFrom(null);
      setStatus(firstLoad ? "analyzed" : "updated");
    } catch (err) {
      if (!isStale() && (accountError !== null || !isPlanSuperseded(err))) {
        setError(accountError ?? planFailureText(err));
        if (!firstLoad) setStaleFrom("reload");
      }
      // The close of an account the network no longer has cannot go on: its saved record goes,
      // but only for this network and account, and never one still waiting on a hash.
      if (isAccountGone(err)) {
        clearRecordsOfGoneAccount(routeNetwork, effectiveSource)
          .then((cleared) => {
            if (cleared === 0) return;
            if (useDemolishStore.getState().resumedClose?.source === effectiveSource) {
              useDemolishStore.getState().setResumedClose(null);
            }
            if (!isStale()) setGoneRecordCleared(true);
          })
          .catch((cause: unknown) => {
            console.error("[session] could not remove the saved close:", cause);
          });
      }
    } finally {
      ahead?.drop();
      if (!isStale()) {
        setLoading(false);
        replanInFlight.current = false;
        setReplanning(replanDue.current);
        loadedSource.current = effectiveSource;
      }
    }
  }, [effectiveSource, routeNetwork, router, setAccountState, requestPlan, showPlan, waitFor]);

  const replan = useCallback(
    async (tokens: readonly string[]) => {
      setReplanning(true);
      setStatus("updating");
      setError(null);
      const seq = ++fetchSeq.current;
      const isStale = () => fetchSeq.current !== seq;
      replanWait.current?.abort();
      const waits = new AbortController();
      replanWait.current = waits;
      replanInFlight.current = true;
      try {
        const plan = await requestPlan(
          useDemolishStore.getState().claimableBalanceSelections,
          tokens,
          waitFor(waits)
        );
        if (isStale()) return;
        showPlan(plan);
        setStaleFrom(null);
        setStatus(replanDue.current ? "updating" : "updated");
      } catch (err) {
        if (isStale()) return;
        // A press took its place: nothing failed, but the plan on screen is the one of before.
        if (!isPlanSuperseded(err)) setError(planFailureText(err));
        setStaleFrom("replan");
      } finally {
        if (!isStale()) {
          replanInFlight.current = false;
          setReplanning(replanDue.current);
        }
      }
    },
    [requestPlan, showPlan, waitFor]
  );

  // This tab's saved inputs for the account go back in before the plan is requested, so the first
  // plan already answers them. Only a store holding no answer is restored into.
  const restore = useCallback(
    (target: string) => {
      const state = useDemolishStore.getState();
      if (!holdsNoDecisions(state, target)) return;
      const read = readDecisions(routeNetwork, target);
      // This tab's own answers are the latest; a resumed close's record holds those of its last
      // review confirm, offered when the tab has none (a closed tab, another browser window).
      const resumed = state.resumedClose?.source === target ? state.resumedClose : null;
      if (read.kind === "restored") {
        restoreInputs(read.snapshot);
        pendingRestore.current = { snapshot: read.snapshot, fromRecord: false };
        setReloadNotice((shown) => shown ?? CHOICES_RESTORED);
      } else if (resumed?.decisions) {
        const snapshot = snapshotOfSaved(routeNetwork, target, resumed.decisions);
        restoreInputs(snapshot);
        pendingRestore.current = { snapshot, fromRecord: true };
        // Said beside a notice already raised, never instead of it.
        setReloadNotice((shown) =>
          shown ? { parts: [shown, CLOSE_CHOICES_RESTORED] } : CLOSE_CHOICES_RESTORED
        );
      } else if (read.kind === "failed") {
        setReloadNotice((shown) => shown ?? choicesResetNotice(read.reason));
      }
    },
    [routeNetwork]
  );

  // The saved-close lookup below outlives an unmount; a page that is gone starts no read.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!networkReady) return;
    // Strict Mode runs this twice on mount, and that second run is a second full account read.
    const target = `${routeNetwork}:${effectiveSource}`;
    if (readTarget.current === target) return;
    readTarget.current = target;
    void (async () => {
      // A saved close of this account is continued, never started again under a second record.
      if (effectiveSource) await adoptSavedClose(routeNetwork, effectiveSource);
      if (!mounted.current || readTarget.current !== target) return;
      if (effectiveSource) restore(effectiveSource);
      setKeeping(true);
      void reload();
    })();
  }, [effectiveSource, routeNetwork, reload, restore, networkReady]);

  useKeepDecisions(routeNetwork, effectiveSource, keeping);
  usePageAhead(loading || account === null ? null : `/${routeNetwork}/review`);

  // Every plan prices every asset the account holds, so a user working down a long list asks for
  // one plan with the first answer and one with the rest when they pause, not one per click. The
  // plan reads as updating from the first click until the latest answers have theirs, so nothing
  // is reviewed against answers it does not hold yet.
  useEffect(() => {
    if (knownTokens.current === null || loadedSource.current !== effectiveSource) return;
    if (plannedAnswers.current === answersKey) {
      if (!replanInFlight.current) setReplanning(false);
      return;
    }
    setReplanning(true);
    const since = performance.now() - answeredAt.current;
    answeredAt.current = performance.now();
    if (since > REPLAN_DELAY_MS) {
      void replan(knownTokens.current ?? []);
      return;
    }
    replanDue.current = true;
    const timer = setTimeout(() => {
      replanDue.current = false;
      void replan(knownTokens.current ?? []);
    }, REPLAN_DELAY_MS);
    return () => {
      replanDue.current = false;
      clearTimeout(timer);
    };
  }, [answersKey, effectiveSource, replan]);

  // A switch of language made on this page asks for the plan again, with the same answers, so
  // the API's text reads in the new language too. Only while the close is still being planned;
  // the request records the language it asked in, so a failure is not asked again.
  const shownIn = useRef(locale);
  useEffect(() => {
    if (shownIn.current === locale) return;
    if (loading || replanning || account === null || askedLocale.current === null) return;
    shownIn.current = locale;
    if (askedLocale.current === locale) return;
    if (!relocalizesOnSwitch(useDemolishStore.getState())) return;
    void replan(knownTokens.current ?? []);
  }, [locale, loading, replanning, account, replan]);

  if (loading) {
    return (
      <div className="max-w-2xl mx-auto px-4 py-20 flex flex-col items-center gap-4">
        <div role="status" className="flex flex-col items-center gap-4">
          <Loader2 aria-hidden="true" className="h-8 w-8 animate-spin text-accent" />
          <p className="text-fg-muted text-sm">{T.analyzing}</p>
          <p translate="no" className="text-xs text-fg-muted/60 font-mono truncate max-w-xs">
            {effectiveSource}
          </p>
        </div>
        <BusyRetryNotice seconds={busySeconds} onStop={stopWaiting} />
      </div>
    );
  }

  // A transient failure while re-planning must not discard the rendered plan under the user -
  // the full-page error view is for the first load only. Afterwards the inline banner below
  // reports the failure while the last good plan stays on screen.
  if (error && !account) {
    return (
      <div className="max-w-2xl mx-auto px-4 py-12">
        <Callout
          tone="danger"
          icon={<AlertTriangle className="h-8 w-8" />}
          title={T.failed}
          className="flex-col items-center p-6 text-center"
          action={
            <div className="flex flex-wrap items-center justify-center gap-4">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  loadedSource.current = null;
                  void reload();
                }}
              >
                {T.tryAgain}
              </Button>
              <Link
                href={`/${routeNetwork}`}
                className="inline-flex items-center gap-1.5 text-sm text-accent hover:underline"
              >
                <ArrowLeft className="h-3.5 w-3.5" /> {T.goBack}
              </Link>
            </div>
          }
        >
          {noticeText(error, locale)}
          {goneRecordCleared && <p className="mt-2">{noticeText(GONE_RECORD_CLEARED, locale)}</p>}
        </Callout>
      </div>
    );
  }

  if (!account) return null;

  return (
    <div className="max-w-2xl mx-auto px-4 py-8">
      <div className="flex items-center gap-2 mb-6">
        <Button asChild variant="ghost" size="icon">
          <Link href={`/${routeNetwork}`} aria-label={T.backToEntry}>
            <ArrowLeft className="h-4 w-4" />
          </Link>
        </Button>
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="mkt-display text-xl font-bold text-white outline-none"
        >
          {T.heading}
        </h1>
      </div>

      {resumedClose?.source === effectiveSource ? (
        <ResumedCloseNotice resumed={resumedClose} network={routeNetwork} />
      ) : (
        <RecentCloseActivityNotice activity={account.recentCloseActivity} />
      )}
      {effectiveSource && <OtherCloseNotice network={routeNetwork} source={effectiveSource} />}
      {reloadNotice && (
        <Callout tone="info" announce="status" className="mb-4">
          {noticeText(reloadNotice, locale)}
        </Callout>
      )}
      {askedAgain && (
        <Callout tone="info" announce="status" className="mb-4">
          {noticeText(CONFIRMATIONS_ASKED_AGAIN, locale)}
        </Callout>
      )}
      {changedAssets.length > 0 && (
        <Callout
          tone="warning"
          announce="status"
          icon={<AlertTriangle className="h-4 w-4" />}
          className="mb-4"
        >
          {noticeText(changedAssetsNotice(changedAssets), locale)}
        </Callout>
      )}
      {planChangedNotice && (
        <Callout
          tone="warning"
          announce="status"
          icon={<AlertTriangle className="h-4 w-4" />}
          className="mb-4"
        >
          {noticeText(planChangedNotice, locale)}
        </Callout>
      )}
      <BusyRetryNotice seconds={busySeconds} onStop={stopWaiting} />
      {account.claimableBalancesUnknown && (
        <Callout
          tone="warning"
          announce="status"
          icon={<AlertTriangle className="h-4 w-4" />}
          title={T.readOnlyTitle}
          className="mb-4"
          data-testid="read-only-account"
          action={
            <Button
              variant="secondary"
              size="sm"
              disabled={replanning}
              onClick={() => void reload()}
            >
              {T.retry}
            </Button>
          }
        >
          {T.readOnly}
        </Callout>
      )}
      {/* Kept through a retry, which clears the error: the plan is stale until one succeeds. */}
      {staleFrom !== null ? (
        <Callout
          tone="warning"
          icon={<AlertTriangle className="h-4 w-4" />}
          title={T.staleTitle}
          className="mb-4"
          data-testid="stale-plan"
          action={
            <Button
              variant="secondary"
              size="sm"
              disabled={replanning}
              onClick={() =>
                void (staleFrom === "replan" ? replan(knownTokens.current ?? []) : reload())
              }
            >
              {T.retry}
            </Button>
          }
        >
          {error ? noticeText(error, locale) : replanning && T.updatingPlan}
        </Callout>
      ) : (
        error && (
          <Callout tone="danger" icon={<AlertTriangle className="h-4 w-4" />} className="mb-4">
            {noticeText(error, locale)}
          </Callout>
        )
      )}
      <PlanView
        account={account}
        conversions={conversions}
        claimableBalanceDecisions={claimableBalanceDecisions}
        leavablePositions={leavablePositions}
        blockers={blockers}
        planFeeStroops={planFeeStroops}
        exitPayouts={exitPayouts}
        network={routeNetwork}
        onRefresh={reload}
        loading={replanning}
        planStale={staleFrom !== null}
        statusMessage={status ? T.status[status] : ""}
      />
    </div>
  );
}
