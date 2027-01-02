import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { en } from "./fixtures/notice";
import { Suspense, type ReactElement } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { WalletSigningError, WalletSigningTimeoutError } from "@/lib/stellar/signer";
import * as navigation from "next/navigation";
import NetworkError from "@/app/(app)/[network]/error";
import ExecutePage from "@/app/(app)/[network]/execute/page";
import AnalyzePage from "@/app/(app)/[network]/analyze/page";
import HomePage from "@/app/(app)/[network]/page";
import CompletionReceipt from "@/components/complete/CompletionReceipt";
import ExecutionWizard from "@/components/execution/ExecutionWizard";
import { LeaveGuardProvider } from "@/components/layout/LeaveGuard";
import NavBar from "@/components/layout/NavBar";
import ReviewView from "@/components/review/ReviewView";
import NothingRunYet from "@/components/review/NothingRunYet";
import DecisionsIntro from "@/components/plan/DecisionsIntro";
import * as closeExecution from "@/hooks/useCloseExecution";
import * as sessionRecovery from "@/hooks/useSessionRecovery";
import * as walletKit from "@/hooks/useWalletKitConnection";
import { CLAIM_PATTERNS, allows, permittedClaims, type ClaimKey } from "@/lib/journey/claims";
import { LOCALES, type Locale } from "@/lib/i18n/locale";
import { LocaleProvider } from "@/lib/i18n/locale-context";
import {
  deriveJourneyState,
  journeyOf,
  type Journey,
  type JourneyStateName,
} from "@/lib/journey/journey-state";
import * as closeRecord from "@/lib/session/close-record";
import * as history from "@/lib/session/history";
import * as recovery from "@/lib/session/recovery";
import * as sessionStore from "@/lib/session/store";
import { VerificationError } from "@/lib/stellar/verify";
import {
  ApiRequestError,
  closeFailureMessage,
  REVIEW_RESTORED,
  reviewResetNotice,
  type CloseFailureStage,
} from "@/lib/utils/user-error";
import { NOTHING_SAVED } from "@/lib/session/decision-snapshot";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { PlannedStep, StepStatus, StepType } from "@/types/plan";
import type { SessionRecord } from "@/types/session";
import type { ResumedClose } from "@/store/demolish";
import { memoLine } from "@/lib/plan/destination-kind";
import { closeExecution as closeExecutionState } from "./fixtures/close-execution";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { fakeFetch } from "./fixtures/fetch";
import { stubUnchangedRefresh } from "./fixtures/fresh-plan";
import { fakeRouter } from "./fixtures/navigation";
import { walletConnection } from "./fixtures/wallet-connection";
import { VARIAL_ID } from "@creit-tech/stellar-wallets-kit/modules/varial";
import { EXECUTE } from "@/lib/i18n/messages/app/execute";
import { REVIEW } from "@/lib/i18n/messages/app/review";
import { SHELL } from "@/lib/i18n/messages/app/shell";

// Every reassurance or success sentence the app can show, rendered on every screen that shows it
// in every journey state that screen can be reached in. A sentence matching a registered claim
// must be one its state allows, and each state's required statements must be there.

const SOURCE = Keypair.random().publicKey();
const COSIGNER = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const HASH = "c".repeat(64);
const SUBMISSION = { hash: HASH, covers: ["MERGE"], validUntil: 5 };
const CONFIRMED_TX = {
  index: 0,
  type: "CANCEL_OFFERS",
  txHash: "d".repeat(64),
  confirmedAt: "2026-10-01T00:05:00.000Z",
};

function step(index: number, type: StepType, status: StepStatus): PlannedStep {
  return {
    index,
    type,
    title: type,
    description: "",
    operationCount: 1,
    estimatedFeeLumens: "0.0000100",
    txXdr: null,
    status,
    txHash: status === "confirmed" ? `hash${index}` : null,
    error: null,
  };
}

const PENDING = [step(0, "CANCEL_OFFERS", "pending"), step(1, "MERGE", "pending")];
const PARTLY = [step(0, "CANCEL_OFFERS", "confirmed"), step(1, "MERGE", "failed")];
const MERGED = [step(0, "CANCEL_OFFERS", "confirmed"), step(1, "MERGE", "confirmed")];

type Store = Partial<ReturnType<typeof useDemolishStore.getState>>;

/** The store as each journey state leaves it. */
const STORE: Record<JourneyStateName, Store> = {
  untouched: { phase: "IDLE" },
  planned: { phase: "ANALYZING", executionPlan: PENDING },
  reviewed: { phase: "PREFLIGHT_COMPLETE", executionPlan: PENDING },
  signing: { phase: "STEP_EXECUTING", executionPlan: PENDING, sessionId: "s" },
  partial: { phase: "STEP_EXECUTING", executionPlan: PARTLY, sessionId: "s" },
  complete: { phase: "COMPLETE", executionPlan: MERGED, sessionId: "s" },
  unknown: { phase: "IDLE", sessionId: "s" },
};

