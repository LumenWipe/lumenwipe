import { Version } from "@blend-capital/blend-sdk";
import {
  Account,
  Address,
  Asset,
  Networks,
  Operation,
  StrKey,
  TimeoutInfinite,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import type {
  AccountState,
  AquariusLpPosition,
  BlendSupplyPosition,
  DefiPosition,
  FxdaoCdpPosition,
  PhoenixLpPosition,
  SoroswapLpPosition,
} from "@lumenwipe/types";
import {
  aquariusExitAdapter,
  assessBackstopQueue,
  assessHealthFactor,
  assessRepayBeforeWithdraw,
  fxdaoExitAdapter,
  phoenixExitAdapter,
  runExitAdapter,
  soroswapExitAdapter,
  type AquariusLive,
  type ExitAdapter,
  type ExitContext,
  type ExitPlan,
  type ExitRpc,
  type ExitRunResult,
  type ExitStep,
  type FxdaoLive,
  type PhoenixLive,
  type SoroswapLive,
} from "@/lib/defi-exits";
import { blendExitAdapter, type BlendLive } from "@/lib/defi-exits/blend";
import {
  buildExitRound,
  ExitRoundBlockedError,
  preflightExitTargets,
} from "@/lib/defi-exits/exit-round";
import { planExitSteps } from "@/lib/defi-exits/plan-exits";
import {
  asking,
  emptyRegistry,
  harnessContext,
  registryKnowing,
  transferAsked,
} from "../../unit/fixtures/exit-adapter-harness";
import {
  OTHER_CONTRACT,
  fakeExitAdapter,
  fakeExitRpc,
  fakeSupplyPosition,
  type FakeAdapterKnobs,
  type FakeLiveState,
  type FakeRpcOptions,
} from "../../unit/fixtures/fake-exit-adapter";
import { emptyDefiPositionsResult } from "../../unit/fixtures/defi-positions";
import { getFeeStatsAt } from "../rpc-fixtures";

const account = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const contract = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();

const SOURCE = account(1);
const POOL = contract(30);
const TOKEN_A = contract(31);
const TOKEN_B = contract(32);
const SHARE = contract(33);
const STAKE = contract(34);
const BLND = contract(35);
const BACKSTOP = contract(36);
const BACKSTOP_TOKEN = contract(37);
const ROUTER = contract(38);
const FACTORY = contract(39);
const STABLE = contract(40);
const NATIVE = Asset.native().contractId(Networks.TESTNET);

const ctx = (over: Partial<ExitContext> = {}): ExitContext =>
  harnessContext({ account: SOURCE, ...over });

const CODE = { version: "v1", kind: "pool" as const };

// ─── The shared invariants ────────────────────────────────────────────────────

const invariants = {
  "exits.invariants.healthFactor": () =>
    assessHealthFactor({ collateralValue: "105", debtValue: "100", minHealthFactorBps: 11_000 }),
  "exits.invariants.withdrawBeforeRepay": () => assessRepayBeforeWithdraw(["withdraw", "repay"]),
  "exits.invariants.backstopNotQueued": () =>
    assessBackstopQueue({ queuedForWithdrawalAt: null, cooldownSeconds: 60 }, new Date(0)),
  "exits.invariants.backstopUnreadable": () =>
    assessBackstopQueue({ queuedForWithdrawalAt: "not a date", cooldownSeconds: 60 }, new Date(0)),
  "exits.invariants.backstopCoolingDown": () =>
    assessBackstopQueue(
      { queuedForWithdrawalAt: "1970-01-01T00:00:00.000Z", cooldownSeconds: 90 },
      new Date(30_000)
    ),
};

// ─── The runner ───────────────────────────────────────────────────────────────

const WASM_HASH = "c".repeat(64);
const position = fakeSupplyPosition({ bTokenAmount: "1000000000" });
const registry = registryKnowing(position.contractAddress, WASM_HASH, "blend");

type Rpc = ReturnType<typeof fakeExitRpc>;

function liveRpc(over: Partial<FakeRpcOptions> = {}): Rpc {
  return fakeExitRpc({ liveWasmHash: WASM_HASH, liveBalance: "750000000", ...over });
}

async function run(
  adapter: ExitAdapter<BlendSupplyPosition, FakeLiveState>,
  rpc: ExitRpc = liveRpc(),
  deps: Partial<Parameters<typeof runExitAdapter>[3]> = {}
): Promise<unknown> {
  const result = await runExitAdapter(adapter, position, ctx(), {
    rpc,
    resolveCode: registry.resolveCode,
    isRegistryFresh: () => true,
    ...deps,
  });
  return { blockers: result.blockers, leaveEligible: result.leaveEligible ?? false };
}

const runWith = (knobs: FakeAdapterKnobs, rpc?: Rpc): Promise<unknown> =>
  run(fakeExitAdapter(knobs), rpc);

function foreignAuth(): string {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(account(50)).toScAddress(),
        nonce: xdr.Int64.fromString("1"),
        signatureExpirationLedger: 1000,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(position.contractAddress).toScAddress(),
          functionName: "withdraw",
          args: [],
        })
      ),
      subInvocations: [],
    }),
  }).toXdr("base64");
}

