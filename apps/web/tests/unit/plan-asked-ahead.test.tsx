// What "Review the full plan" waits for is asked for before the press, once nothing is left to
// answer. The press must still judge the same answers, and only answers to its own questions.
import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import type { PlanResponse } from "@lumenwipe/sdk";
import * as navigation from "next/navigation";
import PlanView from "@/components/plan/PlanView";
import { activeRegistry } from "@/lib/exchange-registry";
import { setAppLocale } from "@/lib/i18n/app-locale";
import { APP_LOCALE_HEADER } from "@/lib/i18n/locale";
import { useDemolishStore } from "@/store/demolish";
import { useNetworkStore } from "@/store/network";
import type { PlannedStep } from "@/types/plan";
import { freshAccount } from "./fixtures/account";
import { fakeFetch } from "./fixtures/fetch";
import { freshPlan } from "./fixtures/fresh-plan";
import { fakeRouter } from "./fixtures/navigation";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const START = Date.parse("2027-01-02T12:00:00Z");
// The times docs/architecture.md gives, written out so that a change of them is noticed here.
const QUARTER_SECOND = 250;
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

const plan = (hash: string, over: Partial<PlanResponse> = {}): (() => Response) => {
  const body = freshPlan([STEP], { planHash: hash.repeat(64), ...over });
  return () => Response.json(body);
};
const passes = (): Response => Response.json({ requiresMediator: false, available: true });
/** The bundled registry says this wallet needs no relay, so the close may not go on. */
const refuses = (): Response => Response.json({ requiresMediator: true, available: true });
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

type What = "check" | "plan";
type Answer = () => Response | Promise<Response>;
interface Sent {
  what: What;
  path: string;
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
      const what: What = url.includes("/mediator/check/") ? "check" : "plan";
      sent.push({
        what,
        path: url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        locale: new Headers(init?.headers).get(APP_LOCALE_HEADER),
        signal: init?.signal ?? null,
      });
      const list = answers[what] ?? [what === "check" ? passes : plan("a")];
      return list[Math.min(of(what).length, list.length) - 1]!();
    })
  );
  return { sent, of, asked: () => sent.map((s) => s.what) };
}

const later = (ms: number): Promise<void> =>
  act(async () => {
    jest.advanceTimersByTime(ms);
  });

let refreshes = 0;
const view = (loading = false) => (
  <PlanView
    account={freshAccount(SOURCE)}
    conversions={[]}
    claimableBalanceDecisions={[]}
    blockers={[]}
    planFeeStroops={null}
    network="testnet"
    onRefresh={() => refreshes++}
    loading={loading}
  />
);

/** The page with everything answered: a wallet the user confirmed as theirs. */
async function show(loading = false): Promise<ReturnType<typeof render>> {
  let shown!: ReturnType<typeof render>;
  await act(async () => {
    shown = render(view(loading));
  });
  return shown;
}

const button = (): HTMLButtonElement =>
  screen.getByRole("button", { name: /review the full plan|building/i }) as HTMLButtonElement;

async function press(): Promise<void> {
  await act(async () => {
    fireEvent.click(button());
  });
}

const alerts = (): string[] => screen.queryAllByRole("alert").map((a) => a.textContent ?? "");

let pushed: string[] = [];

beforeEach(() => {
  jest.useFakeTimers({ now: START });
  refreshes = 0;
  pushed = [];
  useNetworkStore.setState({ network: "testnet" });
  useDemolishStore.getState().reset();
  useDemolishStore.setState({ destinationAddress: DEST, destinationAcknowledgedFor: DEST });
  const router = fakeRouter({ push: (path) => void pushed.push(path) });
  spyOn(navigation, "useRouter").mockImplementation(() => router);
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  mock.restore();
  setAppLocale("en");
  useDemolishStore.getState().reset();
});

