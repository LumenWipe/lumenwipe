"use client";

import { useId, useLayoutEffect, useRef, type ComponentProps } from "react";
import { ChevronDown } from "lucide-react";
import type { Network } from "@/config/networks";
import type { AccountState, UnrecognizedDefiPosition } from "@/types/account";
import { PROTOCOL_LABELS, describeDefiPosition } from "@/lib/plan/describe-position";
import type { AssetConvertibility, ClaimableBalanceDecision } from "@/lib/api/plan-adapters";
import type { AssetDisposition, ClaimableBalanceSelection } from "@/types/plan";
import type { DefaultTransfer, RefusedDefault } from "@/store/demolish";
import { StepTypeIcon } from "@/lib/utils/stepIcons";
import { poolWithdrawalOutcomes } from "@/lib/plan/pool-withdrawals";
import { formatAsset } from "@/lib/utils/assets";
import AssetDispositionCard from "./AssetDispositionCard";
import TokenDispositionCard from "./TokenDispositionCard";
import ClaimBalancesSection from "./ClaimBalancesSection";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { chipLabel, type GroupChip, type PlanGroupType } from "@/lib/plan/open-items";
import { FullAddress } from "@/components/ui/full-address";
import { ShortAddress } from "@/components/ui/short-address";
import { useLocale } from "@/lib/i18n/locale-context";
import { PLAN } from "@/lib/i18n/messages/app/plan";
import { STEP_LABELS } from "@/lib/i18n/messages/app/steps";

interface PlanAccordionProps {
  network: Network;
  /** The group shown open, owned by the page so a jump can open the one it moves to. */
  open: PlanGroupType | null;
  onOpenChange: (open: PlanGroupType | null) => void;
  /** Each decision group's chip; a group without one is informational. */
  chips: Partial<Record<PlanGroupType, GroupChip>>;
  account: AccountState;
  conversions: AssetConvertibility[];
  /** Each balance-bearing asset's recorded disposition, keyed by asset. Absent means the
   *  user has not answered yet. */
  assetDispositions: Record<string, AssetDisposition>;
  transferDestinations: Record<string, string>;
  /** The account the XLM is merging into, offered per asset as a shortcut. */
  mergeDestination: string | null;
  onSetDisposition: (asset: string, disposition: AssetDisposition) => void;
  onSetTransferDestination: (asset: string, destination: string | null) => void;
  /** Transfers the default rule set, and defaults a destination check took back. */
  transferDefaults?: Record<string, DefaultTransfer>;
  refusedDefaults?: Record<string, RefusedDefault>;
  onCheckDefaultAgain?: (asset: string) => void;
  /** Whether a flagged token conversion is confirmed at the floor it carries now. */
  isImpactConfirmed: (asset: string) => boolean;
  onConfirmImpact: (asset: string, confirmed: boolean) => void;
  claimableBalanceDecisions: ClaimableBalanceDecision[];
  claimableBalanceSelections: Record<string, ClaimableBalanceSelection>;
  onSelectClaimableBalance: (balanceId: string, selection: ClaimableBalanceSelection) => void;
  onBulkSelectClaimableBalances: ComponentProps<typeof ClaimBalancesSection>["onBulkSelect"];
  onUndoClaimableBalances: ComponentProps<typeof ClaimBalancesSection>["onUndo"];
  /** Set once the destination is entered; the merge group shows it. */
  destinationAddress: string | null;
  mediatorRequired: boolean;
}

type GroupType = PlanGroupType;

/** How long a panel takes to open or close (`duration-300` below). */
const PANEL_TRANSITION_MS = 300;

interface Group {
  type: GroupType;
  title: string;
  summary: string;
  body: React.ReactNode;
}

function shortAddr(addr: string): string {
  return `${addr.slice(0, 8)}…${addr.slice(-8)}`;
}

const CHIP_TONE = { needs: "warning", done: "success", informational: "neutral" } as const;

