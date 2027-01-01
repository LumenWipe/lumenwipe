import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Logger } from "@nestjs/common";
import {
  Account,
  Address,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
} from "@stellar/stellar-sdk";
import type {
  AccountState,
  BlendBorrowPosition,
  BlendSupplyPosition,
  DefiPosition,
  FxdaoCdpPosition,
} from "@lumenwipe/types";
import type { ExitRunResult, ExitStep } from "@/lib/defi-exits";
import {
  buildExitRound,
  EXIT_PREFLIGHT_CONCURRENCY,
  ExitRoundBlockedError,
  preflightExitTargets,
} from "@/lib/defi-exits/exit-round";
import { runExitAdapter } from "@/lib/defi-exits/run-exit";
import {
  createContractRegistryLookup,
  validateContractRegistry,
  type ContractRegistryEntry,
} from "@/lib/contract-registry";
import { detectDefiPositionsViaDirectRead } from "@/lib/defi-positions/testnet-direct-read";
import { asking, transferAsked, type AskedCall } from "./fixtures/exit-adapter-harness";
import { fakeExitRpc } from "./fixtures/fake-exit-adapter";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import {
  PHX_POOL_HASH,
  PHX_STAKE_HASH,
  POOL as POOL_PHX,
  SHARE_TOKEN,
  STAKE_CONTRACT,
  fakePhoenixRpc,
} from "./fixtures/fake-phoenix-pool";
import { fakeRpcServer } from "../support/rpc-server";

afterEach(() => {
  mock.restore();
});

const SOURCE = Keypair.random().publicKey();
const POOL = "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF";
const POOL_2 = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const USDC = "CAIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRDB3V";

function supply(contract: string): BlendSupplyPosition {
  return {
    protocol: "blend",
    positionType: "supply",
    contractAddress: contract,
    assetAddress: USDC,
    bTokenAmount: "1",
    usdValue: null,
  };
}
function borrow(contract: string): BlendBorrowPosition {
  return {
    protocol: "blend",
    positionType: "borrow",
    contractAddress: contract,
    assetAddress: USDC,
    dTokenAmount: "1",
    usdValue: null,
  };
}

/** One FxDAO vault of the account at `POOL`. */
function vault(denomination: string): FxdaoCdpPosition {
  return {
    protocol: "fxdao",
    positionType: "cdp",
    contractAddress: POOL,
    denomination,
    collateralAmount: "10",
    debtAmount: "1",
    usdValue: null,
  };
}

function account(positions: AccountState["defiPositions"]["positions"]): AccountState {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "100",
    nativeBalanceLumens: "5.0000000",
    dataEntries: [],
    signers: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }],
    thresholds: { low: 0, med: 1, high: 1 },
    numSubEntries: 0,
    numSponsoring: 0,
    sponsoredBy: null,
    authImmutable: false,
    trustlines: [],
    openOffers: [],
    poolShares: [],
    claimableBalances: [],
    subEntryMismatch: false,
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
    defiPositions: { ...emptyDefiPositionsResult(SOURCE), positions },
    defiPositionsWarnings: [],
  };
}

/** A real one-operation Soroban envelope, so the round's intent decoding runs on real bytes. */
function exitTx(contract: string, fn: string): string {
  return new TransactionBuilder(new Account(SOURCE, "100"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract,
        function: fn,
        args: [new Address(SOURCE).toScVal(), nativeToScVal(5n, { type: "i128" })],
      })
    )
    .setTimeout(300)
    .build()
    .toXDR();
}

function step(kind: ExitStep["kind"], contract: string): ExitStep {
  return {
    kind,
    contract,
    function: "submit",
    asset: USDC,
    amount: "5",
    ceiling: "5",
    minReceived: [],
    description: `${kind} in ${contract.slice(0, 4)}`,
  };
}

function built(plan: ExitStep[], contract: string): ExitRunResult {
  const first = plan[0]!;
  return {
    contract,
    resolution: {
      status: "known",
      protocol: "blend",
      kind: "pool",
      version: "v2",
      wasmHash: "a".repeat(64),
    },
    plan,
    next: {
      step: first,
      build: {
        source: "local",
        op: Operation.invokeContractFunction({ contract, function: "submit", args: [] }),
      },
      intent: { contract, function: "submit", args: [], minReceived: [], recipient: SOURCE },
      simulation: { minResourceFee: "1", latestLedger: 1, txXdr: exitTx(contract, "submit") },
    },
    blockers: [],
  };
}

