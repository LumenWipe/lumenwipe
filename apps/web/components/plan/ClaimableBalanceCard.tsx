"use client";

import { AlertTriangle, CheckCircle2, Target } from "lucide-react";
import type { ClaimableBalanceDecision } from "@/lib/api/plan-adapters";
import type { ClaimableBalanceSelection } from "@/types/plan";
import { describeClaimPredicate } from "@/lib/stellar/claim-predicates";
import { cn } from "@/lib/utils/cn";
import { Card } from "@/components/ui/card";
import { shortenAddress } from "@/components/ui/short-address";
import { DECISION_TAGS, DecisionCard, type DecisionOption } from "@/components/ui/decision-card";
import { useLocale } from "@/lib/i18n/locale-context";
import { DECISIONS } from "@/lib/i18n/messages/app/decisions";

interface ClaimableBalanceCardProps {
  item: ClaimableBalanceDecision;
  /** The user's current selection for this balance, or undefined if not yet chosen. */
  selection: ClaimableBalanceSelection | undefined;
  onSelect: (balanceId: string, selection: ClaimableBalanceSelection) => void;
}

/**
 * One claimable balance's disposition, offering only the answers the plan offers for it. A
 * balance the account can already claim is shown positively (like the "Swap" label) and defaults
 * to being claimed, with leaving it unclaimed as the other option. A balance with no authorized
 * trustline stays unresolved (amber) until the user picks between adding a trustline to claim it
 * or leaving it unclaimed. One the account cannot claim in this close at all (its claim window, or a
 * reserve too low for the trustline) offers leaving it only, and still needs that answer.
 */
export default function ClaimableBalanceCard({
  item,
  selection,
  onSelect,
}: ClaimableBalanceCardProps) {
  const locale = useLocale();
  const T = DECISIONS[locale].claim;
  const predicateNote = describeClaimPredicate(item.predicate, locale);
  const issuer = item.asset === "native" ? null : (item.asset.split(":")[1] ?? null);
  const legend = T.legend(item.amount, item.code, issuer ? shortenAddress(issuer) : null);
  const choose = (next: ClaimableBalanceSelection): void => onSelect(item.balanceId, next);
  const allOptions: DecisionOption<ClaimableBalanceSelection>[] = [
    {
      value: "claim",
      label: T.claim,
      tag: DECISION_TAGS.recommended,
      detail: T.claimDetail(item.amount, item.code),
    },
    {
      value: "add_trustline_then_claim",
      label: T.addTrustline(item.code),
      tag: DECISION_TAGS.keepBalance,
      detail: T.addTrustlineDetail(item.amount, item.code),
    },
    {
      value: "forfeit",
      label: T.forfeit,
      tag: DECISION_TAGS.giveUpBalance,
      // Full contrast: giving value up is the consequence that must not be the dimmest text.
      detail: <span className="text-fg">{T.forfeitDetail}</span>,
      // Not a `notice`: that one is a live region, and a bulk leave over a group would announce
      // it once per card. The bulk result is announced once instead.
      children: (
        <p className="flex items-start gap-1.5 text-xs text-fg">
          <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
          {T.forfeitWarning}
        </p>
      ),
    },
  ];
  const options = allOptions.filter((o) => item.offered.includes(o.value));
  const resolved = selection !== undefined && item.offered.includes(selection);

  if (options.length === 0) {
    return (
      <Card tone="warning" className="p-3">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <p className="text-sm text-fg">{T.unreadable(item.amount, item.code)}</p>
        </div>
      </Card>
    );
  }

  if (item.offered.includes("claim")) {
    const forfeited = selection === "forfeit";
    return (
      <DecisionCard
        legend={legend}
        options={options}
        value={selection}
        onValueChange={choose}
        tone={forfeited ? "neutral" : "success"}
      >
        <div className="flex items-center gap-3">
          <Target
            className={cn("h-4 w-4 shrink-0", forfeited ? "text-fg-subtle" : "text-success")}
          />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-white">
              {item.amount} {item.code}
            </p>
            <p className="text-xs text-fg-muted">{forfeited ? T.willForfeit : T.willClaim}</p>
          </div>
        </div>
      </DecisionCard>
    );
  }

  const canAddTrustline = item.offered.includes("add_trustline_then_claim");

  return (
    <DecisionCard
      legend={legend}
      options={options}
      value={selection}
      onValueChange={choose}
      tone={resolved ? "neutral" : "warning"}
    >
      <div className="flex items-start gap-3">
        {resolved ? (
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-fg-muted" />
        ) : (
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        )}
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-white">
            {item.amount} {item.code} <span className="text-fg-subtle">·</span>{" "}
            <span className="text-warning">{canAddTrustline ? T.noTrustline : T.unclaimable}</span>
          </p>
          <p className="mt-1 text-xs leading-relaxed text-fg-muted">
            {canAddTrustline
              ? T.noTrustlineBody(item.code)
              : (item.unclaimableNote ?? T.unclaimableBody)}
          </p>
          {predicateNote && <p className="mt-1 text-xs text-fg-subtle">{predicateNote}</p>}
        </div>
      </div>
    </DecisionCard>
  );
}