/** A resumed close back on review: a record of an earlier run is saved, the plan is fresh. */
const RESUMED_REVIEW: Store = {
  phase: "PREFLIGHT_COMPLETE",
  executionPlan: PENDING,
  sessionId: "s",
};

function normalised(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function claimsIn(text: string, locale: Locale = "en"): ClaimKey[] {
  const flat = normalised(text);
  const patterns = CLAIM_PATTERNS[locale];
  return (Object.keys(patterns) as ClaimKey[]).filter((c) => patterns[c].test(flat));
}

/** The claims a rendered text makes that its journey does not allow. */
function claimViolations(text: string, journey: Journey, locale: Locale = "en"): ClaimKey[] {
  return claimsIn(text, locale).filter((claim) => !allows(journey, claim));
}

interface Cell {
  state: JourneyStateName;
  /** Seeds the store, then renders; returns the journey the rendered screen stands in. */
  show: () => Promise<Journey>;
  required: ClaimKey[];
}

interface Surface {
  name: string;
  cells: Cell[];
  /** The languages its copy is in. A surface still in English only is checked in English. */
  locales?: readonly Locale[];
}

function seed(store: Store): void {
  useDemolishStore.getState().reset();
  useDemolishStore.getState().setAddresses(SOURCE, DEST);
  useDemolishStore.setState(store);
}

/** The language the cell being checked renders in. */
let shownLocale: Locale = "en";

async function show(ui: ReactElement): Promise<void> {
  await act(async () => {
    render(<LocaleProvider locale={shownLocale}>{ui}</LocaleProvider>);
  });
}

function storeJourney(): Journey {
  return journeyOf(useDemolishStore.getState());
}

let retrySafe: boolean | null = null;

function stubExecution(): void {
  spyOn(closeExecution, "useCloseExecution").mockImplementation(() =>
    closeExecutionState({ retrySafe })
  );
  spyOn(walletKit, "useWalletKitConnection").mockImplementation(() =>
    walletConnection({ status: "connected", network: "yes", verified: true })
  );
}

function errorPage(state: JourneyStateName, required: ClaimKey[]): Cell {
  return {
    state,
    required,
    show: async () => {
      seed(STORE[state]);
      await show(<NetworkError error={new Error("boom")} reset={() => {}} />);
      return storeJourney();
    },
  };
}

function failure(
  state: "signing" | "partial" | "complete",
  err: unknown,
  stage: CloseFailureStage,
  required: ClaimKey[]
): Cell {
  return {
    state,
    required,
    show: async () => {
      seed({ ...STORE[state], phase: "STEP_FAILED" });
      const plan = useDemolishStore.getState().executionPlan;
      useDemolishStore.setState({ lastError: closeFailureMessage(err, stage, plan) });
      retrySafe = true;
      stubExecution();
      await show(<ExecutionWizard network="testnet" />);
      return storeJourney();
    },
  };
}

function executeSetup(state: "signing" | "partial", store: Store, required: ClaimKey[]): Cell {
  return {
    state,
    required,
    show: async () => {
      seed({ ...STORE[state], ...store });
      stubExecution();
      await show(<ExecutionWizard network="testnet" />);
      return storeJourney();
    },
  };
}

/** The execute screen with the secret-key tab open, as the user is about to enter a key. */
function executeSecretKey(state: "signing" | "partial"): Cell {
  return {
    state,
    required: ["key-stays-in-browser"],
    show: async () => {
      seed(STORE[state]);
      stubExecution();
      await show(<ExecutionWizard network="testnet" />);
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: EXECUTE[shownLocale].wizard.modes.key })
        );
      });
      return storeJourney();
    },
  };
}

/** A two-of-two account whose plan removes the co-signer in its merge transaction. */
function multisig(): Store {
  return {
    accountState: {
      ...analyzedAccount(),
      network: "testnet",
      signers: [
        { key: SOURCE, weight: 1, type: "ed25519_public_key" },
        { key: COSIGNER, weight: 1, type: "ed25519_public_key" },
      ],
      thresholds: { low: 2, med: 2, high: 2 },
    },
    planTransactions: [{ order: 0, covers: ["NORMALIZE_SIGNERS", "MERGE"] }],
  };
}

