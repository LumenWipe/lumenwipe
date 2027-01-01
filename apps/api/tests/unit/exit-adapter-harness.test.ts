/**
 * Proves the runner and the harness with the reference adapter: the harness passes against a
 * well-behaved adapter, and each knob that breaks one invariant is caught by the runner from the
 * outside - which is the whole point of enforcing them there rather than trusting each adapter.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Logger } from "@nestjs/common";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { EXIT_SIMULATION_CPU_LEEWAY, MAX_SOROBAN_INCLUSION_FEE_STROOPS } from "@/config/constants";
import { runExitAdapter } from "@/lib/defi-exits";
import {
  burnAsked,
  describeExitAdapterInvariants,
  emptyRegistry,
  harnessContext,
  invocationOf,
  registryKnowing,
  transferAsked,
  type AskedCall,
} from "./fixtures/exit-adapter-harness";
import {
  OTHER_ACCOUNT,
  OTHER_CONTRACT,
  fakeExitAdapter,
  fakeExitRpc,
  fakeSupplyPosition,
  type FakeAdapterKnobs,
  type FakeRpcOptions,
} from "./fixtures/fake-exit-adapter";
import { v1TransactionFromXdr } from "../support/v1-transaction";
import { getFeeStatsAt } from "../support/rpc-fixtures";

afterEach(() => {
  mock.restore();
});

const WASM_HASH = "c".repeat(64);
const LIVE_BALANCE = "750000000";
const DETECTED = "1000000000";
const position = fakeSupplyPosition({ bTokenAmount: DETECTED }); // detection overstates
const registry = registryKnowing(position.contractAddress, WASM_HASH, "blend");
const ctx = harnessContext();

function liveRpc(overrides: Partial<FakeRpcOptions> = {}) {
  return fakeExitRpc({ liveWasmHash: WASM_HASH, liveBalance: LIVE_BALANCE, ...overrides });
}

const scenario = (rpc = liveRpc()) => ({ position, rpc, registry });

// The harness itself, run against the well-behaved reference adapter, in its three shapes.
describeExitAdapterInvariants("reference adapter", {
  adapter: fakeExitAdapter(),
  healthy: { ...scenario(), detectedAmount: DETECTED, liveCeiling: LIVE_BALANCE },
  simulationFails: scenario(liveRpc({ simulation: "error" })),
  simulationNeedsRestore: scenario(liveRpc({ simulation: "restore" })),
  archived: (archival) => scenario(liveRpc({ archival })),
  simulationAutoRestores: scenario(liveRpc({ simulation: "autoRestore" })),
  ctx,
});

describeExitAdapterInvariants("reference adapter with debt", {
  adapter: fakeExitAdapter({ debt: true }),
  healthy: { ...scenario(), detectedAmount: DETECTED, liveCeiling: LIVE_BALANCE },
  simulationFails: scenario(liveRpc({ simulation: "error" })),
  indebted: scenario(),
  blocked: [
    {
      ...scenario(liveRpc({ liveBalance: "520000000" })),
      name: "an undercollateralized position (52 collateral against 50 debt, 110% threshold)",
      expectCodes: ["vault_undercollateralized"],
    },
  ],
  ctx,
});

describeExitAdapterInvariants("reference adapter, lp_withdraw", {
  adapter: fakeExitAdapter({ kind: "lp_withdraw" }),
  healthy: { ...scenario(), detectedAmount: DETECTED, liveCeiling: LIVE_BALANCE },
  simulationFails: scenario(liveRpc({ simulation: "error" })),
  ctx,
});

describeExitAdapterInvariants("reference adapter, externally built envelope", {
  adapter: fakeExitAdapter({ external: true }),
  healthy: { ...scenario(), detectedAmount: DETECTED, liveCeiling: LIVE_BALANCE },
  simulationFails: scenario(liveRpc({ simulation: "error" })),
  ctx,
});

async function runWith(knobs: FakeAdapterKnobs, rpc = liveRpc()) {
  return runExitAdapter(fakeExitAdapter(knobs), position, ctx, {
    rpc,
    resolveCode: registry.resolveCode,
    isRegistryFresh: () => true,
  });
}

const OWN = xdr.SorobanCredentials.sorobanCredentialsSourceAccount();
const ANOTHER = xdr.SorobanCredentials.sorobanCredentialsAddress(
  new xdr.SorobanAddressCredentials({
    address: new Address(OTHER_ACCOUNT).toScAddress(),
    nonce: xdr.Int64.fromString("1"),
    signatureExpirationLedger: 1000,
    signature: xdr.ScVal.scvVoid(),
  })
);

/** The call the reference adapter's step becomes, as its simulation would ask the account to authorize it. */
function stepCall(
  over: { contract?: string; functionName?: string; amount?: bigint } = {}
): xdr.InvokeContractArgs {
  return new xdr.InvokeContractArgs({
    contractAddress: new Address(over.contract ?? position.contractAddress).toScAddress(),
    functionName: over.functionName ?? "withdraw",
    args: [
      new Address(ctx.account).toScVal(),
      nativeToScVal(over.amount ?? BigInt(LIVE_BALANCE), { type: "i128" }),
    ],
  });
}