function blocked(contract: string, code: string, leaveEligible = false): ExitRunResult {
  return {
    contract,
    resolution: null,
    plan: [],
    next: null,
    blockers: [{ code, message: `blocked: ${code}` }],
    leaveEligible,
  };
}

const xbullAt = (contract: string): DefiPosition =>
  ({
    protocol: "xbull",
    positionType: "lp",
    contractAddress: contract,
    shareAmount: "1",
    usdValue: null,
  }) as unknown as DefiPosition;

const rpc = fakeExitRpc({ liveWasmHash: null, liveBalance: "0" });

function phoenixEntry(over: Partial<ContractRegistryEntry>): ContractRegistryEntry {
  return {
    network: "testnet",
    protocol: "phoenix",
    kind: "pool",
    address: POOL_PHX,
    wasmHash: PHX_POOL_HASH,
    version: "v1",
    label: "test",
    verifiedLive: true,
    ...over,
  };
}

describe("buildExitRound", () => {
  test("no positions, no round", async () => {
    expect(await buildExitRound(account([]), "testnet", "100", 1000, { rpc })).toBeNull();
  });

  test("builds the first step of the first target as a single transaction with a decoded intent", async () => {
    const calls: string[] = [];
    const round = await buildExitRound(
      account([supply(POOL), borrow(POOL)]),
      "testnet",
      "100",
      1000,
      {
        rpc,
        runExitAdapter: async (_adapter, position) => {
          calls.push(position.contractAddress);
          return built([step("repay", POOL), step("withdraw", POOL)], POOL);
        },
      }
    );
    if (!round) throw new Error("expected a round");
    expect(calls).toEqual([POOL]); // once per pool, not once per position
    expect(round.transaction.covers).toEqual(["EXIT_POSITIONS"]);
    expect(round.transaction.sourceSequence).toBe("100");
    expect(round.transaction.intent.summary).toBe("repay in CCEB");
    expect(round.transaction.intent.operations).toHaveLength(1);
    const op = round.transaction.intent.operations[0]!;
    if (op.type !== "invoke_host_function") throw new Error("expected an invocation intent");
    expect(op.contract).toBe(POOL);
    expect(op.function).toBe("submit");
    expect(op.accountsReferenced).toEqual([SOURCE]);
    // One step built now; one more in this pool's plan.
    expect(round.remainingSteps).toBe(1);
  });

  test("hands the adapter the account's token balances and the live sequence", async () => {
    let seen: { balances: Record<string, string>; sequence: string } | null = null;
    await buildExitRound(
      { ...account([supply(POOL)]), nativeBalanceLumens: "7.0000000" },
      "testnet",
      "4242",
      1000,
      {
        rpc,
        runExitAdapter: async (_adapter, _position, ctx) => {
          seen = { balances: ctx.tokenBalances, sequence: ctx.sequence };
          return built([step("withdraw", POOL)], POOL);
        },
      }
    );
    expect(seen!.sequence).toBe("4242");
    // Spendable, not nominal: 7 XLM less the 1 XLM base reserve and the exit fee margin, and
    // less what the close still pays itself: two exit rounds for the position at the estimate,
    // the signer's and the merge's classic fees, and the exchange merge.
    expect(Object.values(seen!.balances)).toContain(String(59_900_000 - 2 * 100_000 - 200 - 200));
  });

  test("a target already gone (exited on a previous round) is skipped, the next one builds", async () => {
    // POOL_2 (CAAA…) sorts first and is gone; POOL (CCEB…) still has a position to exit.
    const round = await buildExitRound(
      account([supply(POOL), supply(POOL_2)]),
      "testnet",
      "100",
      1000,
      {
        rpc,
        runExitAdapter: async (_adapter, position) =>
          position.contractAddress === POOL
            ? built([step("withdraw", POOL)], POOL)
            : blocked(POOL_2, "exit_position_gone"),
      }
    );
    if (!round) throw new Error("expected a round");
    expect(round.transaction.intent.operations[0]).toMatchObject({
      type: "invoke_host_function",
      contract: POOL,
    });
    expect(round.remainingSteps).toBe(0);
  });

  test("every target gone means nothing left to exit", async () => {
    const round = await buildExitRound(account([supply(POOL)]), "testnet", "100", 1000, {
      rpc,
      runExitAdapter: async () => blocked(POOL, "exit_position_gone"),
    });
    expect(round).toBeNull();
  });

  test("of positions that are exited apart, the first exit that builds is next, and all must be gone", async () => {
    const gone = blocked(POOL, "exit_position_gone");
    const there = built([step("repay", POOL)], POOL);
    const stuck = blocked(POOL, "fxdao_repay_asset_missing");
    const silent = { ...gone, blockers: [] };
    const leavable = { ...stuck, leaveEligible: true };
    /** The vaults asked about, in order, and what the round then is when the user leaves the contract. */
    const roundWith = async (usd: ExitRunResult, eur: ExitRunResult) => {
      const asked: string[] = [];
      const outcome: unknown = await buildExitRound(
        account([vault("USD"), vault("EUR")]),
        "testnet",
        "100",
        1000,
        {
          rpc,
          leaveBehind: new Set([POOL]),
          runExitAdapter: async (_adapter, position) => {
            if (position.protocol !== "fxdao") throw new Error("expected a vault");
            asked.push(position.denomination);
            return position.denomination === "USD" ? usd : eur;
          },
        }
      ).then(
        (round) => round?.transaction.covers ?? "nothing to exit",
        (e: unknown) => (e as ExitRoundBlockedError).code
      );
      return { asked, outcome };
    };
    const [both, first] = [["USD", "EUR"], ["USD"]];
    const [exits, refused, none] = [["EXIT_POSITIONS"], "defi_exit_blocked", "nothing to exit"];
    expect(await roundWith(there, gone)).toEqual({ asked: first, outcome: exits });
    for (const [usd, eur, outcome] of [
      [gone, there, exits],
      [stuck, there, exits],
      [silent, there, exits],
      [leavable, there, exits],
      [gone, gone, none],
      [gone, stuck, refused],
      [silent, gone, refused],
      // Leaving the contract would leave both, so a vault that may not be left holds the other.
      [leavable, stuck, refused],
      [stuck, leavable, refused],
      [leavable, leavable, none],
      [leavable, gone, none],
    ] as const) {
      expect(await roundWith(usd, eur)).toEqual({ asked: both, outcome });
    }
  });

  test("a pool whose exit covers all its positions is asked about once, there or gone", async () => {
    for (const result of [
      built([step("repay", POOL)], POOL),
      blocked(POOL, "exit_position_gone"),
    ]) {
      const run = mock(async () => result);
      await buildExitRound(account([borrow(POOL), borrow(POOL)]), "testnet", "100", 1000, {
        rpc,
        runExitAdapter: run,
      });
      expect(run).toHaveBeenCalledTimes(1);
    }
  });

  test("any other blocker refuses the build with the adapter's own code", async () => {
    await expect(
      buildExitRound(account([borrow(POOL)]), "testnet", "100", 1000, {
        rpc,
        runExitAdapter: async () => blocked(POOL, "blend_repay_asset_missing"),
      })
    ).rejects.toThrow(ExitRoundBlockedError);
    await expect(
      buildExitRound(account([borrow(POOL)]), "testnet", "100", 1000, {
        rpc,
        runExitAdapter: async () => blocked(POOL, "blend_repay_asset_missing"),
      })
    ).rejects.toMatchObject({ code: "blend_repay_asset_missing" });
  });

  test("a protocol without an adapter refuses as unsupported before running anything", async () => {
    // xBull is a swap router, never a DeFi position with an exit adapter; it stands in here for
    // "detection reports a protocol the catalog has no adapter for" now that all five real
    // position-bearing protocols do.
    let ran = false;
    const promise = buildExitRound(
      account([
        {
          protocol: "xbull",
          positionType: "lp",
          contractAddress: POOL,
          shareAmount: "1",
          usdValue: null,
        } as unknown as DefiPosition,
      ]),
      "testnet",
      "100",
      1000,
      {
        rpc,
        runExitAdapter: async () => {
          ran = true;
          return blocked(POOL, "x");
        },
      }
    );
    await expect(promise).rejects.toMatchObject({ code: "defi_exit_unsupported" });
    expect(ran).toBe(false);
  });

  test("a pool holding a position no adapter can take refuses whole, before running anything", async () => {
    let ran = false;
    const xbull = {
      protocol: "xbull" as const,
      positionType: "lp" as const,
      contractAddress: POOL,
      shareAmount: "1",
      usdValue: null,
    } as unknown as DefiPosition;
    const promise = buildExitRound(account([xbull]), "testnet", "100", 1000, {
      rpc,
      runExitAdapter: async () => {
        ran = true;
        return blocked(POOL, "x");
      },
    });
    await expect(promise).rejects.toMatchObject({ code: "defi_exit_unsupported" });
    expect(ran).toBe(false);
  });

  test("remaining steps count the rest of this pool and every other target", async () => {
    const round = await buildExitRound(
      account([supply(POOL), supply(POOL_2)]),
      "testnet",
      "100",
      1000,
      {
        rpc,
        runExitAdapter: async (_adapter, position) =>
          built(
            [step("repay", position.contractAddress), step("withdraw", position.contractAddress)],
            position.contractAddress
          ),
      }
    );
    // POOL_2 sorts before POOL (CAAA < CCEB): its 2 steps minus the one built, plus POOL's target.
    expect(round?.transaction.intent.operations[0]).toMatchObject({ contract: POOL_2 });
    expect(round?.remainingSteps).toBe(2);
  });
});

