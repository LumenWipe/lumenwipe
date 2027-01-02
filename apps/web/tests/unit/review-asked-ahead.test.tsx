// The account and the plan that a confirm compares with what was reviewed are asked for when the
// consent is given. The confirm must still compare them, and only when they are about the review
// on screen and a few seconds old at most.
import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import type { PlanResponse } from "@lumenwipe/sdk";
import * as navigation from "next/navigation";
import ReviewView from "@/components/review/ReviewView";
import { LocaleProvider, useChooseLocale } from "@/lib/i18n/locale-context";
import { setAppLocale } from "@/lib/i18n/app-locale";
import { APP_LOCALE_HEADER } from "@/lib/i18n/locale";
import { signatureOf } from "@/lib/plan/plan-freshness";
import { REVIEW_READ_MAX_AGE_MS } from "@/lib/plan/refresh-plan";
import * as closeRecord from "@/lib/session/close-record";
import * as recovery from "@/lib/session/recovery";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { AccountState } from "@/types/account";
import type { PlannedStep } from "@/types/plan";
import { freshAccount } from "./fixtures/account";
import { fakeFetch } from "./fixtures/fetch";
import { freshPlan } from "./fixtures/fresh-plan";
import { fakeRouter } from "./fixtures/navigation";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const START = Date.parse("2027-01-02T12:00:00Z");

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

const planOf = (hash: string, over: Partial<PlanResponse> = {}): PlanResponse =>
  freshPlan([STEP], { planHash: hash.repeat(64), ...over });
const REVIEWED = planOf("0");

type What = "account" | "plan";
type Answer = () => Response | Promise<Response>;
const account =
  (over: Partial<AccountState> = {}): Answer =>
  () =>
    Response.json(freshAccount(SOURCE, over));
const plan =
  (hash: string, over: Partial<PlanResponse> = {}): Answer =>
  () =>
    Response.json(planOf(hash, over));
const broken = (): Response =>
  Response.json({ error: { code: "internal_error", message: "no" } }, { status: 500 });
const busy = (): Response =>
  Response.json(
    { error: { code: "service_unavailable", message: "busy" } },
    { status: 503, headers: { "Retry-After": "30" } }
  );
const never = (): Promise<Response> => new Promise(() => {});

interface Sent {
  what: What;
  body: unknown;
  locale: string | null;
  signal: AbortSignal | null;
}

/** Answers each kind of request in turn, the last answer repeating, and keeps what was asked. */
function api(answers: Partial<Record<What, Answer[]>> = {}) {
  const sent: Sent[] = [];
  const of = (what: What): Sent[] => sent.filter((s) => s.what === what);
  spyOn(globalThis, "fetch").mockImplementation(
    fakeFetch(async (url, init) => {
      const what: What = url.includes("/close/plan") ? "plan" : "account";
      sent.push({
        what,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        locale: new Headers(init?.headers).get(APP_LOCALE_HEADER),
        signal: init?.signal ?? null,
      });
      const list = answers[what] ?? [what === "account" ? account() : plan("a")];
      return list[Math.min(of(what).length, list.length) - 1]!();
    })
  );
  return { sent, of, asked: () => sent.map((s) => s.what) };
}

const later = (ms: number): Promise<void> =>
  act(async () => {
    jest.advanceTimersByTime(ms);
  });

async function show(ui = <ReviewView network="testnet" />): Promise<ReturnType<typeof render>> {
  let shown!: ReturnType<typeof render>;
  await act(async () => {
    shown = render(ui);
  });
  return shown;
}

const box = (): HTMLInputElement => screen.getByRole("checkbox") as HTMLInputElement;
const button = (): HTMLButtonElement =>
  screen.getByRole("button", { name: /continue to signing|preparing/i }) as HTMLButtonElement;

const tick = (): Promise<void> =>
  act(async () => {
    fireEvent.click(box());
  });
const press = (): Promise<void> =>
  act(async () => {
    fireEvent.click(button());
  });

const phase = (): string => useDemolishStore.getState().phase;
const hash = (): string | null => useDemolishStore.getState().planHash;

let pushed: string[] = [];

