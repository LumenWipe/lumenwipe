import type { Locale } from "@/lib/i18n/locale";
import { STEP_LABELS } from "@/lib/i18n/messages/app/steps";
import type { PlannedStep, StepType } from "@/types/plan";

export interface StepGroup {
  type: StepType;
  label: string;
  steps: PlannedStep[];
}

/**
 * Groups the finalized plan by step type, preserving first-occurrence order. A single type can
 * span multiple batched steps (e.g. two REVOKE_SPONSORSHIP batches) - those collapse into one
 * group rather than rendering as separate, identically-labeled sections.
 */
export function groupStepsByType(steps: PlannedStep[], locale: Locale): StepGroup[] {
  const order: StepType[] = [];
  const byType = new Map<StepType, PlannedStep[]>();
  for (const s of steps) {
    if (!byType.has(s.type)) {
      byType.set(s.type, []);
      order.push(s.type);
    }
    byType.get(s.type)!.push(s);
  }
  const labels = STEP_LABELS[locale];
  return order.map((type) => ({ type, label: labels[type], steps: byType.get(type)! }));
}