const runner = {
  "exits.run.registryExpired": () =>
    run(fakeExitAdapter(), liveRpc(), { isRegistryFresh: () => false }),
  "exits.run.contractReadFailed": () =>
    run(fakeExitAdapter(), liveRpc(), {
      readLiveCodeIdentity: () => Promise.reject(new Error("ECONNRESET")),
    }),
  "exits.run.contractUnresolvable": () => run(fakeExitAdapter(), liveRpc({ liveWasmHash: null })),
  "exits.run.unknownVersion": () =>
    run(fakeExitAdapter(), liveRpc(), { resolveCode: emptyRegistry().resolveCode }),
  "exits.run.protocolMismatch": () =>
    run(fakeExitAdapter(), liveRpc(), {
      resolveCode: registryKnowing(position.contractAddress, WASM_HASH, "aquarius").resolveCode,
    }),
  "exits.run.liveReadFailed": () => {
    const rpc = liveRpc();
    let calls = 0;
    const failing = {
      ...rpc,
      getLedgerEntries: (...keys: xdr.LedgerKey[]) =>
        calls++ === 0 ? rpc.getLedgerEntries(...keys) : Promise.reject(new Error("ECONNRESET")),
    };
    return run(fakeExitAdapter(), failing as Rpc);
  },
  "exits.run.planThrows": () => runWith({ throwInPlan: true }),
  "exits.run.nothingPlanned": () => runWith({ emptyPlan: true }),
  "exits.run.invalidStep": () => runWith({ malformedAmount: true }),
  "exits.run.exceedsBalance": () => runWith({ overWithdraw: true }),
  "exits.run.missingFloor": () => runWith({ kind: "lp_withdraw", omitMinReceived: true }),
  "exits.run.withdrawBeforeRepay": () => runWith({ debt: true, withdrawBeforeRepay: true }),
  "exits.run.undercollateralized": () =>
    runWith({ debt: true }, liveRpc({ liveBalance: "520000000" })),
  "exits.run.healthThrows": () =>
    run({
      ...fakeExitAdapter(),
      health: () => {
        throw new Error("health exploded");
      },
    }),
  "exits.run.otherContractUnknown": () =>
    runWith(
      { foreignContractStep: true },
      liveRpc({ hashesByContract: { [OTHER_CONTRACT]: "d".repeat(64) } })
    ),
  "exits.run.buildThrows": () =>
    run({
      ...fakeExitAdapter(),
      buildStep: () => {
        throw new Error("build exploded");
      },
    }),
  "exits.run.intentMismatch": () => runWith({ lieInIntent: true }),
  "exits.run.feeSurge": () => runWith({}, { ...liveRpc(), getFeeStats: getFeeStatsAt("5001") }),
  "exits.run.externalUnreadable": () => {
    const adapter = fakeExitAdapter({ external: true });
    return run({
      ...adapter,
      buildStep: (step, live, c) => ({
        ...adapter.buildStep(step, live, c),
        build: { source: "external", provider: "soroswap", envelopeXdr: "AAAA" },
      }),
    });
  },
  "exits.run.notInvocation": () => runWith({ buildClassicOp: true }),
  "exits.run.opSourceMismatch": () => runWith({ foreignSource: true }),
  "exits.run.simulationUnreachable": () => {
    const rpc: Rpc = {
      ...liveRpc(),
      simulateTransaction: () => Promise.reject(new Error("timeout")),
    };
    return run(fakeExitAdapter(), rpc);
  },
  "exits.run.simulationFailed": () => runWith({}, liveRpc({ simulation: "error" })),
  "exits.run.needsRestore": () => runWith({}, liveRpc({ simulation: "restore" })),
  "exits.run.hardenThrows": () => runWith({ hardenThrows: true }),
  "exits.run.otherSigner": () => runWith({}, liveRpc({ simulatedAuth: [foreignAuth()] })),
  "exits.run.movesOtherFunds": () =>
    run(fakeExitAdapter(), asking(liveRpc(), [transferAsked(TOKEN_A, SOURCE, TOKEN_B, 1n)])),
  "exits.run.feeExcessive": () => runWith({}, liveRpc({ simulatedResourceFee: "50000000" })),
};

