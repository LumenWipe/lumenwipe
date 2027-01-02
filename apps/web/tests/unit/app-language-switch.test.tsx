import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import AnalyzePage from "@/app/(app)/[network]/analyze/page";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import AppLanguageSwitch from "@/components/layout/AppLanguageSwitch";
import { LeaveGuardProvider } from "@/components/layout/LeaveGuard";
import NavBar from "@/components/layout/NavBar";
import Receipt from "@/components/receipt/Receipt";
import ReviewView from "@/components/review/ReviewView";
import { appLocale, setAppLocale } from "@/lib/i18n/app-locale";
import { LocaleProvider } from "@/lib/i18n/locale-context";
import type { DemolishPhase } from "@/types/plan";
import { buildReceiptRecord } from "@/lib/receipt/build-record";
import { normaliseHistory } from "@/lib/session/history";
import { relocalizesOnSwitch } from "@/lib/plan/relocalize";
import { refreshReviewedPlan } from "@/lib/plan/refresh-plan";
import { signatureOf } from "@/lib/plan/plan-freshness";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import { APP_LOCALE_HEADER } from "@/lib/i18n/locale";
import type { ReceiptRecord } from "@/types/history";
import type { PlannedStep } from "@/types/plan";
import { RECORD_VERSION } from "@/types/session";
import { freshAccount } from "./fixtures/account";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { fakeFetch } from "./fixtures/fetch";
import { freshPlan, stubUnchangedRefresh } from "./fixtures/fresh-plan";
import { fakeRouter } from "./fixtures/navigation";
import { stubSavedCloses } from "./fixtures/saved-closes";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();

const MERGE: PlannedStep = {
  index: 0,
  type: "MERGE",
  title: "Merge the account",
  description: "",
  operationCount: 1,
  estimatedFeeLumens: "0.0000100",
  txXdr: null,
  status: "pending",
  txHash: null,
  error: null,
};

/** `ui` in the close app, with its language switch unless `ui` has its own. */
function app(ui: React.ReactNode, withSwitch = true) {
  return render(
    <LocaleProvider locale="en" follow>
      <LeaveGuardProvider>
        {withSwitch && <AppLanguageSwitch />}
        {ui}
      </LeaveGuardProvider>
    </LocaleProvider>
  );
}

async function switchTo(name: "Español" | "English"): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

beforeEach(() => {
  stubSavedCloses();
  window.localStorage.clear();
  spyOn(navigation, "useRouter").mockImplementation(() => fakeRouter());
  spyOn(navigation, "usePathname").mockImplementation(() => "/testnet");
});

afterEach(() => {
  cleanup();
  mock.restore();
  window.localStorage.clear();
  setAppLocale("en");
});

describe("a switch asks for the plan again only while the close is planned", () => {
  test.each([
    ["IDLE", false, true],
    ["ANALYZING", false, true],
    ["PREFLIGHT_COMPLETE", false, true],
    ["PREFLIGHT_COMPLETE", true, false],
    ["SIGNER_SETUP", false, false],
    ["STEP_EXECUTING", false, false],
    ["STEP_CONFIRMED", false, false],
    ["STEP_FAILED", false, false],
    ["STEP_UNCONFIRMED", false, false],
    ["COMPLETE", false, false],
    ["ABORTED", false, false],
  ] as [DemolishPhase, boolean, boolean][])("%s, signing %p: %p", (phase, signingRun, asks) => {
    expect(relocalizesOnSwitch({ phase, signingRun })).toBe(asks);
  });
});

