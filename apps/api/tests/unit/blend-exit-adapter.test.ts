import { describe, expect, spyOn, test } from "bun:test";
import { RequestType, UserBalance, Version } from "@blend-capital/blend-sdk";
import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { BlendBorrowPosition, BlendSupplyPosition } from "@lumenwipe/types";
import { assessRepayPlanned, runExitAdapter } from "@/lib/defi-exits";
import {
  backstopViewFrom,
  blendExitAdapter,
  emissionsFromSides,
  type BlendPosition,
  type EmissionSide,
} from "@/lib/defi-exits/blend";
import {
  describeExitAdapterInvariants,
  describeExitAuthorizations,
  harnessContext,
  registryKnowing,
  transferAsked,
} from "./fixtures/exit-adapter-harness";
import { fakeExitRpc } from "./fixtures/fake-exit-adapter";
import {
  BACKSTOP,
  BACKSTOP_TOKEN,
  BLND,
  USDC,
  XLM,
  fakeBlendDeps,
  type FakePoolState,
} from "./fixtures/fake-blend-pool";
import {
  contractDataEntry,
  i128Val,
  structVal,
  u32MapVal,
  type LedgerEntry,
} from "./fixtures/testnet-direct-read-helpers";
import { REWARD_DUST_WINDOW_SECONDS } from "@/lib/defi-exits/reward-dust";
import { addressVal, variantVal } from "@/lib/defi-positions/testnet-direct-read";
import { contractDataKey } from "@/lib/stellar/contract-data";
import { ledgerKeyId } from "@/lib/stellar/contract-instance";
import {
  createContractRegistryLookup,
  validateContractRegistry,
  type ContractRegistryLookup,
} from "@/lib/contract-registry";
import { invokeContractArgs, v1TransactionFromXdr } from "../support/v1-transaction";

// Sebas's registry entry for the official Blend V2 testnet pool, reused as the fixture address.
const POOL = "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF";
const WASM_HASH = "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e";
const CODE = { version: "v2", kind: "pool" as const };

const registry = registryKnowing(POOL, WASM_HASH, "blend", "pool", "testnet", "v2");
// The registry's Blend V2 testnet backstop, which a queued withdrawal is called on.
const BACKSTOP_HASH = "c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2";
const registryWithBackstop: ContractRegistryLookup = createContractRegistryLookup(
  validateContractRegistry({
    version: "test",
    lastVerified: "2026-09-01",
    validUntil: "2026-12-01",
    source: "blend adapter test",
    entries: [
      {
        network: "testnet",
        protocol: "blend",
        kind: "pool",
        address: POOL,
        wasmHash: WASM_HASH,
        version: "v2",
        label: "pool",
        verifiedLive: true,
      },
      {
        network: "testnet",
        protocol: "blend",
        kind: "backstop",
        address: BACKSTOP,
        wasmHash: BACKSTOP_HASH,
        version: "v2",
        label: "backstop",
        verifiedLive: true,
      },
    ],
  })
);
// Holds 50 USDC and a BLND trustline (what a claim pays into); the backstop's LP token is a
// Soroban token the close cannot carry, so it is deliberately absent.
const ctx = harnessContext({ tokenBalances: { [USDC]: "500000000", [BLND]: "0" } });
const NOW = Math.floor(ctx.now.getTime() / 1000);
const DAY = 86_400;
const rpc = (simulation: "ok" | "error" = "ok") =>
  fakeExitRpc({
    liveWasmHash: WASM_HASH,
    hashesByContract: { [BACKSTOP]: BACKSTOP_HASH },
    liveBalance: "0",
    simulation,
  });

function supplyPosition(overrides: Partial<BlendSupplyPosition> = {}): BlendSupplyPosition {
  return {
    protocol: "blend",
    positionType: "supply",
    contractAddress: POOL,
    assetAddress: USDC,
    // Detection overstates: 2e9 bTokens is 2.1e9 underlying, against 1.05e9 read live.
    bTokenAmount: "2000000000",
    usdValue: null,
    ...overrides,
  };
}

function borrowPosition(): BlendBorrowPosition {
  return {
    protocol: "blend",
    positionType: "borrow",
    contractAddress: POOL,
    assetAddress: USDC,
    dTokenAmount: "100000000",
    usdValue: null,
  };
}

// 100 USDC of bTokens -> 105 USDC underlying (the live ceiling) -> asked as 105.105.
const SUPPLY_ONLY = { supply: { [USDC]: 1_000_000_000n } };
const SUPPLY_UNDERLYING = "1050000000";
const SUPPLY_ASK = "1051050000";

// 500 XLM collateral (525 underlying, $47.25 effective) against 10 USDC of dTokens
// (10.2 underlying, $11.22 effective), plus the USDC supply above.
const INDEBTED = {
  collateral: { [XLM]: 5_000_000_000n },
  liabilities: { [USDC]: 100_000_000n },
  supply: { [USDC]: 1_000_000_000n },
};
const COLLATERAL_UNDERLYING = "5250000000";
const COLLATERAL_ASK = "5255250000";
const DEBT_ASK = "102102000"; // 10.2 USDC + 10 bps, rounded up