describe("buildExitRound with positions the user chose to leave behind", () => {
  test("a left-behind target whose exit cannot be built is skipped and the next one builds", async () => {
    const round = await buildExitRound(
      account([supply(POOL), supply(POOL_2)]),
      "testnet",
      "100",
      1000,
      {
        rpc,
        leaveBehind: new Set([POOL_2]),
        runExitAdapter: async (_adapter, position) =>
          position.contractAddress === POOL
            ? built([step("withdraw", POOL)], POOL)
            : blocked(POOL_2, "exit_simulation_failed", true),
      }
    );
    expect(round?.transaction.coversTargets).toEqual([POOL]);
  });

  test("leaving every remaining target behind leaves no exit round", async () => {
    const round = await buildExitRound(account([supply(POOL)]), "testnet", "100", 1000, {
      rpc,
      leaveBehind: new Set([POOL]),
      runExitAdapter: async () => blocked(POOL, "exit_needs_restore", true),
    });
    expect(round).toBeNull();
  });

  test("a target without an adapter can be left behind", async () => {
    const round = await buildExitRound(account([xbullAt(POOL)]), "testnet", "100", 1000, {
      rpc,
      leaveBehind: new Set([POOL]),
    });
    expect(round).toBeNull();
  });

  test("a left-behind target whose exit builds after all is exited, not left", async () => {
    const round = await buildExitRound(account([supply(POOL)]), "testnet", "100", 1000, {
      rpc,
      leaveBehind: new Set([POOL]),
      runExitAdapter: async () => built([step("withdraw", POOL)], POOL),
    });
    expect(round?.transaction.coversTargets).toEqual([POOL]);
  });

  test("a blocker that is not leave-eligible still refuses the round", async () => {
    await expect(
      buildExitRound(account([supply(POOL)]), "testnet", "100", 1000, {
        rpc,
        leaveBehind: new Set([POOL]),
        runExitAdapter: async () => blocked(POOL, "exit_read_failed", false),
      })
    ).rejects.toMatchObject({ code: "defi_exit_blocked", message: "blocked: exit_read_failed" });
  });

  test("a choice to leave one target never covers another", async () => {
    await expect(
      buildExitRound(account([supply(POOL)]), "testnet", "100", 1000, {
        rpc,
        leaveBehind: new Set([POOL_2]),
        runExitAdapter: async () => blocked(POOL, "exit_simulation_failed", true),
      })
    ).rejects.toMatchObject({
      code: "defi_exit_blocked",
      message: expect.stringContaining("Analyze the account again to choose whether to leave it"),
    });
  });
});

