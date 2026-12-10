import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import AnalyzePage from "@/app/(app)/[network]/analyze/page";
import { REPLAN_DELAY_MS } from "@/lib/plan/replan-delay";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import { freshAccount } from "./fixtures/account";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { fakeFetch } from "./fixtures/fetch";
import { freshPlan } from "./fixtures/fresh-plan";
import { stubSavedCloses } from "./fixtures/saved-closes";

const SOURCE = Keypair.random().publicKey();
const plans: { body: string; signal: AbortSignal | null }[] = [];

async function analyzed(): Promise<void> {
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch(async (url, init) => {
      if (url.includes("/close/plan")) {
        plans.push({ body: String(init?.body), signal: init?.signal ?? null });
        return Response.json(freshPlan([]));
      }
      if (url.includes("/account/")) {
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
    render(<AnalyzePage params={params} />);
  });
  await waitFor(() => expect(screen.getByText("Account analyzed")).toBeTruthy());
}

const acknowledge = (address: string | null) =>
  act(() => useDemolishStore.getState().acknowledgeDefiPositions(address));

beforeEach(() => {
  stubSavedCloses();
  plans.length = 0;
  window.sessionStorage.clear();
  useDemolishStore.getState().reset();
  useNetworkStore.setState({ network: "testnet" });
  const router = { push: () => {}, replace: () => {} };
  spyOn(navigation, "useRouter").mockImplementation(() => router as never);
  spyOn(navigation, "useSearchParams").mockImplementation(
    () => new URLSearchParams(`source=${SOURCE}`) as never
  );
});

afterEach(() => {
  cleanup();
  mock.restore();
  window.sessionStorage.clear();
});

test("ten answer changes in a row ask for one plan, with the last answers, once the user pauses", async () => {
  await analyzed();
  const before = plans.length;

  for (let i = 0; i < 10; i++) {
    await acknowledge(i % 2 === 0 ? SOURCE : null);
    await act(() => Bun.sleep(100));
  }
  await acknowledge(SOURCE);
  expect(plans.length).toBe(before);

  await act(() => Bun.sleep(REPLAN_DELAY_MS + 200));
  await waitFor(() => expect(plans.length).toBe(before + 1));
  expect(plans.at(-1)!.body).toContain(SOURCE);
  expect(plans.at(-1)!.signal).not.toBeNull();
});

test("the plan reads as updating from the first changed answer, before it is asked for", async () => {
  await analyzed();
  const before = plans.length;

  await acknowledge(SOURCE);

  expect(plans.length).toBe(before);
  expect(screen.getAllByText("The plan is being updated").length).toBeGreaterThan(0);
  await act(() => Bun.sleep(REPLAN_DELAY_MS + 200));
  await waitFor(() => expect(screen.queryByText("The plan is being updated")).toBeNull());
});

test("changing an answer and changing it back before the delay asks for nothing", async () => {
  await analyzed();
  const before = plans.length;

  await acknowledge(SOURCE);
  await acknowledge(null);
  await act(() => Bun.sleep(REPLAN_DELAY_MS + 200));

  expect(plans.length).toBe(before);
  expect(screen.queryByText("The plan is being updated")).toBeNull();
});
