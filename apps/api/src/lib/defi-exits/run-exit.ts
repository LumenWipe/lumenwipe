import type { DefiPosition, PlanBlocker } from "@lumenwipe/types";
import { Logger } from "@nestjs/common";
import {
  Account,
  Address,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc as stellarRpc,
  xdr,
} from "@stellar/stellar-sdk";
import {
  EXIT_SIMULATION_CPU_LEEWAY,
  maxSorobanExitFeeStroops,
  TX_TIMEOUT_SECONDS,
} from "@/config/constants";
import { NETWORK_PASSPHRASES } from "@/config/networks";
import { codedMessage, messageOf, type Text, text } from "@/i18n/text";
import { isRegistryFresh, resolveCode, type ContractResolution } from "@/lib/contract-registry";
import { SorobanFeeSurgeError, sorobanInclusionFee } from "@/lib/stellar/soroban-fee";
import {
  readLiveCodeIdentity,
  type CodeIdentity,
  type LedgerEntriesReader,
} from "@/lib/stellar/contract-instance";
import {
  MIN_RECEIVED_REQUIRED,
  type BuiltExitStep,
  type ExitAdapter,
  type ExitContext,
  type ExitRpc,
  type ExitStep,
} from "./adapter";
import {
  assessHealthFactor,
  assessRepayBeforeWithdraw,
  assessRepayPlanned,
  compareBaseUnits,
  isBaseUnits,
} from "./invariants";

/**
 * Drives one adapter over one position in the order §9.9 requires, and enforces from outside the
 * adapter every invariant that does not depend on protocol knowledge. Anything that fails - an
 * invariant, a network read, an adapter throwing - yields blockers and no built step, never a
 * partial exit or an exception, because the caller is a close plan and a close plan speaks in
 * blockers. The one exception is handing the runner a position its adapter does not support:
 * that is a routing bug in the caller, and it throws.
 */

export interface ExitRunDeps {
  rpc: ExitRpc;
  /** Overridable so the harness can run an adapter against a fixture registry. */
  resolveCode?: typeof resolveCode;
  isRegistryFresh?: typeof isRegistryFresh;
  readLiveCodeIdentity?: (
    rpc: LedgerEntriesReader,
    contract: string
  ) => Promise<CodeIdentity | null>;
}

export interface ExitSimulation {
  minResourceFee: string;
  latestLedger: number;
  /** The exact envelope that was simulated, assembled from the simulation - the bytes to sign. */
  txXdr: string;
}

export interface SimulatedExitStep extends BuiltExitStep {
  simulation: ExitSimulation;
}

export interface ExitRunResult {
  contract: string;
  /** The registry's verdict on the position's contract; null when it could not be read at all. */
  resolution: ContractResolution | null;
  /** The whole ordered plan, for the review screen. */
  plan: ExitStep[];
  /** The first step, built and simulated - the only one executable against the current ledger.
   *  Later steps are re-planned against fresh state once it confirms. Null when blocked. */
  next: SimulatedExitStep | null;
  blockers: PlanBlocker[];
  /** True when the blockers mean this tool cannot exit the position at all (unverified or
   *  unsupported code, a failing or overpriced simulation, archived data, a third party's
   *  signature, an authorization for more than the exit, an adapter that cannot handle it), as
   *  opposed to a failed read, an expired registry, an unsafe position or a state the user can
   *  fix. Only then may a close leave the position behind, and only on the user's explicit choice.
   *  Absent means false. */
  leaveEligible?: boolean;
}

const logger = new Logger("exits");

/** A refused authorization is logged up to this many calls. */
const MAX_LOGGED_CALLS = 10;

/** Adapter blocker codes that mean the position is beyond what this tool can exit. */
const ADAPTER_UNEXITABLE_CODES: ReadonlySet<string> = new Set([
  "aquarius_contract_not_pool",
  "aquarius_pool_type_unsupported",
  "aquarius_position_too_small",
  "blend_contract_not_pool",
  "blend_pool_version_unsupported",
  "fxdao_contract_not_vault",
  "fxdao_vault_no_repay",
  "phoenix_contract_not_pool",
  "phoenix_pool_empty",
  "phoenix_pool_has_no_staking",
  "phoenix_pool_liquidity_delegated",
  "phoenix_position_too_small",
  "phoenix_stake_token_mismatch",
  "soroswap_contract_not_pair",
  "soroswap_pair_foreign_factory",
  "soroswap_position_too_small",
]);

