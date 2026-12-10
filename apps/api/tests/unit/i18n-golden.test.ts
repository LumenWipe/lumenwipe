import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PLAN_TEXT_SCENARIOS } from "../support/plan-text-scenarios";

const GOLDEN = join(import.meta.dir, "fixtures", "i18n-golden", "plan-text.json");

async function recordAll(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, run] of Object.entries(PLAN_TEXT_SCENARIOS)) out[name] = await run();
  return out;
}

if (process.env.RECORD_I18N_GOLDEN === "1") {
  writeFileSync(GOLDEN, `${JSON.stringify(await recordAll(), null, 2)}\n`);
}

const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<string, unknown>;

describe("English plan text is byte-identical to the recording made before localization", () => {
  test("every recorded scenario still runs, and no new one is unrecorded", () => {
    expect(Object.keys(PLAN_TEXT_SCENARIOS).sort()).toEqual(Object.keys(golden).sort());
  });

  for (const [name, run] of Object.entries(PLAN_TEXT_SCENARIOS)) {
    test(name, async () => {
      expect(JSON.stringify(await run())).toBe(JSON.stringify(golden[name]));
    });
  }
});
