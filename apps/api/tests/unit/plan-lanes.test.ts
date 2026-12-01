import { expect, test } from "bun:test";
import { PlanLanes, PlanSupersededError } from "@/lib/close-api/plan-lanes";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

test("one plan runs at a time per key; only the newest waiting request runs next", async () => {
  const lanes = new PlanLanes();
  const ran: string[] = [];
  let running = 0;
  let peak = 0;
  const first = gate();
  const plan = (name: string, until?: Promise<void>) => () => {
    ran.push(name);
    running++;
    peak = Math.max(peak, running);
    return (until ?? Promise.resolve()).then(() => {
      running--;
      return name;
    });
  };

  const a = lanes.run("acct", plan("a", first.opened));
  const b = lanes.run("acct", plan("b")).catch((e: unknown) => e);
  const c = lanes.run("acct", plan("c")).catch((e: unknown) => e);
  const d = lanes.run("acct", plan("d"));

  expect(await b).toBeInstanceOf(PlanSupersededError);
  expect(await c).toBeInstanceOf(PlanSupersededError);
  expect(ran).toEqual(["a"]);

  first.open();
  expect(await a).toBe("a");
  expect(await d).toBe("d");
  expect(ran).toEqual(["a", "d"]);
  expect(peak).toBe(1);
});

test("other keys are not held back", async () => {
  const lanes = new PlanLanes();
  const first = gate();
  const held = lanes.run("acct-1", () => first.opened.then(() => "held"));
  expect(await lanes.run("acct-2", async () => "other")).toBe("other");
  first.open();
  expect(await held).toBe("held");
});

test("a failed plan hands the lane on, and an idle lane is released", async () => {
  const lanes = new PlanLanes();
  const first = gate();
  const failing = lanes
    .run("acct", () => first.opened.then(() => Promise.reject(new Error("boom"))))
    .catch((e: unknown) => e);
  const next = lanes.run("acct", async () => "next");
  first.open();
  expect(await failing).toMatchObject({ message: "boom" });
  expect(await next).toBe("next");
  expect(await lanes.run("acct", async () => "again")).toBe("again");
});