describeExitAuthorizations("blend", ctx, [
  {
    adapter: blendExitAdapter(fakeBlendDeps(INDEBTED)),
    position: borrowPosition(),
    rpc: rpc(),
    registry,
    kind: "repay",
    payment: transferAsked(USDC, ctx.account, POOL, BigInt(DEBT_ASK)),
  },
  {
    adapter: blendExitAdapter(fakeBlendDeps({ collateral: INDEBTED.collateral })),
    position: supplyPosition(),
    rpc: rpc(),
    registry,
    kind: "withdraw_collateral",
    payment: null,
  },
  {
    adapter: blendExitAdapter(fakeBlendDeps(SUPPLY_ONLY)),
    position: supplyPosition(),
    rpc: rpc(),
    registry,
    kind: "withdraw",
    payment: null,
  },
  {
    adapter: blendExitAdapter(
      fakeBlendDeps({ ...SUPPLY_ONLY, emissions: { claimable: { 1: 30_000_000n } } })
    ),
    position: supplyPosition(),
    rpc: rpc(),
    registry,
    kind: "claim",
    payment: null,
  },
]);

describeExitAuthorizations("blend backstop", ctx, [
  {
    adapter: blendExitAdapter(fakeBlendDeps({ backstop: { unlocked: 5_000_000n } })),
    position: supplyPosition({ isBackstop: true }),
    rpc: rpc(),
    registry: registryWithBackstop,
    ctx: { tokenBalances: { ...ctx.tokenBalances, [BACKSTOP_TOKEN]: "0" } },
    kind: "withdraw",
    payment: null,
  },
]);

describeExitAdapterInvariants("blend", {
  adapter: blendExitAdapter(fakeBlendDeps(SUPPLY_ONLY)),
  healthy: {
    position: supplyPosition(),
    rpc: rpc(),
    registry,
    detectedAmount: "2100000000",
    liveCeiling: SUPPLY_UNDERLYING,
  },
  simulationFails: { position: supplyPosition(), rpc: rpc("error"), registry },
  ctx,
});

describeExitAdapterInvariants("blend, with debt", {
  adapter: blendExitAdapter(fakeBlendDeps(INDEBTED)),
  healthy: {
    position: borrowPosition(),
    rpc: rpc(),
    registry,
    detectedAmount: "2100000000",
    liveCeiling: { [USDC]: SUPPLY_UNDERLYING, [XLM]: COLLATERAL_UNDERLYING },
  },
  simulationFails: { position: borrowPosition(), rpc: rpc("error"), registry },
  indebted: { position: borrowPosition(), rpc: rpc(), registry },
  blocked: [
    {
      name: "a debt whose asset balance the caller never supplied",
      position: borrowPosition(),
      rpc: rpc(),
      registry,
      ctx: { tokenBalances: {} },
      expectCodes: ["blend_repay_asset_balance_unknown"],
    },
    {
      name: "a debt the account cannot repay in full from its own balance",
      position: borrowPosition(),
      rpc: rpc(),
      registry,
      ctx: { tokenBalances: { [USDC]: "100000000" } },
      expectCodes: ["blend_repay_asset_missing"],
    },
  ],
  ctx,
});

async function run(
  state: FakePoolState,
  position: BlendPosition = supplyPosition(),
  context = ctx,
  registryLookup = registry
) {
  const deps = fakeBlendDeps(state);
  const result = await runExitAdapter(blendExitAdapter(deps), position, context, {
    rpc: rpc(),
    resolveCode: registryLookup.resolveCode,
    isRegistryFresh: () => true,
  });
  return { result, deps };
}

