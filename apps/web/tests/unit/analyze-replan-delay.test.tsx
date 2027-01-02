import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
import { fakeRouter } from "./fixtures/navigation";
import { stubSavedCloses } from "./fixtures/saved-closes";

const SOURCE = Keypair.random().publicKey();
const CONFIRMED = "no_defi_positions_confirmed_manually";
const UPDATING = "The plan is being updated";
const ready = (): Response => Response.json(freshPlan([]));
const plans: { body: string; signal: AbortSignal | null }[] = [];
let answer: () => Response | Promise<Response>;

async function analyzed(): Promise<void> {
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch(async (url, init) => {
      if (url.includes("/close/plan")) {
        plans.push({ body: String(init?.body), signal: init?.signal ?? null });
        return answer();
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
  act(async () => useDemolishStore.getState().acknowledgeDefiPositions(address));
const pass = (ms: number) => act(() => Bun.sleep(ms));
const isUpdating = () => screen.queryAllByText(UPDATING).length > 0;

/** Holds every plan from now on until it is let go: the one asked for last. */
function holdPlans(): () => Promise<void> {
  let land = (): void => {};
  answer = () => new Promise((resolve) => (land = () => resolve(ready())));
  return () => act(async () => land());
}

beforeEach(() => {
  stubSavedCloses();
  plans.length = 0;
  answer = ready;
  window.sessionStorage.clear();
  useDemolishStore.getState().reset();
  useNetworkStore.setState({ network: "testnet" });
  const router = fakeRouter();
  spyOn(navigation, "useRouter").mockImplementation(() => router);
  spyOn(navigation, "useSearchParams").mockImplementation(
    () => new URLSearchParams(`source=${SOURCE}`) as never
  );
});

afterEach(() => {
  cleanup();
  mock.restore();
  window.sessionStorage.clear();
});

test("an answer changed after a pause is asked about at once", async () => {
  await analyzed();
  const before = plans.length;

  await acknowledge(SOURCE);
  expect(plans.length).toBe(before + 1);
  expect(plans.at(-1)!.body).toContain(CONFIRMED);

  await pass(REPLAN_DELAY_MS + 200);
  expect(plans.length).toBe(before + 1);
  expect(isUpdating()).toBe(false);

  await acknowledge(null);
  expect(plans.length).toBe(before + 2);
  expect(plans.at(-1)!.body).not.toContain(CONFIRMED);
});

test("the answers that follow without a pause ask for one plan, with the last of them, once the user stops", async () => {
  await analyzed();
  const before = plans.length;

  await acknowledge(SOURCE);
  for (let i = 0; i < 9; i++) {
    await pass(200);
    await acknowledge(i % 2 === 0 ? null : SOURCE);
  }
  expect(plans.length).toBe(before + 1);
  expect(isUpdating()).toBe(true);

  await pass(REPLAN_DELAY_MS + 200);
  await waitFor(() => expect(plans.length).toBe(before + 2));
  expect(isUpdating()).toBe(false);
  expect(plans.at(-1)!.body).not.toContain(CONFIRMED);
  expect(plans.at(-1)!.signal).not.toBeNull();
});

test("the plan reads as updating until the latest answer has its own, also when an earlier one lands first", async () => {
  await analyzed();
  const before = plans.length;
  const land = holdPlans();

  await acknowledge(SOURCE);
  expect(isUpdating()).toBe(true);
  await acknowledge(null);
  await land();
  expect(plans.length).toBe(before + 1);
  expect(isUpdating()).toBe(true);
  expect(screen.queryByText("Plan updated")).toBeNull();

  await pass(REPLAN_DELAY_MS + 200);
  expect(plans.length).toBe(before + 2);
  expect(isUpdating()).toBe(true);
  await land();
  expect(isUpdating()).toBe(false);
  expect(screen.getByText("Plan updated")).toBeTruthy();
});

test("a refresh that lands before the latest answer has its plan leaves the plan updating", async () => {
  await analyzed();
  await acknowledge(SOURCE);
  const before = plans.length;
  const land = holdPlans();

  await act(async () => void fireEvent.click(screen.getByRole("button", { name: /refresh/i })));
  await acknowledge(null);
  await land();
  expect(plans.length).toBe(before + 1);
  expect(isUpdating()).toBe(true);

  await pass(REPLAN_DELAY_MS + 200);
  await land();
  expect(plans.length).toBe(before + 2);
  expect(isUpdating()).toBe(false);
});

test("an answer changed and changed back to the one just asked about asks for nothing more", async () => {
  await analyzed();
  const before = plans.length;

  await acknowledge(SOURCE);
  await acknowledge(null);
  await acknowledge(SOURCE);
  await pass(REPLAN_DELAY_MS + 200);
  expect(plans.length).toBe(before + 1);
  expect(isUpdating()).toBe(false);

  await acknowledge(null);
  expect(plans.length).toBe(before + 2);
  expect(isUpdating()).toBe(false);
});
