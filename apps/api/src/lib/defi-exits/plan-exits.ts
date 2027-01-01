import type { DefiPosition, DefiProtocol, PlanBlocker, PlannedStep } from "@lumenwipe/types";
import { SOROBAN_EXIT_FEE_ESTIMATE_STROOPS } from "@/config/constants";
import { carryTexts, codedMessage, english, localized, text, textsOf } from "@/i18n/text";
import { stroopsToXlm } from "@/lib/utils/amounts";
import { exitAdapterFor } from "./catalog";

/**
 * One exit target per (protocol, contract): the unit an adapter actually exits. Detection
 * reports a Blend pool as one position per asset and side, but they leave together, so the plan
 * shows one step per pool and the round builder runs the adapter once per pool.
 */
export interface ExitTarget {
  protocol: DefiProtocol;
  contract: string;
  positions: DefiPosition[];
}

export const PROTOCOL_LABEL: Record<DefiProtocol, string> = {
  blend: "Blend",
  aquarius: "Aquarius",
  soroswap: "Soroswap",
  phoenix: "Phoenix",
  fxdao: "FxDAO",
  // xBull is a swap router (contract-registry only), never a DeFi position to exit; this label
  // exists only so this Record stays exhaustive over DefiProtocol, exactly like PROTOCOLS in
  // contract-registry/index.ts.
  xbull: "xBull",
  xoxno: "XOXNO",
};