// ─── The adapters' plans ──────────────────────────────────────────────────────

function lp<P extends "aquarius" | "soroswap" | "phoenix">(protocol: P, at = POOL) {
  return {
    protocol,
    positionType: "lp" as const,
    contractAddress: at,
    shareAmount: "100",
    usdValue: null,
  };
}

const blendPosition: BlendSupplyPosition = { ...fakeSupplyPosition(), contractAddress: POOL };

const BACKSTOP_VIEW = {
  contract: BACKSTOP,
  backstopToken: BACKSTOP_TOKEN,
  blndToken: BLND,
  shares: 0n,
  queued: [] as { amount: bigint; unlocksAt: number }[],
  unlocked: 0n,
  emissions: 0n,
};

function blendLive(over: Record<string, unknown> = {}): BlendLive {
  return {
    status: "loaded",
    version: Version.V2,
    pool: POOL,
    positions: [],
    emissions: { claimable: new Map(), rateScaled: 0n, total: 0n },
    backstop: BACKSTOP_VIEW,
    ...over,
  } as unknown as BlendLive;
}

const blendPlan = (live: BlendLive, tokenBalances: Record<string, string> = {}): ExitPlan =>
  blendExitAdapter().plan(blendPosition, live, CODE, ctx({ tokenBalances }));

const reserve = (over: { assetId?: string; index?: number } & Record<string, unknown>) => ({
  assetId: TOKEN_A,
  index: 0,
  supply: 0n,
  collateral: 0n,
  liabilities: 0n,
  ...over,
});

const EMISSIONS = { claimable: new Map(), rateScaled: 0n, total: 500n };