/** The review of a multisig close, with its statement of who signs where. */
function multisigReview(state: "reviewed" | "unknown"): Cell {
  return {
    state,
    required: ["each-tx-checked", "same-browser-signing"],
    show: async () => {
      seed({ ...(state === "reviewed" ? STORE.reviewed : RESUMED_REVIEW), ...multisig() });
      spyOn(recovery, "readUnresolved").mockResolvedValue(null);
      stubUnchangedRefresh();
      await show(<ReviewView network="testnet" />);
      return storeJourney();
    },
  };
}

function review(
  state: "reviewed" | "unknown",
  hold?: () => void,
  resumed?: ResumedClose,
  also: ClaimKey[] = []
): Cell {
  return {
    state,
    required: [
      ...(hold ? ["each-tx-checked", "confirm-not-started"] : ["each-tx-checked"]),
      ...also,
    ] as ClaimKey[],
    show: async () => {
      seed(
        state === "reviewed" ? STORE.reviewed : { ...RESUMED_REVIEW, resumedClose: resumed ?? null }
      );
      spyOn(recovery, "readUnresolved").mockResolvedValue(null);
      spyOn(closeRecord, "saveCloseSession").mockResolvedValue("s");
      stubUnchangedRefresh();
      hold?.();
      await show(<ReviewView network="testnet" />);
      const journey = storeJourney();
      if (hold) {
        fireEvent.click(screen.getByRole("checkbox"));
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: REVIEW[shownLocale].view.confirm }));
        });
      }
      return journey;
    },
  };
}

const HOLDS: Array<[string, () => void]> = [
  [
    "an unsettled hash",
    () => void spyOn(recovery, "readUnresolved").mockResolvedValue({} as SessionRecord),
  ],
  [
    "an unreadable saved state",
    () => void spyOn(recovery, "readUnresolved").mockRejectedValue(new Error("x")),
  ],
  [
    "a store that moved on",
    () => void spyOn(closeRecord, "saveCloseSession").mockResolvedValue(null),
  ],
  [
    "a save that fails",
    () => void spyOn(closeRecord, "saveCloseSession").mockRejectedValue(new Error("x")),
  ],
];

function receipt(state: "partial" | "complete", required: ClaimKey[]): Cell {
  return {
    state,
    required,
    show: async () => {
      seed({ ...STORE[state], phase: state === "partial" ? "STEP_FAILED" : "COMPLETE" });
      spyOn(history, "saveHistory").mockResolvedValue(undefined);
      spyOn(recovery, "cleanupSession").mockResolvedValue(undefined);
      await show(<CompletionReceipt network="testnet" />);
      return storeJourney();
    },
  };
}

function resumeBanner(
  record: Partial<SessionRecord>,
  required: ClaimKey[],
  store: Store = {}
): Cell {
  const session = {
    id: "s",
    network: "testnet",
    sourceAddress: SOURCE,
    destinationAddress: DEST,
    memo: null,
    memoType: null,
    mediatorRequired: false,
    completedSteps: [],
    currentStepIndex: 0,
    stepCount: 3,
    stepBase: 0,
    status: "in_progress",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...record,
  } as SessionRecord;
  return {
    state: "unknown",
    required,
    show: async () => {
      useDemolishStore.getState().reset();
      useDemolishStore.setState(store);
      spyOn(sessionRecovery, "useSessionRecovery").mockImplementation(() => ({
        session,
        checked: true,
        unreadable: false,
        clearSession: () => {},
        reload: async () => {},
      }));
      await show(
        <Suspense fallback={null}>
          <HomePage params={Promise.resolve({ network: "testnet" })} />
        </Suspense>
      );
      return deriveJourneyState({
        phase: "IDLE",
        plan: [],
        inFlight: session.unconfirmed !== undefined,
        saved: true,
      });
    },
  };
}

/** The confirm a mid-close exit asks for, opened from the logo. */
function leaveDialog(state: "signing" | "partial", store: Store, required: ClaimKey[]): Cell {
  return {
    state,
    required,
    show: async () => {
      seed({ ...STORE[state], ...store });
      const journey = storeJourney();
      await show(
        <LeaveGuardProvider>
          <NavBar network="testnet" />
        </LeaveGuardProvider>
      );
      fireEvent.click(screen.getByRole("link", { name: SHELL[shownLocale].nav.home }));
      return journey;
    },
  };
}

/** A component that reads the journey from the store, shown for the close `store` holds. */
function journeyCell(
  state: JourneyStateName,
  store: Store,
  ui: () => ReactElement,
  required: ClaimKey[]
): Cell {
  return {
    state,
    required,
    show: async () => {
      seed(store);
      await show(ui());
      return storeJourney();
    },
  };
}