beforeEach(() => {
  jest.useFakeTimers({ now: START });
  pushed = [];
  useNetworkStore.setState({ network: "testnet" });
  const store = useDemolishStore.getState();
  store.reset();
  store.setAddresses(SOURCE, DEST);
  store.setAccountState(freshAccount(SOURCE));
  store.setPlan(
    [STEP],
    REVIEWED.planHash,
    1,
    signatureOf(REVIEWED, freshAccount(SOURCE), useDemolishStore.getState())
  );
  store.setPhase("PREFLIGHT_COMPLETE");
  const router = fakeRouter({ push: (path) => void pushed.push(path) });
  spyOn(navigation, "useRouter").mockImplementation(() => router);
  spyOn(recovery, "readUnresolved").mockResolvedValue(null);
  spyOn(closeRecord, "saveCloseSession").mockResolvedValue("s");
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  mock.restore();
  setAppLocale("en");
  useDemolishStore.getState().reset();
});

test("the consent asks for what the confirm compares, and the confirm asks for nothing", async () => {
  const { asked, of } = api();
  await show();
  await later(60_000);
  expect(asked()).toEqual([]);

  await tick();
  expect(asked()).toEqual(["account", "plan"]);
  expect(of("plan")[0]!.body).toEqual({ source: SOURCE, destination: DEST, decisions: [] });
  // Nothing has moved on, and nothing is installed, until the user does.
  await later(3_000);
  expect(hash()).toBe(REVIEWED.planHash);
  expect(phase()).toBe("PREFLIGHT_COMPLETE");

  await press();
  expect(asked().length).toBe(2);
  expect(phase()).toBe("STEP_EXECUTING");
  expect(hash()).toBe("a".repeat(64));
  expect(useDemolishStore.getState().planPreparedAt).toBe(START + 60_000);
  expect(pushed).toEqual(["/testnet/execute"]);
});

test("a confirm waits for what is still on its way instead of asking again", async () => {
  let answer!: (res: Response) => void;
  const { asked } = api({ account: [() => new Promise((resolve) => (answer = resolve))] });
  await show();
  await tick();
  await press();
  expect(pushed).toEqual([]);
  expect(button().disabled).toBe(true);

  await act(async () => answer(Response.json(freshAccount(SOURCE))));
  expect(asked().length).toBe(2);
  expect(pushed).toEqual(["/testnet/execute"]);
});

test("a change found by it is said at the press, and the consent is asked for again", async () => {
  const save = spyOn(closeRecord, "saveCloseSession").mockResolvedValue("s");
  const { asked } = api({ account: [account({ nativeBalanceLumens: "5.0000000" })] });
  await show();
  await tick();
  await later(2_000);
  expect(screen.queryByTestId("plan-changes")).toBeNull();
  expect(box().checked).toBe(true);

  await press();
  expect(screen.getByTestId("plan-changes").textContent).toContain(
    "The least you will receive is now about 4.99999 XLM"
  );
  expect(box().checked).toBe(false);
  expect(save).not.toHaveBeenCalled();
  expect(phase()).toBe("PREFLIGHT_COMPLETE");
  expect(pushed).toEqual([]);

  // The new consent is to the new plan, and what is compared with it is read after it.
  await tick();
  expect(asked().length).toBe(4);
  await press();
  expect(asked().length).toBe(4);
  expect(pushed).toEqual(["/testnet/execute"]);
});

test("ten seconds later it still counts, and a moment after that the confirm reads again", async () => {
  const first = api({ plan: [plan("a"), plan("b")] });
  await show();
  await tick();
  await later(REVIEW_READ_MAX_AGE_MS + 1);
  await press();
  expect(first.asked()).toEqual(["account", "plan", "account", "plan"]);
  expect(hash()).toBe("b".repeat(64));
  expect(useDemolishStore.getState().planPreparedAt).toBe(START + REVIEW_READ_MAX_AGE_MS + 1);
});

test("a confirm at ten seconds uses it", async () => {
  const { asked } = api({ plan: [plan("a"), plan("b")] });
  await show();
  await tick();
  await later(REVIEW_READ_MAX_AGE_MS);
  await press();
  expect(asked().length).toBe(2);
  expect(hash()).toBe("a".repeat(64));
});