export function shortContract(address: string): string {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

/** Deterministic: sorted by protocol, then contract, so the same positions yield the same plan. */
export function groupExitTargets(positions: DefiPosition[]): ExitTarget[] {
  const byKey = new Map<string, ExitTarget>();
  for (const position of positions) {
    const key = `${position.protocol}:${position.contractAddress}`;
    const target = byKey.get(key) ?? {
      protocol: position.protocol,
      contract: position.contractAddress,
      positions: [],
    };
    target.positions.push(position);
    byKey.set(key, target);
  }
  return [...byKey.values()].sort(
    (a, b) => a.protocol.localeCompare(b.protocol) || a.contract.localeCompare(b.contract)
  );
}

/** The positions of a target its adapter will exit, or null when there is no adapter for it. */
export function exitablePositions(target: ExitTarget): DefiPosition[] | null {
  const adapter = exitAdapterFor(target.protocol);
  if (!adapter) return null;
  return target.positions.filter((p) => adapter.supports(p));
}

export interface PlannedExits {
  steps: PlannedStep[];
  blockers: PlanBlocker[];
  /** Targets whose exit cannot be built and that the user may choose to leave behind, in plan
   *  order, whether or not they already chose to. */
  leavable: LeavableExitTarget[];
}

/** Why one exit target cannot be exited right now. */
export interface ExitTargetBlock {
  /** The runner's or adapter's own code; the round maps it to an API error code when it refuses. */
  code: string;
  message: string;
  /** Whether the user may choose to leave this target behind (see `ExitRunResult`). */
  leaveEligible: boolean;
}

export interface ExitPreflight {
  /** Targets, by contract, whose exit could not be built when the plan checked them. */
  blocked: ReadonlyMap<string, ExitTargetBlock>;
  /** Targets, by contract, the user explicitly chose to leave behind. */
  leftBehind: ReadonlySet<string>;
  /** Targets, by contract, whose first exit transaction the plan simulated: that envelope's
   *  total fee in stroops, the most the network may charge it. */
  simulatedFeeStroops?: ReadonlyMap<string, bigint>;
}

/** An exit step's fee: the simulated envelope for its first transaction when the plan has one,
 *  the per-transaction bound for every other. */
export function exitStepFeeStroops(count: number, simulated: bigint | undefined): bigint {
  const bound = BigInt(SOROBAN_EXIT_FEE_ESTIMATE_STROOPS);
  return simulated === undefined ? bound * BigInt(count) : simulated + bound * BigInt(count - 1);
}

export interface LeavableExitTarget {
  protocol: DefiProtocol;
  /** The protocol's display name, e.g. "Blend". */
  label: string;
  contract: string;
  positionCount: number;
  /** Sum of the positions' USD values as a decimal string, or null when any is unknown. */
  usdValue: string | null;
  /** Why it cannot be exited, as the code of the plan's blocker and in its own words. */
  code: string;
  reason: string;
}

/** Non-trapping: the record of a position the user chose to leave behind. */
export const DEFI_POSITION_LEFT_BEHIND_CODE = "defi_position_left_behind";

/** Net of debt: a borrow counts against the total, and a vault (collateral and debt in one) or a
 *  net below zero has no single honest figure, so it is unknown. */
function totalUsdValue(positions: DefiPosition[]): string | null {
  let cents = 0n;
  for (const p of positions) {
    if (p.positionType === "cdp") return null;
    if (p.usdValue === null || !/^\d+(\.\d+)?$/.test(p.usdValue)) return null;
    const [whole, fraction = ""] = p.usdValue.split(".");
    const value = BigInt(whole!) * 100n + BigInt((fraction + "00").slice(0, 2));
    cents += p.positionType === "borrow" ? -value : value;
  }
  if (cents < 0n) return null;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}

/**
 * Plan-time view of the DeFi exits (pure: no network). One step per target the catalog can
 * exit; a blocker for every target it cannot, because a position the tool cannot close is never
 * left out of the plan in silence. Amounts and the exact request sequence are decided at build
 * time by the adapter against live state - the step's operation count is the number of
 * positions, the adapter's usual one-request-per-position shape.
 */
export function planExitSteps(
  positions: DefiPosition[],
  startIndex: number,
  preflight: ExitPreflight = { blocked: new Map(), leftBehind: new Set() }
): PlannedExits {
  const steps: PlannedStep[] = [];
  const blockers: PlanBlocker[] = [];
  const leavable: LeavableExitTarget[] = [];
  let index = startIndex;

  for (const target of groupExitTargets(positions)) {
    const label = PROTOCOL_LABEL[target.protocol];
    const exitable = exitablePositions(target);
    // Every position in the target must be one the adapter takes; a pool holding both a plain
    // supply and, say, a backstop deposit is not exitable until the adapter handles both, and the
    // half it cannot take must never fall out of the plan unmentioned.
    let block: ExitTargetBlock | undefined;
    if (exitable === null || exitable.length < target.positions.length) {
      const stuck = target.positions.length - (exitable?.length ?? 0);
      const message = text("exit.plan.unsupported", {
        count: stuck,
        label,
        contract: shortContract(target.contract),
      });
      block = localized(
        { code: "defi_exit_unsupported", message: english(message), leaveEligible: true },
        { message }
      );
    } else {
      block = preflight.blocked.get(target.contract);
    }
    if (block) {
      const usdValue = totalUsdValue(target.positions);
      if (!block.leaveEligible) {
        blockers.push(carryTexts(block, { code: block.code, message: block.message }));
        continue;
      }
      const leavableTarget: LeavableExitTarget = {
        protocol: target.protocol,
        label,
        contract: target.contract,
        positionCount: target.positions.length,
        usdValue,
        code: block.code,
        reason: block.message,
      };
      const reasonText = textsOf(block)?.message;
      if (reasonText) localized(leavableTarget, { reason: reasonText });
      leavable.push(leavableTarget);
      const what = {
        count: target.positions.length,
        label,
        contract: shortContract(target.contract),
        usdValue,
      };
      if (preflight.leftBehind.has(target.contract)) {
        blockers.push(
          codedMessage(DEFI_POSITION_LEFT_BEHIND_CODE, text("exit.plan.leftBehind", what))
        );
      } else {
        blockers.push(
          codedMessage(
            block.code,
            text("exit.plan.leavable", { ...what, reason: reasonText ?? block.message })
          )
        );
      }
      continue;
    }
    const count = exitable!.length;
    const contract = shortContract(target.contract);
    const title = text("exit.plan.title", { label, contract });
    const description = text("exit.plan.description", { label, contract, count });
    steps.push(
      localized(
        {
          index: index++,
          type: "EXIT_POSITIONS",
          title: english(title),
          description: english(description),
          operationCount: count,
          estimatedFeeLumens: stroopsToXlm(
            exitStepFeeStroops(count, preflight.simulatedFeeStroops?.get(target.contract))
          ),
          txXdr: null,
          status: "pending",
          txHash: null,
          error: null,
          affectedContract: target.contract,
        },
        { title, description }
      )
    );
  }
  return { steps, blockers, leavable };
}
