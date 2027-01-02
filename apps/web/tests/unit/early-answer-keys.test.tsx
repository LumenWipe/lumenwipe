// An early answer counts only for exactly the request that a press is about to make: a close that
// was checked or planned for another address or account cannot be undone. One thing differs at a
// time here, so each part of the request is held on its own.
import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import type { Network } from "@/config/networks";
import { useFinalAnswers, type FinalQuestions } from "@/hooks/useFinalAnswers";
import { EarlyAnswer } from "@/lib/api/early-answer";
import { activeRegistry } from "@/lib/exchange-registry";
import { setAppLocale } from "@/lib/i18n/app-locale";
import { signatureOf } from "@/lib/plan/plan-freshness";
import { readReviewAhead, refreshReviewedPlan, type ReviewRead } from "@/lib/plan/refresh-plan";
import { useDemolishStore } from "@/store/demolish";
import { freshAccount } from "./fixtures/account";
import { fakeFetch } from "./fixtures/fetch";
import { freshPlan } from "./fixtures/fresh-plan";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
// Two listed exchanges: nothing on the page stops a press while one takes the place of the other.
const [EXCHANGE = "", SECOND = ""] = activeRegistry()
  .entries.filter((e) => e.network !== "testnet")
  .map((e) => e.address);

type What = "check" | "plan" | "account";
let asked: { what: What; path: string; body: unknown }[] = [];
const kinds = (): What[] => asked.map(({ what }) => what).sort();

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse("2027-01-02T12:00:00Z") });
  asked = [];
  useDemolishStore.getState().reset();
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch(async (url, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      const what: What = url.includes("/mediator/check/")
        ? "check"
        : url.includes("/close/plan")
          ? "plan"
          : "account";
      asked.push({ what, path: url, body });
      if (what === "check") {
        return Response.json({ requiresMediator: true, requiresMemo: true, available: true });
      }
      return Response.json(what === "plan" ? freshPlan([]) : freshAccount(SOURCE));
    })
  );
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  mock.restore();
  setAppLocale("en");
  useDemolishStore.getState().reset();
});

const EARLY: FinalQuestions = {
  network: "mainnet",
  locale: "en",
  destination: EXCHANGE,
  memo: "101",
  plan: { source: SOURCE, destination: EXCHANGE, decisions: [] },
};
const ANSWER = { id: `defi_positions:${SOURCE}`, choice: "no_defi_positions_confirmed_manually" };

test.each<[string, FinalQuestions, What[]]>([
  ["nothing", EARLY, []],
  // The check answers with a reason the page words itself, so its language is not part of it.
  ["the language", { ...EARLY, locale: "es" }, ["plan"]],
  ["the network", { ...EARLY, network: "testnet" }, ["check", "plan"]],
  ["the memo", { ...EARLY, memo: "102" }, ["check"]],
  [
    "the destination",
    { ...EARLY, destination: SECOND, plan: { ...EARLY.plan, destination: SECOND } },
    ["check", "plan"],
  ],
  ["the account", { ...EARLY, plan: { ...EARLY.plan, source: OTHER } }, ["plan"]],
  ["an answer", { ...EARLY, plan: { ...EARLY.plan, decisions: [ANSWER] } }, ["plan"]],
])("when %s differs, the press to the review asks again for what it is part of", async (...row) => {
  const [, now, again] = row;
  expect(SECOND).not.toBe("");
  const { result } = renderHook(() => useFinalAnswers(EARLY));
  await act(async () => {
    jest.advanceTimersByTime(1_000);
  });
  expect(kinds()).toEqual(["check", "plan"]);

  asked = [];
  await act(async () => {
    const answers = result.current.press(now, {});
    await answers.refusal;
    await answers.plan(now);
    answers.end();
  });
  expect(kinds()).toEqual(again);
  for (const { what, path, body } of asked) {
    if (what === "check")
      expect(path).toBe(`/api/${now.network}/mediator/check/${now.destination}`);
    else
      expect({ path, body }).toEqual({ path: `/api/v1/${now.network}/close/plan`, body: now.plan });
  }
});

test.each<[string, () => void, Network]>([
  ["nothing", () => {}, "testnet"],
  ["the network", () => {}, "mainnet"],
  ["the language", () => setAppLocale("es"), "testnet"],
  ["the account", () => useDemolishStore.setState({ sourceAddress: OTHER }), "testnet"],
  ["the destination", () => useDemolishStore.setState({ destinationAddress: OTHER }), "testnet"],
  ["an answer", () => useDemolishStore.getState().acknowledgeDefiPositions(SOURCE), "testnet"],
  ["the plan on screen", () => useDemolishStore.setState({ planPreparedAt: 1 }), "testnet"],
])("when %s differs, the confirm reads the account and the plan again", async (...row) => {
  const [differs, change, network] = row;
  const store = useDemolishStore.getState();
  store.setAddresses(SOURCE, DEST);
  store.setAccountState(freshAccount(SOURCE));
  const reviewed = freshPlan([]);
  const signature = signatureOf(reviewed, freshAccount(SOURCE), useDemolishStore.getState());
  store.setPlan([], reviewed.planHash, 0, signature);
  store.setPhase("PREFLIGHT_COMPLETE");
  const early = new EarlyAnswer<ReviewRead>(10_000);
  await act(async () => readReviewAhead("testnet", early));
  expect(kinds()).toEqual(["account", "plan"]);

  asked = [];
  change();
  await refreshReviewedPlan(network, undefined, {}, early);
  expect(kinds()).toEqual(differs === "nothing" ? [] : ["account", "plan"]);
});
