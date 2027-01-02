import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import * as navigation from "next/navigation";
import AnalyzePage from "@/app/(app)/[network]/analyze/page";
import {
  DEFI_POSITIONS_UNAVAILABLE_CODE,
  ISSUER_SUPPLY_BLOCKER_CODE,
} from "@/lib/plan/resolvable-blockers";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { AccountState } from "@/types/account";
import type { PlanResponse } from "@/types/close-api";
import { freshAccount } from "./fixtures/account";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { fakeFetch } from "./fixtures/fetch";
import { freshPlan } from "./fixtures/fresh-plan";
import { fakeRouter } from "./fixtures/navigation";
import { stubSavedCloses } from "./fixtures/saved-closes";

const SOURCE = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const TKN = `TKN:${ISSUER}`;

function account(): AccountState {
  return freshAccount(SOURCE, {
    numSubEntries: 1,
    trustlines: [
      {
        asset: TKN,
        code: "TKN",
        issuer: ISSUER,
        balance: "5.0000000",
        limit: "1000",
        authorized: true,
        authorization: "authorized",
        clawbackEnabled: false,
      },
    ],
    defiPositions: emptyDefiPositionsResult(SOURCE),
  });
}

function planBlockedBy(blocker: { code?: string; message: string }): PlanResponse {
  return freshPlan([], {
    status: "needs_decisions",
    blockers: [blocker],
    decisionPoints: [
      {
        id: `asset:TKN-${ISSUER}`,
        type: "asset_disposition",
        subject: {
          kind: "trustline",
          asset: TKN,
          balance: "5.0000000",
          convertible: true,
          arrivesFromExit: false,
          quote: { estimatedReceive: "20000000", minAmountOut: "19000000" },
        },
        options: [{ id: "convert_to_xlm" }, { id: "transfer_to_account" }],
        default: "convert_to_xlm",
        required: true,
      },
    ],
  } as never) as PlanResponse;
}

async function analyzed(plan: PlanResponse): Promise<void> {
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch(async (url) => {
      if (url.includes("/close/plan")) return Response.json(plan);
      if (url.includes("/account/")) return Response.json(account());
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

beforeEach(() => {
  stubSavedCloses();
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

test("the assets show beside an open DeFi positions confirmation", async () => {
  await analyzed(
    planBlockedBy({ code: DEFI_POSITIONS_UNAVAILABLE_CODE, message: "Confirm the trustlines." })
  );
  expect(screen.getByText("Handle assets")).toBeTruthy();
});

test("the assets show beside an open issuer supply acknowledgement", async () => {
  await analyzed(
    planBlockedBy({ code: ISSUER_SUPPLY_BLOCKER_CODE, message: "Acknowledge the supply." })
  );
  expect(screen.getByText("Handle assets")).toBeTruthy();
});

test("any other hard blocker still withholds the assets", async () => {
  await analyzed(planBlockedBy({ message: "The destination has no trustline." }));
  expect(screen.queryByText("Handle assets")).toBeNull();
});
