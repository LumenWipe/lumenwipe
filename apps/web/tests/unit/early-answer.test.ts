import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { EarlyAnswer } from "@/lib/api/early-answer";

const START = Date.parse("2027-01-02T12:00:00Z");
const COUNTS_FOR = 10_000;

let now = START;

beforeEach(() => {
  now = START;
  spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => mock.restore());

/** A request that is answered by hand, and the signals it was made with. */
function requests() {
  const made: { signal: AbortSignal; answer: (value: string) => void; fail: () => void }[] = [];
  const request = (signal: AbortSignal): Promise<string> =>
    new Promise((resolve, reject) => {
      made.push({ signal, answer: resolve, fail: () => reject(new Error("failed")) });
    });
  return { made, request };
}

test("an answer is given once, to what it was asked for, with the time it was asked for", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, request } = requests();
  early.ask("a", request);
  now += 400;
  made[0]!.answer("yes");
  now += 600;

  expect(await early.take("a")).toEqual({ value: "yes", askedAt: START });
  expect(await early.take("a")).toBeNull();
  expect(made.length).toBe(1);
  expect(made[0]!.signal.aborted).toBe(false);
});

test("one that is still on its way is waited for, however long it takes", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, request } = requests();
  early.ask("a", request);
  now += COUNTS_FOR;
  const taken = early.take("a");
  now += 5_000;
  made[0]!.answer("late");

  expect(await taken).toEqual({ value: "late", askedAt: START });
});

test("nothing that was asked for says nothing", async () => {
  expect(await new EarlyAnswer<string>(COUNTS_FOR).take("a")).toBeNull();
});

test.each([
  ["it is about something else", "b", 0],
  ["it is a moment too old", "a", COUNTS_FOR + 1],
  ["the clock was set back", "a", -1],
])("an answer is cancelled and not given when %s", async (_case, key, later) => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, request } = requests();
  early.ask("a", request);
  now += later;

  expect(await early.take(key)).toBeNull();
  expect(made[0]!.signal.aborted).toBe(true);
  // It is gone for good, also for what it was asked for.
  now = START;
  expect(await early.take("a")).toBeNull();
});

test("the same thing is not asked for twice while it counts, and is again once it does not", () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, request } = requests();
  early.ask("a", request);
  now += COUNTS_FOR;
  early.ask("a", request);
  expect(made.length).toBe(1);

  now += 1;
  early.ask("a", request);
  expect(made.length).toBe(2);
  expect(made.map(({ signal }) => signal.aborted)).toEqual([true, false]);
});

test("asking for something else cancels what was asked for before", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, request } = requests();
  early.ask("a", request);
  early.ask("b", request);

  expect(made.map(({ signal }) => signal.aborted)).toEqual([true, false]);
  made[0]!.answer("for a");
  made[1]!.answer("for b");
  expect(await early.take("b")).toMatchObject({ value: "for b" });
});

test("one that failed is never given, and the same thing can be asked for again", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, request } = requests();
  early.ask("a", request);
  made[0]!.fail();
  await Promise.resolve();
  await Promise.resolve();

  early.ask("a", request);
  expect(made.length).toBe(2);
  const taken = early.take("a");
  made[1]!.fail();
  expect(await taken).toBeNull();
});

test("one that failed after another was asked for leaves the other alone", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, request } = requests();
  early.ask("a", request);
  early.ask("b", request);
  made[0]!.fail();
  await Promise.resolve();
  await Promise.resolve();
  made[1]!.answer("for b");

  expect(await early.take("b")).toMatchObject({ value: "for b" });
});

test("dropping cancels what is on its way, and nothing is given after", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, request } = requests();
  early.ask("a", request);
  early.drop();

  expect(made[0]!.signal.aborted).toBe(true);
  expect(await early.take("a")).toBeNull();
});

test("once taken, only its taker cancels it", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, request } = requests();
  const taker = new AbortController();
  early.ask("a", request);
  const taken = early.take("a", taker.signal);
  early.drop();
  early.ask("b", request);
  expect(made[0]!.signal.aborted).toBe(false);

  taker.abort();
  expect(made[0]!.signal.aborted).toBe(true);
  expect(made[1]!.signal.aborted).toBe(false);
  made[0]!.fail();
  expect(await taken).toBeNull();
});

test("a taker that is over before it takes cancels it and gets nothing", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, request } = requests();
  early.ask("a", request);

  expect(await early.take("a", AbortSignal.abort())).toBeNull();
  expect(made[0]!.signal.aborted).toBe(true);
});