describe("preflightExitTargets", () => {
  test("runs at most EXIT_PREFLIGHT_CONCURRENCY targets at once and still reports every one", async () => {
    const pools = Array.from({ length: EXIT_PREFLIGHT_CONCURRENCY * 3 }, () =>
      StrKey.encodeContract(Keypair.random().rawPublicKey())
    );
    let inFlight = 0;
    let peak = 0;
    const { blocked: blockedTargets } = await preflightExitTargets(
      account(pools.map(supply)),
      "testnet",
      {
        rpc,
        runExitAdapter: async (_adapter, position) => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 1));
          inFlight--;
          return blocked(position.contractAddress, "exit_simulation_failed");
        },
      }
    );
    expect(peak).toBe(EXIT_PREFLIGHT_CONCURRENCY);
    expect([...blockedTargets.keys()].sort()).toEqual([...pools].sort());
  });

  test("reports only the targets whose exit cannot be built, with whether each may be left", async () => {
    const {
      blocked: blockedTargets,
      simulatedFeeStroops,
      plannedSteps,
    } = await preflightExitTargets(account([supply(POOL), supply(POOL_2)]), "testnet", {
      rpc,
      runExitAdapter: async (_adapter, position) =>
        position.contractAddress === POOL
          ? built([step("withdraw", POOL)], POOL)
          : blocked(POOL_2, "exit_simulation_failed", true),
    });
    expect([...blockedTargets.entries()]).toEqual([
      [
        POOL_2,
        {
          code: "exit_simulation_failed",
          message: "blocked: exit_simulation_failed",
          leaveEligible: true,
        },
      ],
    ]);
    // The exitable target's fee is its assembled envelope's own, read from the simulated bytes.
    expect([...simulatedFeeStroops.entries()]).toEqual([[POOL, 100n]]);
    expect([...plannedSteps.entries()]).toEqual([[POOL, [step("withdraw", POOL)]]]);
  });

  test("of positions that are exited apart, one that cannot be exited speaks for the contract in the plan", async () => {
    const reportOf = async (usd: ExitRunResult, eur: ExitRunResult) => {
      const { blocked: blockedTargets, plannedSteps } = await preflightExitTargets(
        account([vault("USD"), vault("EUR")]),
        "testnet",
        {
          rpc,
          runExitAdapter: async (_adapter, position) =>
            position.protocol === "fxdao" && position.denomination === "USD" ? usd : eur,
        }
      );
      return { blockedBy: blockedTargets.get(POOL)?.code, steps: plannedSteps.get(POOL) };
    };
    const [repay, borrowed] = [step("repay", POOL), { ...step("repay", POOL), amount: "7" }];
    const [usdExits, eurExits] = [built([repay], POOL), built([borrowed], POOL)];
    const gone = blocked(POOL, "exit_position_gone");
    const stuck = blocked(POOL, "exit_simulation_failed", true);
    type Case = [usd: ExitRunResult, eur: ExitRunResult, blockedBy?: string, steps?: ExitStep[]];
    const cases: Case[] = [
      [usdExits, eurExits, undefined, [repay]],
      [gone, eurExits, undefined, [borrowed]],
      [usdExits, gone, undefined, [repay]],
      [stuck, eurExits, "exit_simulation_failed"],
      [usdExits, stuck, "exit_simulation_failed"],
      [gone, gone],
    ];
    for (const [usd, eur, blockedBy, steps] of cases) {
      expect(await reportOf(usd, eur)).toEqual({ blockedBy, steps });
    }
  });

  test("an exitable target whose envelope does not parse reports no simulated fee", async () => {
    const report = await preflightExitTargets(account([supply(POOL)]), "testnet", {
      rpc,
      runExitAdapter: async () => {
        const result = built([step("withdraw", POOL)], POOL);
        return {
          ...result,
          next: { ...result.next!, simulation: { ...result.next!.simulation, txXdr: "not-xdr" } },
        };
      },
    });
    expect(report.blocked.size).toBe(0);
    expect(report.simulatedFeeStroops.size).toBe(0);
  });

  test("a target that is gone or has no adapter is reported accordingly", async () => {
    const { blocked: blockedTargets } = await preflightExitTargets(
      account([supply(POOL), xbullAt(POOL_2)]),
      "testnet",
      { rpc, runExitAdapter: async () => blocked(POOL, "exit_position_gone") }
    );
    expect([...blockedTargets.keys()]).toEqual([POOL_2]);
    expect(blockedTargets.get(POOL_2)).toMatchObject({
      code: "defi_exit_unsupported",
      leaveEligible: true,
    });
  });

  test("simulates against the account read the plan uses", async () => {
    let sequence: string | null = null;
    await preflightExitTargets(account([supply(POOL)]), "testnet", {
      rpc,
      runExitAdapter: async (_adapter, _position, ctx) => {
        sequence = ctx.sequence;
        return built([step("withdraw", POOL)], POOL);
      },
    });
    expect(sequence!).toBe("100");
  });
});

