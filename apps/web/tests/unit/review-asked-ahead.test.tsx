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
import * as closeRecord from "@/lib/session/close-record";
import * as recovery from "@/lib/session/recovery";
import { PLAN_REFRESH_UNUSABLE } from "@/lib/utils/user-error";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { AccountState } from "@/types/account";
import type { PlannedStep } from "@/types/plan";
import { freshAccount } from "./fixtures/account";
import { fakeFetch } from "./fixtures/fetch";
import { freshPlan } from "./fixtures/fresh-plan";
import { fakeRouter } from "./fixtures/navigation";
import { en } from "./fixtures/notice";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const START = Date.parse("2027-01-02T12:00:00Z");
// The time docs/architecture.md gives, written out so that a change of it is noticed here.
const TEN_SECONDS = 10_000;
/** How long a busy answer asks to be left alone. */
const HALF_MINUTE = 30_000;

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
/** An answer that comes when it is let go. */
function held(answer: () => Response) {
  let free!: () => void;
  const until = new Promise<void>((resolve) => (free = resolve));
  return { answer: () => until.then(answer), free: () => act(async () => free()) };
}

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

test("a moment after ten seconds the confirm reads again", async () => {
  const { asked } = api({ plan: [plan("a"), plan("b")] });
  await show();
  await tick();
  await later(TEN_SECONDS + 1);
  await press();
  expect(asked()).toEqual(["account", "plan", "account", "plan"]);
  expect(hash()).toBe("b".repeat(64));
  expect(useDemolishStore.getState().planPreparedAt).toBe(START + TEN_SECONDS + 1);
});

test("a confirm at ten seconds uses it", async () => {
  const { asked } = api({ plan: [plan("a"), plan("b")] });
  await show();
  await tick();
  await later(TEN_SECONDS);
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
    await later(TEN_SECONDS + 1);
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
  await later(TEN_SECONDS + 1);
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

test("a failure that comes while the confirm waits is said at once", async () => {
  let fail!: () => void;
  const until = new Promise<void>((resolve) => (fail = resolve));
  const { asked } = api({ account: [() => until.then(broken), account()] });
  await show();
  await tick();
  await press();
  await act(async () => fail());

  expect(asked()).toEqual(["account", "plan"]);
  expect(screen.getByText(en(PLAN_REFRESH_UNUSABLE))).toBeDefined();
  expect(phase()).toBe("PREFLIGHT_COMPLETE");
  expect(pushed).toEqual([]);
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

test("a busy answer that comes while the confirm waits is waited out once, then both are read again", async () => {
  const first = held(busy);
  const { asked } = api({ account: [account()], plan: [first.answer, plan("b")] });
  await show();
  await tick();
  await press();
  await first.free();
  expect(screen.getByTestId("busy-retry")).toBeDefined();
  await later(HALF_MINUTE - 1);
  expect(asked().length).toBe(2);

  await later(1);
  expect(asked()).toEqual(["account", "plan", "account", "plan"]);
  expect(screen.queryByTestId("busy-retry")).toBeNull();
  expect(hash()).toBe("b".repeat(64));
  expect(useDemolishStore.getState().planPreparedAt).toBe(START + HALF_MINUTE);
  expect(pushed).toEqual(["/testnet/execute"]);
});

test("a service that is still busy after that ends the confirm", async () => {
  const first = held(busy);
  const { asked } = api({ account: [account()], plan: [first.answer, busy] });
  await show();
  await tick();
  await press();
  await first.free();
  await later(HALF_MINUTE);

  expect(screen.getByText(/is busy or not answering, so signing has not started/)).toBeDefined();
  expect(phase()).toBe("PREFLIGHT_COMPLETE");
  expect(pushed).toEqual([]);
  await later(60_000);
  expect(asked().length).toBe(4);
});

test.each<[string, Partial<PlanResponse>]>([
  [
    "a blocker",
    { blockers: [{ code: "merge_destination_unusable", message: "It cannot receive this." }] },
  ],
  ["an open decision", { status: "needs_decisions" }],
])("%s that was there before the confirm is asked about again", async (_case, stops) => {
  const { asked } = api({ plan: [plan("a", stops), plan("b")] });
  await show();
  await tick();
  await later(1_000);
  await press();

  expect(asked()).toEqual(["account", "plan", "account", "plan"]);
  expect(hash()).toBe("b".repeat(64));
  expect(pushed).toEqual(["/testnet/execute"]);
});

test("only giving the consent reads, and not twice in a row", async () => {
  const { asked } = api();
  await show();
  await tick();
  await tick();
  expect(box().checked).toBe(false);
  await tick();
  expect(asked().length).toBe(2);

  await later(TEN_SECONDS + 1);
  await tick();
  expect(box().checked).toBe(false);
  expect(asked().length).toBe(2);
});

test("a refresh is asked for anew, and the confirm after it does not use what was read before", async () => {
  const { asked } = api({ plan: [never, plan("b"), plan("c")] });
  await show();
  await tick();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Refresh plan" }));
  });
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
  const { sent } = api({ account: [never], plan: [never] });
  const shown = await show();
  await tick();
  shown.unmount();
  expect(sent.map(({ signal }) => signal?.aborted)).toEqual([true, true]);
});

test("leaving the review ends the wait for a busy service, and nothing is read after", async () => {
  const first = held(busy);
  const { asked } = api({ plan: [first.answer] });
  const shown = await show();
  await tick();
  await press();
  await first.free();
  shown.unmount();
  await later(HALF_MINUTE);
  expect(asked().length).toBe(2);
});

test("leaving the review cancels what the confirm waits for, asked ahead or by itself", async () => {
  const ahead = api({ account: [never], plan: [never] });
  const shown = await show();
  await tick();
  await press();
  shown.unmount();
  expect(ahead.sent.map(({ signal }) => signal?.aborted)).toEqual([true, true]);

  const own = api({ account: [account(), never], plan: [plan("a"), never] });
  const again = await show();
  await tick();
  await later(TEN_SECONDS + 1);
  await press();
  expect(own.sent.map(({ signal }) => signal?.aborted)).toEqual([false, false, false, false]);
  again.unmount();
  expect(own.sent.map(({ signal }) => signal?.aborted)).toEqual([false, false, true, true]);
});
