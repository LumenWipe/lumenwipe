import { expect, test } from "bun:test";
import { PlanLanes, PlanSupersededError } from "@/lib/close-api/plan-lanes";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** Plans that run until they are ended by name, and the order they started in. */
function plans(lanes: PlanLanes) {
  const ran: string[] = [];
  const gates = new Map<string, () => void>();
  let running = 0;
  let peak = 0;
  const run = (name: string, key = "acct"): Promise<unknown> => {
    const { opened, open } = gate();
    gates.set(name, open);
    return lanes
      .run(key, async () => {
        ran.push(name);
        peak = Math.max(peak, ++running);
        await opened;
        running--;
        return name;
      })
      .catch((e: unknown) => e);
  };
  return { ran, run, end: (name: string) => gates.get(name)!(), peak: () => peak };
}

test("two plans run at a time per key; only the newest waiting request runs next", async () => {
  const { ran, run, end, peak } = plans(new PlanLanes());
  const a = run("a");
  const b = run("b");
  const c = run("c");
  const d = run("d");
  const e = run("e");

  expect(await c).toBeInstanceOf(PlanSupersededError);
  expect(await d).toBeInstanceOf(PlanSupersededError);
  expect(ran).toEqual(["a", "b"]);

  end("b");
  expect(await b).toBe("b");
  end("e");
  expect(await e).toBe("e");
  expect(ran).toEqual(["a", "b", "e"]);
  end("a");
  expect(await a).toBe("a");
  expect(peak()).toBe(2);
});

test("a plan nobody reads any more does not hold up the next one", async () => {
  const { ran, run, end } = plans(new PlanLanes());
  const abandoned = run("asked ahead");
  const wanted = run("asked at the press");
  end("asked at the press");
  expect(await wanted).toBe("asked at the press");
  expect(ran).toEqual(["asked ahead", "asked at the press"]);
  end("asked ahead");
  await abandoned;
});

test("the one that waited takes the place of the one that ended, and no more", async () => {
  const { ran, run, end, peak } = plans(new PlanLanes());
  const all = [run("a"), run("b"), run("c")];
  end("a");
  await all[0];
  expect(ran).toEqual(["a", "b", "c"]);
  all.push(run("d"));
  await Promise.resolve();
  expect(ran).toEqual(["a", "b", "c"]);

  for (const name of ["b", "c", "d"]) end(name);
  await Promise.all(all);
  expect(ran).toEqual(["a", "b", "c", "d"]);
  expect(peak()).toBe(2);
});

test("a free place is taken at once, and the plan beside it still counts", async () => {
  const { ran, run, end, peak } = plans(new PlanLanes());
  const all = [run("a"), run("b")];
  end("b");
  await all[1];
  all.push(run("c"), run("d"));
  await Promise.resolve();
  expect(ran).toEqual(["a", "b", "c"]);

  for (const name of ["a", "c", "d"]) end(name);
  await Promise.all(all);
  expect(ran).toEqual(["a", "b", "c", "d"]);
  expect(peak()).toBe(2);
});

test("other keys are not held back", async () => {
  const { run, end } = plans(new PlanLanes());
  const held = [run("a", "acct-1"), run("b", "acct-1"), run("c", "acct-1")];
  const other = run("other", "acct-2");
  end("other");
  expect(await other).toBe("other");
  for (const name of ["a", "b", "c"]) end(name);
  expect(await Promise.all(held)).toEqual(["a", "b", "c"]);
});

test("a failed plan hands its place on, and an idle lane is released", async () => {
  const lanes = new PlanLanes();
  const first = gate();
  const second = gate();
  const failing = lanes
    .run("acct", () => first.opened.then(() => Promise.reject(new Error("boom"))))
    .catch((e: unknown) => e);
  const beside = lanes.run("acct", () => second.opened.then(() => "beside"));
  const next = lanes.run("acct", async () => "next");
  first.open();
  expect(await failing).toMatchObject({ message: "boom" });
  expect(await next).toBe("next");
  second.open();
  expect(await beside).toBe("beside");

  // Both places are free again, and nothing of the lane is left behind.
  const { run, end, peak } = plans(lanes);
  const again = [run("a"), run("b")];
  end("a");
  end("b");
  expect(await Promise.all(again)).toEqual(["a", "b"]);
  expect(peak()).toBe(2);
  expect(Reflect.get(lanes, "lanes")).toEqual(new Map());
});