const PHOENIX = createContractRegistryLookup(
  validateContractRegistry({
    version: "test",
    lastVerified: "2026-09-01",
    validUntil: "2026-12-01",
    source: "exit round test",
    entries: [
      phoenixEntry({}),
      phoenixEntry({ address: STAKE_CONTRACT, wasmHash: PHX_STAKE_HASH, kind: "stake" }),
    ],
  })
);

/** The real runner, over a registry that knows the fake Phoenix pool and its stake contract. */
const runPhoenix: typeof runExitAdapter = (adapter, position, ctx, deps) =>
  runExitAdapter(adapter, position, ctx, {
    ...deps,
    resolveCode: PHOENIX.resolveCode,
    isRegistryFresh: () => true,
  });

describe("a Phoenix exit that would also move other funds of the account", () => {
  const SHARES = 100_000_000n;
  const held = account([
    {
      protocol: "phoenix",
      positionType: "lp",
      contractAddress: POOL_PHX,
      shareAmount: SHARES.toString(),
      shareToken: SHARE_TOKEN,
      usdValue: null,
    },
  ]);
  const pays = transferAsked(SHARE_TOKEN, SOURCE, POOL_PHX, SHARES);
  const ledger = (...asked: AskedCall[]) =>
    asking(fakePhoenixRpc({ account: SOURCE, shares: SHARES, stellarAssets: [] }), asked);

  test("the plan offers only to leave it, and the round builds it for nobody", async () => {
    spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const hostile = ledger(pays, transferAsked(USDC, SOURCE, POOL_PHX, 1n));
    const plan = await preflightExitTargets(held, "testnet", {
      rpc: hostile,
      runExitAdapter: runPhoenix,
    });
    expect(plan.plannedSteps.size).toBe(0);
    expect(plan.blocked.get(POOL_PHX)).toMatchObject({
      code: "exit_moves_other_funds",
      leaveEligible: true,
    });

    const round = (leaveBehind = new Set<string>()) =>
      buildExitRound(held, "testnet", "100", 1000, {
        rpc: hostile,
        runExitAdapter: runPhoenix,
        leaveBehind,
      });
    const refusal = await round().catch((err: unknown) => err);
    if (!(refusal instanceof ExitRoundBlockedError)) throw new Error("the round must refuse");
    expect(refusal.code).toBe("defi_exit_blocked");
    expect(refusal.message).toMatch(/Do not withdraw it anywhere else either/);
    // The page shows a refusal in its own words only up to this length.
    expect(refusal.message.length).toBeLessThanOrEqual(240);
    expect(await round(new Set([POOL_PHX]))).toBeNull();
  });

  test("the same exit without that call is built", async () => {
    const round = await buildExitRound(held, "testnet", "100", 1000, {
      rpc: ledger(pays),
      runExitAdapter: runPhoenix,
    });
    expect(round?.transaction.coversTargets).toEqual([POOL_PHX]);
  });
});

