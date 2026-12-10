import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import ExecutePage from "@/app/(app)/[network]/execute/page";
import ReviewPage from "@/app/(app)/[network]/review/page";
import HomePage from "@/app/(app)/[network]/page";
import { useDemolishStore } from "@/store/demolish";
import * as recovery from "@/lib/session/recovery";
import type { SessionRecord } from "@/types/session";
import type { PlannedStep } from "@/types/plan";
import { fakeRouter } from "./fixtures/navigation";
import { stubSavedCloses } from "./fixtures/saved-closes";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();

const STALE_STEP: PlannedStep = {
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

function settled<T>(value: T): Promise<T> {
  return Object.assign(Promise.resolve(value), { status: "fulfilled", value });
}

function stubRouter() {
  const calls: string[] = [];
  const router = fakeRouter({
    push: (path) => calls.push(`push ${path}`),
    replace: (path) => calls.push(`replace ${path}`),
  });
  spyOn(navigation, "useRouter").mockImplementation(() => router);
  return calls;
}

beforeEach(() => {
  stubSavedCloses();
  useDemolishStore.getState().reset();
  useDemolishStore.setState({ sourceAddress: SOURCE, destinationAddress: DEST });
  useDemolishStore.getState().setPlan([STALE_STEP]);
  useDemolishStore.getState().setPhase("STEP_EXECUTING");
});
afterEach(() => {
  mock.restore();
});

test("a discarded plan sends /execute back to /analyze for a fresh plan", async () => {
  const calls = stubRouter();
  await act(async () => {
    render(<ExecutePage params={settled({ network: "testnet" as const })} />);
  });
  act(() => useDemolishStore.getState().discardPlan({ key: "planChanged" }));
  await waitFor(() => expect(calls).toContain("replace /testnet/analyze"));
});

test("landing on /execute with a discarded plan goes only to /analyze, keeping the notice", async () => {
  const calls = stubRouter();
  useDemolishStore.getState().discardPlan({ key: "planChanged" });
  let container!: HTMLElement;
  await act(async () => {
    ({ container } = render(<ExecutePage params={settled({ network: "testnet" as const })} />));
  });
  expect(calls).toEqual(["replace /testnet/analyze"]);
  const state = useDemolishStore.getState();
  expect(state.executeInterrupted).toBe(false);
  expect(state.planChangedNotice).toEqual({ key: "planChanged" });
  expect(container.innerHTML).toBe("");
});

test("a discarded plan cannot be confirmed again on /review", async () => {
  const calls = stubRouter();
  useDemolishStore.getState().discardPlan({ key: "planChanged" });
  await act(async () => {
    render(<ReviewPage params={settled({ network: "testnet" as const })} />);
  });
  expect(calls).toContain("replace /testnet/analyze");
  expect(screen.queryByRole("button", { name: /confirm|close|begin/i })).toBeNull();
  expect(useDemolishStore.getState().phase).not.toBe("STEP_EXECUTING");
});

test("resuming the saved close record re-plans from /analyze, never the discarded plan", async () => {
  const calls = stubRouter();
  useDemolishStore.getState().discardPlan({ key: "planChanged" });
  const record: SessionRecord = {
    version: 1,
    id: "session-1",
    network: "testnet",
    sourceAddress: SOURCE,
    destinationAddress: DEST,
    memo: null,
    memoType: null,
    mediatorRequired: false,
    completedSteps: [],
    currentStepIndex: 0,
    stepCount: null,
    stepBase: 0,
    status: "in_progress",
    createdAt: "2026-10-31T00:00:00.000Z",
    updatedAt: "2026-10-31T00:00:00.000Z",
  };
  spyOn(recovery, "findResumableSession").mockResolvedValue({ kind: "found", session: record });
  await act(async () => {
    render(<HomePage params={settled({ network: "testnet" as const })} />);
  });
  fireEvent.click(await screen.findByRole("button", { name: /^Resume this close/ }));

  expect(calls).toEqual([`push /testnet/analyze?source=${encodeURIComponent(SOURCE)}`]);
  const state = useDemolishStore.getState();
  expect(state.executionPlan).toEqual([]);
  expect(state.phase).not.toBe("STEP_EXECUTING");
});