const blend = {
  "exits.blend.notPool": () => blendPlan({ status: "not_pool", kind: "vault" }),
  "exits.blend.versionUnsupported": () =>
    blendPlan({ status: "unsupported_version", version: "v9" }),
  "exits.blend.unreadable": () => blendPlan({ status: "unreadable" }),
  "exits.blend.emissionsTrustlineMissing": () => blendPlan(blendLive({ emissions: EMISSIONS })),
  "exits.blend.steps": () =>
    blendPlan(
      blendLive({
        emissions: EMISSIONS,
        positions: [
          reserve({ liabilities: 1000n, collateral: 2000n }),
          reserve({ assetId: TOKEN_B, index: 1, supply: 3000n }),
        ],
      }),
      { [BLND]: "0", [TOKEN_A]: "5000" }
    ),
  "exits.blend.repayBalanceUnknown": () =>
    blendPlan(blendLive({ positions: [reserve({ liabilities: 1000n })] })),
  "exits.blend.repayAssetMissing": () =>
    blendPlan(blendLive({ positions: [reserve({ liabilities: 1000n })] }), { [TOKEN_A]: "10" }),
  "exits.blend.backstopBlocked": () =>
    blendPlan(
      blendLive({
        backstop: {
          ...BACKSTOP_VIEW,
          shares: 10n,
          queued: [{ amount: 5n, unlocksAt: Date.parse("2026-09-12T12:00:00Z") / 1000 }],
          unlocked: 7n,
          emissions: 3n,
        },
      })
    ),
  "exits.blend.backstopWithdraw": () =>
    blendPlan(blendLive({ backstop: { ...BACKSTOP_VIEW, unlocked: 7n } }), {
      [BACKSTOP_TOKEN]: "0",
    }),
  "exits.blend.gone": () => blendPlan(blendLive()),
};

type Loaded<T> = Extract<T, { status: "loaded" }>;

const aquariusPosition = lp("aquarius") as AquariusLpPosition;

function aquariusLive(over: Partial<Loaded<AquariusLive>> = {}): AquariusLive {
  return {
    status: "loaded",
    pool: POOL,
    poolType: "constant_product",
    tokens: [TOKEN_A, TOKEN_B],
    reserves: [1_000_000n, 2_000_000n],
    totalShares: 1_000_000n,
    shareToken: SHARE,
    shares: 100_000n,
    rewardToken: BLND,
    reward: 0n,
    rewardRateScaled: 0n,
    claimKilled: false,
    stellarAssetTokens: new Set(),
    ...over,
  };
}

const aquariusPlan = (live: AquariusLive, tokenBalances: Record<string, string> = {}): ExitPlan =>
  aquariusExitAdapter().plan(aquariusPosition, live, CODE, ctx({ tokenBalances }));

const aquarius = {
  "exits.aquarius.notPool": () => aquariusPlan({ status: "not_pool", kind: "vault" }),
  "exits.aquarius.poolTypeUnsupported": () =>
    aquariusPlan({ status: "unsupported_pool_type", version: "concentrated" }),
  "exits.aquarius.sharesUnreadable": () => aquariusPlan({ status: "shares_unreadable" }),
  "exits.aquarius.rewardsUnreadable": () => aquariusPlan({ status: "reward_unreadable" }),
  "exits.aquarius.unreadable": () => aquariusPlan({ status: "unreadable" }),
  "exits.aquarius.gone": () => aquariusPlan(aquariusLive({ shares: 0n })),
  "exits.aquarius.sharesExceedTotal": () => aquariusPlan(aquariusLive({ totalShares: 10n })),
  "exits.aquarius.claimPaused": () =>
    aquariusPlan(aquariusLive({ reward: 500n, claimKilled: true })),
  "exits.aquarius.rewardTrustlineMissing": () =>
    aquariusPlan(aquariusLive({ reward: 500n, stellarAssetTokens: new Set([BLND]) })),
  "exits.aquarius.tooSmall": () => aquariusPlan(aquariusLive({ shares: 1n })),
  "exits.aquarius.trustlineMissing": () =>
    aquariusPlan(aquariusLive({ stellarAssetTokens: new Set([TOKEN_A, TOKEN_B, NATIVE]) })),
  "exits.aquarius.steps": () =>
    aquariusPlan(aquariusLive({ reward: 500n, stellarAssetTokens: new Set([BLND]) }), {
      [BLND]: "0",
    }),
};

const soroswapPosition = lp("soroswap") as SoroswapLpPosition;

function soroswapLive(over: Partial<Loaded<SoroswapLive>> = {}): SoroswapLive {
  return {
    status: "loaded",
    pair: POOL,
    router: ROUTER,
    token0: TOKEN_A,
    token1: TOKEN_B,
    reserve0: 1_000_000n,
    reserve1: 2_000_000n,
    totalSupply: 1_000_000n,
    shares: 100_000n,
    stellarAssetTokens: new Set(),
    kLast: 0n,
    feesEnabled: false,
    ...over,
  };
}