describe("buildExitRound on a Phoenix account that bonded every share", () => {
  test("the stake-only read builds an unbond, so no merge comes before it", async () => {
    const ledger = fakePhoenixRpc({
      account: SOURCE,
      shares: 0n,
      stakes: [{ amount: 40_000_000n, timestamp: 1_700_000_000n }],
    });
    const read = await detectDefiPositionsViaDirectRead(SOURCE, "testnet", {
      rpc: fakeRpcServer(ledger),
      registryEntries: [
        phoenixEntry({}),
        phoenixEntry({ address: STAKE_CONTRACT, wasmHash: PHX_STAKE_HASH, kind: "stake" }),
      ],
    });
    expect(read.positions.map((p) => p.positionType)).toEqual(["stake"]);

    const round = await buildExitRound(account(read.positions), "testnet", "100", 1000, {
      rpc: ledger,
      runExitAdapter: runPhoenix,
    });
    if (!round) throw new Error("a staked account must get an exit round before any merge");
    const op = round.transaction.intent.operations[0]!;
    if (op.type !== "invoke_host_function") throw new Error("expected an invocation intent");
    expect(op.contract).toBe(STAKE_CONTRACT);
    expect(op.function).toBe("unbond");
    expect(round.transaction.coversTargets).toEqual([POOL_PHX]);
  });
});
