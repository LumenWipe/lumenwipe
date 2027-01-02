import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import AnalyzePage from "@/app/(app)/[network]/analyze/page";
import ExecutePage from "@/app/(app)/[network]/execute/page";
import ReviewPage from "@/app/(app)/[network]/review/page";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { DemolishPhase, PlannedStep } from "@/types/plan";
import { freshAccount } from "./fixtures/account";
import { fakeFetch } from "./fixtures/fetch";
import { freshPlan } from "./fixtures/fresh-plan";
import { fakeRouter, searchParams } from "./fixtures/navigation";
import { stubSavedCloses } from "./fixtures/saved-closes";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const STEP: PlannedStep = {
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
const params = Object.assign(Promise.resolve({ network: "testnet" as const }), {
  status: "fulfilled",
  value: { network: "testnet" as const },
});

let prefetch: ReturnType<typeof mock>;

beforeEach(() => {
  stubSavedCloses();
  window.sessionStorage.clear();
  useDemolishStore.getState().reset();
  useNetworkStore.setState({ network: "testnet" });
  prefetch = mock(() => {});
  const router = fakeRouter({ prefetch });
  const query = searchParams(`source=${SOURCE}`);
  spyOn(navigation, "useRouter").mockImplementation(() => router);
  spyOn(navigation, "useSearchParams").mockImplementation(() => query);
});

afterEach(() => {
  cleanup();
  mock.restore();
  window.sessionStorage.clear();
});

/** What the page loaded ahead when it is opened with a plan, in `phase`. */
async function aheadOf(Page: typeof ExecutePage, phase: DemolishPhase): Promise<unknown[][]> {
  useDemolishStore.getState().setAddresses(SOURCE, DEST);
  useDemolishStore.getState().setPlan([STEP]);
  useDemolishStore.getState().setPhase(phase);
  await act(async () => {
    render(<Page params={params} />);
  });
  return prefetch.mock.calls;
}

test("the analysis loads the review, whole, once it is on screen", async () => {
  let land = (): void => {};
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch(async (url) => {
      if (url.includes("/account/")) return Response.json(freshAccount(SOURCE));
      if (!url.includes("/close/plan")) return Response.json({});
      return new Promise((resolve) => (land = () => resolve(Response.json(freshPlan([])))));
    })
  );
  await act(async () => {
    render(<AnalyzePage params={params} />);
  });
  expect(prefetch).not.toHaveBeenCalled();

  await act(async () => land());
  await screen.findByRole("heading", { name: "Decide what happens to each item" });
  expect(prefetch.mock.calls).toEqual([["/testnet/review", { kind: "full" }]]);
});

test("an account that could not be read loads no page ahead", async () => {
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch(() =>
      Response.json({ error: { code: "account_not_found", message: "raw" } }, { status: 404 })
    )
  );
  await act(async () => {
    render(<AnalyzePage params={params} />);
  });
  await screen.findByRole("alert");
  expect(prefetch).not.toHaveBeenCalled();
});

test("the review loads the signing page", async () => {
  expect(await aheadOf(ReviewPage, "PREFLIGHT_COMPLETE")).toEqual([
    ["/testnet/execute", { kind: "full" }],
  ]);
});

test("a review that sends the close to another page loads none", async () => {
  expect(await aheadOf(ReviewPage, "STEP_EXECUTING")).toEqual([]);
});

test("the signing page loads the receipt", async () => {
  expect(await aheadOf(ExecutePage, "STEP_EXECUTING")).toEqual([
    ["/testnet/complete", { kind: "full" }],
  ]);
});

test("the signing page without a plan loads none", async () => {
  await act(async () => {
    render(<ExecutePage params={params} />);
  });
  expect(prefetch).not.toHaveBeenCalled();
});
