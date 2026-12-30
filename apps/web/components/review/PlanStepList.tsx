"use client";

import { useState, type ReactNode } from "react";
import type { PlannedStep } from "@/types/plan";
import { StepTypeIcon } from "@/lib/utils/stepIcons";
import { groupStepsByType } from "@/lib/plan/group-steps";
import { useLocale } from "@/lib/i18n/locale-context";
import { STEP_LABELS, STEP_PLAIN } from "@/lib/i18n/messages/app/steps";
import { plainStepText } from "@/lib/plan/step-text";
import { REVIEW } from "@/lib/i18n/messages/app/review";
import { stepFeeStroops } from "@/lib/plan/review-fees";
import { formatStroops } from "@/lib/api/plan-adapters";
import { FullAddress } from "@/components/ui/full-address";
import { Tabs } from "@/components/ui/tabs";

interface PlanStepListProps {
  steps: PlannedStep[];
  destinationAddress: string | null;
  /** The close goes through the relay account, as the registry `verify()` reads says. */
  viaRelay: boolean;
}

type View = "order" | "type";

/**
 * The plan the API built, every step on screen at once. A step that names no asset, amount or
 * account reads in plain words, with the API's own wording in its details. Steps keep the order
 * the close runs them in; grouping them by type is a second view, never the default.
 */
export default function PlanStepList({ steps, destinationAddress, viaRelay }: PlanStepListProps) {
  const locale = useLocale();
  const T = REVIEW[locale].steps;
  const [view, setView] = useState<View>("order");
  const views = [
    { value: "order", label: T.order },
    { value: "type", label: T.type },
  ] as const;

  // Numbered and keyed by place in the plan, not by the API's `index`, which nothing checks for
  // uniqueness or order.
  const position = new Map(steps.map((s, i) => [s, i + 1]));
  const row = (s: PlannedStep): ReactNode => {
    const fee = stepFeeStroops(s);
    const plain = plainStepText(s, steps, viaRelay, locale);
    return (
      <li key={position.get(s)} className="flex gap-3 py-3" data-testid="plan-step">
        <span translate="no" className="mkt-mono w-6 shrink-0 text-right text-xs text-fg-subtle">
          {position.get(s)}.
        </span>
        <StepTypeIcon type={s.type} className="mt-0.5 h-4 w-4 shrink-0 text-accent/70" />
        <div className="min-w-0 flex-1">
          {plain ? (
            <>
              <p className="text-sm font-medium text-white/90">{plain.title}</p>
              <p className="text-xs text-fg-muted">{plain.line}</p>
              {(s.title || s.description) && (
                <details
                  className="mt-1 text-xs"
                  data-testid="plan-step-details"
                  open={plain.detailsOpen || undefined}
                >
                  <summary className="cursor-pointer text-accent hover:underline">
                    {STEP_PLAIN[locale].details}
                    <span className="sr-only">: {plain.title}</span>
                  </summary>
                  <p className="mt-1 text-fg-muted">
                    {s.title && <span className="font-medium text-white/80">{s.title}. </span>}
                    {s.description}
                  </p>
                </details>
              )}
            </>
          ) : (
            <>
              <p className="text-sm font-medium text-white/90">
                {s.title || STEP_LABELS[locale][s.type]}
              </p>
              {s.description && <p className="text-xs text-fg-muted">{s.description}</p>}
            </>
          )}
          {s.type === "MERGE" && destinationAddress && (
            <p className="mt-1 text-xs text-fg-muted">
              {T.destination}{" "}
              <FullAddress
                value={destinationAddress}
                label={T.destinationAddress}
                className="text-white/70"
              />
              {viaRelay && T.viaRelay}
            </p>
          )}
          <p className="mt-1 text-xs text-fg-subtle">
            {T.operations(s.operationCount)} ·{" "}
            {fee === null ? T.feeUnavailable : T.feeAbout(formatStroops(fee.toString()))}
          </p>
        </div>
      </li>
    );
  };

  return (
    <div className="space-y-3">
      <Tabs label={T.listedAs} items={views} value={view} onValueChange={setView} size="sm">
        {view === "order" ? (
          <ol className="divide-y divide-white/8">{steps.map(row)}</ol>
        ) : (
          <div className="space-y-4">
            {groupStepsByType(steps, locale).map((g) => (
              <section key={g.type} aria-label={g.label}>
                <h3 className="text-xs font-medium uppercase tracking-wide text-fg-subtle">
                  {g.label}
                </h3>
                <ul className="divide-y divide-white/8">{g.steps.map(row)}</ul>
              </section>
            ))}
          </div>
        )}
      </Tabs>
    </div>
  );
}