test("what the press needs is asked for once nothing is left to answer, and the press asks for nothing", async () => {
  const { asked, of } = api();
  await show();
  await later(QUARTER_SECOND - 1);
  expect(asked()).toEqual([]);

  await later(1);
  expect(asked()).toEqual(["check", "plan"]);
  expect(of("check")[0]!.path).toBe(`/api/testnet/mediator/check/${DEST}`);
  expect(of("plan")[0]!.body).toEqual({
    source: SOURCE,
    destination: DEST,
    decisions: [{ id: `destination:${DEST}`, choice: "i_control_this_address" }],
  });
  // Nothing has moved on, and nothing is said, until the user does.
  expect(useDemolishStore.getState().sourceAddress).toBeNull();
  expect(useDemolishStore.getState().planHash).toBeNull();

  await later(4_000);
  await press();
  expect(asked()).toEqual(["check", "plan"]);
  const state = useDemolishStore.getState();
  expect(state.phase).toBe("PREFLIGHT_COMPLETE");
  expect(state.planHash).toBe("a".repeat(64));
  expect(state.destinationAddress).toBe(DEST);
  expect(state.planPreparedAt).toBe(START + QUARTER_SECOND);
  expect(pushed).toEqual(["/testnet/review"]);
});

test("nothing is asked for while something is left to answer or the plan is being updated", async () => {
  const { asked } = api();
  useDemolishStore.setState({ destinationAcknowledgedFor: null });
  const shown = await show();
  await later(60_000);
  expect(asked()).toEqual([]);

  await act(async () => {
    useDemolishStore.setState({ destinationAcknowledgedFor: DEST });
    shown.rerender(view(true));
  });
  await later(60_000);
  fireEvent.pointerEnter(button());
  fireEvent.focus(button());
  await later(60_000);
  expect(asked()).toEqual([]);
});

test("a press before that asks for both at once, and is not asked ahead of", async () => {
  const { asked } = api({ check: [never], plan: [never] });
  await show();
  await later(QUARTER_SECOND - 1);
  await press();
  expect(asked()).toEqual(["check", "plan"]);

  await later(QUARTER_SECOND);
  fireEvent.pointerEnter(button());
  fireEvent.focus(button());
  await later(QUARTER_SECOND);
  expect(asked()).toEqual(["check", "plan"]);
});

test("a plan the press asks for by itself reads as prepared when it was asked for", async () => {
  const slow = held(plan("a"));
  api({ plan: [slow.answer] });
  await show();
  await press();
  await later(3_000);
  await slow.free();

  expect(pushed).toEqual(["/testnet/review"]);
  expect(useDemolishStore.getState().planPreparedAt).toBe(START);
});

test("a press waits for what is still on its way instead of asking again", async () => {
  let answer!: (res: Response) => void;
  const { asked } = api({ plan: [() => new Promise((resolve) => (answer = resolve))] });
  await show();
  await later(QUARTER_SECOND);
  await press();
  expect(pushed).toEqual([]);

  await act(async () => answer(plan("b")()));
  expect(asked()).toEqual(["check", "plan"]);
  expect(useDemolishStore.getState().planHash).toBe("b".repeat(64));
  expect(pushed).toEqual(["/testnet/review"]);
});

test("an answer given since is never reviewed with the plan asked for before it", async () => {
  const { asked, of } = api({ plan: [plan("a"), plan("b")] });
  await show();
  await later(QUARTER_SECOND);
  await act(async () => {
    useDemolishStore.getState().acknowledgeDefiPositions(SOURCE);
  });
  await press();

  expect(asked()).toEqual(["check", "plan", "plan"]);
  expect(of("plan")[1]!.body).toMatchObject({
    decisions: [{}, { id: `defi_positions:${SOURCE}` }],
  });
  expect(useDemolishStore.getState().planHash).toBe("b".repeat(64));
});

