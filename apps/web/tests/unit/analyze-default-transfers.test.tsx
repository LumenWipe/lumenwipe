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

// The defaults are checked by the page's own plan, asked with them, never by a request of their
// own: the API runs one plan per account at a time and answers an older one `plan_superseded`.

const SOURCE = Keypair.random().publicKey();
const WALLET = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const NORT = `NORT:${ISSUER}`;
const AQUA = `AQUA:${ISSUER}`;
const plans: string[] = [];
let answer: (body: string) => Response = () => Response.json(freshPlan([]));
const plansHeld: Promise<Response>[] = [];

async function analyzed(): Promise<void> {
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch(async (url, init) => {
      if (url.includes("/close/plan")) {
        plans.push(String(init?.body));
        const held = plansHeld.length;
        const response = answer(String(init?.body));
        return plansHeld.length > held ? plansHeld.at(-1)! : response;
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

const replanned = () => act(() => Bun.sleep(REPLAN_DELAY_MS + 200));

beforeEach(() => {
  stubSavedCloses();
  plans.length = 0;
  plansHeld.length = 0;
  answer = () => Response.json(freshPlan([]));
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

test("the page's own plan asks with the defaults and settles them, with no request of their own", async () => {
  await analyzed();
  const before = plans.length;
  answer = (body) =>
    Response.json(
      freshPlan([], {
        blockers: body.includes("AQUA")
          ? [
              {
                code: "destination_lacks_trustline",
                message: "AQUA cannot be received.",
                asset: AQUA,
                destination: WALLET,
              },
            ]
          : [],
      })
    );

  act(() => useDemolishStore.getState().reconcileDefaultTransfers(WALLET, [NORT, AQUA]));
  await replanned();
  await waitFor(() => expect(useDemolishStore.getState().transferDefaults[NORT]?.check).toBe("ok"));

  expect(plans.length).toBe(before + 1);
  const asked = JSON.parse(plans.at(-1)!) as { decisions: { choice: string }[] };
  expect(asked.decisions.filter((d) => d.choice === "transfer_to_account")).toHaveLength(2);
  expect(useDemolishStore.getState().refusedDefaults[AQUA]).toEqual({
    destination: WALLET,
    code: "destination_lacks_trustline",
  });
  // Said on the asset's card, never in the plan's blocker list.
  expect(screen.queryByText("AQUA cannot be received.")).toBeNull();
});

test("a plan answered for answers that have changed since settles nothing", async () => {
  await analyzed();
  let release: () => void = () => {};
  answer = () => Response.json(freshPlan([]));
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const respond = answer;
  answer = (body) => {
    plansHeld.push(held.then(() => respond(body)));
    return undefined as never;
  };
  act(() => useDemolishStore.getState().reconcileDefaultTransfers(WALLET, [NORT]));
  await replanned();
  await waitFor(() => expect(plansHeld.length).toBe(1));
  act(() => useDemolishStore.getState().reconcileDefaultTransfers(WALLET, [NORT, AQUA]));
  release();
  await act(() => Bun.sleep(50));
  expect(useDemolishStore.getState().transferDefaults[NORT]?.check).toBe("pending");
  expect(useDemolishStore.getState().transferDefaults[AQUA]?.check).toBe("pending");
});

test("a plan the API superseded with a newer one shows no error and is not asked again", async () => {
  await analyzed();
  const before = plans.length;
  answer = () =>
    Response.json(
      { error: { code: "plan_superseded", message: "Too many requests." } },
      { status: 429 }
    );
  act(() => useDemolishStore.getState().acknowledgeDefiPositions(SOURCE));
  await replanned();
  await waitFor(() => expect(plans.length).toBe(before + 1));
  await act(() => Bun.sleep(300));
  expect(plans.length).toBe(before + 1);
  expect(screen.queryByText(/Too many requests/i)).toBeNull();
  expect(screen.queryByRole("button", { name: /Try again/i })).toBeNull();
});
