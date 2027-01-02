import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { EarlyAnswer } from "@/lib/api/early-answer";
import { ApiRequestError } from "@/lib/utils/user-error";

const START = Date.parse("2027-01-02T12:00:00Z");
const COUNTS_FOR = 10_000;

let now = START;

beforeEach(() => {
  now = START;
  spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => mock.restore());

/** Requests that are answered by hand, and the signals they were made with. */
function requests() {
  const made: {
    what: string;
    signal: AbortSignal;
    answer: (value: string) => void;
    fail: (err?: unknown) => void;
  }[] = [];
  const asks =
    (what = "") =>
    (signal: AbortSignal): Promise<string> =>
      new Promise((resolve, reject) => {
        made.push({
          what,
          signal,
          answer: resolve,
          fail: (err = new Error("failed")) => reject(err),
        });
      });
  return { made, asks, sent: () => made.map(({ what }) => what) };
}

/** Lets what an answer starts run. */
async function settled(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

test("an answer is given once, to what it was asked for, with the time it was asked for", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks } = requests();
  early.ask("a", asks());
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
  const { made, asks } = requests();
  early.ask("a", asks());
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
  ["the clock was set back to before it was asked for", "a", -1],
])("an answer is not given when %s", async (_case, key, later) => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks } = requests();
  early.ask("a", asks());
  made[0]!.answer("for a");
  await settled();
  now += later;

  expect(await early.take(key)).toBeNull();
});

test("an answer is as old as its question, however late it came", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks } = requests();
  early.ask("a", asks());
  now += COUNTS_FOR - 1;
  made[0]!.answer("slow");
  await settled();
  now += 2;

  expect(await early.take("a")).toBeNull();
});

test("the same thing is not asked for twice while it counts, and is again once it does not", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks, sent } = requests();
  early.ask("a", asks("first"));
  made[0]!.answer("yes");
  await settled();
  now += COUNTS_FOR;
  early.ask("a", asks("second"));
  expect(sent()).toEqual(["first"]);

  now += 1;
  early.ask("a", asks("third"));
  expect(sent()).toEqual(["first", "third"]);
});

test("one is on its way at a time, and only what is wanted by the time it has ended comes next", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks, sent } = requests();
  early.ask("a", asks("a"));
  early.ask("b", asks("b"));
  early.ask("c", asks("c"));
  await settled();
  expect(sent()).toEqual(["a"]);
  expect(made[0]!.signal.aborted).toBe(false);

  now += 3_000;
  made[0]!.answer("for a");
  await settled();
  expect(sent()).toEqual(["a", "c"]);
  made[1]!.answer("for c");
  expect(await early.take("c")).toEqual({ value: "for c", askedAt: START + 3_000 });
});

test.each([
  ["it fails", (made: { fail: () => void }) => made.fail()],
  ["it was dropped", (made: { answer: (v: string) => void }) => made.answer("for a")],
])("what is wanted next waits for the one on its way also when %s", async (why, end) => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks, sent } = requests();
  early.ask("a", asks("a"));
  if (why === "it was dropped") early.drop();
  early.ask("b", asks("b"));
  await settled();
  expect(sent()).toEqual(["a"]);

  end(made[0]!);
  await settled();
  expect(sent()).toEqual(["a", "b"]);
});

test("one that no longer counts is asked for again only once it has ended", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks, sent } = requests();
  early.ask("a", asks("first"));
  now += COUNTS_FOR + 1;
  early.ask("a", asks("second"));
  await settled();
  expect(sent()).toEqual(["first"]);

  made[0]!.answer("old");
  await settled();
  expect(sent()).toEqual(["first", "second"]);
  made[1]!.answer("new");
  expect(await early.take("a")).toMatchObject({ value: "new" });
});

test("going back to what is on its way asks for nothing more", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks, sent } = requests();
  early.ask("a", asks("a"));
  early.ask("b", asks("b"));
  early.ask("a", asks("a again"));
  made[0]!.answer("for a");
  await settled();

  expect(sent()).toEqual(["a"]);
  expect(await early.take("a")).toMatchObject({ value: "for a" });
});

