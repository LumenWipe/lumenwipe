import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { en } from "./fixtures/notice";
import { Suspense } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import AnalyzePage from "@/app/(app)/[network]/analyze/page";
import ExecutePage from "@/app/(app)/[network]/execute/page";
import HomePage from "@/app/(app)/[network]/page";
import ReviewPage from "@/app/(app)/[network]/review/page";
import { formatStartedAt } from "@/components/execution/ResumeBanner";
import ReviewView from "@/components/review/ReviewView";
import * as sessionRecovery from "@/hooks/useSessionRecovery";
import * as closeRecord from "@/lib/session/close-record";
import * as recovery from "@/lib/session/recovery";
import { clearRecordsOfGoneAccount } from "@/lib/session/recovery";
import * as sessionStore from "@/lib/session/store";
import { listSessions, saveSession, saveUnconfirmed } from "@/lib/session/store";
import { GONE_RECORD_CLEARED } from "@/lib/utils/user-error";
import { useDemolishStore, type ResumedClose } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { PlannedStep } from "@/types/plan";
import { RECORD_VERSION, type SessionRecord } from "@/types/session";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { installIndexedDb, removeIndexedDb } from "./fixtures/indexed-db";
import { fakeFetch } from "./fixtures/fetch";
import { fakeRouter } from "./fixtures/navigation";
import { stubSavedCloses } from "./fixtures/saved-closes";
import { LocaleProvider } from "@/lib/i18n/locale-context";

const NOW = new Date("2026-11-03T12:00:00.000Z");
const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const params = Object.assign(Promise.resolve({ network: "testnet" as const }), {
  status: "fulfilled",
  value: { network: "testnet" as const },
});

function record(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    version: RECORD_VERSION,
    id: "s",
    network: "testnet",
    sourceAddress: SOURCE,
    destinationAddress: DEST,
    memo: null,
    memoType: null,
    mediatorRequired: false,
    completedSteps: [
      { index: 0, type: "CANCEL_OFFERS", txHash: HASH_A, confirmedAt: NOW.toISOString() },
      { index: 1, type: "REMOVE_TRUSTLINES", txHash: HASH_B, confirmedAt: NOW.toISOString() },
    ],
    currentStepIndex: 2,
    stepCount: 3,
    stepBase: 0,
    status: "in_progress",
    createdAt: "2026-11-01T09:30:00.000Z",
    updatedAt: NOW.toISOString(),
    ...over,
  };
}

const RESUMED: ResumedClose = {
  source: SOURCE,
  startedAt: "2026-11-01T09:30:00.000Z",
  completedSteps: record().completedSteps,
  stepCount: 3,
  currentStepIndex: 2,
};

let push: ReturnType<typeof mock>;
let replace: ReturnType<typeof mock>;

async function mount(ui: React.ReactElement): Promise<void> {
  await act(async () => {
    render(ui);
  });
}

async function home(
  session: SessionRecord,
  reload = async () => {},
  locale: "en" | "es" = "en"
): Promise<void> {
  spyOn(sessionRecovery, "useSessionRecovery").mockImplementation(() => ({
    session,
    checked: true,
    unreadable: false,
    clearSession: () => {},
    reload,
  }));
  await mount(
    <LocaleProvider locale={locale}>
      <Suspense fallback={null}>
        <HomePage params={Promise.resolve({ network: "testnet" })} />
      </Suspense>
    </LocaleProvider>
  );
}

function stubFetch(accountGone = false): void {
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch((url) => {
      if (url.includes("/account/")) {
        if (accountGone) {
          return Response.json(
            { error: { code: "account_not_found", message: "raw" } },
            { status: 404 }
          );
        }
        return Response.json({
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
        });
      }
      if (url.includes("/close/plan")) {
        return Response.json({ status: "ready", blockers: [], steps: [], decisionPoints: [] });
      }
      return Response.json({});
    })
  );
}

beforeEach(() => {
  stubSavedCloses();
  setSystemTime(NOW);
  window.sessionStorage.clear();
  useDemolishStore.getState().reset();
  useNetworkStore.setState({ network: "testnet" });
  push = mock(() => {});
  replace = mock(() => {});
  const router = fakeRouter({ push, replace });
  spyOn(navigation, "useRouter").mockImplementation(() => router);
  spyOn(navigation, "useSearchParams").mockImplementation(
    () => new URLSearchParams(`source=${SOURCE}`) as never
  );
});

afterEach(() => {
  cleanup();
  mock.restore();
  setSystemTime();
});