/** The wizard asking to confirm the merge, as a run waiting on that answer shows it. */
function mergeConfirmation(state: "signing" | "partial"): Cell {
  return {
    state,
    required: ["merge-ahead"],
    show: async () => {
      seed({ ...STORE[state], signingRun: true });
      spyOn(closeExecution, "useCloseExecution").mockImplementation(() =>
        closeExecutionState({
          mergeConfirmation: {
            account: SOURCE,
            destination: DEST,
            memo: memoLine(null),
            action: "sign",
          },
        })
      );
      spyOn(walletKit, "useWalletKitConnection").mockImplementation(() =>
        walletConnection({ status: "connected", network: "yes", verified: true })
      );
      await show(<ExecutionWizard network="testnet" />);
      return storeJourney();
    },
  };
}

function leaveControl(store: Store): Cell {
  return {
    state: "partial",
    required: ["can-resume"],
    show: async () => {
      seed({ ...STORE.partial, ...store });
      stubExecution();
      const params = Object.assign(Promise.resolve({ network: "testnet" as const }), {
        status: "fulfilled",
        value: { network: "testnet" as const },
      });
      await show(
        <LeaveGuardProvider>
          <ExecutePage params={params} />
        </LeaveGuardProvider>
      );
      return storeJourney();
    },
  };
}

const RESUMED: ResumedClose = {
  source: SOURCE,
  startedAt: "2026-10-01T00:00:00.000Z",
  completedSteps: [CONFIRMED_TX],
  stepCount: null,
  currentStepIndex: 1,
};

function analyzedAccount() {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "1",
    nativeBalanceLumens: "10.0000000",
    dataEntries: [],
    signers: [],
    thresholds: { low: 0, med: 0, high: 0 },
    numSubEntries: 0,
    numSponsoring: 0,
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
    sponsoredBy: null,
    authImmutable: false,
    trustlines: [],
    openOffers: [],
    poolShares: [],
    claimableBalances: [],
    subEntryMismatch: false,
    defiPositions: emptyDefiPositionsResult(SOURCE),
    defiPositionsWarnings: [],
  };
}

/** The analyze page of a resumed close, read fresh: or, for `gone`, read as no account at all. */
function analyzePage(store: Store, required: ClaimKey[], gone = false): Cell {
  return {
    state: "unknown",
    required,
    show: async () => {
      seed({ ...STORE.unknown, ...store });
      spyOn(recovery, "clearRecordsOfGoneAccount").mockResolvedValue(1);
      spyOn(globalThis, "fetch").mockImplementation(
        fakeFetch(async (url) => {
          if (gone && url.includes("/account/")) {
            return Response.json(
              { error: { code: "account_not_found", message: "raw" } },
              { status: 404 }
            );
          }
          if (url.includes("/account/")) return Response.json(analyzedAccount());
          if (url.includes("/close/plan")) {
            return Response.json({ status: "ready", blockers: [], steps: [], decisionPoints: [] });
          }
          return Response.json({});
        })
      );
      const journey = storeJourney();
      const params = Object.assign(Promise.resolve({ network: "testnet" as const }), {
        status: "fulfilled",
        value: { network: "testnet" as const },
      });
      await show(<AnalyzePage params={params} />);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      return journey;
    },
  };
}

/** The start page with no saved close, after a reload of /review found nothing to restore. */
function reloadReset(): Cell {
  return {
    state: "untouched",
    required: [],
    show: async () => {
      useDemolishStore.getState().reset();
      useDemolishStore.setState({ reloadNotice: reviewResetNotice(NOTHING_SAVED) });
      spyOn(sessionRecovery, "useSessionRecovery").mockImplementation(() => ({
        session: null,
        checked: true,
        unreadable: false,
        clearSession: () => {},
        reload: async () => {},
      }));
      await show(
        <Suspense fallback={null}>
          <HomePage params={Promise.resolve({ network: "testnet" })} />
        </Suspense>
      );
      return deriveJourneyState({ phase: "IDLE", plan: [], inFlight: false, saved: false });
    },
  };
}

const IN_FLIGHT: Store = { phase: "STEP_UNCONFIRMED", unconfirmedSubmission: SUBMISSION as never };

const declined = new WalletSigningError(-4, VARIAL_ID, "User declined access");
const timedOut = new WalletSigningTimeoutError(VARIAL_ID, 120_000);
const mismatch = new VerificationError(
  "transfer_not_chosen",
  "op 2 pays to an unexpected destination"
);
const unavailable = new ApiRequestError(503, "");

