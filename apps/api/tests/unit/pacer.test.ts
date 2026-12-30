import { expect, test } from "bun:test";
import { Pacer } from "@/lib/utils/pacer";

const WINDOW_MS = 60;

/** Calls that reach the far end after `travelMs` and are answered `answerMs` later. */
function farEnd() {
  const received: Array<{ name: string; at: number }> = [];
  const call =
    (name: string, travelMs = 0, answerMs = 0) =>
    async (): Promise<string> => {
      await Bun.sleep(travelMs);
      received.push({ name, at: performance.now() });
      await Bun.sleep(answerMs);
      return name;
    };
  return { received, call, names: () => received.map((r) => r.name) };
}

test("the far end never receives more than the limit in one window, however unevenly calls travel", async () => {
  const pacer = new Pacer({ calls: 5, windowMs: WINDOW_MS });
  const { received, call } = farEnd();
  // A slow first call and a fast later one is what a new connection next to an open one looks like.
  const calls = Array.from({ length: 30 }, (_, i) => call(`${i}`, (i * 37) % 71, (i * 13) % 17));
  await Promise.all(calls.map((send) => pacer.run(1, send)));
  expect(received).toHaveLength(30);
  for (const { at } of received) {
    // Timers count whole milliseconds, so a window may close a hair early.
    const together = received.filter((r) => r.at >= at && r.at < at + WINDOW_MS - 3);
    expect(together.length).toBeLessThanOrEqual(5);
  }
});

test("it has room only while a call would leave at once", async () => {
  const pacer = new Pacer({ calls: 3, windowMs: 5 });
  const { promise, resolve } = Promise.withResolvers<void>();
  expect(pacer.hasRoom).toBe(true);
  const two = pacer.run(2, () => promise);
  expect(pacer.hasRoom).toBe(true);
  // Two more do not fit, and whatever comes now is behind them.
  const waiting = pacer.run(2, async () => undefined);
  expect(pacer.hasRoom).toBe(false);
  resolve();
  await Promise.all([two, waiting]);
  const three = pacer.run(3, async () => undefined);
  expect(pacer.hasRoom).toBe(false);
  await three;
  await Bun.sleep(10);
  expect(pacer.hasRoom).toBe(true);
});

test("a caller with many calls takes turns with one that has a few", async () => {
  const pacer = new Pacer({ calls: 1, windowMs: 5 });
  const { call, names } = farEnd();
  const [busy, quick] = [new AbortController().signal, new AbortController().signal];
  await Promise.all([
    ...["a", "b", "c", "d"].map((name) => pacer.run(1, call(name), busy)),
    ...["1", "2"].map((name) => pacer.run(1, call(name), quick)),
  ]);
  expect(names()).toEqual(["a", "b", "1", "c", "2", "d"]);
});

test("a call that is never answered gives its place back all the same", async () => {
  const pacer = new Pacer({ calls: 1, windowMs: 10 }, 20);
  const { call, names } = farEnd();
  void pacer.run(1, () => new Promise(() => undefined));
  const started = performance.now();
  await pacer.run(1, call("next"));
  expect(names()).toEqual(["next"]);
  expect(performance.now() - started).toBeWithin(27, 200);
});

test("the calls of one caller leave in the order they came", async () => {
  const pacer = new Pacer({ calls: 1, windowMs: 5 });
  const { call, names } = farEnd();
  await Promise.all(["a", "b", "c", "d"].map((name) => pacer.run(1, call(name))));
  expect(names()).toEqual(["a", "b", "c", "d"]);
});

test("a call that fails gives its place back as one that was answered does", async () => {
  const pacer = new Pacer({ calls: 1, windowMs: WINDOW_MS });
  const failed = performance.now();
  const failure = await pacer.run(1, () => Promise.reject(new Error("refused"))).catch((e) => e);
  expect(failure).toEqual(new Error("refused"));
  await pacer.run(1, async () => undefined);
  expect(performance.now() - failed).toBeGreaterThan(WINDOW_MS - 3);
});

test("a call aborted while it waited is not sent, and the next one takes its place at once", async () => {
  const pacer = new Pacer({ calls: 1, windowMs: WINDOW_MS });
  const { call, names } = farEnd();
  const gone = new AbortController();
  const started = performance.now();
  const first = pacer.run(1, call("first"));
  const aborted = pacer.run(1, call("aborted"), gone.signal).catch((e) => e);
  const last = pacer.run(1, call("last"));
  gone.abort(new Error("too late"));
  await Promise.all([first, last]);
  expect(await aborted).toEqual(new Error("too late"));
  expect(names()).toEqual(["first", "last"]);
  expect(performance.now() - started).toBeLessThan(2 * WINDOW_MS);
});

test("a read that makes several calls waits for room for all of them, ahead of later ones", async () => {
  const pacer = new Pacer({ calls: 3, windowMs: WINDOW_MS });
  const { call, names } = farEnd();
  await Promise.all([
    pacer.run(2, call("two")),
    pacer.run(3, call("three")),
    pacer.run(1, call("one")),
    // More than the limit can ever hold: it runs alone instead of never.
    pacer.run(9, call("nine")),
  ]);
  expect(names()).toEqual(["two", "three", "one", "nine"]);
});