const soroswapPlan = (live: SoroswapLive): ExitPlan =>
  soroswapExitAdapter().plan(soroswapPosition, live, CODE, ctx());

const soroswap = {
  "exits.soroswap.notPair": () => soroswapPlan({ status: "not_pair", kind: "pool" }),
  "exits.soroswap.noRouter": () => soroswapPlan({ status: "no_router" }),
  "exits.soroswap.foreignFactory": () =>
    soroswapPlan({ status: "foreign_factory", factory: FACTORY }),
  "exits.soroswap.sharesUnreadable": () => soroswapPlan({ status: "shares_unreadable" }),
  "exits.soroswap.unreadable": () => soroswapPlan({ status: "unreadable" }),
  "exits.soroswap.gone": () => soroswapPlan(soroswapLive({ shares: 0n })),
  "exits.soroswap.noLiquidity": () => soroswapPlan(soroswapLive({ totalSupply: 0n })),
  "exits.soroswap.tooSmall": () => soroswapPlan(soroswapLive({ shares: 1n })),
  "exits.soroswap.trustlineMissing": () =>
    soroswapPlan(soroswapLive({ stellarAssetTokens: new Set([TOKEN_A, TOKEN_B]) })),
  "exits.soroswap.steps": () => soroswapPlan(soroswapLive()),
};

const phoenixPosition = lp("phoenix") as PhoenixLpPosition;

function phoenixLive(over: Partial<Loaded<PhoenixLive>> = {}): PhoenixLive {
  return {
    status: "loaded",
    pool: POOL,
    tokenA: TOKEN_A,
    tokenB: TOKEN_B,
    shareToken: SHARE,
    stakeContract: STAKE,
    unbondToken: SHARE,
    reserveA: 1_000_000n,
    reserveB: 2_000_000n,
    delegatedOutA: 0n,
    delegatedOutB: 0n,
    totalShares: 1_000_000n,
    shares: 100_000n,
    stakes: [],
    stellarAssetTokens: new Set(),
    ...over,
  };
}

const phoenixPlan = (live: PhoenixLive): ExitPlan =>
  phoenixExitAdapter().plan(phoenixPosition, live, CODE, ctx());

const STAKES = [
  { amount: 400n, timestamp: 1_700_000_000n },
  { amount: 600n, timestamp: 1_700_000_100n },
];

const phoenix = {
  "exits.phoenix.notPool": () => phoenixPlan({ status: "not_pool", kind: "vault" }),
  "exits.phoenix.sharesUnreadable": () => phoenixPlan({ status: "shares_unreadable" }),
  "exits.phoenix.stakesUnreadable": () => phoenixPlan({ status: "stakes_unreadable" }),
  "exits.phoenix.noStaking": () => phoenixPlan({ status: "no_staking" }),
  "exits.phoenix.unreadable": () => phoenixPlan({ status: "unreadable" }),
  "exits.phoenix.gone": () => phoenixPlan(phoenixLive({ shares: 0n })),
  "exits.phoenix.sharesExceedTotal": () => phoenixPlan(phoenixLive({ totalShares: 10n })),
  "exits.phoenix.empty": () => phoenixPlan(phoenixLive({ reserveB: 0n })),
  "exits.phoenix.stakeTokenMismatch": () =>
    phoenixPlan(phoenixLive({ stakes: STAKES, unbondToken: TOKEN_A })),
  "exits.phoenix.unbond": () => phoenixPlan(phoenixLive({ stakes: STAKES })),
  "exits.phoenix.delegated": () => phoenixPlan(phoenixLive({ delegatedOutA: 950_000n })),
  "exits.phoenix.trustlineMissing": () =>
    phoenixPlan(phoenixLive({ stellarAssetTokens: new Set([TOKEN_A, TOKEN_B]) })),
  "exits.phoenix.tooSmall": () => phoenixPlan(phoenixLive({ shares: 1n })),
  "exits.phoenix.steps": () => phoenixPlan(phoenixLive()),
};