const MATRIX: Surface[] = [
  {
    name: "route error page",
    cells: [
      errorPage("untouched", ["nothing-sent"]),
      errorPage("planned", ["nothing-sent"]),
      errorPage("reviewed", ["nothing-sent"]),
      errorPage("signing", ["may-be-sent"]),
      errorPage("partial", ["may-be-sent"]),
      errorPage("complete", ["may-be-sent"]),
      errorPage("unknown", ["may-be-sent"]),
    ],
    locales: LOCALES,
  },
  {
    name: "execute failure panel",
    cells: [
      failure("signing", unavailable, "before-submit", ["no-new-sent", "safe-to-retry"]),
      failure("signing", unavailable, "submitted", ["safe-to-retry"]),
      failure("signing", unavailable, "refused", ["safe-to-retry"]),
      failure("partial", unavailable, "before-submit", [
        "no-new-sent",
        "still-open",
        "safe-to-retry",
      ]),
      failure("partial", unavailable, "submitted", ["still-open", "safe-to-retry"]),
      failure("complete", unavailable, "before-submit", ["account-closed"]),
    ],
    locales: LOCALES,
  },
  {
    name: "wallet decline",
    cells: [
      failure("signing", declined, "before-submit", ["this-tx-not-sent", "safe-to-retry"]),
      failure("partial", declined, "before-submit", ["this-tx-not-sent", "still-open"]),
    ],
    locales: LOCALES,
  },
  {
    name: "wallet timeout",
    cells: [
      failure("signing", timedOut, "before-submit", ["this-tx-not-sent", "safe-to-retry"]),
      failure("partial", timedOut, "before-submit", ["this-tx-not-sent", "still-open"]),
    ],
    locales: LOCALES,
  },
  {
    name: "verification failure",
    cells: [
      failure("signing", mismatch, "before-submit", ["this-tx-not-sent", "safe-to-retry"]),
      failure("partial", mismatch, "before-submit", ["this-tx-not-sent", "still-open"]),
    ],
    locales: LOCALES,
  },
  {
    name: "unconfirmed panel",
    cells: (["signing", "partial"] as const).map((state) =>
      executeSetup(
        state,
        { phase: "STEP_UNCONFIRMED", unconfirmedSubmission: SUBMISSION as never },
        ["may-be-sent"]
      )
    ),
    locales: LOCALES,
  },
  {
    name: "execute heading line",
    cells: [
      executeSetup("signing", {}, ["each-tx-checked", "key-stays-in-browser"]),
      executeSetup("partial", {}, ["each-tx-checked", "key-stays-in-browser"]),
    ],
    locales: LOCALES,
  },
  {
    name: "execute secret key field",
    cells: [executeSecretKey("signing"), executeSecretKey("partial")],
    locales: LOCALES,
  },
  {
    name: "review multisig statement",
    cells: [multisigReview("reviewed"), multisigReview("unknown")],
    locales: LOCALES,
  },
  {
    name: "execute multisig notice",
    cells: [
      executeSetup("signing", multisig(), ["same-browser-signing"]),
      executeSetup("partial", multisig(), ["same-browser-signing"]),
    ],
    locales: LOCALES,
  },
  {
    name: "review trust note",
    cells: [review("reviewed"), review("unknown")],
    locales: LOCALES,
  },
  {
    // Before any signature nothing is sent; once an earlier run may have sent some, nothing MORE.
    name: "review next steps",
    cells: [
      review("reviewed", undefined, undefined, ["sent-only-when-signed", "resume-after-stop"]),
      review("unknown", undefined, RESUMED, ["more-sent-only-when-signed", "resume-after-stop"]),
    ],
    locales: LOCALES,
  },
  {
    name: "confirm hold",
    cells: HOLDS.flatMap(([, hold]) => [review("reviewed", hold), review("unknown", hold)]),
    locales: LOCALES,
  },
  {
    name: "receipt banner",
    cells: [
      receipt("partial", ["still-open", "receipt-saved"]),
      receipt("complete", ["account-closed", "receipt-saved"]),
    ],
    locales: LOCALES,
  },
  {
    name: "leave dialog",
    cells: [
      leaveDialog("signing", {}, ["can-resume"]),
      leaveDialog("partial", {}, ["can-resume"]),
      leaveDialog("signing", IN_FLIGHT, []),
      leaveDialog("partial", IN_FLIGHT, []),
    ],
    locales: LOCALES,
  },
  {
    name: "decisions intro",
    cells: [
      journeyCell("untouched", STORE.untouched, () => <DecisionsIntro remaining={2} />, [
        "sent-only-when-signed",
      ]),
      journeyCell("planned", STORE.planned, () => <DecisionsIntro remaining={1} />, [
        "sent-only-when-signed",
      ]),
      journeyCell("unknown", STORE.unknown, () => <DecisionsIntro remaining={1} />, [
        "more-sent-only-when-signed",
      ]),
      journeyCell("partial", STORE.partial, () => <DecisionsIntro remaining={1} />, []),
    ],
    locales: LOCALES,
  },
  {
    name: "review not-run line",
    cells: [
      journeyCell("reviewed", STORE.reviewed, () => <NothingRunYet />, ["nothing-run"]),
      journeyCell("unknown", RESUMED_REVIEW, () => <NothingRunYet />, []),
      journeyCell("signing", STORE.signing, () => <NothingRunYet />, []),
      journeyCell("partial", STORE.partial, () => <NothingRunYet />, []),
      journeyCell("complete", STORE.complete, () => <NothingRunYet />, []),
    ],
    locales: LOCALES,
  },
  {
    name: "merge confirmation",
    cells: [mergeConfirmation("signing"), mergeConfirmation("partial")],
    locales: LOCALES,
  },
  {
    name: "leave and resume control",
    cells: [leaveControl({})],
    locales: LOCALES,
  },
  {
    name: "resume banner",
    cells: [
      resumeBanner({}, ["recorded-progress"]),
      resumeBanner({ currentStepIndex: 2, completedSteps: [CONFIRMED_TX] }, ["recorded-progress"]),
      resumeBanner({ stepCount: null, completedSteps: [CONFIRMED_TX] }, ["recorded-progress"]),
      resumeBanner({ unconfirmed: { hash: HASH, covers: ["MERGE"], validUntil: 5 } }, [
        "may-be-sent",
        "recorded-progress",
      ]),
    ],
  },
  {
    name: "resumed analyze notice",
    cells: [
      analyzePage({ resumedClose: RESUMED, reloadNotice: REVIEW_RESTORED }, ["recorded-progress"]),
      analyzePage({ resumedClose: { ...RESUMED, completedSteps: [] } }, ["recorded-progress"]),
    ],
    locales: LOCALES,
  },
  {
    name: "resumed review line",
    cells: [review("unknown", undefined, RESUMED)],
    locales: LOCALES,
  },
  {
    name: "account gone notice",
    cells: [analyzePage({ resumedClose: RESUMED }, [], true)],
    locales: LOCALES,
  },
  {
    name: "interrupted execute notice",
    cells: [
      resumeBanner({}, ["may-be-sent", "recorded-progress"], { executeInterrupted: true }),
      resumeBanner({ currentStepIndex: 2 }, ["recorded-progress"], { executeInterrupted: true }),
      resumeBanner({ stepCount: null, completedSteps: [CONFIRMED_TX] }, ["recorded-progress"], {
        executeInterrupted: true,
      }),
      resumeBanner(
        { unconfirmed: { hash: HASH, covers: ["MERGE"], validUntil: 5 } },
        ["may-be-sent", "recorded-progress"],
        { executeInterrupted: true }
      ),
    ],
    locales: LOCALES,
  },
  {
    name: "reload reset notice",
    cells: [reloadReset()],
    locales: LOCALES,
  },
];