test.each([
  ["for what waits to be asked for", "b"],
  ["for something else", "c"],
  ["for what is on its way", "a"],
])("nothing more is asked ahead of a press that comes %s", async (_case, key) => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks, sent } = requests();
  early.ask("a", asks("a"));
  early.ask("b", asks("b"));
  const taken = early.take(key);
  made[0]!.answer("for a");

  expect(await taken).toEqual(key === "a" ? { value: "for a", askedAt: START } : null);
  await settled();
  expect(sent()).toEqual(["a"]);
});

test("one that failed before is not given, nor asked for again while it counts", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks, sent } = requests();
  early.ask("a", asks("first"));
  made[0]!.fail(new ApiRequestError(500, "no"));
  await settled();
  early.ask("a", asks("second"));
  expect(sent()).toEqual(["first"]);

  now += COUNTS_FOR + 1;
  early.ask("a", asks("third"));
  expect(sent()).toEqual(["first", "third"]);
  made[1]!.fail(new ApiRequestError(500, "no"));
  await settled();
  expect(await early.take("a")).toBeNull();
});

test.each([
  ["is refused", new ApiRequestError(500, "no")],
  [
    "finds the service busy, which is for the caller to wait out,",
    new ApiRequestError(503, "busy"),
  ],
])("one that %s while the caller waits is the caller's own failure", async (_case, err) => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks } = requests();
  early.ask("a", asks());
  const taken = early.take("a").catch((reason: unknown) => reason);
  made[0]!.fail(err);

  expect(await taken).toBe(err);
});

test.each([
  ["a newer plan took its place", new ApiRequestError(429, "no", undefined, "plan_superseded")],
  ["the service was not reached", new TypeError("Failed to fetch")],
])("the caller asks by itself when one fails as it waits because %s", async (_case, err) => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks } = requests();
  early.ask("a", asks());
  const taken = early.take("a");
  made[0]!.fail(err);

  expect(await taken).toBeNull();
});

test("what was there before is given only if it stands, and what comes meanwhile as it is", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks } = requests();
  const stands = (value: string): boolean => value === "yes";
  for (const value of ["yes", "no"]) {
    early.ask("a", asks());
    made.at(-1)!.answer(value);
    await settled();
    const taken = await early.take("a", undefined, stands);
    expect(taken?.value ?? null).toBe(value === "yes" ? "yes" : null);
  }

  early.ask("a", asks());
  const taken = early.take("a", undefined, stands);
  made.at(-1)!.answer("no");
  expect(await taken).toMatchObject({ value: "no" });
});

test("what was dropped is not given, and nothing waits behind it", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks, sent } = requests();
  early.ask("a", asks("a"));
  early.ask("b", asks("b"));
  early.drop();
  expect(await early.take("a")).toBeNull();
  // The API goes on with it either way, so what comes next has to know when it ends.
  expect(made[0]!.signal.aborted).toBe(false);
  made[0]!.answer("for a");
  await settled();

  expect(sent()).toEqual(["a"]);
  expect(await early.take("a")).toBeNull();
});

test("leaving cancels what is on its way, and nothing is asked for or given after", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks, sent } = requests();
  early.ask("a", asks("a"));
  early.ask("b", asks("b"));
  early.leave();
  expect(made[0]!.signal.aborted).toBe(true);
  made[0]!.fail();
  await settled();

  expect(sent()).toEqual(["a"]);
  expect(await early.take("a")).toBeNull();
});

test("once taken, only its taker cancels it", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks } = requests();
  const taker = new AbortController();
  early.ask("a", asks());
  const taken = early.take("a", taker.signal);
  early.drop();
  early.leave();
  expect(made[0]!.signal.aborted).toBe(false);

  taker.abort();
  expect(made[0]!.signal.aborted).toBe(true);
  made[0]!.fail(new DOMException("aborted", "AbortError"));
  expect(await taken).toBeNull();
});

test("a taker that is over before it takes cancels it and gets nothing", async () => {
  const early = new EarlyAnswer<string>(COUNTS_FOR);
  const { made, asks } = requests();
  early.ask("a", asks());

  expect(await early.take("a", AbortSignal.abort())).toBeNull();
  expect(made[0]!.signal.aborted).toBe(true);
});