test("when the answers change, the new plan is asked for once the one before has ended", async () => {
  const first = held(plan("a"));
  const { asked, of } = api({ plan: [first.answer, plan("b")] });
  await show();
  await later(QUARTER_SECOND);
  await act(async () => {
    useDemolishStore.getState().acknowledgeDefiPositions(SOURCE);
  });
  // The API goes on with the first, so a second one beside it would be in the user's way.
  await later(5_000);
  expect(asked()).toEqual(["check", "plan"]);

  await first.free();
  expect(asked()).toEqual(["check", "plan", "plan"]);
  expect(of("plan")[1]!.body).toMatchObject({
    decisions: [{}, { id: `defi_positions:${SOURCE}` }],
  });
  await press();
  expect(asked().length).toBe(3);
  expect(useDemolishStore.getState().planHash).toBe("b".repeat(64));
});

test("a press does not wait for a plan with the answers of before, and is not asked ahead of", async () => {
  const first = held(plan("a"));
  const { asked } = api({ plan: [first.answer, plan("b")] });
  await show();
  await later(QUARTER_SECOND);
  await act(async () => {
    useDemolishStore.getState().acknowledgeDefiPositions(SOURCE);
  });
  await later(QUARTER_SECOND);
  await press();
  expect(asked()).toEqual(["check", "plan", "plan"]);
  expect(useDemolishStore.getState().planHash).toBe("b".repeat(64));
  expect(pushed).toEqual(["/testnet/review"]);

  await first.free();
  await later(60_000);
  expect(asked().length).toBe(3);
  expect(useDemolishStore.getState().planHash).toBe("b".repeat(64));
});

test("a press in another language asks for the plan's text in it", async () => {
  const { of } = api();
  await show();
  await later(QUARTER_SECOND);
  setAppLocale("es");
  await press();

  expect(of("plan").map(({ locale }) => locale)).toEqual(["en", "es"]);
  expect(useDemolishStore.getState().planSignature?.locale).toBe("es");
});

test("one that failed is not shown, and the press asks by itself", async () => {
  const { asked } = api({ check: [broken, passes], plan: [broken, plan("b")] });
  await show();
  await later(QUARTER_SECOND);
  expect(alerts()).toEqual([]);

  await press();
  expect(asked()).toEqual(["check", "plan", "check", "plan"]);
  expect(alerts()).toEqual([]);
  expect(useDemolishStore.getState().planHash).toBe("b".repeat(64));
  expect(pushed).toEqual(["/testnet/review"]);
});

test("one that found the service busy is not waited out before the press", async () => {
  const { asked } = api({ check: [busy, passes], plan: [busy, plan("b")] });
  await show();
  await later(QUARTER_SECOND);
  expect(screen.queryByTestId("busy-retry")).toBeNull();

  await press();
  expect(asked()).toEqual(["check", "plan", "check", "plan"]);
  expect(useDemolishStore.getState().planHash).toBe("b".repeat(64));
  await later(60_000);
  expect(asked().length).toBe(4);
});

test.each<[What, What[]]>([
  ["check", ["check", "plan", "check"]],
  ["plan", ["check", "plan", "plan"]],
])(
  "a busy answer to the %s that comes while the press waits is waited out once",
  async (what, sent) => {
    const first = held(busy);
    const { asked } = api({ [what]: [first.answer, what === "check" ? passes : plan("a")] });
    await show();
    await later(QUARTER_SECOND);
    await press();
    await first.free();
    expect(screen.getByTestId("busy-retry")).toBeDefined();
    await later(HALF_MINUTE - 1);
    expect(asked()).toEqual(["check", "plan"]);

    await later(1);
    expect(asked()).toEqual(sent);
    expect(screen.queryByTestId("busy-retry")).toBeNull();
    expect(useDemolishStore.getState().planHash).toBe("a".repeat(64));
    expect(pushed).toEqual(["/testnet/review"]);
  }
);

test.each<What>(["check", "plan"])(
  "a service that is still busy for the %s after that ends the press",
  async (what) => {
    const first = held(busy);
    const { of } = api({ [what]: [first.answer, busy] });
    await show();
    await later(QUARTER_SECOND);
    await press();
    await first.free();
    await later(HALF_MINUTE);

    expect(alerts().join()).toContain("busy or not answering right now");
    expect(button().disabled).toBe(false);
    expect(pushed).toEqual([]);
    expect(of(what).length).toBe(2);
  }
);

