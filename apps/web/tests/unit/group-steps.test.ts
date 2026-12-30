import { test, expect } from "bun:test";
import { groupStepsByType } from "@/lib/plan/group-steps";
import { STEP_LABELS } from "@/lib/i18n/messages/app/steps";
import type { PlannedStep, StepType } from "@/types/plan";

function fakeStep(
  index: number,
  type: StepType,
  overrides: Partial<PlannedStep> = {}
): PlannedStep {
  return {
    index,
    type,
    title: `${type} title ${index}`,
    description: `${type} description ${index}`,
    operationCount: 1,
    estimatedFeeLumens: "0.00001",
    txXdr: null,
    status: "pending",
    txHash: null,
    error: null,
    ...overrides,
  };
}

test("groups steps by type, preserving first-occurrence order", () => {
  const steps = [fakeStep(0, "NORMALIZE_SIGNERS"), fakeStep(1, "MERGE")];

  const groups = groupStepsByType(steps, "en");

  expect(groups.map((g) => g.type)).toEqual(["NORMALIZE_SIGNERS", "MERGE"]);
  expect(groups[0].label).toBe("Remove the other keys");
  expect(groups[1].label).toBe("Close the account and send the XLM");
});

test("collapses batched same-type steps into a single group", () => {
  const steps = [
    fakeStep(0, "REVOKE_SPONSORSHIP", { title: "Revoke sponsorships (batch 1/2)" }),
    fakeStep(1, "REVOKE_SPONSORSHIP", { title: "Revoke sponsorships (batch 2/2)" }),
    fakeStep(2, "MERGE"),
  ];

  const groups = groupStepsByType(steps, "en");

  expect(groups).toHaveLength(2);
  expect(groups[0].type).toBe("REVOKE_SPONSORSHIP");
  expect(groups[0].steps).toHaveLength(2);
  expect(groups[0].steps.map((s) => s.title)).toEqual([
    "Revoke sponsorships (batch 1/2)",
    "Revoke sponsorships (batch 2/2)",
  ]);
});

test("keeps interleaved same-type steps together at their first-occurrence position", () => {
  const steps = [
    fakeStep(0, "CLAIM_BALANCES"),
    fakeStep(1, "HANDLE_ASSETS"),
    fakeStep(2, "CLAIM_BALANCES"),
    fakeStep(3, "MERGE"),
  ];

  const groups = groupStepsByType(steps, "en");

  expect(groups.map((g) => g.type)).toEqual(["CLAIM_BALANCES", "HANDLE_ASSETS", "MERGE"]);
  expect(groups[0].steps).toHaveLength(2);
});

test("empty plan produces no groups", () => {
  expect(groupStepsByType([], "en")).toEqual([]);
});

const ALL_STEP_TYPES: StepType[] = [
  "NORMALIZE_SIGNERS",
  "REVOKE_SPONSORSHIP",
  "REMOVE_DATA_ENTRIES",
  "CANCEL_OFFERS",
  "ADD_TRUSTLINE_FOR_CLAIM",
  "CLAIM_BALANCES",
  "HANDLE_ASSETS",
  "REMOVE_TRUSTLINES",
  "CLOSE_ACCOUNT",
  "MERGE",
];

test.each(ALL_STEP_TYPES)("every StepType has a non-empty group label (%s)", (type) => {
  expect(STEP_LABELS.en[type]).toBeTruthy();
  expect(STEP_LABELS.es[type]).toBeTruthy();
});

test("groups are labelled in the locale asked for", () => {
  const [group] = groupStepsByType([fakeStep(0, "MERGE")], "es");
  expect(group?.label).toBe("Cerrar la cuenta y enviar los XLM");
});