describe("the analyze page on a switch", () => {
  test("asks for the plan again in the new language, and not the account", async () => {
    window.sessionStorage.clear();
    useDemolishStore.getState().reset();
    useNetworkStore.setState({ network: "testnet" });
    spyOn(navigation, "useSearchParams").mockImplementation(
      () => new URLSearchParams(`source=${SOURCE}`) as never
    );
    const asked: { path: string; locale: string | undefined }[] = [];
    spyOn(globalThis, "fetch").mockImplementation(
      fakeFetch(async (url, init) => {
        const locale = (init?.headers as Record<string, string> | undefined)?.[APP_LOCALE_HEADER];
        if (url.includes("/close/plan")) {
          asked.push({ path: "plan", locale });
          return Response.json(freshPlan([]));
        }
        if (url.includes("/account/")) {
          asked.push({ path: "account", locale });
          return Response.json(
            freshAccount(SOURCE, { defiPositions: emptyDefiPositionsResult(SOURCE) })
          );
        }
        return Response.json({});
      })
    );
    const params = Object.assign(Promise.resolve({ network: "testnet" as const }), {
      status: "fulfilled",
      value: { network: "testnet" as const },
    });
    await act(async () => {
      app(<AnalyzePage params={params} />);
    });
    await waitFor(() => expect(screen.getByText("Account analyzed")).toBeTruthy());
    const first = asked.length;
    expect(asked.every((call) => call.locale === "en")).toBe(true);

    await switchTo("Español");
    await waitFor(() => expect(asked.length).toBe(first + 1));
    expect(asked.at(-1)).toEqual({ path: "plan", locale: "es" });
    window.sessionStorage.clear();
  });
});

describe("the review page on a switch", () => {
  beforeEach(() => {
    useNetworkStore.setState({ network: "testnet" });
    useDemolishStore.getState().reset();
    useDemolishStore.getState().setAddresses(SOURCE, DEST);
    useDemolishStore.getState().setPlan([MERGE]);
  });

  test("plans again in the new language, and the steps' new words are no change", async () => {
    useDemolishStore.getState().setPhase("PREFLIGHT_COMPLETE");
    const { fetchClosePlan } = stubUnchangedRefresh(freshAccount(SOURCE));
    const asked: string[] = [];
    fetchClosePlan.mockImplementation(async () => {
      asked.push(appLocale());
      return freshPlan([{ ...MERGE, title: "Fusionar la cuenta" }]);
    });
    await act(async () => {
      app(<ReviewView network="testnet" />);
    });
    expect(fetchClosePlan).not.toHaveBeenCalled();

    await switchTo("Español");
    expect(asked).toEqual(["es"]);
    const state = useDemolishStore.getState();
    expect(state.executionPlan[0]?.title).toBe("Fusionar la cuenta");
    expect(state.planSignature?.locale).toBe("es");
    // Nothing reads as a change of plan: the consent stays, and no note asks for it again.
    expect(screen.queryByText(/El plan cambió|The plan changed/)).toBeNull();

    // Back in the first language, it plans once more; the same language again asks nothing.
    await switchTo("English");
    await switchTo("English");
    expect(asked).toEqual(["es", "en"]);
  });

  test.each(["STEP_EXECUTING", "COMPLETE"] as DemolishPhase[])(
    "makes no request once the close is %s",
    async (phase) => {
      useDemolishStore.getState().setPhase(phase);
      const { fetchClosePlan, readAccount } = stubUnchangedRefresh(freshAccount(SOURCE));
      await act(async () => {
        app(<ReviewView network="testnet" />);
      });
      await switchTo("Español");
      expect(fetchClosePlan).not.toHaveBeenCalled();
      expect(readAccount).not.toHaveBeenCalled();
    }
  );
});

describe("a plan asked for during a busy wait", () => {
  test("is recorded in the language it was asked in, even when the tab switched meanwhile", async () => {
    useNetworkStore.setState({ network: "testnet" });
    useDemolishStore.getState().reset();
    useDemolishStore.getState().setAddresses(SOURCE, DEST);
    const account = freshAccount(SOURCE);
    const plan = freshPlan([MERGE]);
    useDemolishStore
      .getState()
      .setPlan(
        [MERGE],
        "f".repeat(64),
        1,
        signatureOf(plan, account, useDemolishStore.getState(), "en")
      );
    useDemolishStore.getState().setPhase("PREFLIGHT_COMPLETE");
    setAppLocale("en");
    const asked: (string | undefined)[] = [];
    spyOn(globalThis, "fetch").mockImplementation(
      fakeFetch(async (url, init) => {
        if (url.includes("/account/")) return Response.json(account);
        asked.push((init?.headers as Record<string, string>)[APP_LOCALE_HEADER]);
        if (asked.length > 1) return Response.json(plan);
        // The tab switches while the service is busy and the page waits to ask again.
        setAppLocale("es");
        return Response.json(
          { error: { code: "service_unavailable", message: "Busy." } },
          { status: 503, headers: { "Retry-After": "0" } }
        );
      })
    );

    const outcome = await refreshReviewedPlan("testnet", undefined, {});
    expect(outcome.kind).toBe("unchanged");
    expect(asked).toEqual(["en", "en"]);
    expect(useDemolishStore.getState().planSignature?.locale).toBe(asked.at(-1) as "en");
  });
});

