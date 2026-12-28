import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { selectionForMode, type PlaygroundMode } from "@/lib/mess-plan";
import { SCENARIOS } from "@/lib/scenarios";
import {
  customConfigs,
  DESTINATION_ONLY_MASK,
  runAndCheck,
  SEPARATE_MASK,
  SWEEP_PARTS,
} from "./mess-consistency-fixtures";

describe("the plan, the chain and the close expectation agree", () => {
  for (const mode of ["light", "standard", "full"] as const satisfies PlaygroundMode[]) {
    test(`${mode} mode`, async () => {
      await runAndCheck(selectionForMode(mode));
    });
  }

  test("every custom configuration", async () => {
    let cases = 0;
    for (const config of customConfigs()) {
      await runAndCheck(selectionForMode("custom", config));
      cases++;
    }
    expect(cases).toBe(240);
  }, 120_000);

  test("every disposition of each disposition asset", async () => {
    for (let lwcoin = 0; lwcoin <= 2; lwcoin++) {
      for (let lwgem = 0; lwgem <= 2; lwgem++) {
        await runAndCheck({ scenarios: [{ id: "dispositions", params: { lwcoin, lwgem } }] });
      }
    }
  });

  test("every claimable-balance mix and every sponsored-reserve variant", async () => {
    for (let mix = 0; mix < 8; mix++) {
      const [add_trustline, time_gated, demo_sponsored] = [mix & 1, (mix >> 1) & 1, (mix >> 2) & 1];
      await runAndCheck({
        scenarios: [
          { id: "claimable-balances", params: { add_trustline, time_gated, demo_sponsored } },
        ],
      });
    }
    for (let variant = 0; variant <= 2; variant++) {
      await runAndCheck({ scenarios: [{ id: "sponsored-reserves", params: { variant } }] });
    }
    for (let variant = 0; variant <= 2; variant++) {
      await runAndCheck({ scenarios: [{ id: "multisig", params: { variant } }] });
    }
  });

  test("the destination-only scenarios are read from the registry", () => {
    const ids = SCENARIOS.filter((_, i) => DESTINATION_ONLY_MASK & (1 << i)).map((d) => d.id);
    expect(ids).toEqual(["exchange-close"]);
    const separate = SCENARIOS.filter((_, i) => SEPARATE_MASK & (1 << i)).map((d) => d.id);
    expect(separate).toEqual(["soroban-token"]);
  });

  test("each part of the sweep over the registry has its file", () => {
    const files = readdirSync(import.meta.dir).filter((f) => /^mess-sweep-.*\.test\.ts$/.test(f));
    const parts = files.map((f) => readFileSync(join(import.meta.dir, f), "utf8"));
    expect(parts).toHaveLength(SWEEP_PARTS);
    for (let part = 1; part <= SWEEP_PARTS; part++) {
      expect(parts.filter((source) => source.includes(`sweepRegistry(${part});`))).toHaveLength(1);
    }
  });
});