test("the user can stop the wait of a press, which then says why it ended", async () => {
  const { asked } = api({ plan: [busy, plan("b")] });
  await show();
  await press();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
  });

  expect(screen.queryByTestId("busy-retry")).toBeNull();
  expect(alerts().join()).toContain("busy or not answering right now");
  expect(button().disabled).toBe(false);
  await later(HALF_MINUTE);
  expect(asked().filter((what) => what === "plan").length).toBe(2);
  expect(pushed).toEqual([]);
});

test("a plan asked for again after a busy answer reads as prepared when it was asked for again", async () => {
  api({ plan: [busy, plan("a")] });
  await show();
  await press();
  await later(HALF_MINUTE);
  expect(useDemolishStore.getState().planPreparedAt).toBe(START + HALF_MINUTE);
});

test("a destination that is refused is said at the press, and its plan is never installed", async () => {
  const { asked } = api({ check: [refuses] });
  await show();
  await later(5_000);
  expect(alerts()).toEqual([]);

  await press();
  expect(asked()).toEqual(["check", "plan", "check"]);
  expect(alerts().join()).toContain("could not be confirmed");
  const state = useDemolishStore.getState();
  expect(state.phase).not.toBe("PREFLIGHT_COMPLETE");
  expect(state.sourceAddress).toBeNull();
  expect(state.planHash).toBeNull();
  expect(pushed).toEqual([]);
});

test("a refused destination ends the wait of a plan that found the service busy", async () => {
  let check!: (res: Response) => void;
  const { of } = api({
    check: [broken, () => new Promise((resolve) => (check = resolve))],
    plan: [broken, busy],
  });
  await show();
  await later(QUARTER_SECOND);
  await press();
  expect(screen.getByTestId("busy-retry")).toBeDefined();

  await act(async () => check(refuses()));
  expect(alerts().join()).toContain("could not be confirmed");
  expect(screen.queryByTestId("busy-retry")).toBeNull();
  await later(60_000);
  expect(of("plan").length).toBe(2);
});

test("a plan that fails before the check is heard is said after it, never as an error of the page", async () => {
  let check!: (res: Response) => void;
  api({ check: [() => new Promise((resolve) => (check = resolve))], plan: [broken] });
  await show();
  await press();
  await later(1);
  expect(alerts()).toEqual([]);

  await act(async () => check(passes()));
  expect(alerts().join()).toContain("temporarily unavailable");
  expect(pushed).toEqual([]);
});

const blocked = plan("a", {
  blockers: [{ code: "merge_destination_unusable", message: "It cannot receive this." }],
} as never);
const undecided = plan("b", { status: "needs_decisions" });

test("the plan's own blockers and open decisions stop the press as ever, and the next press asks again", async () => {
  const { asked } = api({ plan: [blocked, blocked, undecided, plan("c")] });
  await show();
  await later(QUARTER_SECOND);
  await press();
  expect(alerts().join()).toContain("It cannot receive this.");
  expect(pushed).toEqual([]);
  // It is not asked again by itself.
  await later(60_000);
  expect(asked()).toEqual(["check", "plan", "plan"]);

  await press();
  expect(asked().length).toBe(5);
  expect(refreshes).toBe(1);
  expect(useDemolishStore.getState().planHash).toBeNull();

  // Only once the user reaches for the button again.
  fireEvent.pointerEnter(button());
  await later(0);
  expect(asked().length).toBe(7);
  await press();
  expect(asked().length).toBe(7);
  expect(useDemolishStore.getState().planHash).toBe("c".repeat(64));
});

test.each<[string, Partial<Record<What, Answer[]>>, What[]]>([
  ["a refused destination", { check: [refuses, passes] }, ["check", "plan", "check"]],
  ["a blocker", { plan: [blocked, plan("a")] }, ["check", "plan", "plan"]],
  ["an open decision", { plan: [undecided, plan("a")] }, ["check", "plan", "plan"]],
])("%s that was put right before the press is not said", async (_case, answers, requests) => {
  const { asked } = api(answers);
  await show();
  await later(QUARTER_SECOND);
  await press();

  expect(asked()).toEqual(requests);
  expect(alerts()).toEqual([]);
  expect(refreshes).toBe(0);
  expect(useDemolishStore.getState().planHash).toBe("a".repeat(64));
  expect(pushed).toEqual(["/testnet/review"]);
});