function authEntryFor(
  credentials: xdr.SorobanCredentials,
  rootInvocation = invocationOf(stepCall(), [])
): string {
  return new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation }).toXdr("base64");
}

describe("runExitAdapter checks what the simulation added before offering the bytes", () => {
  test("an authorization entry for another address refuses the build - a close signs for one account", async () => {
    const result = await runWith({}, liveRpc({ simulatedAuth: [authEntryFor(ANOTHER)] }));
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_requires_other_signer"]);
  });

  test("the source account's own authorization is what every exit carries, and passes", async () => {
    const result = await runWith({}, liveRpc({ simulatedAuth: [authEntryFor(OWN)] }));
    expect(result.blockers).toEqual([]);
    expect(result.next).not.toBeNull();
  });

  test("a resource fee priced far above any real exit refuses the build", async () => {
    const result = await runWith({}, liveRpc({ simulatedResourceFee: "50000000" }));
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_fee_excessive"]);
  });

  test("an automatic restore priced above the exit fee cap refuses the build the same way", async () => {
    const result = await runWith(
      {},
      liveRpc({ simulation: "autoRestore", simulatedResourceFee: "50000000" })
    );
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_fee_excessive"]);
  });
});

describe("runExitAdapter offers an exit that authorizes its own call and the payment it declares", () => {
  const TOKEN = OTHER_CONTRACT;
  const POOL = position.contractAddress;
  const AMOUNT = BigInt(LIVE_BALANCE);
  const paysPool = { spends: { token: TOKEN, to: POOL } };
  const burns = { spends: { token: TOKEN, to: null } };
  const payment = transferAsked(TOKEN, ctx.account, POOL, AMOUNT);
  const burn = burnAsked(TOKEN, ctx.account, AMOUNT);

  const entryAsking = (...below: AskedCall[]): string =>
    authEntryFor(OWN, invocationOf(stepCall(), below));

  async function offered(knobs: FakeAdapterKnobs, simulatedAuth: string[]): Promise<boolean> {
    const result = await runWith(knobs, liveRpc({ simulatedAuth }));
    if (result.next) {
      expect(result.blockers).toEqual([]);
      return true;
    }
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_moves_other_funds"]);
    expect(result.leaveEligible).toBe(true);
    return false;
  }

  test("its own call alone, or with the payment the step declares, is offered", async () => {
    expect(await offered({}, [])).toBe(true);
    expect(await offered(paysPool, [entryAsking()])).toBe(true);
    expect(await offered(paysPool, [entryAsking(payment)])).toBe(true);
    expect(await offered(burns, [entryAsking(burn)])).toBe(true);
  });

  test("any other call below it is refused: another token, party, amount, function or depth", async () => {
    const transfer = (over: Partial<AskedCall>): AskedCall => ({ ...payment, ...over });
    const refused: Record<string, [FakeAdapterKnobs, AskedCall[]]> = {
      "a payment the step does not declare": [{}, [payment]],
      "a burn the step does not declare": [{}, [burn]],
      "another token": [paysPool, [transferAsked(POOL, ctx.account, POOL, AMOUNT)]],
      "another token to burn": [burns, [burnAsked(POOL, ctx.account, AMOUNT)]],
      "another contract paid": [paysPool, [transferAsked(TOKEN, ctx.account, TOKEN, AMOUNT)]],
      "an account paid": [paysPool, [transferAsked(TOKEN, ctx.account, OTHER_ACCOUNT, AMOUNT)]],
      "another account paying": [paysPool, [transferAsked(TOKEN, OTHER_ACCOUNT, POOL, AMOUNT)]],
      "more than the step's amount": [
        paysPool,
        [transferAsked(TOKEN, ctx.account, POOL, AMOUNT + 1n)],
      ],
      "more than the step's amount to burn": [burns, [burnAsked(TOKEN, ctx.account, AMOUNT + 1n)]],
      "less than the step's amount": [
        paysPool,
        [transferAsked(TOKEN, ctx.account, POOL, AMOUNT - 1n)],
      ],
      "nothing paid": [paysPool, [transferAsked(TOKEN, ctx.account, POOL, 0n)]],
      "a negative amount": [paysPool, [transferAsked(TOKEN, ctx.account, POOL, -1n)]],
      "an allowance": [paysPool, [transfer({ function: "approve" })]],
      "a burn in place of the payment": [paysPool, [burn]],
      "a payment in place of the burn": [burns, [payment]],
      "one argument more": [paysPool, [transfer({ args: [...payment.args, payment.args[2]!] })]],
      "one argument less": [paysPool, [transfer({ args: payment.args.slice(0, 2) })]],
      "an amount that is no number": [
        paysPool,
        [transfer({ args: [...payment.args.slice(0, 2), payment.args[0]!] })],
      ],
      "a call below the payment": [
        paysPool,
        [transfer({ below: [transferAsked(POOL, ctx.account, OTHER_ACCOUNT, 1n)] })],
      ],
      "the payment twice": [paysPool, [payment, payment]],
      "another token after the payment": [
        paysPool,
        [payment, transferAsked(POOL, ctx.account, OTHER_ACCOUNT, 1n)],
      ],
    };
    for (const [name, [knobs, below]] of Object.entries(refused)) {
      expect(await offered(knobs, [entryAsking(...below)]), name).toBe(false);
    }
  });

  test("an authorization for any other call is refused, and so is the payment asked for in two of them or beside the exit", async () => {
    const other = {
      "another contract": stepCall({ contract: OTHER_CONTRACT }),
      "another function": stepCall({ functionName: "claim" }),
      "other arguments": stepCall({ amount: AMOUNT - 1n }),
    };
    for (const [name, call] of Object.entries(other)) {
      expect(await offered({}, [authEntryFor(OWN, invocationOf(call, []))]), name).toBe(false);
      const second = [entryAsking(), authEntryFor(OWN, invocationOf(call, []))];
      expect(await offered({}, second), `${name}, beside its own`).toBe(false);
    }
    expect(await offered(paysPool, [entryAsking(payment), entryAsking(payment)])).toBe(false);
    const onItsOwn = invocationOf(stepCall(), [payment]).subInvocations[0]!;
    expect(await offered(paysPool, [entryAsking(), authEntryFor(OWN, onItsOwn)])).toBe(false);
  });

  test("an exit that would take other funds is refused as one, whoever else it asks to sign", async () => {
    const warn = spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const foreign = transferAsked(POOL, ctx.account, OTHER_ACCOUNT, 1n);
    const another = authEntryFor(ANOTHER);
    expect(await offered(paysPool, [another, entryAsking(payment, foreign)])).toBe(false);
    expect(await offered(paysPool, [entryAsking(payment, foreign), another])).toBe(false);
    expect(warn.mock.calls.map(([line]) => line.asked)).toEqual([
      [`${POOL}.withdraw`, `${TOKEN}.transfer`, `${POOL}.transfer`],
      [`${POOL}.withdraw`, `${TOKEN}.transfer`, `${POOL}.transfer`],
    ]);
    const elsewhere = invocationOf(stepCall({ contract: OTHER_CONTRACT }), [foreign]);
    for (const theirs of [another, authEntryFor(ANOTHER, elsewhere)]) {
      const simulatedAuth = [entryAsking(payment), theirs];
      const honest = await runWith(paysPool, liveRpc({ simulatedAuth }));
      expect(honest.blockers.map((b) => b.code)).toEqual(["exit_requires_other_signer"]);
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test("an authorization to create a contract is refused, as the call and below it", async () => {
    const create = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractHostFn(
        new xdr.CreateContractArgs({
          contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
            new xdr.ContractIdPreimageFromAddress({
              address: new Address(ctx.account).toScAddress(),
              salt: Buffer.alloc(32, 1),
            })
          ),
          executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 2)),
        })
      ),
      subInvocations: [],
    });
    const below = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(stepCall()),
      subInvocations: [create],
    });
    expect(await offered(paysPool, [authEntryFor(OWN, create)])).toBe(false);
    expect(await offered(paysPool, [authEntryFor(OWN, below)])).toBe(false);
  });

  test("a refusal is logged by the calls that were asked for, without the account or the amounts", async () => {
    const warn = spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const foreign = transferAsked(POOL, ctx.account, OTHER_ACCOUNT, 987_654n);
    expect(await offered(paysPool, [entryAsking(payment)])).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(await offered(paysPool, [entryAsking(payment, foreign)])).toBe(false);
    expect(warn.mock.calls).toEqual([
      [
        {
          message: "exit refused: it authorizes more than itself",
          protocol: position.protocol,
          contract: POOL,
          version: "v-test",
          step: "withdraw",
          asked: [`${POOL}.withdraw`, `${TOKEN}.transfer`, `${POOL}.transfer`],
        },
      ],
    ]);
    const many = Array.from({ length: 50 }, () => foreign);
    expect(await offered(paysPool, [entryAsking(...many)])).toBe(false);
    expect(warn.mock.calls[1]?.[0].asked).toHaveLength(10);
  });

  test("an externally built envelope is held to the same rule", async () => {
    const external = { ...paysPool, external: true };
    const foreign = transferAsked(POOL, ctx.account, OTHER_ACCOUNT, 1n);
    expect(await offered({ ...external, externalAuth: [entryAsking(payment)] }, [])).toBe(true);
    expect(await offered({ ...external, externalAuth: [entryAsking(payment, foreign)] }, [])).toBe(
      false
    );
  });
});