function shortContract(address: string): string {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function blocked(
  contract: string,
  resolution: ContractResolution | null,
  plan: ExitStep[],
  blockers: PlanBlocker[],
  leaveEligible = false
): ExitRunResult {
  return { contract, resolution, plan, next: null, blockers, leaveEligible };
}

function blocker(code: string, message: string | Text): PlanBlocker {
  return typeof message === "string" ? { code, message } : codedMessage(code, message);
}

/** The contract and function an operation actually invokes, or null if it is not an invocation. */
/**
 * The transaction as the signer sees it, minus the two fields a post-assembly hook may change: the
 * fee and the Soroban resource data (footprint, resources, resource fee). Two transactions with the
 * same shape do the same thing.
 */
function signedShape(tx: Transaction): string {
  const envelope = tx.toEnvelope();
  if (envelope.type !== "envelopeTypeTx") throw new Error("the transaction is not a v1 envelope");
  const inner = envelope.v1.tx;
  return new xdr.Transaction({
    sourceAccount: inner.sourceAccount,
    fee: 0,
    seqNum: inner.seqNum,
    cond: inner.cond,
    memo: inner.memo,
    operations: inner.operations,
    ext: xdr.TransactionExt.v0(),
  }).toXdr("base64");
}

function decodeInvocation(
  op: xdr.Operation
): { contract: string; function: string; call: xdr.InvokeContractArgs } | null {
  if (op.body.type !== "invokeHostFunction") return null;
  const host = op.body.invokeHostFunctionOp.hostFunction;
  if (host.type !== "hostFunctionTypeInvokeContract") return null;
  const invocation = host.invokeContract;
  return {
    contract: Address.fromScAddress(invocation.contractAddress).toString(),
    function: invocation.functionName.toString(),
    call: invocation,
  };
}

/** The account an operation's source field names, or null when it inherits the transaction's. */
function operationSource(op: xdr.Operation): string | null {
  const source = op.sourceAccount;
  if (!source) return null;
  if (source.type !== "keyTypeEd25519") throw new Error("the operation source is a muxed account");
  return Address.account(source.ed25519.toBytes()).toString();
}

/** The call that takes the step's payment from the account, or null for a step that only pays out. */
function paymentOf({ spends, amount }: ExitStep, account: string): xdr.InvokeContractArgs | null {
  if (!spends) return null;
  const parties = spends.to === null ? [account] : [account, spends.to];
  return new xdr.InvokeContractArgs({
    contractAddress: new Address(spends.token).toScAddress(),
    functionName: spends.to === null ? "burn" : "transfer",
    args: [
      ...parties.map((party) => new Address(party).toScVal()),
      nativeToScVal(BigInt(amount), { type: "i128" }),
    ],
  });
}

function authorizesCall(
  { function: authorized }: xdr.SorobanAuthorizedInvocation,
  call: xdr.InvokeContractArgs
): boolean {
  return (
    authorized.type === "sorobanAuthorizedFunctionTypeContractFn" &&
    authorized.contractFn.toXdr("base64") === call.toXdr("base64")
  );
}

/**
 * Whether the account authorizes the exit and nothing else: the operation's own call and, once at most,
 * the payment the step declares. A pool pays out its tokens, whatever they are, and what a token's own
 * code asks for while it is paid out is no part of the exit.
 */
function authorizesOnlyTheExit(
  auth: readonly xdr.SorobanAuthorizationEntry[],
  call: xdr.InvokeContractArgs,
  payment: xdr.InvokeContractArgs | null
): boolean {
  const below = auth.flatMap((entry) => entry.rootInvocation.subInvocations);
  return (
    auth.every((entry) => authorizesCall(entry.rootInvocation, call)) &&
    below.length <= 1 &&
    below.every(
      (node) =>
        payment !== null && authorizesCall(node, payment) && node.subInvocations.length === 0
    )
  );
}

/** The calls an authorization holds, by contract and function: their arguments name the account. */
function callNames({
  function: authorized,
  subInvocations,
}: xdr.SorobanAuthorizedInvocation): string[] {
  const own =
    authorized.type === "sorobanAuthorizedFunctionTypeContractFn"
      ? `${Address.fromScAddress(authorized.contractFn.contractAddress).toString()}.${authorized.contractFn.functionName.toString()}`
      : authorized.type;
  return [own, ...subInvocations.flatMap(callNames)];
}

/** How far a step that the contract clamps may over-ask, so "a small margin" stays small. */
export const MAX_CLAMPED_OVER_ASK_BPS = 100;

/** The most a step may ask for: its live ceiling, plus the bounded margin when the contract clamps. */
function allowedMaximum(step: ExitStep): string {
  if (!step.clampsToPosition) return step.ceiling;
  return ((BigInt(step.ceiling) * BigInt(10_000 + MAX_CLAMPED_OVER_ASK_BPS)) / 10_000n).toString();
}

function sameFloors(
  a: BuiltExitStep["intent"]["minReceived"],
  b: ExitStep["minReceived"]
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export async function runExitAdapter<P extends DefiPosition, L>(
  adapter: ExitAdapter<P, L>,
  position: DefiPosition,
  ctx: ExitContext,
  deps: ExitRunDeps
): Promise<ExitRunResult> {
  const contract = position.contractAddress;
  const protocol = position.protocol;
  if (!adapter.supports(position)) {
    throw new Error(
      `${adapter.protocol} exit adapter cannot handle a ${protocol} ${position.positionType} position`
    );
  }
  const readCode = deps.readLiveCodeIdentity ?? readLiveCodeIdentity;
  const resolve = deps.resolveCode ?? resolveCode;
  const fresh = deps.isRegistryFresh ?? isRegistryFresh;

  // 1. A registry past its verification window vouches for nothing.
  if (!fresh(ctx.now)) {
    return blocked(
      contract,
      null,
      [],
      [blocker("exit_registry_expired", text("exit.run.registryExpired"))]
    );
  }

  // 2. Halt on unknown wasmHash for the position's contract - before readLive, so nothing is
  //    ever decoded against code the registry has not vouched for on this network.
  const gate = async (
    address: string
  ): Promise<{
    resolution: ContractResolution | null;
    blockers: PlanBlocker[];
    leaveEligible: boolean;
  }> => {
    let liveCode: CodeIdentity | null;
    try {
      liveCode = await readCode(deps.rpc, address);
    } catch {
      return {
        resolution: null,
        blockers: [
          blocker(
            "exit_read_failed",
            text("exit.run.contractReadFailed", { protocol, contract: shortContract(address) })
          ),
        ],
        leaveEligible: false,
      };
    }
    if (liveCode === null) {
      return {
        resolution: null,
        blockers: [
          blocker(
            "exit_contract_unresolvable",
            text("exit.run.contractUnresolvable", { protocol, contract: shortContract(address) })
          ),
        ],
        leaveEligible: true,
      };
    }
    const resolution = resolve(ctx.network, liveCode);
    if (resolution.status === "unknown") {
      return {
        resolution,
        blockers: [
          blocker(
            "exit_unknown_contract_version",
            text("exit.run.unknownVersion", { protocol, contract: shortContract(address) })
          ),
        ],
        leaveEligible: true,
      };
    }
    if (resolution.protocol !== adapter.protocol) {
      return {
        resolution,
        blockers: [
          blocker(
            "exit_contract_protocol_mismatch",
            text("exit.run.protocolMismatch", {
              contract: shortContract(address),
              protocol,
              registered: resolution.protocol,
            })
          ),
        ],
        leaveEligible: true,
      };
    }
    return { resolution, blockers: [], leaveEligible: false };
  };

  const primary = await gate(contract);
  if (primary.blockers.length > 0 || primary.resolution?.status !== "known") {
    return blocked(contract, primary.resolution, [], primary.blockers, primary.leaveEligible);
  }
  const resolution = primary.resolution;

  // 3. Live re-read, then the adapter's pure plan.
  const code = { version: resolution.version, kind: resolution.kind };
  let live: L;
  try {
    live = await adapter.readLive(position, code, ctx, deps.rpc);
  } catch {
    return blocked(
      contract,
      resolution,
      [],
      [blocker("exit_read_failed", text("exit.run.liveReadFailed", { protocol }))]
    );
  }

  const adapterError = (
    phase: "plan" | "assess" | "build" | "assemble" | "harden"
  ): ExitRunResult =>
    blocked(
      contract,
      resolution,
      [],
      [blocker("exit_adapter_error", text("exit.run.adapterError", { phase, protocol }))],
      true
    );

  let steps: ExitStep[];
  try {
    const plan = adapter.plan(position, live, code, ctx);
    if (plan.blockers.length > 0) {
      const unexitable = plan.blockers.every(
        (b) => b.code !== undefined && ADAPTER_UNEXITABLE_CODES.has(b.code)
      );
      return blocked(contract, resolution, plan.steps, plan.blockers, unexitable);
    }
    steps = plan.steps;
  } catch {
    return adapterError("plan");
  }
  if (steps.length === 0) {
    return blocked(
      contract,
      resolution,
      [],
      [blocker("exit_nothing_planned", text("exit.run.nothingPlanned", { protocol }))],
      true
    );
  }

  // 4. Invariants over the declared plan, none of which the adapter is trusted to keep alone.
  const blockers: PlanBlocker[] = [];
  for (const step of steps) {
    if (
      !isBaseUnits(step.amount) ||
      !isBaseUnits(step.ceiling) ||
      !StrKey.isValidContract(step.contract) ||
      !Array.isArray(step.minReceived)
    ) {
      blockers.push(
        blocker("exit_invalid_step", text("exit.run.invalidStep", { kind: step.kind, protocol }))
      );
      continue;
    }
    if (compareBaseUnits(step.amount, allowedMaximum(step)) > 0) {
      blockers.push(
        blocker(
          "exit_amount_exceeds_balance",
          text("exit.run.exceedsBalance", { kind: step.kind, protocol })
        )
      );
    }
    const floorless = step.minReceived.some((m) => !isBaseUnits(m.amount) || m.amount === "0");
    if (floorless || (MIN_RECEIVED_REQUIRED.includes(step.kind) && step.minReceived.length === 0)) {
      blockers.push(
        blocker(
          "exit_missing_min_received",
          text("exit.run.missingFloor", { kind: step.kind, protocol })
        )
      );
    }
  }
  if (blockers.length > 0) return blocked(contract, resolution, steps, blockers);

  const kinds = steps.map((s) => s.kind);
  blockers.push(...assessRepayBeforeWithdraw(kinds));
  try {
    const health = adapter.health(position, live, steps);
    if (health) {
      blockers.push(...assessRepayPlanned(health, kinds));
      blockers.push(...assessHealthFactor(health));
    }
  } catch {
    return adapterError("assess");
  }
  if (blockers.length > 0) return blocked(contract, resolution, steps, blockers);

  // 5. Every other contract the plan touches must be vouched for too.
  for (const other of new Set(steps.map((s) => s.contract))) {
    if (other === contract) continue;
    const check = await gate(other);
    if (check.blockers.length > 0) {
      return blocked(contract, resolution, steps, check.blockers, check.leaveEligible);
    }
  }

  // 6. Build the first step, check the claim against the bytes, simulate before it is offered.
  const step = steps[0]!;
  let built: BuiltExitStep;
  try {
    built = adapter.buildStep(step, live, ctx);
  } catch {
    return adapterError("build");
  }
  const intentMismatch = blocked(contract, resolution, steps, [
    blocker("exit_intent_mismatch", text("exit.run.intentMismatch", { kind: step.kind, protocol })),
  ]);
  if (
    built.intent.contract !== step.contract ||
    built.intent.function !== step.function ||
    built.intent.recipient !== ctx.account ||
    !sameFloors(built.intent.minReceived, step.minReceived)
  ) {
    return intentMismatch;
  }

  const passphrase = NETWORK_PASSPHRASES[ctx.network];
  let tx: Transaction;
  let op: xdr.Operation;
  if (built.build.source === "local") {
    let inclusionFee: bigint;
    try {
      inclusionFee = await sorobanInclusionFee(deps.rpc);
    } catch (err) {
      if (!(err instanceof SorobanFeeSurgeError)) throw err;
      return blocked(contract, resolution, steps, [blocker("exit_fee_surge", messageOf(err))]);
    }
    op = built.build.op;
    tx = new TransactionBuilder(new Account(ctx.account, ctx.sequence), {
      fee: inclusionFee.toString(),
      networkPassphrase: passphrase,
    })
      .addOperation(op)
      .setTimeout(TX_TIMEOUT_SECONDS)
      .build();
  } else {
    let parsed: Transaction;
    try {
      const envelope = TransactionBuilder.fromXdr(built.build.envelopeXdr, passphrase);
      if (!(envelope instanceof Transaction)) throw new Error("fee bump");
      parsed = envelope;
    } catch {
      return blocked(contract, resolution, steps, [
        blocker(
          "exit_not_contract_invocation",
          text("exit.run.externalUnreadable", {
            kind: step.kind,
            protocol,
            provider: built.build.provider,
          })
        ),
      ]);
    }
    if (parsed.source !== ctx.account || parsed.operations.length !== 1) return intentMismatch;
    tx = parsed;
    const envelope = tx.toEnvelope();
    if (envelope.type !== "envelopeTypeTx") return intentMismatch;
    op = envelope.v1.tx.operations[0]!;
  }

  const invocation = decodeInvocation(op);
  if (!invocation) {
    return blocked(contract, resolution, steps, [
      blocker(
        "exit_not_contract_invocation",
        text("exit.run.notInvocation", { kind: step.kind, protocol })
      ),
    ]);
  }
  if (invocation.contract !== step.contract || invocation.function !== step.function) {
    return intentMismatch;
  }
  const source = operationSource(op);
  if (source !== null && source !== ctx.account) {
    return blocked(contract, resolution, steps, [
      blocker(
        "exit_op_source_mismatch",
        text("exit.run.opSourceMismatch", { kind: step.kind, protocol })
      ),
    ]);
  }

  let simulation: stellarRpc.Api.SimulateTransactionResponse;
  try {
    simulation = await deps.rpc.simulateTransaction(tx, {
      cpuInstructions: EXIT_SIMULATION_CPU_LEEWAY,
    });
  } catch {
    return blocked(contract, resolution, steps, [
      blocker(
        "exit_simulation_failed",
        text("exit.run.simulationUnreachable", { kind: step.kind, protocol })
      ),
    ]);
  }
  if (stellarRpc.Api.isSimulationError(simulation)) {
    return blocked(
      contract,
      resolution,
      steps,
      [
        blocker(
          "exit_simulation_failed",
          text("exit.run.simulationFailed", { kind: step.kind, protocol })
        ),
      ],
      true
    );
  }
  if (stellarRpc.Api.isSimulationRestore(simulation)) {
    return blocked(
      contract,
      resolution,
      steps,
      [blocker("exit_needs_restore", text("exit.run.needsRestore", { protocol }))],
      true
    );
  }

  let signable: Transaction;
  try {
    // A locally built operation takes its footprint, auth, and resource fee from the simulation;
    // an external envelope already carries its own and is kept byte-for-byte.
    signable =
      built.build.source === "local" ? stellarRpc.assembleTransaction(tx, simulation).build() : tx;
  } catch {
    return adapterError("assemble");
  }
  if (adapter.hardenBuilt) {
    // A protocol whose execution is known to diverge from its simulation may widen the footprint
    // and raise the fee here - and nothing else. Everything that decides what the transaction does
    // (source, sequence, bounds, memo, the operation with its arguments and authorization tree, the
    // network) must come back byte-for-byte; the fee itself is capped below.
    const before = signedShape(signable);
    let hardened: Transaction;
    try {
      hardened = adapter.hardenBuilt(signable, step, live, ctx);
    } catch {
      return adapterError("harden");
    }
    let after: string | null;
    try {
      after = signedShape(hardened);
    } catch {
      after = null;
    }
    if (
      after === null ||
      after !== before ||
      hardened.networkPassphrase !== signable.networkPassphrase
    ) {
      return intentMismatch;
    }
    signable = hardened;
  }

  // 7. What the simulation added must still be something a single-account close can sign, and allow
  // only this exit. What the account itself would authorize comes first: an exit that takes other
  // funds is not to be signed in its protocol either, whoever else it asks. An entry for any other
  // address would need that party's signature, and would mean the call acts for someone else. And
  // the resource fee it priced must be in the range a real exit costs.
  const assembled = signable.operations[0];
  if (assembled?.type === "invokeHostFunction") {
    const auth = assembled.auth ?? [];
    const own = auth.filter(
      ({ credentials }) => credentials.type === "sorobanCredentialsSourceAccount"
    );
    if (!authorizesOnlyTheExit(own, invocation.call, paymentOf(step, ctx.account))) {
      logger.warn({
        message: "exit refused: it authorizes more than itself",
        protocol,
        contract,
        version: resolution.version,
        step: step.kind,
        asked: own.flatMap((entry) => callNames(entry.rootInvocation)).slice(0, MAX_LOGGED_CALLS),
      });
      return blocked(
        contract,
        resolution,
        steps,
        [blocker("exit_moves_other_funds", text("exit.run.movesOtherFunds", { protocol }))],
        true
      );
    }
    if (own.length < auth.length) {
      return blocked(
        contract,
        resolution,
        steps,
        [blocker("exit_requires_other_signer", text("exit.run.otherSigner", { protocol }))],
        true
      );
    }
  }
  if (BigInt(signable.fee) > maxSorobanExitFeeStroops(signable.networkPassphrase)) {
    return blocked(
      contract,
      resolution,
      steps,
      [blocker("exit_fee_excessive", text("exit.run.feeExcessive", { protocol }))],
      true
    );
  }

  return {
    contract,
    resolution,
    plan: steps,
    next: {
      ...built,
      step,
      simulation: {
        minResourceFee: simulation.minResourceFee,
        latestLedger: simulation.latestLedger,
        txXdr: signable.toXdr(),
      },
    },
    blockers: [],
  };
}