beforeEach(() => {
  useNetworkStore.setState({ network: "testnet" });
  retrySafe = null;
  spyOn(console, "error").mockImplementation(() => {});
  spyOn(navigation, "useParams").mockImplementation((() => ({
    network: "testnet",
  })) as typeof navigation.useParams);
  spyOn(navigation, "useRouter").mockImplementation(() => fakeRouter());
  spyOn(navigation, "useSearchParams").mockImplementation(() => new URLSearchParams() as never);
  spyOn(sessionStore, "listSessions").mockResolvedValue([]);
  spyOn(sessionStore, "loadSession").mockResolvedValue(undefined as never);
  spyOn(sessionStore, "saveSession").mockResolvedValue(undefined);
});

afterEach(() => mock.restore());

describe("truthfulness matrix", () => {
  const cells = MATRIX.flatMap((surface) =>
    (surface.locales ?? ["en"]).flatMap((locale) =>
      surface.cells.map((cell, i) => ({
        label: `${surface.name} #${i + 1} (${cell.state}, ${locale})`,
        cell,
        locale,
      }))
    )
  );

  afterEach(() => {
    shownLocale = "en";
  });

  test.each(cells)("$label", async ({ cell, locale }) => {
    shownLocale = locale;
    const journey = await cell.show();
    const text = document.body.textContent ?? "";
    expect(journey.state).toBe(cell.state);
    expect(claimViolations(text, journey, locale)).toEqual([]);
    for (const claim of cell.required) expect(claimsIn(text, locale)).toContain(claim);
  });

  test("every journey state is rendered on the route error page", () => {
    const states = new Set(MATRIX[0]!.cells.map((c) => c.state));
    expect(states.size).toBe(7);
  });

  test("a claim shown in a state that does not allow it is caught", () => {
    const signing = deriveJourneyState({
      phase: "STEP_EXECUTING",
      plan: PENDING,
      inFlight: false,
      saved: true,
    });
    expect(claimViolations("An error occurred. Nothing has been signed or sent.", signing)).toEqual(
      ["nothing-sent"]
    );
    expect(permittedClaims(signing)).not.toContain("nothing-sent");
  });

  test("the promise about what comes next is not read as a report that nothing was sent", () => {
    const resumed = deriveJourneyState({
      phase: "PREFLIGHT_COMPLETE",
      plan: PENDING,
      inFlight: false,
      saved: true,
    });
    expect(resumed.state).toBe("unknown");
    expect(claimsIn("You sign each transaction; nothing is sent until you do.")).toEqual([
      "sent-only-when-signed",
    ]);
    expect(
      claimViolations("You sign each transaction; nothing is sent until you do.", resumed)
    ).toEqual(["sent-only-when-signed"]);
    expect(
      claimViolations("You sign each transaction; nothing more is sent until you do.", resumed)
    ).toEqual([]);
  });

  test("the resume promise is made only once a plan has been reviewed", () => {
    const planned = deriveJourneyState({
      phase: "ANALYZING",
      plan: PENDING,
      inFlight: false,
      saved: false,
    });
    const line =
      "If you stop midway the account stays open and partly cleaned up, and you can resume.";
    expect(claimsIn(line)).toEqual(["resume-after-stop"]);
    expect(claimViolations(line, planned)).toEqual(["resume-after-stop"]);
    expect(claimsIn("If you stop midway the account stays open and partly cleaned up.")).toEqual(
      []
    );
  });

  test("a review with a transaction in flight never says nothing is sent", () => {
    const inFlight = deriveJourneyState({
      phase: "PREFLIGHT_COMPLETE",
      plan: PENDING,
      inFlight: true,
      saved: false,
    });
    expect(allows(inFlight, "sent-only-when-signed")).toBe(false);
    expect(allows(inFlight, "more-sent-only-when-signed")).toBe(true);
  });
});

