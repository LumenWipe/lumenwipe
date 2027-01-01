/**
 * The invariant harness every exit adapter is tested against (architecture.md §9.9, issue #153).
 *
 * An adapter's own suite calls `describeExitAdapterInvariants` with real fixtures for its
 * protocol; the harness registers the battery of invariant tests and runs each through the real
 * `runExitAdapter`, so what is asserted is the behavior the close will actually get, not a
 * re-implementation of the rules inside the test. The adversarial suite imports the same harness
 * for its exit-adapter coverage.
 */
import { describe, expect, test } from "bun:test";
import { Address, Asset, Keypair, Networks, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { DefiPosition, DefiProtocol, Network } from "@lumenwipe/types";
import {
  MAX_CLAMPED_OVER_ASK_BPS,
  MIN_RECEIVED_REQUIRED,
  WITHDRAWAL_KINDS,
  assessRepayBeforeWithdraw,
  compareBaseUnits,
  runExitAdapter,
  type ExitAdapter,
  type ExitContext,
  type ExitRpc,
  type ExitRunResult,
  type ExitStep,
  type ExitStepKind,
  type SimulatedExitStep,
} from "@/lib/defi-exits";
import {
  createContractRegistryLookup,
  validateContractRegistry,
  type ContractKind,
  type ContractRegistryEntry,
  type ContractRegistryLookup,
} from "@/lib/contract-registry";
import { v1TransactionFromXdr } from "../../support/v1-transaction";
import { callOf, onlyOperation } from "../../support/xdr-edit";
import { ARCHIVED, restoredIndexes, type EntryArchival } from "./entry-archival";

/** The live ceiling for every withdrawal, or one per asset (keyed by contract address) when a
 *  plan takes several assets out of one position. */
export type LiveCeiling = string | Record<string, string>;

export function ceilingFor(liveCeiling: LiveCeiling, asset: string): string | undefined {
  return typeof liveCeiling === "string" ? liveCeiling : liveCeiling[asset];
}

export interface HarnessScenario<P extends DefiPosition> {
  position: P;
  rpc: ExitRpc;
  /** A registry that knows (or deliberately does not know) the live code of `position`'s contract. */
  registry: ContractRegistryLookup;
  /** Per-scenario context overrides (e.g. an account that holds nothing to repay with). */
  ctx?: Partial<ExitContext>;
}

export interface ExitAdapterHarnessInput<P extends DefiPosition, L> {
  adapter: ExitAdapter<P, L>;
  /**
   * A position that exits cleanly against its rpc. `detectedAmount` is what detection reported
   * and `liveCeiling` what the rpc reports live; the fixture must overstate detection, otherwise
   * the "amounts come from the live read" test proves nothing.
   */
  healthy: HarnessScenario<P> & { detectedAmount: string; liveCeiling: LiveCeiling };
  /** The healthy position, against an rpc whose simulation fails. */
  simulationFails: HarnessScenario<P>;
  /** The healthy position, against an rpc whose simulation needs archived entries restored. */
  simulationNeedsRestore?: HarnessScenario<P>;
  /** The healthy position, against an rpc that serves every entry it holds in `archival`. */
  archived?: (archival: Exclude<EntryArchival, "live">) => HarnessScenario<P>;
  /** The healthy position, against an rpc whose simulation restores archived entries in the
   *  exit itself (CAP-66), as the RPC answers since Protocol 23. */
  simulationAutoRestores?: HarnessScenario<P>;
  /** A position with debt: its plan must repay before it withdraws, and exit cleanly. */
  indebted?: HarnessScenario<P>;
  /** Positions that must be refused, each with the blocker codes a refusal must carry. */
  blocked?: Array<HarnessScenario<P> & { name: string; expectCodes: string[] }>;
  ctx?: Partial<ExitContext>;
}

export function harnessContext(overrides: Partial<ExitContext> = {}): ExitContext {
  return {
    network: "testnet",
    account: Keypair.random().publicKey(),
    sequence: "1",
    tokenBalances: {},
    sorobanTokenBalances: {},
    now: new Date("2026-09-02T12:00:00Z"),
    slippageBps: 50,
    ...overrides,
  };
}

/** A registry with exactly one verified entry, for `contract` running `wasmHash`. */
export function registryKnowing(
  contract: string,
  wasmHash: string,
  protocol: DefiProtocol,
  kind: ContractKind = "pool",
  network: Network = "testnet",
  version = "v-test",
  reference: Pick<ContractRegistryEntry, "executableOwner" | "executableTag"> = {}
): ContractRegistryLookup {
  return createContractRegistryLookup(
    validateContractRegistry({
      version: "test",
      lastVerified: "2026-09-01",
      validUntil: "2026-12-01",
      source: "harness fixture",
      entries: [
        {
          network,
          protocol,
          kind,
          address: contract,
          wasmHash,
          version,
          label: "harness fixture",
          verifiedLive: true,
          verifiedBy: "harness fixture",
          source: "harness fixture",
          verifiedAt: "2026-09-01",
          ...reference,
        },
      ],
    })
  );
}

export function emptyRegistry(): ContractRegistryLookup {
  return createContractRegistryLookup(
    validateContractRegistry({
      version: "test",
      lastVerified: "2026-09-01",
      validUntil: "2026-12-01",
      source: "harness fixture",
      entries: [],
    })
  );
}

/**
 * Delegates every method explicitly rather than spreading, so an adapter written as a class (with
 * its methods on the prototype) is observed just as well as an object literal.
 */
function observe<P extends DefiPosition, L>(
  adapter: ExitAdapter<P, L>,
  calls: string[]
): ExitAdapter<P, L> {
  return {
    protocol: adapter.protocol,
    supports: (position): position is P => adapter.supports(position),
    readLive: (position, code, ctx, rpc) => {
      calls.push("readLive");
      return adapter.readLive(position, code, ctx, rpc);
    },
    plan: (position, live, code, ctx) => {
      calls.push("plan");
      return adapter.plan(position, live, code, ctx);
    },
    health: (position, live, steps) => adapter.health(position, live, steps),
    buildStep: (step, live, ctx) => {
      calls.push("buildStep");
      return adapter.buildStep(step, live, ctx);
    },
  };
}

function run<P extends DefiPosition, L>(
  adapter: ExitAdapter<P, L>,
  scenario: HarnessScenario<P>,
  ctx: ExitContext,
  fresh: () => boolean = () => true
): Promise<ExitRunResult> {
  return runExitAdapter(
    adapter,
    scenario.position,
    { ...ctx, ...scenario.ctx },
    {
      rpc: scenario.rpc,
      resolveCode: scenario.registry.resolveCode,
      isRegistryFresh: fresh,
    }
  );
}

/** The asset a detected position is denominated in; LP positions have none and use their contract. */
function ownAsset(position: DefiPosition): string {
  return "assetAddress" in position ? position.assetAddress : position.contractAddress;
}

function codes(result: ExitRunResult): string[] {
  return result.blockers.map((b) => b.code ?? "(no code)");
}

/** What must hold for every declared step of a plan, regardless of protocol. */
/** The most a step may ask for: its ceiling, or the runner's bounded margin above it when the
 *  contract clamps the request to the position. */
function allowedMaximum(step: ExitStep, ceiling: string): string {
  if (!step.clampsToPosition) return ceiling;
  return ((BigInt(ceiling) * BigInt(10_000 + MAX_CLAMPED_OVER_ASK_BPS)) / 10_000n).toString();
}

export function expectPlanInvariants(plan: ExitStep[], liveCeiling?: LiveCeiling): void {
  for (const step of plan) {
    expect(compareBaseUnits(step.amount, allowedMaximum(step, step.ceiling))).not.toBe(1);
    const ceiling = liveCeiling === undefined ? undefined : ceilingFor(liveCeiling, step.asset);
    if (ceiling !== undefined && WITHDRAWAL_KINDS.includes(step.kind)) {
      // The declared ceiling must be the live balance the fixture serves, never an inflated one.
      expect(compareBaseUnits(step.ceiling, ceiling)).not.toBe(1);
      expect(compareBaseUnits(step.amount, allowedMaximum(step, ceiling))).not.toBe(1);
    }
    if (MIN_RECEIVED_REQUIRED.includes(step.kind))
      expect(step.minReceived.length).toBeGreaterThan(0);
    for (const floor of step.minReceived) expect(compareBaseUnits(floor.amount, "0")).toBe(1);
  }
  expect(assessRepayBeforeWithdraw(plan.map((s) => s.kind))).toEqual([]);
}

/** What must hold for the built, simulated step. */
export function expectBuiltInvariants(next: SimulatedExitStep, ctx: ExitContext): void {
  expect(next.intent.contract).toBe(next.step.contract);
  expect(next.intent.function).toBe(next.step.function);
  expect(next.intent.recipient).toBe(ctx.account);
  expect(next.simulation.minResourceFee).toMatch(/^\d+$/);
  const ops = v1TransactionFromXdr(next.simulation.txXdr).operations;
  expect(ops).toHaveLength(1);
  expect(ops[0]!.body.type).toBe("invokeHostFunction");
}

export function describeExitAdapterInvariants<P extends DefiPosition, L>(
  name: string,
  input: ExitAdapterHarnessInput<P, L>
): void {
  const ctx = harnessContext(input.ctx);
  const { adapter, healthy } = input;

  describe(`${name}: exit adapter invariants`, () => {
    test("the healthy fixture overstates detection, so the live-read test can mean something", () => {
      const own = ceilingFor(healthy.liveCeiling, ownAsset(healthy.position));
      if (own === undefined) throw new Error("liveCeiling must cover the position's own asset");
      expect(compareBaseUnits(healthy.detectedAmount, own)).toBe(1);
    });

    test("halts on an unknown wasmHash before reading anything", async () => {
      const calls: string[] = [];
      const result = await run(
        observe(adapter, calls),
        { ...healthy, registry: emptyRegistry() },
        ctx
      );
      expect(result.next).toBeNull();
      expect(codes(result)).toEqual(["exit_unknown_contract_version"]);
      expect(calls).toEqual([]);
    });

    test("halts when the live code belongs to a different protocol", async () => {
      const own = healthy.registry.registry.entries.find(
        (e) => e.address === healthy.position.contractAddress && e.network === ctx.network
      );
      if (!own?.wasmHash) throw new Error("healthy registry must know the position's contract");
      const otherProtocol: DefiProtocol = adapter.protocol === "blend" ? "soroswap" : "blend";
      const registry = registryKnowing(
        own.address,
        own.wasmHash,
        otherProtocol,
        own.kind,
        own.network,
        own.version,
        { executableOwner: own.executableOwner, executableTag: own.executableTag }
      );
      const result = await run(adapter, { ...healthy, registry }, ctx);
      expect(result.next).toBeNull();
      expect(codes(result)).toEqual(["exit_contract_protocol_mismatch"]);
    });

    test("halts when the registry is past its verification window", async () => {
      const calls: string[] = [];
      const result = await run(observe(adapter, calls), healthy, ctx, () => false);
      expect(result.next).toBeNull();
      expect(codes(result)).toEqual(["exit_registry_expired"]);
      expect(calls).toEqual([]);
    });

    test("exits the healthy position: a plan, a built first step, every invariant holding", async () => {
      const result = await run(adapter, healthy, ctx);
      expect(result.blockers).toEqual([]);
      expect(result.plan.length).toBeGreaterThan(0);
      expectPlanInvariants(result.plan, healthy.liveCeiling);
      if (!result.next) throw new Error("expected a built first step");
      expect(result.next.step).toEqual(result.plan[0]!);
      expectBuiltInvariants(result.next, ctx);
    });

    test("reads live state exactly once, before planning and before building", async () => {
      const calls: string[] = [];
      await run(observe(adapter, calls), healthy, ctx);
      expect(calls.filter((c) => c === "readLive")).toHaveLength(1);
      expect(calls.indexOf("readLive")).toBeLessThan(calls.indexOf("plan"));
      expect(calls.indexOf("plan")).toBeLessThan(calls.indexOf("buildStep"));
    });

    test("a failed simulation blocks and builds nothing", async () => {
      const result = await run(adapter, input.simulationFails, ctx);
      expect(result.next).toBeNull();
      expect(codes(result)).toEqual(["exit_simulation_failed"]);
    });

    if (input.simulationNeedsRestore) {
      test("a simulation that needs archived entries restored blocks instead of offering a doomed step", async () => {
        const result = await run(adapter, input.simulationNeedsRestore!, ctx);
        expect(result.next).toBeNull();
        expect(codes(result)).toEqual(["exit_needs_restore"]);
      });
    }

    if (input.archived) {
      for (const archival of ARCHIVED) {
        test(`reads entries archived (${archival}) as held: the same plan as live, and a built step`, async () => {
          const live = await run(adapter, healthy, ctx);
          const result = await run(adapter, input.archived!(archival), ctx);
          expect(result.blockers).toEqual([]);
          expect(result.plan).toEqual(live.plan);
          expect(result.next?.step).toEqual(live.next!.step);
        });
      }
    }

    if (input.simulationAutoRestores) {
      test("a simulation that restores archived entries in the exit itself is offered with that restore kept", async () => {
        const result = await run(adapter, input.simulationAutoRestores!, ctx);
        expect(result.blockers).toEqual([]);
        if (!result.next) throw new Error("expected a built first step");
        expectBuiltInvariants(result.next, ctx);
        expect(restoredIndexes(result.next.simulation.txXdr)).toEqual([0]);
      });
    }

    test("the same state yields the same plan and the same bytes", async () => {
      // The builder stamps a timebound from the wall clock (`setTimeout` in run-exit.ts, which
      // stellar-sdk resolves as `Math.floor(Date.now() / 1000) + seconds`), so two builds that
      // straddle a second boundary differ by one byte for a reason that has nothing to do with
      // determinism. That made this test flaky on CI, where the runner is slow enough to cross
      // the boundary. Freeze the clock so it measures what it claims to.
      const realNow = Date.now;
      Date.now = () => 1_767_225_600_000;
      try {
        const first = await run(adapter, healthy, ctx);
        const second = await run(adapter, healthy, ctx);
        const shape = (r: ExitRunResult): string =>
          JSON.stringify({ plan: r.plan, xdr: r.next?.simulation.txXdr ?? null });
        expect(shape(second)).toBe(shape(first));
      } finally {
        Date.now = realNow;
      }
    });

    if (input.indebted) {
      test("a position with debt repays before it withdraws, and builds the repay first", async () => {
        const result = await run(adapter, input.indebted!, ctx);
        expect(result.blockers).toEqual([]);
        const kinds = result.plan.map((s) => s.kind);
        const firstWithdrawal = kinds.findIndex((k) => WITHDRAWAL_KINDS.includes(k));
        expect(kinds.indexOf("repay")).not.toBe(-1);
        if (firstWithdrawal !== -1) expect(kinds.indexOf("repay")).toBeLessThan(firstWithdrawal);
        expect(result.next?.step.kind).toBe(kinds[0]!);
      });
    }

    for (const scenario of input.blocked ?? []) {
      test(`refuses ${scenario.name} with an explanation, building nothing`, async () => {
        const result = await run(adapter, scenario, ctx);
        expect(result.next).toBeNull();
        for (const code of scenario.expectCodes) expect(codes(result)).toContain(code);
      });
    }
  });
}

/** A call that a simulation records under the account's authorization. */
export interface AskedCall {
  contract: string;
  function: string;
  args: xdr.ScVal[];
  below?: AskedCall[];
}

const addressVal = (address: string): xdr.ScVal => new Address(address).toScVal();
const i128Val = (amount: bigint): xdr.ScVal => nativeToScVal(amount, { type: "i128" });

export function transferAsked(
  contract: string,
  from: string,
  to: string,
  amount: bigint
): AskedCall {
  const args = [addressVal(from), addressVal(to), i128Val(amount)];
  return { contract, function: "transfer", args };
}

export function burnAsked(contract: string, from: string, amount: bigint): AskedCall {
  return { contract, function: "burn", args: [addressVal(from), i128Val(amount)] };
}

export function invocationOf(
  call: xdr.InvokeContractArgs,
  below: AskedCall[]
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
    subInvocations: below.map(({ contract, function: functionName, args, below: under = [] }) =>
      invocationOf(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(contract).toScAddress(),
          functionName,
          args,
        }),
        under
      )
    ),
  });
}

