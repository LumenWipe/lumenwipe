import { TransactionBuilder } from "@stellar/stellar-sdk";
import type { ErrorCode } from "@lumenwipe/types";
import { isErrorCode } from "@/common/error-codes";
import type { AccountState, CloseTransaction, Network } from "@lumenwipe/types";
import { SLIPPAGE_BPS } from "@/config/constants";
import { NETWORK_PASSPHRASES } from "@/config/networks";
import { carryTexts, english, localized, messageOf, text, type Text, textsOf } from "@/i18n/text";
import { intentFromXdr } from "@/lib/stellar/intent/serialize";
import { EXIT_POSITION_GONE, type ExitContext, type ExitRpc, type ExitStep } from "./adapter";
import { exitAdapterFor } from "./catalog";
import {
  exitablePositions,
  groupExitTargets,
  type ExitTarget,
  type ExitTargetBlock,
} from "./plan-exits";
import { runExitAdapter, type ExitRunResult } from "./run-exit";
import { sorobanTokenBalancesFor, tokenBalancesFor } from "./token-balances";
import { mapConcurrent } from "@/lib/utils/concurrency";

/** How many exit targets the plan's preflight runs at once; each simulates against RPC. */
export const EXIT_PREFLIGHT_CONCURRENCY = 4;

/**
 * The exit round of a close: before any classic cleanup, every DeFi position leaves its protocol
 * one transaction at a time. A Soroban invocation cannot share a transaction with classic
 * operations, and each step depends on the one before it (a withdraw after a repay), so the
 * round builds exactly one step - the first executable one, simulated against the current
 * ledger - and asks the client to call again once it confirms. The next call re-detects
 * positions from live state, so the plan is always re-derived, never pre-built stale.
 */

export class ExitRoundBlockedError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string | Text
  ) {
    super(typeof message === "string" ? message : english(message));
    if (typeof message !== "string") localized(this, { message });
    this.name = "ExitRoundBlockedError";
  }
}

export interface ExitRoundDeps {
  rpc: ExitRpc;
  now?: Date;
  /** Overridable so tests can drive the round with a stand-in runner. */
  runExitAdapter?: typeof runExitAdapter;
  /** Exit targets (by contract) the user explicitly chose to leave behind. Honoured only while
   *  the target's exit cannot be built for a reason that makes it leave-eligible: an exit that
   *  builds is always offered, and a transient or fixable blocker still refuses the round. */
  leaveBehind?: ReadonlySet<string>;
}

export interface ExitRound {
  transaction: CloseTransaction;
  /** Steps still to come after this one: the rest of this target's plan plus every other target. */
  remainingSteps: number;
}

type TargetOutcome =
  | { kind: "exitable"; result: ExitRunResult & { next: NonNullable<ExitRunResult["next"]> } }
  | { kind: "gone" }
  | ({ kind: "blocked" } & ExitTargetBlock);

function unsupportedBlock(target: ExitTarget): ExitTargetBlock {
  const message = text("exit.round.unsupported", { protocol: target.protocol });
  return localized(
    { code: "defi_exit_unsupported", message: english(message), leaveEligible: true },
    { message }
  );
}

/** Nothing of the position is left on the ledger. Detection can lag it by a snapshot, so a position
 *  exited in a previous round may still be reported. */
const isGone = ({ next, blockers }: ExitRunResult): boolean =>
  next === null && blockers.length > 0 && blockers.every((b) => b.code === EXIT_POSITION_GONE);

/**
 * The next step out of a target, or why there is none. Of positions that are exited apart, a round
 * takes the first exit that can be built and asks about no other. The plan asks about all of them:
 * one that cannot be exited speaks for the contract there, so the user hears of it before signing
 * anything.
 */
async function assessTarget(
  target: ExitTarget,
  ctx: ExitContext,
  run: typeof runExitAdapter,
  rpc: ExitRpc,
  asksAboutAll: boolean
): Promise<TargetOutcome> {
  const adapter = exitAdapterFor(target.protocol);
  const exitable = exitablePositions(target);
  if (!adapter || !exitable || exitable.length < target.positions.length) {
    const block = unsupportedBlock(target);
    return carryTexts(block, { kind: "blocked", ...block });
  }
  // Whole-position adapters (Blend) plan the entire pool from any one of its positions.
  let exit: TargetOutcome | undefined;
  const stuck: ExitRunResult[] = [];
  for (const position of adapter.exitsApart ? exitable : exitable.slice(0, 1)) {
    const result = await run(adapter, position, ctx, { rpc });
    if (result.next !== null) {
      exit ??= { kind: "exitable", result: { ...result, next: result.next } };
      if (!asksAboutAll) return exit;
    } else if (!isGone(result)) stuck.push(result);
  }
  // The contract is left behind as a whole, so one position that may not be speaks for all of them.
  const result = stuck.find(({ leaveEligible }) => !leaveEligible) ?? stuck[0];
  if (!result) return exit ?? { kind: "gone" };
  const first = result.blockers[0];
  const fallback = text("exit.round.fallback");
  const outcome: TargetOutcome = {
    kind: "blocked",
    code: first?.code ?? "defi_exit_blocked",
    message: first?.message ?? english(fallback),
    leaveEligible: result.leaveEligible === true && result.blockers.length > 0,
  };
  return first ? carryTexts(first, outcome) : localized(outcome, { message: fallback });
}