// A claim string in the source is either shown on a surface the matrix renders, or named here
// with the reason it stands outside a close. A new one anywhere fails until it is one or the
// other, and the count catches a second copy added beside a known one.
const WEB = join(import.meta.dir, "..", "..");
const SCANNED = ["app", "components", "hooks", "lib"];
const EXEMPT = [join(WEB, "lib", "journey")];

type Site = { count: number; shownBy: string };

const OUTSIDE = {
  marketing: "marketing copy describing the product, not a close in progress",
  allowances: "the allowance revoke flow, which is not a close",
  lookup: "the home page reporting the outcome a hash lookup just returned",
  notFound: "the 404 page, which plays on the close as a metaphor",
  savedReceipt:
    "a receipt reopened from this browser's history, stating the outcome it recorded when the merge confirmed",
} as const;

const SANCTIONED: Record<string, Partial<Record<ClaimKey, Site>>> = {
  "lib/i18n/messages/app/shell.ts": {
    "may-be-sent": { count: 1, shownBy: "route error page" },
    "nothing-sent": { count: 1, shownBy: "route error page" },
  },
  "lib/i18n/messages/not-found.ts": {
    "account-closed": { count: 1, shownBy: OUTSIDE.notFound },
  },
  "lib/i18n/messages/app/receipt.ts": {
    "account-closed": { count: 6, shownBy: `receipt banner; ${OUTSIDE.savedReceipt}` },
    "amount-received": { count: 1, shownBy: `receipt banner; ${OUTSIDE.savedReceipt}` },
    "receipt-saved": { count: 1, shownBy: "receipt banner" },
    "still-open": { count: 1, shownBy: "receipt banner" },
  },
  "lib/i18n/messages/app/entry.ts": {
    "key-stays-in-browser": { count: 2, shownBy: "execute secret key field" },
  },
  "lib/i18n/messages/faq.tsx": {
    "key-stays-in-browser": { count: 1, shownBy: OUTSIDE.marketing },
  },
  "lib/i18n/messages/legal.tsx": {
    "each-tx-checked": { count: 1, shownBy: OUTSIDE.marketing },
  },
  "lib/i18n/messages/app/execute.ts": {
    "can-resume": { count: 2, shownBy: "leave and resume control; leave dialog" },
    "each-tx-checked": { count: 1, shownBy: "execute heading line" },
    "key-stays-in-browser": { count: 1, shownBy: "execute heading line" },
    "safe-to-retry": { count: 1, shownBy: "execute failure panel" },
    "may-be-sent": { count: 1, shownBy: "interrupted execute notice" },
    "recorded-progress": { count: 3, shownBy: "interrupted execute notice; resume banner" },
    "merge-ahead": { count: 1, shownBy: "merge confirmation" },
  },
  "lib/i18n/messages/app/review.ts": {
    "each-tx-checked": { count: 1, shownBy: "review trust note" },
    "sent-only-when-signed": { count: 1, shownBy: "review next steps" },
    "more-sent-only-when-signed": { count: 1, shownBy: "review next steps" },
    "resume-after-stop": { count: 1, shownBy: "review next steps" },
    "nothing-run": { count: 1, shownBy: "review not-run line" },
    "same-browser-signing": {
      count: 2,
      shownBy: "review multisig statement; execute multisig notice",
    },
  },
  "lib/i18n/messages/app/decisions.ts": {
    "sent-only-when-signed": { count: 1, shownBy: "decisions intro" },
    "more-sent-only-when-signed": { count: 1, shownBy: "decisions intro" },
  },
  "lib/i18n/messages/app/analyze.ts": {
    "recorded-progress": { count: 2, shownBy: "resumed analyze notice" },
  },
  "lib/i18n/messages/app/errors.ts": {
    "nothing-sent": { count: 1, shownBy: OUTSIDE.allowances },
    "this-tx-not-sent": {
      count: 4,
      shownBy: "wallet decline; wallet timeout; execute failure panel",
    },
    "may-be-sent": { count: 3, shownBy: "unconfirmed panel; execute failure panel" },
    "account-closed": { count: 2, shownBy: `execute failure panel; ${OUTSIDE.lookup}` },
    "no-new-sent": { count: 2, shownBy: "execute failure panel" },
    "confirm-not-started": { count: 4, shownBy: "confirm hold" },
    "still-open": { count: 1, shownBy: "execute failure panel" },
    "safe-to-retry": { count: 3, shownBy: "execute failure panel" },
  },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (EXEMPT.includes(path)) return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

/** Source as it reads on screen: no comments, JSX spacing and entities resolved. */
function readable(source: string): string {
  return normalised(
    source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:"'`\w])\/\/.*$/gm, "$1")
      .replace(/\{" "\}/g, " ")
      .replace(/&apos;/g, "'")
  );
}

function claimCounts(text: string, locale: Locale = "en"): Partial<Record<ClaimKey, number>> {
  const patterns = CLAIM_PATTERNS[locale];
  const counts: Partial<Record<ClaimKey, number>> = {};
  for (const claim of Object.keys(patterns) as ClaimKey[]) {
    const global = new RegExp(patterns[claim].source, "gi");
    const found = text.match(global)?.length ?? 0;
    if (found > 0) counts[claim] = found;
  }
  return counts;
}

describe("claim strings in the source", () => {
  const found: Record<string, Partial<Record<ClaimKey, number>>> = {};
  const foundInSpanish: Record<string, Partial<Record<ClaimKey, number>>> = {};
  for (const file of SCANNED.flatMap((dir) => sourceFiles(join(WEB, dir)))) {
    const text = readable(readFileSync(file, "utf8"));
    const counts = claimCounts(text);
    if (Object.keys(counts).length > 0) found[relative(WEB, file)] = counts;
    const spanish = claimCounts(text, "es");
    if (Object.keys(spanish).length > 0) foundInSpanish[relative(WEB, file)] = spanish;
  }

  test("every claim string is sanctioned, and only those", () => {
    const sanctioned = Object.fromEntries(
      Object.entries(SANCTIONED).map(([file, sites]) => [
        file,
        Object.fromEntries(Object.entries(sites).map(([claim, site]) => [claim, site!.count])),
      ])
    );
    expect(found).toEqual(sanctioned);
  });

  test("every sanctioned site names a rendered surface or why it is outside a close", () => {
    const surfaces = new Set(MATRIX.map((s) => s.name));
    const reasons = new Set<string>(Object.values(OUTSIDE));
    for (const sites of Object.values(SANCTIONED)) {
      for (const site of Object.values(sites)) {
        for (const part of site!.shownBy.split("; ")) {
          expect(surfaces.has(part) || reasons.has(part)).toBe(true);
        }
      }
    }
  });

  test("the app's Spanish copy makes the same claims as its English, and nothing else does", () => {
    const app = join("lib", "i18n", "messages", "app");
    const appFiles = Object.keys({ ...found, ...foundInSpanish }).filter((f) => f.startsWith(app));
    for (const file of appFiles) {
      expect({ file, claims: foundInSpanish[file] }).toEqual({ file, claims: found[file] });
    }
    const outsideMessages = Object.keys(foundInSpanish).filter(
      (f) => !f.startsWith(join("lib", "i18n", "messages"))
    );
    expect(outsideMessages).toEqual([]);
  });

  test("a new claim string fails the scan", () => {
    expect(claimCounts(readable('<p>Your funds are safe{" "}here.</p>'))).toEqual({
      "funds-safe": 1,
    });
  });
});