test.each([
  ["a refused destination", "check", refuses, "could not be confirmed"],
  ["a blocker", "plan", blocked, "It cannot receive this."],
  ["a failure", "plan", broken, "temporarily unavailable"],
] as const)(
  "%s that comes while the press waits is said at once",
  async (_case, what, answer, says) => {
    const slow = held(answer);
    const { asked } = api({ [what]: [slow.answer] });
    await show();
    await later(QUARTER_SECOND);
    await press();
    expect(alerts()).toEqual([]);

    await slow.free();
    expect(alerts().join()).toContain(says);
    expect(asked()).toEqual(["check", "plan"]);
    expect(pushed).toEqual([]);
  }
);

test("a pointer that crosses the button again and again does not ask a failing service again", async () => {
  const { asked } = api({ check: [broken], plan: [broken] });
  await show();
  await later(QUARTER_SECOND);
  for (let i = 0; i < 20; i++) {
    fireEvent.pointerEnter(button());
    await later(500);
  }
  expect(asked()).toEqual(["check", "plan"]);
});

test("an answer changed while the destination is checked is in the plan that is reviewed", async () => {
  const check = held(passes);
  const { asked, of } = api({ check: [check.answer], plan: [plan("a"), plan("b")] });
  await show();
  await press();
  await act(async () => {
    useDemolishStore.getState().acknowledgeDefiPositions(SOURCE);
  });
  await check.free();

  expect(asked()).toEqual(["check", "plan", "plan"]);
  expect(of("plan")[1]!.body).toMatchObject({
    decisions: [{}, { id: `defi_positions:${SOURCE}` }],
  });
  expect(useDemolishStore.getState().planHash).toBe("b".repeat(64));
  expect(pushed).toEqual(["/testnet/review"]);
});

test("a busy answer to the plan of a changed answer is waited out too", async () => {
  const check = held(passes);
  const { of } = api({ check: [check.answer], plan: [plan("a"), busy, plan("b")] });
  await show();
  await press();
  await act(async () => {
    useDemolishStore.getState().acknowledgeDefiPositions(SOURCE);
  });
  await check.free();
  expect(of("plan").length).toBe(2);

  await later(HALF_MINUTE);
  expect(of("plan").length).toBe(3);
  expect(useDemolishStore.getState().planHash).toBe("b".repeat(64));
  expect(pushed).toEqual(["/testnet/review"]);
});

test("half a minute later it still counts, and a moment after that the press asks again", async () => {
  const first = api({ plan: [plan("a"), plan("b")] });
  await show();
  await later(QUARTER_SECOND);
  await later(HALF_MINUTE);
  await press();
  expect(first.asked().length).toBe(2);
  expect(useDemolishStore.getState().planHash).toBe("a".repeat(64));

  cleanup();
  useDemolishStore.getState().reset();
  useDemolishStore.setState({ destinationAddress: DEST, destinationAcknowledgedFor: DEST });
  const second = api({ plan: [plan("a"), plan("b")] });
  await show();
  await later(QUARTER_SECOND);
  await later(HALF_MINUTE + 1);
  await press();
  expect(second.asked()).toEqual(["check", "plan", "check", "plan"]);
  expect(useDemolishStore.getState().planHash).toBe("b".repeat(64));
  expect(useDemolishStore.getState().planPreparedAt).toBe(Date.now());
});

test.each(["pointerEnter", "focus"] as const)(
  "the button asks again on %s once what was asked for no longer counts",
  async (event) => {
    const { asked } = api({ plan: [plan("a"), plan("b")] });
    await show();
    await later(QUARTER_SECOND);
    fireEvent[event](button());
    await later(HALF_MINUTE + 1);
    expect(asked().length).toBe(2);

    fireEvent[event](button());
    await later(0);
    expect(asked().length).toBe(4);
    await press();
    expect(asked().length).toBe(4);
    expect(useDemolishStore.getState().planHash).toBe("b".repeat(64));
  }
);

