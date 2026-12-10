"use client";

import { useId, type ReactElement, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { Badge } from "@/components/ui/badge";
import { Callout } from "@/components/ui/callout";
import { Card } from "@/components/ui/card";
import { useLocale } from "@/lib/i18n/locale-context";
import { UI, type DecisionTagName } from "@/lib/i18n/messages/app/ui";

type CardTone = "neutral" | "success" | "warning";

export interface DecisionOption<V extends string> {
  value: V;
  /** The outcome sentence. */
  label: ReactNode;
  tag?: { name: DecisionTagName; tone: "neutral" | "warning" };
  detail?: ReactNode;
  /** Shown in the warning color while this option is selected. */
  notice?: ReactNode;
  /** Shown under the option while it is selected, outside its label. */
  children?: ReactNode;
}

export const DECISION_TAGS = {
  recommended: { name: "recommended", tone: "neutral" },
  confirmFirst: { name: "confirmFirst", tone: "warning" },
  keep: { name: "keep", tone: "neutral" },
  giveUp: { name: "giveUp", tone: "warning" },
  keepBalance: { name: "keepBalance", tone: "neutral" },
  giveUpBalance: { name: "giveUpBalance", tone: "warning" },
} as const satisfies Record<string, NonNullable<DecisionOption<string>["tag"]>>;

interface DecisionCardProps<V extends string> {
  /** Names the radio group for assistive technology. */
  legend: string;
  options: readonly DecisionOption<V>[];
  value: V | undefined;
  onValueChange: (value: V) => void;
  tone: CardTone;
  /** The card's summary above the options. */
  children: ReactNode;
  "data-testid"?: string;
}

export function DecisionCard<V extends string>({
  legend,
  options,
  value,
  onValueChange,
  tone,
  children,
  "data-testid": testId,
}: DecisionCardProps<V>): ReactElement {
  const name = useId();
  const tags = UI[useLocale()].decisionTags;
  return (
    <Card tone={tone} className="p-3 transition-colors" data-testid={testId}>
      {children}
      <fieldset className="mt-3 space-y-1.5">
        <legend className="sr-only">{legend}</legend>
        {options.map((option) => {
          const selected = option.value === value;
          return (
            <div key={option.value}>
              <label
                className={cn(
                  "flex min-h-11 cursor-pointer items-start gap-2.5 rounded-md border px-2.5 py-2 text-xs transition-colors",
                  selected
                    ? "border-accent/60 bg-accent/10 text-white"
                    : "border-white/10 text-white/70 hover:border-white/20"
                )}
              >
                <input
                  type="radio"
                  name={name}
                  value={option.value}
                  checked={selected}
                  onChange={() => onValueChange(option.value)}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
                />
                <span className="flex min-w-0 flex-1 flex-col items-start gap-1.5 sm:flex-row sm:gap-2.5">
                  <span className="min-w-0 sm:flex-1">
                    <span className="block">{option.label}</span>
                    {option.detail && (
                      <span className="mt-0.5 block text-fg-subtle">{option.detail}</span>
                    )}
                  </span>
                  {option.tag && (
                    <Badge tone={option.tag.tone} className="shrink-0">
                      {tags[option.tag.name]}
                    </Badge>
                  )}
                </span>
              </label>
              {selected && option.notice && (
                <Callout
                  tone="warning"
                  announce="status"
                  icon={<AlertTriangle className="h-4 w-4" />}
                  className="mt-1.5"
                >
                  {option.notice}
                </Callout>
              )}
              {selected && option.children && <div className="mt-1.5 pl-1">{option.children}</div>}
            </div>
          );
        })}
      </fieldset>
    </Card>
  );
}