describe("blend exit adapter", () => {
  test("plans the whole pool position: every repay first, then collateral, then supply", async () => {
    const { result } = await run(INDEBTED, borrowPosition());
    expect(result.blockers).toEqual([]);
    expect(result.plan.map((s) => [s.kind, s.asset])).toEqual([
      ["repay", USDC],
      ["withdraw_collateral", XLM],
      ["withdraw", USDC],
    ]);
    expect(result.next?.step.kind).toBe("repay");
  });

  test("a repay asks for the debt plus the accrual margin, with what the account holds as ceiling", async () => {
    const { result } = await run(INDEBTED, borrowPosition());
    const repay = result.plan[0]!;
    expect(repay.amount).toBe(DEBT_ASK);
    expect(repay.ceiling).toBe("500000000");
    expect(repay.clampsToPosition).toBeUndefined();
  });

  test("a holding that covers the debt but not the margin is refused - a partial repay strands the collateral", async () => {
    // 10.205 USDC held: above the 10.2 read, below the 10.2102 the ledger will want.
    const tight = harnessContext({ tokenBalances: { [USDC]: "102050000" } });
    const { result } = await run(INDEBTED, borrowPosition(), tight);
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["blend_repay_asset_missing"]);
    expect(result.blockers[0]!.message).toContain("52000 short");
  });

  test("withdrawals declare the live balance as ceiling and over-ask by the bounded margin", async () => {
    const { result } = await run(INDEBTED, borrowPosition());
    const [, collateral, supply] = result.plan;
    expect(collateral!.ceiling).toBe(COLLATERAL_UNDERLYING);
    expect(collateral!.amount).toBe(COLLATERAL_ASK);
    expect(collateral!.clampsToPosition).toBe(true);
    expect(supply!.ceiling).toBe(SUPPLY_UNDERLYING);
    expect(supply!.amount).toBe(SUPPLY_ASK);
  });

  test("a missing balance is 'unknown', never 'zero': the caller must supply what the account holds", async () => {
    const blind = harnessContext({ tokenBalances: {} });
    const { result } = await run(INDEBTED, borrowPosition(), blind);
    expect(result.blockers.map((b) => b.code)).toEqual(["blend_repay_asset_balance_unknown"]);
    const garbled = harnessContext({ tokenBalances: { [USDC]: "12.5" } });
    const bad = await run(INDEBTED, borrowPosition(), garbled);
    expect(bad.result.blockers.map((b) => b.code)).toEqual(["blend_repay_asset_balance_unknown"]);
  });

  test("health follows the plan: repaid debt is gone, a repay the plan forgot stays visible", async () => {
    const adapter = blendExitAdapter(fakeBlendDeps(INDEBTED));
    const live = await adapter.readLive(borrowPosition(), CODE, ctx, rpc());
    if (live.status !== "loaded") throw new Error("expected a loaded pool");
    const { steps } = adapter.plan(borrowPosition(), live, CODE, ctx);

    const planned = adapter.health(borrowPosition(), live, steps);
    expect(planned?.debtValue).toBe("0.0000000");
    expect(Number(planned?.collateralValue)).toBeCloseTo(47.25, 5);

    const forgot = adapter.health(
      borrowPosition(),
      live,
      steps.filter((s) => s.kind !== "repay")
    );
    expect(Number(forgot?.debtValue)).toBeCloseTo(11.22, 5);
    // ...and that is exactly what lets the runner's repay obligation fire from outside.
    expect(
      assessRepayPlanned(forgot!, ["withdraw_collateral", "withdraw"]).map((b) => b.code)
    ).toEqual(["withdraw_before_repay"]);
  });

  test("a position with no debt has no health to assess", async () => {
    const adapter = blendExitAdapter(fakeBlendDeps(SUPPLY_ONLY));
    const live = await adapter.readLive(supplyPosition(), CODE, ctx, rpc());
    if (live.status !== "loaded") throw new Error("expected a loaded pool");
    expect(adapter.health(supplyPosition(), live, [])).toBeNull();
  });

  test("loads the pool with the client for the version the registry resolved", async () => {
    const v1 = registryKnowing(POOL, WASM_HASH, "blend", "pool", "testnet", "v1");
    const { result, deps } = await run(
      { ...SUPPLY_ONLY, version: Version.V1 },
      supplyPosition(),
      ctx,
      v1
    );
    expect(deps.loadCalls).toEqual([`${POOL}@V1`]);
    expect(result.blockers).toEqual([]);
    expect(result.next?.step.kind).toBe("withdraw");
  });

  test("a registry version the SDK has no client for blocks without loading anything", async () => {
    const deps = fakeBlendDeps(SUPPLY_ONLY);
    const adapter = blendExitAdapter(deps);
    const code = { version: "v3", kind: "pool" as const };
    const live = await adapter.readLive(supplyPosition(), code, ctx, rpc());
    expect(live.status).toBe("unsupported_version");
    expect(deps.loadCalls).toEqual([]);
    expect(adapter.plan(supplyPosition(), live, code, ctx).blockers[0]!.code).toBe(
      "blend_pool_version_unsupported"
    );
  });

  test("a contract registered as something other than a pool blocks without loading anything", async () => {
    const deps = fakeBlendDeps(SUPPLY_ONLY);
    const adapter = blendExitAdapter(deps);
    const code = { version: "v2", kind: "backstop" as const };
    const live = await adapter.readLive(supplyPosition(), code, ctx, rpc());
    expect(live.status).toBe("not_pool");
    expect(deps.loadCalls).toEqual([]);
    expect(adapter.plan(supplyPosition(), live, code, ctx).blockers[0]!.code).toBe(
      "blend_contract_not_pool"
    );
  });

  test("a pool the SDK cannot read or price blocks for manual review, not retry", async () => {
    const throwing = {
      ...fakeBlendDeps(SUPPLY_ONLY),
      loadPool: async () => {
        throw new Error("scvMap malformed");
      },
    };
    const adapter = blendExitAdapter(throwing);
    const live = await adapter.readLive(supplyPosition(), CODE, ctx, rpc());
    expect(live.status).toBe("unreadable");
    const plan = adapter.plan(supplyPosition(), live, CODE, ctx);
    expect(plan.blockers[0]!.code).toBe("blend_pool_unreadable");
    expect(plan.blockers[0]!.message).not.toContain("etry");

    const unpriced = {
      ...fakeBlendDeps(INDEBTED),
      estimate: () => ({ totalEffectiveCollateral: Number.NaN, totalEffectiveLiabilities: 0 }),
    };
    const nan = await blendExitAdapter(unpriced).readLive(borrowPosition(), CODE, ctx, rpc());
    expect(nan.status).toBe("unreadable");
  });

  test("a reserve the oracle cannot price blocks only the account that holds it", async () => {
    const unheld = await run({ ...SUPPLY_ONLY, unpriced: [XLM] });
    expect(unheld.result.blockers).toEqual([]);
    expect(unheld.result.next?.step.kind).toBe("withdraw");
    expect(unheld.deps.oracleCalls).toEqual([[USDC]]);

    const held = await run({ ...SUPPLY_ONLY, unpriced: [USDC] });
    expect(held.result.next).toBeNull();
    expect(held.result.blockers.map((b) => b.code)).toEqual(["blend_pool_unreadable"]);
  });

  test("a position that vanished since detection blocks rather than planning nothing", async () => {
    const { result } = await run({});
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_position_gone"]);
  });

  describe("a position the SDK does not find", () => {
    type Sides = Partial<Record<"supply" | "collateral" | "liabilities", bigint>>;
    /** The account's entry in the pool as the ledger holds it, all in one reserve. */
    const inPool = (amounts: Sides, reserve = 0): LedgerEntry => {
      const side = (amount?: bigint): xdr.ScVal =>
        u32MapVal(amount === undefined ? [] : [[reserve, amount]]);
      return contractDataEntry(
        POOL,
        variantVal("Positions", addressVal(ctx.account)),
        structVal({
          supply: side(amounts.supply),
          collateral: side(amounts.collateral),
          liabilities: side(amounts.liabilities),
        })
      );
    };
    /** Its deposit in the backstop: shares not queued, and each queued amount with its unlock. */
    const inBackstop = (shares: bigint, queue: Array<[bigint, number]> = []): LedgerEntry => {
      const key = UserBalance.ledgerKey(BACKSTOP, POOL, ctx.account).toXDR("base64");
      const q4w = queue.map(([amount, exp]) =>
        structVal({ amount: i128Val(amount), exp: nativeToScVal(exp, { type: "u64" }) })
      );
      return contractDataEntry(
        BACKSTOP,
        contractDataKey(xdr.LedgerKey.fromXdr(key, "base64")).key,
        structVal({ shares: i128Val(shares), q4w: xdr.ScVal.scvVec(q4w) })
      );
    };
    /** One bToken or dToken is worth nothing here, and ten are worth one unit. */
    const poorDeps = (state: FakePoolState) => {
      const deps = fakeBlendDeps(state);
      const loadPool: typeof deps.loadPool = async (...args) => {
        const pool = await deps.loadPool(...args);
        const tenth = (tokens: bigint | undefined): bigint => (tokens ?? 0n) / 10n;
        for (const [asset, reserve] of pool.reserves) {
          pool.reserves.set(asset, {
            ...reserve,
            toAssetFromBToken: tenth,
            toAssetFromDToken: tenth,
          });
        }
        return pool;
      };
      return { ...deps, loadPool };
    };
    const runOver = (entries: LedgerEntry[], state: FakePoolState = {}) =>
      runExitAdapter(blendExitAdapter(poorDeps(state)), supplyPosition(), ctx, {
        rpc: fakeExitRpc({ liveWasmHash: WASM_HASH, liveBalance: "0", entries }),
        resolveCode: registry.resolveCode,
        isRegistryFresh: () => true,
      });

    test("is one to read again, never one that is gone, while the ledger holds it", async () => {
      const held: Record<string, LedgerEntry[]> = {
        supply: [inPool({ supply: 10n })],
        collateral: [inPool({ collateral: 10n })],
        debt: [inPool({ liabilities: 10n })],
        "a reserve the pool does not list": [inPool({ supply: 10n }, 9)],
        "backstop shares": [inBackstop(1n)],
        "a locked withdrawal": [inBackstop(0n, [[1n, NOW + DAY]])],
        "an unlocked withdrawal": [inBackstop(0n, [[1n, NOW - DAY]])],
        "backstop shares, and an empty entry in the pool": [inPool({}), inBackstop(1n)],
      };
      const read: Record<string, unknown> = {};
      for (const [what, entries] of Object.entries(held)) {
        const { blockers, leaveEligible } = await runOver(entries);
        read[what] = { codes: blockers.map((b) => b.code), leaveEligible };
      }
      const again = { codes: ["exit_read_failed"], leaveEligible: false };
      expect(read).toEqual(Object.fromEntries(Object.keys(held).map((what) => [what, again])));
    });

    test("is gone once the ledger holds nothing worth taking out", async () => {
      const empty: Array<[LedgerEntry[], FakePoolState?]> = [
        [[]],
        [[inPool({}), inBackstop(0n)]],
        [[inPool({ supply: 0n, collateral: 0n, liabilities: 0n })]],
        [[inPool({ supply: 9n })], { supply: { [USDC]: 9n } }],
      ];
      for (const [entries, state] of empty) {
        const { blockers } = await runOver(entries, state);
        expect(blockers.map((b) => b.code)).toEqual(["exit_position_gone"]);
      }
    });

    test("is one to read again when the SDK finds only dust and the ledger more", async () => {
      const { blockers } = await runOver([inPool({ supply: 10n })], { supply: { [USDC]: 9n } });
      expect(blockers.map((b) => b.code)).toEqual(["exit_read_failed"]);
    });

    test("is looked for on the ledger, and one the SDK does find is not", async () => {
      const kinds: Record<string, FakePoolState> = {
        supply: { supply: { [USDC]: 100n } },
        collateral: { collateral: { [USDC]: 100n } },
        debt: { liabilities: { [USDC]: 100n } },
        "backstop shares": { backstop: { shares: 1n } },
        "a locked withdrawal": { backstop: { queued: [{ amount: 1n, unlocksAt: NOW + DAY }] } },
        "an unlocked withdrawal": { backstop: { unlocked: 1n } },
        nothing: {},
      };
      const askedFor: string[] = [];
      for (const [what, state] of Object.entries(kinds)) {
        const server = rpc();
        const ask = spyOn(server, "getLedgerEntries");
        await runExitAdapter(blendExitAdapter(fakeBlendDeps(state)), supplyPosition(), ctx, {
          rpc: server,
          resolveCode: registry.resolveCode,
          isRegistryFresh: () => true,
        });
        const wanted = ledgerKeyId(inPool({}).key);
        if (ask.mock.calls.some((keys) => keys.some((k) => ledgerKeyId(k) === wanted))) {
          askedFor.push(what);
        }
      }
      expect(askedFor).toEqual(["nothing"]);
    });
  });

  test("every Blend pool position is this adapter's, the backstop deposit included", () => {
    const adapter = blendExitAdapter(fakeBlendDeps(SUPPLY_ONLY));
    expect(adapter.supports(supplyPosition({ isBackstop: true }))).toBe(true);
    expect(adapter.supports(supplyPosition())).toBe(true);
    expect(adapter.supports(borrowPosition())).toBe(true);
  });

  describe("BLND emissions", () => {
    // Reserve token ids: USDC bToken = 0 × 2 + 1, XLM dToken = 1 × 2.
    const EMISSIONS = { claimable: { 1: 30_000_000n, 2: 12_000_000n } };

    test("are claimed first, as their own call on the pool, naming every reserve token that owes some", async () => {
      const { result } = await run({ ...INDEBTED, emissions: EMISSIONS }, borrowPosition());
      expect(result.blockers).toEqual([]);
      expect(result.plan.map((s) => s.kind)).toEqual([
        "claim",
        "repay",
        "withdraw_collateral",
        "withdraw",
      ]);
      expect(result.plan[0]).toMatchObject({
        contract: POOL,
        function: "claim",
        asset: BLND,
        amount: "42000000",
        ceiling: "42000000",
        minReceived: [],
      });
      if (!result.next || result.next.build.source !== "local") throw new Error("local build");
      const call = invokeContractArgs(result.next.build.op);
      expect(call.functionName.toString()).toBe("claim");
      const [from, ids, to] = call.args;
      expect(Address.fromScVal(from!).toString()).toBe(ctx.account);
      expect(scValToNative(ids!)).toEqual([1, 2]);
      expect(Address.fromScVal(to!).toString()).toBe(ctx.account);
      expect(result.next.intent).toMatchObject({
        contract: POOL,
        function: "claim",
        args: [ctx.account, "1", "2", ctx.account],
        recipient: ctx.account,
      });
    });

    test("what accrued during the close itself is left with the pool; older emissions are claimed", async () => {
      // 100 base units per second: the window's worth is dust, one more is not.
      const rateScaled = 100n * 1_000_000n;
      const dust = await run({
        ...SUPPLY_ONLY,
        emissions: { claimable: { 1: 100n * REWARD_DUST_WINDOW_SECONDS }, rateScaled },
      });
      expect(dust.result.plan.map((s) => s.kind)).toEqual(["withdraw"]);
      const real = await run({
        ...SUPPLY_ONLY,
        emissions: { claimable: { 1: 100n * REWARD_DUST_WINDOW_SECONDS + 1n }, rateScaled },
      });
      expect(real.result.plan.map((s) => s.kind)).toEqual(["claim", "withdraw"]);
    });

    test("BLND is paid through its Stellar Asset Contract: without an authorized BLND trustline the exit blocks by name", async () => {
      const blocked = await run({ ...SUPPLY_ONLY, emissions: EMISSIONS }, supplyPosition(), {
        ...ctx,
        tokenBalances: { [USDC]: "500000000" },
      });
      expect(blocked.result.next).toBeNull();
      expect(blocked.result.blockers.map((b) => b.code)).toEqual([
        "blend_emissions_trustline_missing",
      ]);
      // Dust-sized emissions never ask for a trustline: they are left with the pool.
      const dust = await run(
        { ...SUPPLY_ONLY, emissions: { claimable: { 1: 1n }, rateScaled: 100n * 1_000_000n } },
        supplyPosition(),
        { ...ctx, tokenBalances: { [USDC]: "500000000" } }
      );
      expect(dust.result.plan.map((s) => s.kind)).toEqual(["withdraw"]);
    });

    test("nothing accrued, nothing claimed", async () => {
      const { result } = await run({ ...SUPPLY_ONLY, emissions: { claimable: {} } });
      expect(result.plan.map((s) => s.kind)).toEqual(["withdraw"]);
    });
  });

  describe("the backstop deposit", () => {
    // Once the close can carry the backstop's LP token, an unlocked withdrawal is a step.
    const carriesLp = { ...ctx, tokenBalances: { ...ctx.tokenBalances, [BACKSTOP_TOKEN]: "0" } };

    test("is read from the pool's backstop for the account, whatever position led here", async () => {
      const { deps } = await run(SUPPLY_ONLY);
      expect(deps.backstopCalls).toEqual([`${BACKSTOP}/${POOL}/${ctx.account}`]);
    });

    test("shares whose queue has run out are withdrawn from the backstop contract, after any repay", async () => {
      const { result } = await run(
        { ...INDEBTED, backstop: { unlocked: 5_000_000n } },
        supplyPosition({ isBackstop: true }),
        carriesLp,
        registryWithBackstop
      );
      expect(result.blockers).toEqual([]);
      expect(result.plan.map((s) => [s.kind, s.contract])).toEqual([
        ["repay", POOL],
        ["withdraw", BACKSTOP],
        ["withdraw_collateral", POOL],
        ["withdraw", POOL],
      ]);
      expect(result.plan[1]).toMatchObject({
        function: "withdraw",
        asset: BACKSTOP_TOKEN,
        amount: "5000000",
        ceiling: "5000000",
      });
    });

    test("unlocked shares pay out in the backstop's LP token; while the close cannot carry it, they block by name", async () => {
      const { result } = await run(
        { ...SUPPLY_ONLY, backstop: { unlocked: 5_000_000n } },
        supplyPosition({ isBackstop: true }),
        ctx,
        registryWithBackstop
      );
      expect(result.next).toBeNull();
      expect(result.blockers.map((b) => b.code)).toEqual(["backstop_token_unconvertible"]);
      expect(result.blockers[0]!.message).toContain("5000000 backstop shares");
    });

    test("BLND emissions accrued to the deposit block: the backstop's own claim would re-deposit them", async () => {
      const { result } = await run(
        { ...SUPPLY_ONLY, backstop: { emissions: 12_345n } },
        supplyPosition({ isBackstop: true }),
        ctx,
        registryWithBackstop
      );
      expect(result.next).toBeNull();
      expect(result.blockers.map((b) => b.code)).toEqual(["backstop_emissions_unclaimed"]);
      expect(result.blockers[0]!.message).toContain("12345 base units of BLND");
    });

    test("the backstop withdrawal names the account, the pool, and the unlocked amount", async () => {
      const { result } = await run(
        { backstop: { unlocked: 5_000_000n } },
        supplyPosition({ isBackstop: true }),
        carriesLp,
        registryWithBackstop
      );
      expect(result.plan.map((s) => s.kind)).toEqual(["withdraw"]);
      if (!result.next || result.next.build.source !== "local") throw new Error("local build");
      const call = invokeContractArgs(result.next.build.op);
      expect(Address.fromScAddress(call.contractAddress).toString()).toBe(BACKSTOP);
      expect(call.functionName.toString()).toBe("withdraw");
      const [from, pool, amount] = call.args;
      expect(Address.fromScVal(from!).toString()).toBe(ctx.account);
      expect(Address.fromScVal(pool!).toString()).toBe(POOL);
      expect(scValToNative(amount!)).toBe(5_000_000n);
      expect(result.next.intent.args).toEqual([ctx.account, POOL, "5000000"]);
    });

    test("a backstop step against a contract the registry does not know halts", async () => {
      const { result } = await run(
        { backstop: { unlocked: 5_000_000n } },
        supplyPosition({ isBackstop: true }),
        carriesLp,
        registry
      );
      expect(result.next).toBeNull();
      expect(result.blockers.map((b) => b.code)).toEqual(["exit_unknown_contract_version"]);
    });

    test("shares still cooling down block with the time left; nothing else is withdrawn meanwhile", async () => {
      const { result } = await run(
        {
          ...SUPPLY_ONLY,
          backstop: {
            queued: [
              { amount: 1_000_000n, unlocksAt: NOW + 2 * DAY + DAY / 2 },
              { amount: 2_000_000n, unlocksAt: NOW + 10 * DAY + DAY / 2 },
            ],
          },
        },
        supplyPosition({ isBackstop: true }),
        ctx,
        registryWithBackstop
      );
      expect(result.next).toBeNull();
      expect(result.blockers).toHaveLength(1);
      expect(result.blockers[0]!.code).toBe("backstop_withdrawal_cooling_down");
      expect(result.blockers[0]!.message).toContain("3000000 backstop shares");
      expect(result.blockers[0]!.message).toContain("unlocks in 11 days");
    });

    test("shares never queued block, naming the cooldown for the pool's version", async () => {
      const v2 = await run(
        { backstop: { shares: 7n } },
        supplyPosition({ isBackstop: true }),
        ctx,
        registryWithBackstop
      );
      expect(v2.result.blockers.map((b) => b.code)).toEqual(["backstop_withdrawal_not_queued"]);
      expect(v2.result.blockers[0]!.message).toContain("17 days");
      const v1 = await run(
        { version: Version.V1, backstop: { shares: 7n } },
        supplyPosition({ isBackstop: true }),
        ctx,
        registryKnowing(POOL, WASM_HASH, "blend", "pool", "testnet", "v1")
      );
      expect(v1.result.blockers[0]!.message).toContain("21 days");
    });

    test("a queued withdrawal that is only partly unlocked still waits for the rest, even at the very second it unlocks", async () => {
      const { result } = await run(
        {
          backstop: { unlocked: 1_000_000n, queued: [{ amount: 500n, unlocksAt: NOW }] },
        },
        supplyPosition({ isBackstop: true }),
        carriesLp,
        registryWithBackstop
      );
      expect(result.next).toBeNull();
      expect(result.blockers.map((b) => b.code)).toEqual(["backstop_withdrawal_cooling_down"]);
    });

    test("a backstop deposit that is gone, with nothing else in the pool, is 'gone'", async () => {
      const { result } = await run({}, supplyPosition({ isBackstop: true }));
      expect(result.blockers.map((b) => b.code)).toEqual(["exit_position_gone"]);
    });
  });

  test("buildStep encodes a single submit request the way the contract expects it", async () => {
    const { result } = await run(INDEBTED, borrowPosition());
    if (!result.next || result.next.build.source !== "local") {
      throw new Error("expected a local build");
    }
    const op = result.next.build.op;
    const invocation = invokeContractArgs(op);
    expect(Address.fromScAddress(invocation.contractAddress).toString()).toBe(POOL);
    expect(invocation.functionName.toString()).toBe("submit");

    const [from, spender, to, requests] = invocation.args;
    for (const who of [from, spender, to]) {
      expect(Address.fromScVal(who!).toString()).toBe(ctx.account);
    }
    const decoded: unknown = scValToNative(requests!);
    expect(decoded).toEqual([
      { request_type: RequestType.Repay, address: USDC, amount: BigInt(DEBT_ASK) },
    ]);
    expect(result.next.intent.args[0]).toBe("Repay");
    expect(result.next.intent.recipient).toBe(ctx.account);
  });

  test("the request type follows the step kind: collateral leaves via WithdrawCollateral, supply via Withdraw", async () => {
    const adapter = blendExitAdapter(fakeBlendDeps(INDEBTED));
    const live = await adapter.readLive(borrowPosition(), CODE, ctx, rpc());
    if (live.status !== "loaded") throw new Error("expected a loaded pool");
    const { steps } = adapter.plan(borrowPosition(), live, CODE, ctx);
    const types = steps.map((step) => {
      const built = adapter.buildStep(step, live, ctx);
      if (built.build.source !== "local") throw new Error("expected a local build");
      const requests = invokeContractArgs(built.build.op).args[3]!;
      const [request] = scValToNative(requests) as Array<{ request_type: number }>;
      return request!.request_type;
    });
    expect(types).toEqual([
      RequestType.Repay,
      RequestType.WithdrawCollateral,
      RequestType.Withdraw,
    ]);
  });

  test("the built operation carries no source of its own - the closing account signs", async () => {
    const { result } = await run(SUPPLY_ONLY);
    if (!result.next || result.next.build.source !== "local") {
      throw new Error("expected a local build");
    }
    expect(result.next.build.op.sourceAccount).toBeNull();
    expect(v1TransactionFromXdr(result.next.simulation.txXdr).operations).toHaveLength(1);
  });

  describe("the SDK's numbers, reduced", () => {
    const side = (over: Partial<EmissionSide> = {}): EmissionSide => ({
      id: 1,
      eps: 1_000_000n, // 0.1 BLND/s at 7 decimals
      epsDecimals: 7,
      expiration: 2_000_000_000,
      index: 5_000_000n,
      userIndex: 2_000_000n,
      accrued: 300n,
      balance: 10_000_000n, // 1 bToken at 7 decimals
      supply: 100_000_000n, // 10% of the token
      decimals: 7,
      ...over,
    });

    test("claimable emissions follow the SDK's arithmetic per side, rescaled to BLND base units", () => {
      // 1 × (5_000_000 − 2_000_000) / 10^7 = 0.3 → 3_000_000 base units... in 7-decimal integer
      // math: 10_000_000 × 3_000_000 / 10_000_000 = 3_000_000, plus 300 accrued.
      const { claimable, rateScaled } = emissionsFromSides([side()], 1_000_000_000);
      expect(claimable.get(1)).toBe(3_000_300n);
      // 0.1 BLND/s × 10% share = 0.01 BLND/s = 100_000 base units/s, scaled by 10^6.
      expect(rateScaled).toBe(100_000n * 1_000_000n);
    });

    test("a 14-decimal rate (V2) and a 6-decimal reserve rescale correctly; expired emissions have no rate", () => {
      const v2 = emissionsFromSides(
        [
          side({
            eps: 10n ** 13n,
            epsDecimals: 14,
            index: 3n * 10n ** 13n,
            userIndex: 0n,
            accrued: 0n,
          }),
        ],
        1_000_000_000
      );
      // 10_000_000 × 3×10^13 / 10^14 = 3_000_000 base units.
      expect(v2.claimable.get(1)).toBe(3_000_000n);
      expect(v2.rateScaled).toBe(100_000n * 1_000_000n);
      const sixDecimals = emissionsFromSides(
        [side({ decimals: 6, balance: 1_000_000n, supply: 10_000_000n, accrued: 0n })],
        1_000_000_000
      );
      // 1 token × 0.3 = 0.3 BLND → 3_000_000 base units once rescaled from 6 to 7 decimals.
      expect(sixDecimals.claimable.get(1)).toBe(3_000_000n);
      const expired = emissionsFromSides([side({ expiration: 999 })], 1_000_000_000);
      expect(expired.claimable.get(1)).toBe(3_000_300n);
      expect(expired.rateScaled).toBe(0n);
    });

    test("no emission data and no balance is nothing; a balance without data accrues from index zero", () => {
      expect(emissionsFromSides([side({ userIndex: null, balance: 0n })], 0).claimable.size).toBe(
        0
      );
      const fresh = emissionsFromSides([side({ userIndex: null, accrued: 0n })], 0);
      expect(fresh.claimable.get(1)).toBe(5_000_000n);
    });

    test("malformed inputs throw rather than mis-count: bad decimals, negative amounts, a receding index", () => {
      expect(() => emissionsFromSides([side({ epsDecimals: -1 })], 0)).toThrow();
      expect(() => emissionsFromSides([side({ decimals: 1.5 })], 0)).toThrow();
      expect(() => emissionsFromSides([side({ balance: -1n })], 0)).toThrow();
      expect(() => emissionsFromSides([side({ index: 1n, userIndex: 2n })], 0)).toThrow();
    });

    test("the backstop readout keeps the SDK's split of locked and unlocked queue entries, and estimates the deposit's emissions", () => {
      const view = backstopViewFrom({
        backstopId: BACKSTOP,
        config: { backstopTkn: BACKSTOP_TOKEN, blndTkn: BLND },
        balance: {
          shares: 20_000_000n,
          q4w: [{ amount: 5n, exp: 1_800_000_000n }],
          unlockedQ4W: 7n,
        },
        userEmissions: { index: 1_000_000n, accrued: 10n },
        poolEmissions: { index: 1_500_000n, epsDecimals: 7 },
      });
      expect(view).toMatchObject({
        contract: BACKSTOP,
        backstopToken: BACKSTOP_TOKEN,
        blndToken: BLND,
        shares: 20_000_000n,
        queued: [{ amount: 5n, unlocksAt: 1_800_000_000 }],
        unlocked: 7n,
        // 2 shares × 0.05 index delta = 0.1 BLND, plus 10 accrued.
        emissions: 1_000_010n,
      });
      const none = backstopViewFrom({
        backstopId: BACKSTOP,
        config: { backstopTkn: BACKSTOP_TOKEN, blndTkn: BLND },
        balance: { shares: 0n, q4w: [], unlockedQ4W: 0n },
        userEmissions: undefined,
        poolEmissions: { index: 9n, epsDecimals: 7 },
      });
      expect(none.emissions).toBe(0n);
    });
  });
});