export default function PlanAccordion({
  network,
  open,
  onOpenChange,
  chips,
  account,
  conversions,
  assetDispositions,
  transferDestinations,
  mergeDestination,
  onSetDisposition,
  onSetTransferDestination,
  transferDefaults = {},
  refusedDefaults = {},
  onCheckDefaultAgain,
  isImpactConfirmed,
  onConfirmImpact,
  claimableBalanceDecisions,
  claimableBalanceSelections,
  onSelectClaimableBalance,
  onBulkSelectClaimableBalances,
  onUndoClaimableBalances,
  destinationAddress,
  mediatorRequired,
}: PlanAccordionProps) {
  const baseId = useId();
  const locale = useLocale();
  // The header the user just pressed, and where it sat: opening one group closes another above
  // it, and the panels resize over their transition, so for that long the page is scrolled back
  // by however far the header moved each frame. The browser's own scroll anchoring is off for
  // the list (not every browser has it), so this is the one adjustment.
  const anchor = useRef<{ id: string; top: number } | null>(null);
  useLayoutEffect(() => {
    const held = anchor.current;
    anchor.current = null;
    if (!held) return;
    const until = performance.now() + PANEL_TRANSITION_MS + 100;
    let frame = 0;
    const hold = (): void => {
      const header = document.getElementById(held.id);
      if (!header) return;
      const moved = header.getBoundingClientRect().top - held.top;
      if (moved !== 0) window.scrollBy({ top: moved, behavior: "instant" });
      if (performance.now() < until) frame = requestAnimationFrame(hold);
    };
    hold();
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const toggle = (type: GroupType, headerId: string, isOpen: boolean): void => {
    const header = document.getElementById(headerId);
    if (header) anchor.current = { id: headerId, top: header.getBoundingClientRect().top };
    onOpenChange(isOpen ? null : type);
  };
  const T = PLAN[locale];
  const titles = STEP_LABELS[locale];

  const groups: Group[] = [];

  const extraSigners = account.signers.filter((s) => s.key !== account.address);
  const needsSignerNormalization =
    extraSigners.length > 0 || account.thresholds.med > 1 || account.thresholds.high > 1;
  if (needsSignerNormalization) {
    groups.push({
      type: "NORMALIZE_SIGNERS",
      title: titles.NORMALIZE_SIGNERS,
      summary: T.summaries.signers(extraSigners.length),
      body: (
        <ul className="space-y-1">
          {extraSigners.map((s) => (
            <li translate="no" key={s.key} className="font-mono-address text-xs text-fg-muted">
              {shortAddr(s.key)} <span className="text-fg-subtle">{T.signerWeight(s.weight)}</span>
            </li>
          ))}
          {extraSigners.length === 0 && (
            <li className="text-xs text-fg-muted">{T.resetThresholds}</li>
          )}
        </ul>
      ),
    });
  }

  const revocableSponsorships = account.sponsoredEntries.filter(
    (e) => e.kind !== "claimable_balance"
  );
  if (revocableSponsorships.length > 0) {
    groups.push({
      type: "REVOKE_SPONSORSHIP",
      title: titles.REVOKE_SPONSORSHIP,
      summary: T.summaries.sponsorships(revocableSponsorships.length),
      body: (
        <ul className="space-y-1">
          {revocableSponsorships.map((entry, i) => (
            <li key={i} className="text-xs text-fg-muted">
              {entry.kind === "trustline" && T.sponsored.trustline(entry.asset.split(":")[0] ?? "")}
              {entry.kind === "pool_share_trustline" &&
                T.sponsored.poolShare(shortAddr(entry.poolId))}
              {entry.kind === "offer" && T.sponsored.offer(entry.offerId)}
              {entry.kind === "data_entry" && T.sponsored.data(entry.name)}
              {entry.kind === "signer" && T.sponsored.signer}
              {entry.kind === "account" && T.sponsored.account}{" "}
              <span className="font-mono-address text-fg-subtle">
                {T.sponsored.owner(shortAddr(entry.owner))}
              </span>
            </li>
          ))}
        </ul>
      ),
    });
  }

  if (account.dataEntries.length > 0) {
    groups.push({
      type: "REMOVE_DATA_ENTRIES",
      title: titles.REMOVE_DATA_ENTRIES,
      summary: T.summaries.data(account.dataEntries.length),
      body: (
        <ul className="space-y-1">
          {account.dataEntries.map((d) => (
            <li translate="no" key={d.key} className="font-mono text-xs text-fg-muted truncate">
              {d.key}
            </li>
          ))}
        </ul>
      ),
    });
  }

  if (account.openOffers.length > 0) {
    groups.push({
      type: "CANCEL_OFFERS",
      title: titles.CANCEL_OFFERS,
      summary: T.summaries.offers(account.openOffers.length),
      body: (
        <ul className="space-y-1">
          {account.openOffers.map((o) => (
            <li key={o.id} className="text-xs text-fg-muted">
              <span className="text-white/70">{o.amount}</span> {formatAsset(o.selling)}{" "}
              <span className="text-fg-subtle">→</span> {formatAsset(o.buying)}{" "}
              <span className="text-fg-subtle">@ {o.price}</span>
            </li>
          ))}
        </ul>
      ),
    });
  }

  if (claimableBalanceDecisions.length > 0) {
    groups.push({
      type: "CLAIM_BALANCES",
      title: titles.CLAIM_BALANCES,
      summary: T.summaries.claims(claimableBalanceDecisions.length),
      body: (
        <ClaimBalancesSection
          decisions={claimableBalanceDecisions}
          selections={claimableBalanceSelections}
          onSelect={onSelectClaimableBalance}
          onBulkSelect={onBulkSelectClaimableBalances}
          onUndo={onUndoClaimableBalances}
        />
      ),
    });
  }

  const { positions, unrecognizedPositions } = account.defiPositions;
  // Every "defi_position_unrecognized" warning maps 1:1 to an entry already listed in
  // unrecognizedPositions below (both derive from the same assessDefiPositionsGate call) - drop
  // it here rather than repeat the same fact twice with two different phrasings. Staleness and
  // unavailability warnings have no such counterpart and still need to render.
  const defiWarnings = account.defiPositionsWarnings.filter(
    (w) => w.code !== "defi_position_unrecognized"
  );
  if (positions.length > 0 || unrecognizedPositions.length > 0 || defiWarnings.length > 0) {
    const summary =
      positions.length > 0
        ? T.summaries.positions(positions.length)
        : T.summaries.positionsUnconfirmed;
    groups.push({
      type: "DEFI_POSITIONS",
      title: T.defiTitle,
      summary,
      body: (
        <div className="space-y-2">
          {positions.length > 0 && (
            <ul className="space-y-1">
              {positions.map((p, i) => (
                <li key={i} className="text-xs text-fg-muted">
                  {describeDefiPosition(p, account.defiPositions.enrichment, locale)}
                  {p.usdValue && <span className="text-fg-subtle"> · ≈ ${p.usdValue}</span>}
                </li>
              ))}
            </ul>
          )}
          {unrecognizedPositions.length > 0 && (
            <ul className="space-y-1">
              {unrecognizedPositions.map((u: UnrecognizedDefiPosition, i) => (
                <li key={i} className="text-xs text-warning">
                  {T.unreadablePosition(PROTOCOL_LABELS[u.protocol], u.reason)}
                </li>
              ))}
            </ul>
          )}
          {defiWarnings.length > 0 && (
            <ul className="space-y-1">
              {defiWarnings.map((w, i) => (
                <li key={i} className="text-xs text-warning">
                  {w.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      ),
    });
  }

  const pools = poolWithdrawalOutcomes(account.poolShares, account.address);
  if (pools.length > 0) {
    groups.push({
      type: "WITHDRAW_POOL_SHARES",
      title: titles.WITHDRAW_POOL_SHARES,
      summary: T.summaries.pools(pools.length),
      body: (
        <ul className="space-y-1">
          {pools.map((p) => (
            <li key={p.poolId} className="text-xs text-fg-muted">
              {p.pair} <span className="text-fg-subtle">{T.poolShares(p.shares)}</span>
              <span className="block text-fg-subtle">
                {p.sides
                  .map((s) =>
                    s.retired ? T.poolRetired(s.minimum, s.code) : T.poolAtLeast(s.minimum, s.code)
                  )
                  .join(T.poolSidesJoin)}
              </span>
            </li>
          ))}
        </ul>
      ),
    });
  }

  if (conversions.length > 0) {
    groups.push({
      type: "HANDLE_ASSETS",
      title: titles.HANDLE_ASSETS,
      summary: T.summaries.assets(conversions.length),
      body: (
        <div className="space-y-2">
          {conversions.map((c) => (
            <div key={c.asset} data-open-item={`asset:${c.asset}`}>
              {c.token ? (
                <TokenDispositionCard
                  network={network}
                  item={c}
                  disposition={assetDispositions[c.asset]}
                  transferDestination={transferDestinations[c.asset]}
                  mergeDestination={mediatorRequired ? null : mergeDestination}
                  onSetDisposition={onSetDisposition}
                  onSetTransferDestination={onSetTransferDestination}
                  impactConfirmed={isImpactConfirmed(c.asset)}
                  onConfirmImpact={onConfirmImpact}
                />
              ) : (
                <AssetDispositionCard
                  network={network}
                  item={c}
                  disposition={assetDispositions[c.asset]}
                  transferDestination={transferDestinations[c.asset]}
                  mergeDestination={mergeDestination}
                  onSetDisposition={onSetDisposition}
                  onSetTransferDestination={onSetTransferDestination}
                  defaultTransfer={transferDefaults[c.asset]}
                  refusedDefault={refusedDefaults[c.asset]}
                  onCheckAgain={onCheckDefaultAgain}
                />
              )}
            </div>
          ))}
        </div>
      ),
    });
  }

  if (account.trustlines.length > 0) {
    groups.push({
      type: "REMOVE_TRUSTLINES",
      title: titles.REMOVE_TRUSTLINES,
      summary: T.summaries.trustlines(account.trustlines.length),
      body: (
        <ul className="space-y-1">
          {account.trustlines.map((tl) => (
            <li key={tl.asset} className="text-xs text-fg-muted">
              {tl.code} <span className="text-fg-subtle">{T.trustlineBalance(tl.balance)}</span>
              {tl.issuer && (
                <span className="text-fg-subtle">
                  {" "}
                  {T.issuedBy} <ShortAddress value={tl.issuer} label={T.issuerAddress(tl.code)} />
                </span>
              )}
            </li>
          ))}
        </ul>
      ),
    });
  }

  groups.push({
    type: "MERGE",
    title: titles.MERGE,
    summary: destinationAddress
      ? mediatorRequired
        ? T.summaries.mergeRelay
        : T.summaries.mergeDirect
      : T.summaries.mergePending,
    body: destinationAddress ? (
      <div className="space-y-1 text-xs text-fg-muted">
        <p>
          {T.destination}{" "}
          <FullAddress
            value={destinationAddress}
            label={T.destinationAddress}
            className="text-white/70"
          />
        </p>
        {mediatorRequired ? <p>{T.mergeRelay}</p> : <p>{T.mergeDirect}</p>}
      </div>
    ) : (
      <p className="text-xs text-fg-muted">{T.mergePending}</p>
    ),
  });

  return (
    <Card className="divide-y divide-white/8 overflow-hidden [overflow-anchor:none]">
      {groups.map((g) => {
        const isOpen = open === g.type;
        const chip: GroupChip = chips[g.type] ?? { kind: "informational" };
        return (
          <div key={g.type}>
            <button
              type="button"
              id={`${baseId}-${g.type}-header`}
              aria-controls={`${baseId}-${g.type}-panel`}
              onClick={() => toggle(g.type, `${baseId}-${g.type}-header`, isOpen)}
              aria-expanded={isOpen}
              className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-white/[0.02] focus-visible:-outline-offset-2 sm:gap-4"
            >
              <span className="flex min-w-0 flex-1 flex-col items-start gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <span className="flex min-w-0 items-center gap-2.5">
                  <StepTypeIcon type={g.type} className="h-4 w-4 shrink-0 text-accent/70" />
                  <span className="min-w-0">
                    <span
                      className={`block text-sm font-medium transition-colors ${
                        isOpen ? "text-white" : "text-white/80"
                      }`}
                    >
                      {g.title}
                    </span>
                    <span className="block text-xs text-fg-subtle sm:truncate">{g.summary}</span>
                  </span>
                </span>
                <span className="shrink-0 pl-6.5 sm:pl-0">
                  <Badge tone={CHIP_TONE[chip.kind]}>{chipLabel(chip, locale)}</Badge>
                </span>
              </span>
              <ChevronDown
                className={`h-4 w-4 shrink-0 text-accent transition-transform duration-300 ${
                  isOpen ? "rotate-180" : ""
                }`}
              />
            </button>
            <div
              id={`${baseId}-${g.type}-panel`}
              role="region"
              aria-labelledby={`${baseId}-${g.type}-header`}
              inert={!isOpen}
              className={`grid transition-all duration-300 ease-out ${
                isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
              }`}
            >
              <div className="relative overflow-hidden">
                <div className="px-4 pb-4">{g.body}</div>
              </div>
            </div>
          </div>
        );
      })}
    </Card>
  );
}
