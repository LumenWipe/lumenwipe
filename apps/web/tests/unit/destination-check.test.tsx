import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import PlanView from "@/components/plan/PlanView";
import { activeRegistry } from "@/lib/exchange-registry";
import { destinationRefusal } from "@/lib/plan/destination-check";
import { ApiRequestError } from "@/lib/utils/user-error";
import { useDemolishStore } from "@/store/demolish";
import type { AccountState } from "@/types/account";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { fakeFetch } from "./fixtures/fetch";
import { noticeText, type Notice } from "@/lib/i18n/notice";

/** A refusal as an English reader sees it. */
const worded = (notice: Notice | null): string | null =>
  notice === null ? null : noticeText(notice, "en");

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const PLANTED = Keypair.random().publicKey();

const account = {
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
} as AccountState;

const PASSING_ANSWERS = [
  { requiresMediator: false, requiresMemo: false, available: true, reason: "one" },
  {
    requiresMediator: false,
    requiresMemo: false,
    available: false,
    reason: "two",
    memoType: "hash",
    exchangeName: "Planted",
    registryFresh: false,
    destination: PLANTED,
    memo: "planted",
    minAmountOut: "1",
    destMin: "1",
  },
];

function answering(answer: unknown) {
  return spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch(async (url) =>
      url.includes("/mediator/check/")
        ? Response.json(answer)
        : Response.json({
            status: "ready",
            blockers: [],
            steps: [],
            decisionPoints: [],
            planHash: "h",
          })
    )
  );
}

/** What the close would carry into signing after the check, and what it asked the API for. */
async function proceedWith(answer: unknown): Promise<{ store: string; planBody: unknown }> {
  useDemolishStore.getState().reset();
  const fetched = answering(answer);
  useDemolishStore.setState({ destinationAddress: DEST, destinationAcknowledgedFor: DEST });
  await act(async () => {
    render(
      <PlanView
        account={account}
        conversions={[]}
        claimableBalanceDecisions={[]}
        blockers={[]}
        planFeeStroops={null}
        network="testnet"
        onRefresh={() => {}}
        loading={false}
      />
    );
  });
  fireEvent.click(screen.getByRole("button", { name: /review the full plan/i }));
  await waitFor(() => expect(useDemolishStore.getState().phase).toBe("PREFLIGHT_COMPLETE"));

  const planCall = fetched.mock.calls.find(([url]) => String(url).includes("/close/plan"));
  const planBody = JSON.parse(String(planCall?.[1]?.body));
  // The reset count and the time the plan was prepared differ by construction: each run here
  // starts from its own reset, a moment after the last.
  const { closeEpoch: _epoch, planPreparedAt: _at, ...state } = useDemolishStore.getState();
  const store = JSON.stringify(state);
  cleanup();
  mock.restore();
  mockRouter();
  return { store, planBody };
}

function mockRouter(): void {
  const router = { push: () => {}, replace: () => {} };
  spyOn(navigation, "useRouter").mockImplementation(() => router as never);
}

beforeEach(mockRouter);

afterEach(() => {
  cleanup();
  mock.restore();
});

test("two answers that both pass leave the same store and the same plan request", async () => {
  const [first, second] = [
    await proceedWith(PASSING_ANSWERS[0]),
    await proceedWith(PASSING_ANSWERS[1]),
  ];
  expect(second).toEqual(first);
  expect(second.store).not.toContain(PLANTED);
});

test("an answer that disagrees with the bundled registry is refused", async () => {
  answering({ requiresMediator: true, available: true });
  expect(await destinationRefusal("testnet", DEST, "").then(worded)).toContain(
    "could not be confirmed"
  );
});

test("a listed exchange with no relay available is refused", async () => {
  const exchange = activeRegistry().entries.find((e) => e.requiresMediator);
  answering({ requiresMediator: true, available: false });
  expect(await destinationRefusal("testnet", exchange?.address ?? "", "").then(worded)).toContain(
    "isn't available right now"
  );
});

test("a destination that needs a memo is refused without one and passes with one", async () => {
  answering({ requiresMediator: false, requiresMemo: true });
  expect(await destinationRefusal("testnet", DEST, "").then(worded)).toContain("needs a memo");
  expect(await destinationRefusal("testnet", DEST, "123").then(worded)).toBeNull();
});

test("a failed check throws the API's answer, so the caller can say what went wrong", async () => {
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch(
      async () =>
        new Response("", {
          status: 503,
          headers: { "Retry-After": "30" },
        })
    )
  );
  const err = await destinationRefusal("testnet", DEST, "")
    .then(worded)
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiRequestError);
  expect((err as ApiRequestError).status).toBe(503);
  expect((err as ApiRequestError).retryAfterSeconds).toBe(30);
});

async function renderReadyPlan(): Promise<void> {
  useDemolishStore.getState().reset();
  answering(PASSING_ANSWERS[0]);
  useDemolishStore.setState({ destinationAddress: DEST, destinationAcknowledgedFor: DEST });
  await act(async () => {
    render(
      <PlanView
        account={account}
        conversions={[]}
        claimableBalanceDecisions={[]}
        blockers={[]}
        planFeeStroops={null}
        network="testnet"
        onRefresh={() => {}}
        loading={false}
      />
    );
  });
}

test("a wallet destination carries no memo, even one kept from before", async () => {
  useDemolishStore.getState().reset();
  const fetched = answering(PASSING_ANSWERS[0]);
  useDemolishStore.setState({
    destinationAddress: DEST,
    destinationAcknowledgedFor: DEST,
    memo: "4242",
    memoType: "id",
  });
  await act(async () => {
    render(
      <PlanView
        account={account}
        conversions={[]}
        claimableBalanceDecisions={[]}
        blockers={[]}
        planFeeStroops={null}
        network="testnet"
        onRefresh={() => {}}
        loading={false}
      />
    );
  });
  expect(screen.queryByRole("textbox", { name: /Payment memo/ })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: /review the full plan/i }));
  await waitFor(() => expect(useDemolishStore.getState().phase).toBe("PREFLIGHT_COMPLETE"));

  const { memo, memoType } = useDemolishStore.getState();
  expect({ memo, memoType }).toEqual({ memo: null, memoType: null });
  const planCall = fetched.mock.calls.find(([url]) => String(url).includes("/close/plan"));
  expect(JSON.stringify(JSON.parse(String(planCall?.[1]?.body)))).not.toContain("4242");
});
