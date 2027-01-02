import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Suspense } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import AnalyzePage from "@/app/(app)/[network]/analyze/page";
import HomePage from "@/app/(app)/[network]/page";
import { formatStartedAt } from "@/components/execution/ResumeBanner";
import { LocaleProvider } from "@/lib/i18n/locale-context";
import * as recovery from "@/lib/session/recovery";
import { findResumableSession } from "@/lib/session/recovery";
import * as sessionStore from "@/lib/session/store";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { AccountState } from "@/types/account";
import { freshAccount } from "./fixtures/account";
import { fakeFetch } from "./fixtures/fetch";
import { fakeRouter } from "./fixtures/navigation";
import { stubSavedCloses } from "./fixtures/saved-closes";

const SOURCE = Keypair.random().publicKey();
const LAST_AT = "2026-12-09T15:20:00.000Z";
const params = Object.assign(Promise.resolve({ network: "testnet" as const }), {
  status: "fulfilled",
  value: { network: "testnet" as const },
});

let account: AccountState;

beforeEach(() => {
  stubSavedCloses();
  useDemolishStore.getState().reset();
  useNetworkStore.setState({ network: "testnet" });
  account = freshAccount(SOURCE, { recentCloseActivity: { transactions: 1, lastAt: LAST_AT } });
  const router = fakeRouter({ push: mock(() => {}) });
  spyOn(navigation, "useRouter").mockImplementation(() => router);
  spyOn(navigation, "useSearchParams").mockImplementation(
    () => new URLSearchParams(`source=${SOURCE}`) as never
  );
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch((url) => {
      if (url.includes("/account/")) return Response.json(account);
      if (url.includes("/close/plan")) {
        return Response.json({ status: "ready", blockers: [], steps: [], decisionPoints: [] });
      }
      return Response.json({});
    })
  );
});

afterEach(() => {
  cleanup();
  mock.restore();
});

describe("saved closes this browser cannot read", () => {
  test("are a failed read, never nothing saved", async () => {
    spyOn(sessionStore, "listSessions").mockRejectedValue(new Error("blocked"));
    spyOn(sessionStore, "expireSessions").mockRejectedValue(new Error("blocked"));
    spyOn(console, "error").mockImplementation(() => {});
    expect(await findResumableSession("testnet")).toEqual({ kind: "failed" });
  });

  test("the start page says so", async () => {
    spyOn(recovery, "findResumableSession").mockResolvedValue({ kind: "failed" });
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <HomePage params={Promise.resolve({ network: "testnet" })} />
        </Suspense>
      );
    });
    expect((await screen.findByText(/could not read its saved closes/)).getAttribute("role")).toBe(
      "status"
    );
  });

  test("nothing saved says nothing", async () => {
    spyOn(recovery, "findResumableSession").mockResolvedValue({ kind: "none" });
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <HomePage params={Promise.resolve({ network: "testnet" })} />
        </Suspense>
      );
    });
    expect(screen.queryByText(/could not read its saved closes/)).toBeNull();
  });
});

describe("an account whose recent transactions look like a close", () => {
  async function analyzed(locale: "en" | "es" = "en"): Promise<void> {
    await act(async () => {
      render(
        <LocaleProvider locale={locale}>
          <AnalyzePage params={params} />
        </LocaleProvider>
      );
    });
    await screen.findByRole("heading", { level: 1 });
  }

  test("analysis says a close may have been started, and plans from the account as it is", async () => {
    await analyzed();
    const notice = screen.getByTestId("recent-close-activity");
    expect(notice.textContent).toContain("This account may be partly closed");
    expect(notice.textContent).toContain("A transaction on this account in the last 7 days");
    expect(notice.textContent).toContain(formatStartedAt(LAST_AT, "en"));
    expect(notice.textContent).toContain("continues from what is left on the account");
  });

  test("in Spanish too", async () => {
    account = freshAccount(SOURCE, { recentCloseActivity: { transactions: 3, lastAt: LAST_AT } });
    await analyzed("es");
    expect(screen.getByTestId("recent-close-activity").textContent).toContain(
      "3 transacciones de esta cuenta en los últimos 7 días quitaron entradas"
    );
  });

  test("none found says nothing", async () => {
    account = freshAccount(SOURCE, { recentCloseActivity: null });
    await analyzed();
    expect(screen.queryByTestId("recent-close-activity")).toBeNull();
  });

  test("a close resumed from this browser's record is described by the record instead", async () => {
    useDemolishStore.getState().setAddresses(SOURCE, Keypair.random().publicKey());
    useDemolishStore.setState({
      sessionId: "s",
      resumedClose: {
        source: SOURCE,
        startedAt: LAST_AT,
        completedSteps: [],
        stepCount: 3,
        currentStepIndex: 1,
      },
    });
    await analyzed();
    expect(screen.getByText(/Continuing a close you started on/)).toBeTruthy();
    expect(screen.queryByTestId("recent-close-activity")).toBeNull();
  });
});