describe("runExitAdapter prices the exit's inclusion fee from the network's fee stats", () => {
  const RESOURCE_FEE = 12_345n;
  const envelopeFee = (result: Awaited<ReturnType<typeof runWith>>) =>
    BigInt(v1TransactionFromXdr(result.next!.simulation.txXdr).fee);

  test("bids above a lane whose transactions tie at the surge level, on top of the resource fee", async () => {
    const result = await runWith({}, { ...liveRpc(), getFeeStats: getFeeStatsAt("200") });
    expect(result.blockers).toEqual([]);
    expect(envelopeFee(result) - RESOURCE_FEE).toBe(400n);
  });

  test("bids exactly the cap when the stats ask for it", async () => {
    const result = await runWith({}, { ...liveRpc(), getFeeStats: getFeeStatsAt("5000") });
    expect(envelopeFee(result) - RESOURCE_FEE).toBe(BigInt(MAX_SOROBAN_INCLUSION_FEE_STROOPS));
  });

  test("refuses the step, before simulating, when the stats price inclusion above the cap", async () => {
    const rpc = { ...liveRpc(), getFeeStats: getFeeStatsAt("5001") };
    const result = await runWith({}, rpc);
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_fee_surge"]);
    expect(rpc.simulateCalls).toHaveLength(0);
  });

  test("bids the cap when the stats cannot be read", async () => {
    const result = await runWith(
      {},
      { ...liveRpc(), getFeeStats: () => Promise.reject(new Error("rpc down")) }
    );
    expect(result.blockers).toEqual([]);
    expect(envelopeFee(result) - RESOURCE_FEE).toBe(BigInt(MAX_SOROBAN_INCLUSION_FEE_STROOPS));
  });
});