describe("the app header", () => {
  test("links to the site's pages in the language the app shows", async () => {
    await act(async () => {
      app(<NavBar network="testnet" />, false);
    });
    const hrefs = () =>
      ["LumenWipe home", "How it works", "Blog"].map((name) =>
        screen.getByRole("link", { name }).getAttribute("href")
      );
    expect(hrefs()).toEqual(["/", "/how-it-works", "/blog"]);
    await switchTo("Español");
    expect(
      ["Inicio de LumenWipe", "Cómo funciona", "Blog"].map((name) =>
        screen.getByRole("link", { name }).getAttribute("href")
      )
    ).toEqual(["/es", "/es/how-it-works", "/es/blog"]);
  });
});

describe("a receipt's step titles", () => {
  const confirmed: PlannedStep = { ...MERGE, status: "confirmed", txHash: "b".repeat(64) };

  test("record the language the plan was asked for in", () => {
    useDemolishStore.getState().reset();
    useDemolishStore.getState().setAddresses(SOURCE, DEST);
    useDemolishStore
      .getState()
      .setPlan(
        [confirmed],
        undefined,
        1,
        signatureOf(freshPlan([confirmed]), freshAccount(SOURCE), useDemolishStore.getState(), "es")
      );
    const record = buildReceiptRecord(useDemolishStore.getState(), {
      id: "r",
      network: "testnet",
      completedAt: "2026-12-10T00:00:00.000Z",
    });
    expect(record?.titlesLocale).toBe("es");
  });

  test("of a receipt saved before they were recorded read as English", () => {
    const saved = {
      version: RECORD_VERSION,
      id: "old",
      network: "testnet",
      sourceAddress: SOURCE,
      destinationAddress: DEST,
      mediatorRequired: false,
      outcome: "closed",
      completedAt: "2026-11-07T10:00:00.000Z",
      memo: null,
      transactions: [],
      groups: null,
      feeLumens: null,
      receivedLumens: null,
    } as unknown as ReceiptRecord;
    expect(normaliseHistory(saved).titlesLocale).toBe("en");
  });

  test("are shown only to a reader of their language", async () => {
    const record: ReceiptRecord = {
      version: RECORD_VERSION,
      id: "r",
      network: "testnet",
      sourceAddress: SOURCE,
      destinationAddress: DEST,
      mediatorRequired: false,
      outcome: "closed",
      completedAt: "2026-12-10T00:00:00.000Z",
      memo: null,
      transactions: [
        {
          txHash: confirmed.txHash!,
          label: "Merge account",
          stepTypes: ["MERGE"],
          stepTitles: ["Merge the account"],
        },
      ],
      titlesLocale: "en",
      groups: null,
      feeLumens: "0.0000100",
      receivedLumens: "1",
    };
    await act(async () => {
      app(
        <Receipt
          record={record}
          banner={null}
          received={{ state: "recorded", lumens: "1" }}
          onRetryReceived={() => {}}
        />
      );
    });
    expect(screen.getByText("Close the account and send the XLM").getAttribute("title")).toBe(
      "Merge the account"
    );
    await switchTo("Español");
    expect(screen.getByText("Cerrar la cuenta y enviar los XLM").getAttribute("title")).toBeNull();
  });
});