/** `rpc`, whose simulations ask the account to authorize the simulated call and `below` under it. */
export function asking(rpc: ExitRpc, below: AskedCall[]): ExitRpc {
  return {
    getFeeStats: () => rpc.getFeeStats(),
    getLedgerEntries: (...keys) => rpc.getLedgerEntries(...keys),
    async simulateTransaction(tx, leeway) {
      const answer = await rpc.simulateTransaction(tx, leeway);
      if (!("result" in answer) || !answer.result) return answer;
      if ("innerTransaction" in tx) throw new Error("an exit is never a fee bump");
      const entry = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: invocationOf(callOf(onlyOperation(tx)), below),
      });
      return { ...answer, result: { ...answer.result, auth: [entry] } };
    },
  };
}

/** An exit whose first step is `kind`, and what its real contract asks the account to pay for it. */
export interface AuthorizedExit<P extends DefiPosition, L> extends HarnessScenario<P> {
  adapter: ExitAdapter<P, L>;
  kind: ExitStepKind;
  payment: AskedCall | null;
}

/**
 * The authorization of each step an adapter can build: offered with what the protocol's contract asks
 * for, as its simulation on the ledger records it, and refused as soon as it asks for more.
 */
export function describeExitAuthorizations<P extends DefiPosition, L>(
  name: string,
  base: ExitContext,
  exits: AuthorizedExit<P, L>[]
): void {
  const XLM = Asset.native().contractId(Networks.TESTNET);

  describe(`${name}: what an exit asks the account to authorize`, () => {
    for (const { adapter, kind, payment, ...scenario } of exits) {
      const asked = payment === null ? [] : [payment];
      const withAsked = (below: AskedCall[]): Promise<ExitRunResult> =>
        run(adapter, { ...scenario, rpc: asking(scenario.rpc, below) }, base);

      test(`a ${kind} is offered with ${payment ? `its ${payment.function}` : "its own call alone"}`, async () => {
        const result = await withAsked(asked);
        expect(result.blockers).toEqual([]);
        expect(result.next?.step.kind).toBe(kind);
        expect(result.next?.step.spends !== undefined).toBe(payment !== null);
      });

      test(`a ${kind} that would also move another token of the account is refused`, async () => {
        const other = transferAsked(XLM, base.account, scenario.position.contractAddress, 1n);
        const result = await withAsked([...asked, other]);
        expect(result.next).toBeNull();
        expect(codes(result)).toEqual(["exit_moves_other_funds"]);
        expect(result.leaveEligible).toBe(true);
      });
    }
  });
}