const fxdaoPosition: FxdaoCdpPosition = {
  protocol: "fxdao",
  positionType: "cdp",
  contractAddress: POOL,
  denomination: "usd",
  collateralAmount: "1",
  debtAmount: "1",
  usdValue: null,
};

function fxdaoLive(over: Partial<Loaded<FxdaoLive>> = {}): FxdaoLive {
  return {
    status: "loaded",
    vault: {
      account: SOURCE,
      denomination: "usd",
      index: 1n,
      nextKey: null,
      totalCollateral: 9_000n,
      totalDebt: 1_000n,
    },
    vaultsInfo: { lowestKey: null, minColRate: 11_000n, totalVaults: 1n },
    prevKey: null,
    coreState: { oracle: contract(41) },
    currencyContract: STABLE,
    ratio: 20_000n,
    ...over,
  };
}

const fxdaoPlan = (live: FxdaoLive, tokenBalances: Record<string, string> = {}): ExitPlan =>
  fxdaoExitAdapter().plan(
    fxdaoPosition,
    live,
    { version: "v1", kind: "vault" },
    ctx({ tokenBalances })
  );

const fxdao = {
  "exits.fxdao.noRepay": () => fxdaoPlan({ status: "no_repay", version: "wind-down" }),
  "exits.fxdao.notVault": () => fxdaoPlan({ status: "not_vault", kind: "pool" }),
  "exits.fxdao.gone": () => fxdaoPlan({ status: "not_found" }),
  "exits.fxdao.unreadable": () => fxdaoPlan({ status: "unreadable" }),
  "exits.fxdao.priceUnreadable": () => fxdaoPlan({ status: "price_unreadable" }),
  "exits.fxdao.undercollateralized": () => fxdaoPlan(fxdaoLive({ ratio: 10_000n })),
  "exits.fxdao.balanceUnknown": () => fxdaoPlan(fxdaoLive()),
  "exits.fxdao.repayAssetMissing": () => fxdaoPlan(fxdaoLive(), { [STABLE]: "400" }),
  "exits.fxdao.steps": () => fxdaoPlan(fxdaoLive(), { [STABLE]: "1000" }),
};

// ─── The plan's view of the exits ─────────────────────────────────────────────

/** A position no exit adapter takes, the way a newly detected protocol would arrive. */
const unsupported = (at: string): DefiPosition =>
  ({ ...lp("soroswap", at), protocol: "xbull" }) as unknown as DefiPosition;

const supply = (at: string, usdValue: string | null): DefiPosition => ({
  ...fakeSupplyPosition(),
  contractAddress: at,
  usdValue,
});

const BLOCK = {
  code: "exit_simulation_failed",
  message: "The exit could not be simulated.",
  leaveEligible: true,
};

const planExits = {
  "exits.planExits.steps": () =>
    planExitSteps(
      [
        supply(contract(50), null),
        lp("soroswap", contract(51)),
        lp("phoenix", contract(52)),
        {
          protocol: "phoenix",
          positionType: "stake",
          contractAddress: contract(52),
          stakedAmount: "1",
          stakedAtEpoch: "1",
          usdValue: null,
        },
      ],
      3,
      {
        blocked: new Map(),
        leftBehind: new Set(),
        simulatedFeeStroops: new Map([[contract(51), 123_456n]]),
      }
    ),
  "exits.planExits.unsupported": () =>
    planExitSteps(
      [unsupported(contract(53)), unsupported(contract(54)), unsupported(contract(54))],
      0
    ),
  "exits.planExits.blocked": () =>
    planExitSteps([supply(contract(55), "1.00")], 0, {
      blocked: new Map([[contract(55), { ...BLOCK, leaveEligible: false }]]),
      leftBehind: new Set(),
    }),
  "exits.planExits.leavable": () =>
    planExitSteps([supply(contract(56), "12.34")], 0, {
      blocked: new Map([[contract(56), BLOCK]]),
      leftBehind: new Set(),
    }),
  "exits.planExits.leftBehind": () =>
    planExitSteps([supply(contract(57), "1.00"), supply(contract(57), null)], 0, {
      blocked: new Map([[contract(57), BLOCK]]),
      leftBehind: new Set([contract(57)]),
    }),
};