function exitContext(
  accountState: AccountState,
  network: Network,
  sequence: string,
  now?: Date
): ExitContext {
  return {
    network,
    account: accountState.address,
    sequence,
    tokenBalances: tokenBalancesFor(accountState),
    sorobanTokenBalances: sorobanTokenBalancesFor(accountState),
    now: now ?? new Date(),
    slippageBps: SLIPPAGE_BPS,
  };
}

/**
 * Builds the next exit transaction, or null when no detected position needs one. Throws
 * `ExitRoundBlockedError` with the adapter's own code when a position cannot be exited safely -
 * the same blocker the plan showed, now refusing to build rather than to preview - unless the
 * user chose to leave that target behind and its blocker allows it.
 */
export async function buildExitRound(
  accountState: AccountState,
  network: Network,
  sequence: string,
  validUntilLedger: number,
  deps: ExitRoundDeps
): Promise<ExitRound | null> {
  const targets = groupExitTargets(accountState.defiPositions.positions);
  if (targets.length === 0) return null;

  const ctx = exitContext(accountState, network, sequence, deps.now);
  const run = deps.runExitAdapter ?? runExitAdapter;
  const passphrase = NETWORK_PASSPHRASES[network];
  const leaveBehind = deps.leaveBehind ?? new Set<string>();

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i]!;
    const outcome = await assessTarget(target, ctx, run, deps.rpc, false);
    if (outcome.kind === "gone") continue;
    if (outcome.kind === "blocked") {
      if (outcome.leaveEligible && leaveBehind.has(target.contract)) continue;
      const reason = messageOf(outcome);
      throw new ExitRoundBlockedError(
        isErrorCode(outcome.code) ? outcome.code : "defi_exit_blocked",
        outcome.leaveEligible ? text("exit.round.leaveEligible", { reason }) : reason
      );
    }

    const { result } = outcome;
    const xdr = result.next.simulation.txXdr;
    const intent = { ...intentFromXdr(xdr, passphrase), summary: result.next.step.description };
    const summaryText = textsOf(result.next.step)?.description;
    const remainingTargets = targets.length - i - 1;
    return {
      transaction: {
        id: "tx-1",
        order: 0,
        dependsOn: [],
        xdr,
        networkPassphrase: passphrase,
        sourceSequence: sequence,
        validUntilLedger,
        covers: ["EXIT_POSITIONS"],
        // One exit target per transaction: a Soroban call cannot share one. Naming it lets the
        // client mark this exit and no other.
        coversTargets: [target.contract],
        intent: summaryText ? localized(intent, { summary: summaryText }) : intent,
      },
      remainingSteps: result.plan.length - 1 + remainingTargets,
    };
  }
  return null;
}

export interface ExitPreflightReport {
  /** Targets, by contract, whose exit cannot be built right now. */
  blocked: Map<string, ExitTargetBlock>;
  /** Targets, by contract, whose first exit transaction was simulated: the assembled envelope's
   *  total fee in stroops, the most the network may charge it. */
  simulatedFeeStroops: Map<string, bigint>;
  /** Targets, by contract, whose exit can be built: every step their plan holds. */
  plannedSteps: Map<string, ExitStep[]>;
}

/** The fee an assembled envelope declares, or undefined when it does not parse. */
function envelopeFeeStroops(txXdr: string, network: Network): bigint | undefined {
  try {
    return BigInt(TransactionBuilder.fromXDR(txXdr, NETWORK_PASSPHRASES[network]).fee);
  } catch {
    return undefined;
  }
}

/**
 * The plan's view of the exit round: runs every target the way the round would, against the
 * account read the plan uses, and reports the ones whose exit cannot be built right now, and the
 * fee of each first exit transaction it simulated. Nothing here is offered for signing; the round
 * re-runs every check against live state before it builds.
 */
export async function preflightExitTargets(
  accountState: AccountState,
  network: Network,
  deps: Pick<ExitRoundDeps, "rpc" | "now" | "runExitAdapter">
): Promise<ExitPreflightReport> {
  const report: ExitPreflightReport = {
    blocked: new Map(),
    simulatedFeeStroops: new Map(),
    plannedSteps: new Map(),
  };
  const targets = groupExitTargets(accountState.defiPositions.positions);
  if (targets.length === 0) return report;
  const ctx = exitContext(accountState, network, accountState.sequence, deps.now);
  const run = deps.runExitAdapter ?? runExitAdapter;
  const outcomes = await mapConcurrent(targets, EXIT_PREFLIGHT_CONCURRENCY, (t) =>
    assessTarget(t, ctx, run, deps.rpc, true)
  );
  outcomes.forEach((outcome, i) => {
    const contract = targets[i]!.contract;
    if (outcome.kind === "blocked") {
      const { code, message, leaveEligible } = outcome;
      report.blocked.set(contract, carryTexts(outcome, { code, message, leaveEligible }));
    } else if (outcome.kind === "exitable") {
      const fee = envelopeFeeStroops(outcome.result.next.simulation.txXdr, network);
      if (fee !== undefined) report.simulatedFeeStroops.set(contract, fee);
      report.plannedSteps.set(contract, outcome.result.plan);
    }
  });
  return report;
}