test.each(["pointerEnter", "focus"] as const)(
  "the button reads again on %s once what was read no longer counts",
  async (event) => {
    const { asked } = api({ plan: [plan("a"), plan("b")] });
    await show();
    fireEvent[event](button());
    await later(0);
    expect(asked()).toEqual([]);

    await tick();
    fireEvent[event](button());
    await later(REVIEW_READ_MAX_AGE_MS + 1);
    expect(asked().length).toBe(2);

    fireEvent[event](button());
    await later(0);
    expect(asked().length).toBe(4);
    await press();
    expect(asked().length).toBe(4);
    expect(hash()).toBe("b".repeat(64));
  }
);

test("nothing is asked ahead of a confirm that is reading for itself", async () => {
  const { asked } = api({ account: [broken, never], plan: [broken, never] });
  await show();
  await tick();
  await press();
  expect(asked().length).toBe(4);

  fireEvent.pointerEnter(button());
  fireEvent.focus(button());
  await later(REVIEW_READ_MAX_AGE_MS + 1);
  expect(asked().length).toBe(4);
});

test("one that failed is not shown, and the confirm reads by itself", async () => {
  const { asked } = api({ account: [broken, account()], plan: [plan("a"), plan("b")] });
  await show();
  await tick();
  await later(1_000);
  expect(screen.queryAllByRole("alert").map((a) => a.textContent)).not.toContain("no");
  expect(box().checked).toBe(true);

  await press();
  expect(asked().length).toBe(4);
  expect(hash()).toBe("b".repeat(64));
  expect(pushed).toEqual(["/testnet/execute"]);
});

test("one that found the service busy is not waited out before the confirm", async () => {
  const { asked } = api({ account: [busy, account()], plan: [plan("a"), plan("b")] });
  await show();
  await tick();
  await later(1_000);
  expect(screen.queryByTestId("busy-retry")).toBeNull();

  await press();
  expect(asked()).toEqual(["account", "plan", "account", "plan"]);
  expect(hash()).toBe("b".repeat(64));
  await later(60_000);
  expect(asked().length).toBe(4);
});

test("only giving the consent reads, and not twice in a row", async () => {
  const { asked } = api();
  await show();
  await tick();
  await tick();
  expect(box().checked).toBe(false);
  await tick();
  expect(asked().length).toBe(2);

  await later(REVIEW_READ_MAX_AGE_MS + 1);
  await tick();
  expect(box().checked).toBe(false);
  expect(asked().length).toBe(2);
});

test("a refresh is asked for anew, and the confirm after it does not use what was read before", async () => {
  const { asked, of } = api({ plan: [never, plan("b"), plan("c")] });
  await show();
  await tick();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Refresh plan" }));
  });
  expect(of("plan")[0]!.signal?.aborted).toBe(true);
  expect(asked().length).toBe(4);
  expect(hash()).toBe("b".repeat(64));
  expect(box().checked).toBe(true);

  await press();
  expect(asked().length).toBe(6);
  expect(hash()).toBe("c".repeat(64));
});

test("what was read for a plan that is no longer the one on screen is not used", async () => {
  const { asked } = api({ plan: [plan("a"), plan("b")] });
  await show();
  await tick();
  await later(1);
  await act(async () => {
    const state = useDemolishStore.getState();
    state.setPlan([STEP], "d".repeat(64), 1, state.planSignature ?? undefined);
  });
  await press();
  expect(asked().length).toBe(4);
  expect(hash()).toBe("b".repeat(64));
});

function Switch() {
  const choose = useChooseLocale();
  return <button onClick={() => choose?.("es")}>es</button>;
}

test("a switch of language reads again in it, and the confirm does not use what was read before", async () => {
  const { of } = api({ plan: [plan("a"), plan("b"), plan("c")] });
  await show(
    <LocaleProvider locale="en" follow>
      <Switch />
      <ReviewView network="testnet" />
    </LocaleProvider>
  );
  await tick();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "es" }));
  });
  expect(of("plan").map(({ locale }) => locale)).toEqual(["en", "es"]);
  expect(box().checked).toBe(true);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Continuar a la firma" }));
  });
  expect(of("plan").map(({ locale }) => locale)).toEqual(["en", "es", "es"]);
  expect(hash()).toBe("c".repeat(64));
  window.localStorage.clear();
});

test("leaving the review cancels what the consent asked for", async () => {
  const { of } = api({ account: [never], plan: [never] });
  const shown = await show();
  await tick();
  shown.unmount();
  expect(of("account")[0]!.signal?.aborted).toBe(true);
  expect(of("plan")[0]!.signal?.aborted).toBe(true);
});