describe("runExitAdapter catches each invariant violation from outside the adapter", () => {
  test("the healthy run clamps the detected amount to the live balance and simulates once", async () => {
    const rpc = liveRpc();
    const result = await runWith({}, rpc);
    expect(result.blockers).toEqual([]);
    expect(result.plan).toHaveLength(1);
    expect(result.next?.step.amount).toBe(LIVE_BALANCE);
    expect(result.next?.simulation.minResourceFee).toBe("12345");
    expect(rpc.simulateCalls).toHaveLength(1);
    expect(result.resolution?.status).toBe("known");
  });

  test("the exit is simulated with CPU headroom, so execution that runs slightly over still lands", async () => {
    const rpc = liveRpc();
    await runWith({}, rpc);
    expect(rpc.simulateLeeway).toEqual([{ cpuInstructions: EXIT_SIMULATION_CPU_LEEWAY }]);
  });

  test("a multi-step plan is returned whole but only its first step is built and simulated", async () => {
    const rpc = liveRpc();
    const result = await runWith({ debt: true }, rpc);
    expect(result.blockers).toEqual([]);
    expect(result.plan.map((s) => s.kind)).toEqual(["repay", "withdraw"]);
    expect(result.next?.step.kind).toBe("repay");
    expect(rpc.simulateCalls).toHaveLength(1);
  });

  test.each<[string, FakeAdapterKnobs, string]>([
    ["an amount above the live balance", { overWithdraw: true }, "exit_amount_exceeds_balance"],
    ["a malformed amount", { malformedAmount: true }, "exit_invalid_step"],
    [
      "a price-dependent step with no floor",
      { kind: "lp_withdraw", omitMinReceived: true },
      "exit_missing_min_received",
    ],
    [
      "a price-dependent step with a zero floor",
      { kind: "swap", zeroMinReceived: true },
      "exit_missing_min_received",
    ],
    ["a withdraw planned ahead of a repay", { withdrawBeforeRepay: true }, "withdraw_before_repay"],
    ["debt with no repay planned at all", { skipRepayWithDebt: true }, "withdraw_before_repay"],
    ["an intent that misdescribes the function", { lieInIntent: true }, "exit_intent_mismatch"],
    ["an intent that routes proceeds elsewhere", { lieRecipient: true }, "exit_intent_mismatch"],
    [
      "a classic operation where an invocation is required",
      { buildClassicOp: true },
      "exit_not_contract_invocation",
    ],
    [
      "an invocation sourced from another account",
      { foreignSource: true },
      "exit_op_source_mismatch",
    ],
    ["a plan with neither steps nor blockers", { emptyPlan: true }, "exit_nothing_planned"],
    ["an adapter that throws while planning", { throwInPlan: true }, "exit_adapter_error"],
    [
      "an external envelope carrying two operations",
      { external: true, externalTwoOps: true },
      "exit_intent_mismatch",
    ],
  ])("%s -> blocked, nothing built", async (_label, knobs, code) => {
    const rpc = liveRpc();
    const result = await runWith(knobs, rpc);
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toContain(code);
    // Nothing that failed an invariant ever reached simulation.
    expect(rpc.simulateCalls).toHaveLength(0);
  });

  describe("the post-assembly hook", () => {
    test("may raise the resource fee, and the offered bytes carry it", async () => {
      const plain = await runWith({});
      const hardened = await runWith({ hardenAddsFee: 70_000n });
      expect(hardened.blockers).toEqual([]);
      const feeOf = (txXdr: string) => v1TransactionFromXdr(txXdr).fee;
      expect(feeOf(hardened.next!.simulation.txXdr) - feeOf(plain.next!.simulation.txXdr)).toBe(
        70_000
      );
    });

    test.each([
      ["swaps the function", { hardenChangesCall: true }],
      ["keeps the call but changes an argument", { hardenChangesArgs: true }],
      ["moves the time bounds", { hardenChangesTimeBounds: true }],
    ] as Array<[string, FakeAdapterKnobs]>)(
      "cannot change what is signed: a hook that %s is an intent mismatch, nothing offered",
      async (_label, knobs) => {
        const result = await runWith(knobs);
        expect(result.next).toBeNull();
        expect(result.blockers.map((b) => b.code)).toEqual(["exit_intent_mismatch"]);
      }
    );

    test("a hook that throws is an adapter error, nothing offered", async () => {
      const result = await runWith({ hardenThrows: true });
      expect(result.next).toBeNull();
      expect(result.blockers.map((b) => b.code)).toEqual(["exit_adapter_error"]);
    });

    test("cannot push the fee past the cap", async () => {
      const result = await runWith({ hardenAddsFee: 50_000_000n });
      expect(result.next).toBeNull();
      expect(result.blockers.map((b) => b.code)).toEqual(["exit_fee_excessive"]);
    });
  });

  test("a position below its liquidation threshold is refused before anything is built", async () => {
    const rpc = liveRpc({ liveBalance: "520000000" });
    const result = await runWith({ debt: true }, rpc);
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["vault_undercollateralized"]);
    expect(rpc.simulateCalls).toHaveLength(0);
  });

  test("a step against a contract the registry does not know halts, even when the pool is known", async () => {
    const rpc = liveRpc({ hashesByContract: { [OTHER_CONTRACT]: "d".repeat(64) } });
    const result = await runWith({ foreignContractStep: true }, rpc);
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_unknown_contract_version"]);
    expect(result.blockers[0]!.message).toContain("CAIR…DB3V");
    expect(rpc.simulateCalls).toHaveLength(0);
  });

  test("an externally built envelope is verified, simulated, and kept byte-for-byte", async () => {
    const rpc = liveRpc();
    const result = await runWith({ external: true }, rpc);
    expect(result.blockers).toEqual([]);
    if (result.next?.build.source !== "external") throw new Error("expected the external build");
    expect(result.next.simulation.txXdr).toBe(result.next.build.envelopeXdr);
    expect(rpc.simulateCalls).toHaveLength(1);
  });

  test("a locally built step is assembled from its simulation - the simulated bytes are the offered bytes", async () => {
    const result = await runWith({});
    if (result.next?.build.source !== "local") throw new Error("expected a local build");
    expect(result.next.simulation.txXdr).not.toBe("");
    // Assembly folds the resource fee into the envelope's fee.
    expect(result.next.simulation.txXdr).toContain("A");
  });

  test("a contract that cannot be read on the network halts before the registry is consulted", async () => {
    let resolveCalls = 0;
    const result = await runExitAdapter(fakeExitAdapter(), position, ctx, {
      rpc: liveRpc({ liveWasmHash: null }),
      resolveCode: (network, code) => {
        resolveCalls += 1;
        return registry.resolveCode(network, code);
      },
      isRegistryFresh: () => true,
    });
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_contract_unresolvable"]);
    expect(result.resolution).toBeNull();
    expect(resolveCalls).toBe(0);
  });

  test("a network failure while reading is a blocker, not an exception", async () => {
    const rpc = liveRpc();
    const failing = {
      ...rpc,
      getLedgerEntries: async () => {
        throw new Error("ECONNRESET");
      },
    };
    const result = await runWith({}, failing as typeof rpc);
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_read_failed"]);
  });

  test("a network failure while simulating is a blocker, not an exception", async () => {
    const rpc = liveRpc();
    const failing = {
      ...rpc,
      simulateTransaction: async () => {
        throw new Error("timeout");
      },
    };
    const result = await runWith({}, failing as typeof rpc);
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_simulation_failed"]);
  });

  test("a hash the registry knows only on another network is unknown here", async () => {
    const mainnetOnly = registryKnowing(
      position.contractAddress,
      WASM_HASH,
      "blend",
      "pool",
      "mainnet"
    );
    const result = await runExitAdapter(fakeExitAdapter(), position, ctx, {
      rpc: liveRpc(),
      resolveCode: mainnetOnly.resolveCode,
      isRegistryFresh: () => true,
    });
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_unknown_contract_version"]);
  });

  test("the shipped registry is the default resolver, and knows none of the fixture hashes", async () => {
    const result = await runExitAdapter(fakeExitAdapter(), position, ctx, { rpc: liveRpc() });
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_unknown_contract_version"]);
  });

  test("a position the adapter does not support is a routing bug, not a blocker", async () => {
    const borrow = { ...position, positionType: "borrow" as const, dTokenAmount: "1" };
    await expect(
      runExitAdapter(fakeExitAdapter(), borrow as never, ctx, {
        rpc: liveRpc(),
        resolveCode: emptyRegistry().resolveCode,
      })
    ).rejects.toThrow("cannot handle a blend borrow position");
  });

  test("blocker messages are plain language - no raw host errors reach the user", async () => {
    const result = await runWith({}, liveRpc({ simulation: "error" }));
    expect(result.blockers[0]!.message).not.toContain("HostError");
    expect(result.blockers[0]!.message).toContain("retry the analysis");
  });
});