describe("the resume banner", () => {
  test("shows the account, destination, network, start time and recorded progress", async () => {
    await home(record());
    const banner = screen.getByRole("region", { name: /A close you started is saved/ });
    const text = banner.textContent ?? "";
    expect(text).toContain(`${SOURCE.slice(0, 6)}...${SOURCE.slice(-6)}`);
    expect(text).toContain(`${DEST.slice(0, 6)}...${DEST.slice(-6)}`);
    expect(within(banner).getByText(DEST)).toBeTruthy();
    expect(text).toContain("Testnet");
    expect(text).toContain(formatStartedAt("2026-11-01T09:30:00.000Z", "en"));
    expect(text).toContain("2 of 3 steps confirmed, as recorded in this browser");
    expect(text).toContain("goes through analyze and review again");
    expect(within(banner).getByRole("button", { name: /^Resume this close/ })).toBeTruthy();
    expect(within(banner).getByRole("button", { name: "Discard this record" })).toBeTruthy();
  });

  test("resuming is the page's first call to action, focused, and states the progress", async () => {
    await home(record());
    const resume = screen.getByRole("button", {
      name: "Resume this close: 2 of 3 steps confirmed",
    });
    expect(screen.getAllByRole("button")[0]).toBe(resume);
    expect(document.activeElement).toBe(resume);
    // The entry form is still there, offered as the way to start another close.
    expect(screen.getByText("Start a different close")).toBeTruthy();
    expect(screen.getByRole("button", { name: "See what's in my account" }).className).toContain(
      "border-line-strong"
    );
  });

  test("behind the risk notice, the resume action takes focus once the page is given back", async () => {
    spyOn(sessionRecovery, "useSessionRecovery").mockImplementation(() => ({
      session: record(),
      checked: true,
      unreadable: false,
      clearSession: () => {},
      reload: async () => {},
    }));
    await mount(
      <div data-testid="held" inert>
        <HomePage params={Promise.resolve({ network: "testnet" })} />
      </div>
    );
    const resume = screen.getByRole("button", { name: /^Resume this close/, hidden: true });
    expect(document.activeElement).not.toBe(resume);
    await act(async () => {
      screen.getByTestId("held").removeAttribute("inert");
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(document.activeElement).toBe(resume);
  });

  test("a record that predates the step count states its confirmed transactions", async () => {
    await home(record({ stepCount: null }));
    expect(
      screen.getByRole("button", { name: "Resume this close: 2 transactions confirmed" })
    ).toBeTruthy();
  });

  test("the banner switches with the language", async () => {
    await home(record(), async () => {}, "es");
    const banner = screen.getByRole("region", { name: /Un cierre que empezaste/ });
    expect(
      within(banner).getByRole("button", {
        name: "Continuar este cierre: 2 de 3 pasos confirmados",
      })
    ).toBeTruthy();
    expect(within(banner).getByRole("button", { name: "Descartar este registro" })).toBeTruthy();
    expect(screen.getByText("Empezar otro cierre")).toBeTruthy();
    expect(banner.textContent).toContain("según lo registrado en este navegador");
  });

  test("discarding asks first, and cancelling keeps the record", async () => {
    const remove = spyOn(sessionStore, "deleteSettledSession").mockResolvedValue(true);
    await home(record());
    fireEvent.click(screen.getByRole("button", { name: "Discard this record" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Your account on the network is not touched");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep the record" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(remove).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Discard this record" }));
    await act(async () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Discard" }));
    });
    expect(remove).toHaveBeenCalledWith("s");
  });

  test("resuming sets no phase and no plan, so review and execute send it back to analysis", async () => {
    await home(record());
    fireEvent.click(screen.getByRole("button", { name: /^Resume this close/ }));
    expect(push).toHaveBeenCalledWith(`/testnet/analyze?source=${encodeURIComponent(SOURCE)}`);
    const state = useDemolishStore.getState();
    expect(state.phase).toBe("IDLE");
    expect(state.executionPlan).toEqual([]);
    expect(state.planHash).toBeNull();
    expect(state.resumedClose).toEqual(RESUMED);
    cleanup();

    await mount(<ReviewPage params={params} />);
    expect(replace).toHaveBeenLastCalledWith("/testnet/analyze");
    expect(screen.queryByRole("heading", { name: /Review the full plan/ })).toBeNull();
    cleanup();

    await mount(<ExecutePage params={params} />);
    expect(replace).toHaveBeenLastCalledWith("/testnet");
    expect(screen.queryByRole("heading", { name: /Executing plan/ })).toBeNull();
  });
});

describe("a resumed close on analyze and review", () => {
  test("analyze lists the confirmed transactions and their hashes from the record", async () => {
    stubFetch();
    useDemolishStore.getState().setAddresses(SOURCE, DEST);
    useDemolishStore.setState({ resumedClose: RESUMED, sessionId: "s" });
    await mount(<AnalyzePage params={params} />);
    const notice = await screen.findByText(/Continuing a close you started on/);
    const box = notice.parentElement!.parentElement!;
    expect(box.textContent).toContain(formatStartedAt(RESUMED.startedAt, "en"));
    expect(box.textContent).toContain("2 of 3 steps confirmed, as recorded in this browser");
    expect(box.textContent).toContain("as recorded in this browser");
    expect(within(box).getByText(HASH_A).getAttribute("href")).toContain(`/tx/${HASH_A}`);
    expect(within(box).getByText(HASH_B)).toBeTruthy();
    expect(box.textContent).toContain("Cancel the open orders");
    expect(box.textContent).toContain("Remove the assets from the account");
  });

  test("analyze of another account shows no resume notice", async () => {
    stubFetch();
    useDemolishStore.setState({
      resumedClose: { ...RESUMED, source: Keypair.random().publicKey() },
    });
    await mount(<AnalyzePage params={params} />);
    await screen.findByText("Account analyzed");
    expect(screen.queryByText(/Continuing a close/)).toBeNull();
  });

  test("analyze offers to continue another account's saved close, and continuing resumes it", async () => {
    stubFetch();
    const other = Keypair.random().publicKey();
    stubSavedCloses([record({ id: "theirs", sourceAddress: other, currentStepIndex: 1 })]);
    await mount(<AnalyzePage params={params} />);
    const offer = await screen.findByTestId("other-close");
    expect(offer.textContent).toContain("A close of another account is saved in this browser");
    expect(offer.textContent).toContain(`${other.slice(0, 8)}…${other.slice(-8)}`);
    expect(offer.textContent).toContain("1 of 3 steps confirmed");
    fireEvent.click(within(offer).getByRole("button", { name: "Continue that close" }));
    expect(push).toHaveBeenCalledWith(`/testnet/analyze?source=${encodeURIComponent(other)}`);
    const state = useDemolishStore.getState();
    expect(state.sessionId).toBe("theirs");
    expect(state.sourceAddress).toBe(other);
    expect(state.resumedClose?.source).toBe(other);
  });

  test("analyze offers no other close when the only saved one is this account's", async () => {
    stubFetch();
    stubSavedCloses([record({ id: "mine" })]);
    await mount(<AnalyzePage params={params} />);
    await screen.findByText("Account analyzed");
    expect(screen.queryByTestId("other-close")).toBeNull();
  });

  const LINE = /this plan lists only what is left on the account now/;
  const step: PlannedStep = {
    index: 0,
    type: "MERGE",
    title: "MERGE",
    description: "",
    operationCount: 1,
    estimatedFeeLumens: "0.0000100",
    txXdr: null,
    status: "pending",
    txHash: null,
    error: null,
  };

  test("review states that the plan lists only what is left, in resume mode only", async () => {
    spyOn(recovery, "readUnresolved").mockResolvedValue(null);
    spyOn(closeRecord, "saveCloseSession").mockResolvedValue("s");
    useDemolishStore.getState().setAddresses(SOURCE, DEST);
    useDemolishStore.setState({ phase: "PREFLIGHT_COMPLETE", executionPlan: [step] });
    await mount(<ReviewView network="testnet" />);
    expect(screen.queryByText(LINE)).toBeNull();
    cleanup();

    useDemolishStore.setState({ resumedClose: RESUMED, sessionId: "s" });
    await mount(<ReviewView network="testnet" />);
    expect(screen.getByText(LINE)).toBeTruthy();
  });
});

describe("an account the network no longer has", () => {
  test("analyze removes its saved close and says so", async () => {
    stubFetch(true);
    const clear = spyOn(recovery, "clearRecordsOfGoneAccount").mockResolvedValue(1);
    useDemolishStore.setState({ resumedClose: RESUMED });
    await mount(<AnalyzePage params={params} />);
    await waitFor(() => expect(screen.getByText(en(GONE_RECORD_CLEARED))).toBeTruthy());
    expect(clear).toHaveBeenCalledWith("testnet", SOURCE);
    expect(useDemolishStore.getState().resumedClose).toBeNull();
    expect(en(GONE_RECORD_CLEARED)).not.toMatch(
      /account is closed|account closed|close is finished/i
    );
  });

  test("analyze says nothing about a record when none was removed", async () => {
    stubFetch(true);
    spyOn(recovery, "clearRecordsOfGoneAccount").mockResolvedValue(0);
    await mount(<AnalyzePage params={params} />);
    await screen.findByText(/couldn't find that on this network/);
    expect(screen.queryByText(en(GONE_RECORD_CLEARED))).toBeNull();
  });

  describe("which records go", () => {
    beforeEach(() => {
      mock.restore();
      installIndexedDb();
    });
    afterEach(() => removeIndexedDb());

    test("only this network's and account's, and never one holding an unconfirmed hash", async () => {
      const other = Keypair.random().publicKey();
      await saveSession(record({ id: "same" }));
      await saveSession(record({ id: "held" }));
      await saveUnconfirmed("held", { hash: HASH_A, covers: ["MERGE"], validUntil: 5 } as never);
      await saveSession(record({ id: "mainnet", network: "mainnet" }));
      await saveSession(record({ id: "other", sourceAddress: other }));

      expect(await clearRecordsOfGoneAccount("testnet", SOURCE)).toBe(1);
      const left = (await listSessions()).map((s) => s.id).sort();
      expect(left).toEqual(["held", "mainnet", "other"]);
      expect((await listSessions()).find((s) => s.id === "held")?.unconfirmed?.hash).toBe(HASH_A);
    });
  });
});