// ─── The exit round ───────────────────────────────────────────────────────────

function accountWith(positions: DefiPosition[]): AccountState {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "100",
    nativeBalanceLumens: "50.0000000",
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

const NOW = new Date("2026-09-02T12:00:00Z");

const stubRunner =
  (result: Partial<ExitRunResult>): typeof runExitAdapter =>
  async () => ({ contract: POOL, resolution: null, plan: [], next: null, blockers: [], ...result });

async function round(positions: DefiPosition[], result: Partial<ExitRunResult>): Promise<unknown> {
  try {
    const built = await buildExitRound(accountWith(positions), "testnet", "100", 1000, {
      rpc: liveRpc(),
      now: NOW,
      runExitAdapter: stubRunner(result),
    });
    if (built === null) return null;
    return {
      summary: built.transaction.intent.summary,
      covers: built.transaction.covers,
      coversTargets: built.transaction.coversTargets,
      remainingSteps: built.remainingSteps,
    };
  } catch (e) {
    if (e instanceof ExitRoundBlockedError) return { code: e.code, message: e.message };
    throw e;
  }
}

function simulated(step: ExitStep): ExitRunResult["next"] {
  const tx = new TransactionBuilder(new Account(SOURCE, "100"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: step.contract,
        function: step.function,
        args: [],
      })
    )
    .setTimeout(TimeoutInfinite)
    .build();
  return {
    step,
    build: { source: "external", provider: "soroswap", envelopeXdr: tx.toXDR() },
    intent: {
      contract: step.contract,
      function: step.function,
      args: [],
      minReceived: step.minReceived,
      recipient: SOURCE,
    },
    simulation: { minResourceFee: "0", latestLedger: 1, txXdr: tx.toXDR() },
  };
}

const exitRound = {
  "exits.round.summary": () => {
    const steps = soroswapPlan(soroswapLive()).steps;
    return round([soroswapPosition], { plan: steps, next: simulated(steps[0]!) });
  },
  "exits.round.blocked": () =>
    round([soroswapPosition], { blockers: fxdaoPlan(fxdaoLive({ ratio: 10_000n })).blockers }),
  "exits.round.leaveEligible": () =>
    round([soroswapPosition], {
      blockers: soroswapPlan(soroswapLive({ shares: 1n })).blockers,
      leaveEligible: true,
    }),
  "exits.round.unsupported": () => round([unsupported(POOL)], {}),
  "exits.round.fallback": () => round([soroswapPosition], {}),
  "exits.preflight.blocked": async () => {
    const report = await preflightExitTargets(
      accountWith([soroswapPosition, unsupported(contract(58))]),
      "testnet",
      {
        rpc: liveRpc(),
        now: NOW,
        runExitAdapter: stubRunner({ blockers: soroswapPlan({ status: "unreadable" }).blockers }),
      }
    );
    return Object.fromEntries(report.blocked);
  },
};

/**
 * Every DeFi exit text a response carries: the runner's and each adapter's blockers, the exit
 * steps' descriptions, the plan's exit steps and leave-behind blockers, and the exit round's
 * refusals and transaction summary.
 */
export const EXITS_TEXT_SCENARIOS: Record<string, () => unknown> = {
  ...invariants,
  ...runner,
  ...blend,
  ...aquarius,
  ...soroswap,
  ...phoenix,
  ...fxdao,
  ...planExits,
  ...exitRound,
};