describe("runExitAdapter marks which blockers a close may leave a position behind for", () => {
  test("a failing or overpriced simulation, archived data and a third party's signature are leave-eligible", async () => {
    const foreign = xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(Keypair.random().publicKey()).toScAddress(),
        nonce: xdr.Int64.fromString("1"),
        signatureExpirationLedger: 1000,
        signature: xdr.ScVal.scvVoid(),
      })
    );
    for (const rpc of [
      liveRpc({ simulation: "error" }),
      liveRpc({ simulation: "restore" }),
      liveRpc({ simulatedAuth: [authEntryFor(foreign)] }),
      liveRpc({ simulatedResourceFee: "50000000" }),
    ]) {
      const result = await runWith({}, rpc);
      expect(result.next).toBeNull();
      expect(result.leaveEligible).toBe(true);
    }
  });

  test("code the registry does not know, for the position or another step's contract, is leave-eligible", async () => {
    const unknown = await runExitAdapter(fakeExitAdapter(), position, ctx, { rpc: liveRpc() });
    expect(unknown.blockers.map((b) => b.code)).toEqual(["exit_unknown_contract_version"]);
    expect(unknown.leaveEligible).toBe(true);
    const foreignStep = await runWith(
      { foreignContractStep: true },
      liveRpc({ hashesByContract: { [OTHER_CONTRACT]: "d".repeat(64) } })
    );
    expect(foreignStep.leaveEligible).toBe(true);
  });

  test("an adapter refusal is leave-eligible only for a position beyond what the tool can exit", async () => {
    const tooSmall = await runWith({ planBlockerCode: "soroswap_position_too_small" });
    expect(tooSmall.leaveEligible).toBe(true);
    const fixable = await runWith({ planBlockerCode: "soroswap_trustline_missing" });
    expect(fixable.leaveEligible).toBe(false);
    const broken = await runWith({ throwInPlan: true });
    expect(broken.blockers.map((b) => b.code)).toEqual(["exit_adapter_error"]);
    expect(broken.leaveEligible).toBe(true);
  });

  test("a network failure, an expired registry or an unsafe position never is", async () => {
    const rpc = liveRpc();
    const readFails = await runWith(
      {},
      {
        ...rpc,
        getLedgerEntries: async () => {
          throw new Error("ECONNRESET");
        },
      }
    );
    const simulateFails = await runWith(
      {},
      {
        ...rpc,
        simulateTransaction: async () => {
          throw new Error("timeout");
        },
      }
    );
    const expired = await runExitAdapter(fakeExitAdapter(), position, ctx, {
      rpc: liveRpc(),
      resolveCode: registry.resolveCode,
      isRegistryFresh: () => false,
    });
    const unhealthy = await runWith({ debt: true }, liveRpc({ liveBalance: "520000000" }));
    for (const result of [readFails, simulateFails, expired, unhealthy]) {
      expect(result.next).toBeNull();
      expect(result.leaveEligible).toBe(false);
    }
  });

  test("an exit that builds is never leave-eligible", async () => {
    const result = await runWith({});
    expect(result.next).not.toBeNull();
    expect(result.leaveEligible).not.toBe(true);
  });
});