test.each([
  ["has come", true],
  ["is still on its way", false],
])(
  "a plan asked for before the page was refreshed is not the one reviewed when it %s",
  async (_case, there) => {
    const first = held(plan("a"));
    const { asked } = api({ plan: [first.answer, plan("b")] });
    const shown = await show();
    await later(QUARTER_SECOND);
    if (there) await first.free();
    await act(async () => shown.rerender(view(true)));
    await act(async () => shown.rerender(view(false)));
    await later(QUARTER_SECOND);
    await press();

    expect(asked()).toEqual(["check", "plan", "check", "plan"]);
    expect(useDemolishStore.getState().planHash).toBe("b".repeat(64));
  }
);

test("leaving the page cancels what was asked for, and asks for nothing more", async () => {
  const { asked, sent } = api({ check: [never], plan: [never] });
  const shown = await show();
  await later(QUARTER_SECOND);
  shown.unmount();
  expect(sent.map(({ what, signal }) => [what, signal?.aborted])).toEqual([
    ["check", true],
    ["plan", true],
  ]);

  const again = await show();
  again.unmount();
  await later(60_000);
  expect(asked().length).toBe(2);
});

test.each([
  ["asked for ahead", QUARTER_SECOND],
  ["of the press itself", 0],
])(
  "a destination refused at the press cancels the plan on its way, when it is one %s",
  async (_case, before) => {
    const check = held(refuses);
    const { of } = api({ check: [check.answer], plan: [never] });
    await show();
    await later(before);
    await press();
    expect(of("plan").map(({ signal }) => signal?.aborted)).toEqual([false]);

    await check.free();
    expect(alerts().join()).toContain("could not be confirmed");
    expect(of("plan").map(({ signal }) => signal?.aborted)).toEqual([true]);
  }
);

test("a language switched to while the destination is checked is the one of the plan reviewed", async () => {
  const check = held(passes);
  const { of } = api({ check: [check.answer], plan: [plan("a"), plan("b")] });
  await show();
  await press();
  setAppLocale("es");
  await check.free();

  expect(of("plan").map(({ locale }) => locale)).toEqual(["en", "es"]);
  const state = useDemolishStore.getState();
  expect([state.planHash, state.planSignature?.locale]).toEqual(["b".repeat(64), "es"]);
});

test("a language switched to while the plan is on its way does not relabel the plan", async () => {
  const slow = held(plan("a"));
  const { of } = api({ plan: [slow.answer] });
  await show();
  await press();
  setAppLocale("es");
  await slow.free();

  expect(of("plan").map(({ locale }) => locale)).toEqual(["en"]);
  expect(useDemolishStore.getState().planSignature?.locale).toBe("en");
});

test("another memo is checked anew with the plan left as it is, and the memo typed last is kept", async () => {
  const exchange = activeRegistry().entries.find((e) => e.network === "testnet");
  const address = exchange?.address ?? "";
  const { asked, of } = api({
    check: [() => Response.json({ requiresMediator: true, requiresMemo: true, available: true })],
  });
  useDemolishStore.setState({ destinationAddress: address, memo: "101", memoType: "text" });
  await show();
  await later(QUARTER_SECOND);
  expect(asked()).toEqual(["check", "plan"]);

  await act(async () => {
    fireEvent.change(screen.getByDisplayValue("101"), { target: { value: "202" } });
  });
  await later(QUARTER_SECOND);
  expect(asked()).toEqual(["check", "plan", "check"]);
  expect(of("check").map(({ path }) => path)).toEqual(
    Array(2).fill(`/api/testnet/mediator/check/${address}`)
  );

  await press();
  expect(asked().length).toBe(3);
  expect(useDemolishStore.getState().memo).toBe("202");
  expect(useDemolishStore.getState().phase).toBe("PREFLIGHT_COMPLETE");
});
