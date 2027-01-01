/**
 * The Aquarius exit adapter under the shared invariant harness, plus what is specific to a pool:
 * rewards claimed before the withdrawal (and what stops them), floors per token in the pool's own
 * order, the trustline prerequisite for classic assets, and the two calls the steps become.
 */
import { describe, expect, test } from "bun:test";
import {
  Address,
  TransactionBuilder,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import type { AquariusLpPosition } from "@lumenwipe/types";
import { EXIT_POSITION_GONE, aquariusExitAdapter, runExitAdapter } from "@/lib/defi-exits";
import { promoteRewardKeys } from "@/lib/defi-exits/aquarius";
import { REWARD_DUST_WINDOW_SECONDS } from "@/lib/defi-exits/reward-dust";
import {
  createContractRegistryLookup,
  validateContractRegistry,
  type ContractRegistryEntry,
  type ContractRegistryLookup,
} from "@/lib/contract-registry";
import {
  burnAsked,
  describeExitAdapterInvariants,
  describeExitAuthorizations,
  harnessContext,
} from "./fixtures/exit-adapter-harness";
import {
  AQUA_SAC,
  AQ_CONCENTRATED_HASH,
  AQ_CONSTANT_HASH,
  AQ_RELEASE_OWNER,
  AQ_STABLE_HASH,
  POOL,
  SHARE_TOKEN,
  SOROBAN_TOKEN,
  USDC_SAC,
  XLM_SAC,
  dataKey,
  fakeAquariusRpc,
  randomAccount,
  sameperiodFootprint,
  type FakeAquariusOptions,
} from "./fixtures/fake-aquarius-pool";
import { invokeContractArgs, v1TransactionFromXdr } from "../support/v1-transaction";
import { restoredIndexes } from "./fixtures/entry-archival";

const ACCOUNT = randomAccount();
const SHARES = 100_000_000n; // 10% of the 1_000_000_000 total: 10% of each reserve
const RESERVES = [1_000_000_000n, 2_000_000_000n]; // 100 XLM, 200 USDC

function entry(over: Partial<ContractRegistryEntry>): ContractRegistryEntry {
  return {
    network: "testnet",
    protocol: "aquarius",
    kind: "pool",
    address: POOL,
    wasmHash: AQ_CONSTANT_HASH,
    executableOwner: AQ_RELEASE_OWNER,
    executableTag: "amm.constant",
    version: "constant_product",
    label: "test",
    verifiedLive: true,
    ...over,
  };
}

function registry(entries: ContractRegistryEntry[]): ContractRegistryLookup {
  return createContractRegistryLookup(
    validateContractRegistry({
      version: "test",
      lastVerified: "2026-09-01",
      validUntil: "2026-12-01",
      source: "aquarius adapter test",
      entries,
    })
  );
}

const KNOWN = registry([
  entry({}),
  entry({
    address: "CDDLEQE6CPQGIK3RU4MK5CX2IAWN6CXWNJ2C3VOXV4FOVF3BBQFVZDIC",
    wasmHash: AQ_STABLE_HASH,
    executableTag: "amm.stable",
    version: "stable",
  }),
  entry({
    address: "CCS6EFFKPQWG5SKMMYL4UQIXVYVDNIXAPHKHUM7IGJVN7QIAWXD2L7TO",
    wasmHash: AQ_CONCENTRATED_HASH,
    executableTag: "amm.concentrated",
    version: "concentrated",
  }),
]);

/** Detection overstates on purpose: the harness checks that amounts come from the live read. */
const position: AquariusLpPosition = {
  protocol: "aquarius",
  positionType: "lp",
  contractAddress: POOL,
  shareAmount: (SHARES * 3n).toString(),
  usdValue: null,
  tokens: [XLM_SAC, USDC_SAC],
  shareToken: SHARE_TOKEN,
  poolType: "constant_product",
};

const adapter = aquariusExitAdapter();

function rpc(over: Partial<FakeAquariusOptions> = {}) {
  return fakeAquariusRpc({ account: ACCOUNT, reserves: RESERVES, shares: SHARES, ...over });
}

// The account holds USDC and AQUA trustlines (their SACs appear in tokenBalances); XLM needs none.
const ctx = harnessContext({
  account: ACCOUNT,
  tokenBalances: { [XLM_SAC]: "50000000", [USDC_SAC]: "0", [AQUA_SAC]: "0" },
});

describeExitAuthorizations("aquarius pool", ctx, [
  {
    adapter,
    position,
    rpc: rpc(),
    registry: KNOWN,
    kind: "lp_withdraw",
    payment: burnAsked(SHARE_TOKEN, ACCOUNT, SHARES),
  },
  { adapter, position, rpc: rpc({ reward: 42n }), registry: KNOWN, kind: "claim", payment: null },
]);

describeExitAdapterInvariants("aquarius constant-product pool", {
  adapter,
  healthy: {
    position,
    rpc: rpc(),
    registry: KNOWN,
    detectedAmount: position.shareAmount,
    liveCeiling: { [POOL]: SHARES.toString() },
  },
  simulationFails: { position, rpc: rpc({ simulation: "error" }), registry: KNOWN },
  archived: (archival) => ({ position, rpc: rpc({ archival }), registry: KNOWN }),
  simulationNeedsRestore: { position, rpc: rpc({ simulation: "restore" }), registry: KNOWN },
  blocked: [
    {
      name: "the pool's code is not one the registry verified",
      position,
      rpc: rpc({ poolHash: "1".repeat(64) }),
      registry: KNOWN,
      expectCodes: ["exit_unknown_contract_version"],
    },
    {
      name: "a classic asset with no trustline on the account",
      position,
      rpc: rpc(),
      registry: KNOWN,
      ctx: { tokenBalances: { [XLM_SAC]: "50000000", [AQUA_SAC]: "0" } },
      expectCodes: ["aquarius_trustline_missing"],
    },
    {
      name: "shares worth less than one base unit of a reserve",
      position,
      rpc: rpc({ shares: 1n, reserves: [1_000_000_000n, 5n] }),
      registry: KNOWN,
      expectCodes: ["aquarius_position_too_small"],
    },
    {
      name: "accrued rewards while the pool's claiming is paused",
      position,
      rpc: rpc({ reward: 42n, claimKilled: true }),
      registry: KNOWN,
      expectCodes: ["aquarius_rewards_claim_paused"],
    },
    {
      name: "accrued rewards with no AQUA trustline to receive them",
      position,
      rpc: rpc({ reward: 42n }),
      registry: KNOWN,
      ctx: { tokenBalances: { [XLM_SAC]: "50000000", [USDC_SAC]: "0" } },
      expectCodes: ["aquarius_reward_trustline_missing"],
    },
  ],
  ctx,
});

async function run(over: Partial<FakeAquariusOptions> = {}, ctxOver: Partial<typeof ctx> = {}) {
  return runExitAdapter(
    adapter,
    position,
    { ...ctx, ...ctxOver },
    {
      rpc: rpc(over),
      resolveCode: KNOWN.resolveCode,
      isRegistryFresh: () => true,
    }
  );
}

describe("aquarius exit adapter", () => {
  test("plans one withdrawal of every share with a floor per token, in the pool's own order", async () => {
    const result = await run();
    expect(result.blockers).toEqual([]);
    expect(result.plan.map((s) => s.kind)).toEqual(["lp_withdraw"]);
    const step = result.plan[0]!;
    expect(step).toMatchObject({
      contract: POOL,
      function: "withdraw",
      asset: POOL,
      amount: SHARES.toString(),
      ceiling: SHARES.toString(),
    });
    // 10% of 100 XLM less 0.5% = 9.95 XLM; 10% of 200 USDC less 0.5% = 19.9 USDC.
    expect(step.minReceived).toEqual([
      { asset: XLM_SAC, amount: "99500000" },
      { asset: USDC_SAC, amount: "199000000" },
    ]);
  });

  test("accrued rewards are claimed first, as their own step, and the withdrawal follows", async () => {
    const result = await run({ reward: 4_200n });
    expect(result.blockers).toEqual([]);
    expect(result.plan.map((s) => s.kind)).toEqual(["claim", "lp_withdraw"]);
    expect(result.plan[0]).toMatchObject({
      contract: POOL,
      function: "claim",
      asset: AQUA_SAC,
      amount: "4200",
      ceiling: "4200",
      minReceived: [],
    });
    // Only the first step is built this round; the claim call names just the account.
    expect(result.next?.step.kind).toBe("claim");
    expect(result.next?.intent.args).toEqual([ACCOUNT]);
  });

  test("the built withdrawal names the account, every share, and one floor per token as u128", async () => {
    const result = await run();
    const call = invokeContractArgs(
      v1TransactionFromXdr(result.next!.simulation.txXdr).operations[0]!
    );
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(POOL);
    expect(call.functionName.toString()).toBe("withdraw");
    const args = call.args.map((a) => scValToNative(a) as unknown);
    expect(args).toEqual([ACCOUNT, SHARES, [99_500_000n, 199_000_000n]]);
    expect(result.next!.intent.args).toEqual([ACCOUNT, SHARES.toString(), "99500000", "199000000"]);
  });

  test("a stableswap pool is read from its Tokens and Reserves vectors", async () => {
    const stable = registry([
      entry({ wasmHash: AQ_STABLE_HASH, executableTag: "amm.stable", version: "stable" }),
    ]);
    const result = await runExitAdapter(adapter, position, ctx, {
      rpc: rpc({ layout: "stable", poolHash: AQ_STABLE_HASH, poolTag: "amm.stable" }),
      resolveCode: stable.resolveCode,
      isRegistryFresh: () => true,
    });
    expect(result.blockers).toEqual([]);
    expect(result.plan[0]!.minReceived.map((m) => m.amount)).toEqual(["99500000", "199000000"]);
  });

  test("shares already withdrawn and nothing to claim is 'gone'; shares gone but rewards left claims only", async () => {
    const gone = await run({ shares: 0n });
    expect(gone.next).toBeNull();
    expect(gone.blockers.map((b) => b.code)).toEqual([EXIT_POSITION_GONE]);
    const rewardsOnly = await run({ shares: 0n, reward: 7n });
    expect(rewardsOnly.blockers).toEqual([]);
    expect(rewardsOnly.plan.map((s) => s.kind)).toEqual(["claim"]);
  });

  test("a share entry absent from the ledger blocks - it is not a zero", async () => {
    const result = await run({ balanceMissing: true });
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["aquarius_shares_unreadable"]);
  });

  test("rewards that cannot be read block rather than risk losing them in the merge", async () => {
    const result = await run({ rewardReadFails: true });
    expect(result.blockers.map((b) => b.code)).toEqual(["aquarius_rewards_unreadable"]);
    const incomplete = await run({ rewardsInfoIncomplete: true, reward: 5n });
    expect(incomplete.blockers.map((b) => b.code)).toEqual(["aquarius_rewards_unreadable"]);
  });

  describe("with active emissions, a claim is planned only for rewards older than the close itself", () => {
    // 10% of the pool at 1_000 base units per second pool-wide: the position accrues 100/s.
    const EMISSIONS = 1_000n;
    const perSecond = 100n;

    test("what accrued within the window is left to the withdrawal - the next round would only find it again", async () => {
      const result = await run({
        emissionsPerSecond: EMISSIONS,
        reward: perSecond * REWARD_DUST_WINDOW_SECONDS,
      });
      expect(result.blockers).toEqual([]);
      expect(result.plan.map((s) => s.kind)).toEqual(["lp_withdraw"]);
    });

    test("anything older is claimed first", async () => {
      const result = await run({
        emissionsPerSecond: EMISSIONS,
        reward: perSecond * REWARD_DUST_WINDOW_SECONDS + 1n,
      });
      expect(result.plan.map((s) => s.kind)).toEqual(["claim", "lp_withdraw"]);
    });

    test("once emissions have expired nothing accrues any more, so any reward is claimed", async () => {
      const result = await run({
        emissionsPerSecond: EMISSIONS,
        emissionsExpired: true,
        reward: 1n,
      });
      expect(result.plan.map((s) => s.kind)).toEqual(["claim", "lp_withdraw"]);
    });

    test("a paused claim or a missing AQUA trustline blocks only for rewards worth claiming", async () => {
      const dust = { emissionsPerSecond: EMISSIONS, reward: 1n, claimKilled: true };
      expect((await run(dust)).plan.map((s) => s.kind)).toEqual(["lp_withdraw"]);
      const real = { emissionsPerSecond: EMISSIONS, reward: 10n ** 9n, claimKilled: true };
      expect((await run(real)).blockers.map((b) => b.code)).toEqual([
        "aquarius_rewards_claim_paused",
      ]);
    });
  });

  test("a pool reporting fewer shares in total than the account holds cannot be valued", async () => {
    const result = await run({ shares: 2_000_000_000n, totalShares: 1_000_000_000n });
    expect(result.next).toBeNull();
    expect(result.blockers.map((b) => b.code)).toEqual(["aquarius_pool_unreadable"]);
  });

  test("a pool whose token is also the reward token (XLM/AQUA) reads and plans normally", async () => {
    const result = await runExitAdapter(
      adapter,
      position,
      { ...ctx, tokenBalances: { [XLM_SAC]: "1", [AQUA_SAC]: "0" } },
      {
        rpc: rpc({ tokens: [XLM_SAC, AQUA_SAC], reward: 5n }),
        resolveCode: KNOWN.resolveCode,
        isRegistryFresh: () => true,
      }
    );
    expect(result.blockers).toEqual([]);
    expect(result.plan.map((s) => s.kind)).toEqual(["claim", "lp_withdraw"]);
  });

  test("a Soroban-native pool token needs no trustline", async () => {
    const result = await runExitAdapter(
      adapter,
      position,
      { ...ctx, tokenBalances: { [XLM_SAC]: "1", [AQUA_SAC]: "0" } },
      {
        rpc: rpc({ tokens: [XLM_SAC, SOROBAN_TOKEN], stellarAssets: [XLM_SAC, AQUA_SAC] }),
        resolveCode: KNOWN.resolveCode,
        isRegistryFresh: () => true,
      }
    );
    expect(result.blockers).toEqual([]);
    expect(result.plan[0]!.minReceived[1]!.asset).toBe(SOROBAN_TOKEN);
  });

  test("a concentrated pool, and a contract registered as something other than a pool, are refused by name", async () => {
    const concentrated = await runExitAdapter(adapter, position, ctx, {
      rpc: rpc({ poolHash: AQ_CONCENTRATED_HASH, poolTag: "amm.concentrated" }),
      resolveCode: KNOWN.resolveCode,
      isRegistryFresh: () => true,
    });
    expect(concentrated.blockers.map((b) => b.code)).toEqual(["aquarius_pool_type_unsupported"]);
    expect(concentrated.leaveEligible).toBe(true);

    const asRouter = registry([entry({ kind: "router" })]);
    const notPool = await runExitAdapter(adapter, position, ctx, {
      rpc: rpc(),
      resolveCode: asRouter.resolveCode,
      isRegistryFresh: () => true,
    });
    expect(notPool.blockers.map((b) => b.code)).toEqual(["aquarius_contract_not_pool"]);
  });

  test("a pool with no instance on the ledger is stopped by the registry gate", async () => {
    const result = await run({ poolMissing: true });
    expect(result.blockers.map((b) => b.code)).toEqual(["exit_contract_unresolvable"]);
  });

  describe("a pool on a shared release (CAP-85) passes the gate only as the registry pins it", () => {
    const OTHER_OWNER = Address.contract(Buffer.alloc(32, 0x33)).toString();
    const codes = async (over: Partial<FakeAquariusOptions>) =>
      (await run(over)).blockers.map((b) => b.code);

    test("the pinned owner and tag naming the pinned hash plans the exit", async () => {
      expect(await codes({})).toEqual([]);
    });

    test("another owner's tag naming the same hash is unknown code", async () => {
      expect(await codes({ poolOwner: OTHER_OWNER })).toEqual(["exit_unknown_contract_version"]);
    });

    test("another tag of the pinned owner naming the same hash is unknown code", async () => {
      expect(await codes({ poolTag: "amm.stable" })).toEqual(["exit_unknown_contract_version"]);
    });

    test("the pinned tag repointed at other code is unknown code", async () => {
      expect(await codes({ poolHash: "2".repeat(64) })).toEqual(["exit_unknown_contract_version"]);
    });

    test("a tag entry missing from the ledger leaves the pool's code unresolvable", async () => {
      expect(await codes({ poolTagMissing: true })).toEqual(["exit_contract_unresolvable"]);
    });

    test("the pinned hash carried inline, without the pinned reference, is unknown code", async () => {
      expect(await codes({ poolCode: "wasm" })).toEqual(["exit_unknown_contract_version"]);
    });

    test("a shared-release pool against an entry that pins no reference is unknown code", async () => {
      const unpinned = registry([entry({ executableOwner: undefined, executableTag: undefined })]);
      const result = await runExitAdapter(adapter, position, ctx, {
        rpc: rpc(),
        resolveCode: unpinned.resolveCode,
        isRegistryFresh: () => true,
      });
      expect(result.blockers.map((b) => b.code)).toEqual(["exit_unknown_contract_version"]);
    });
  });

  test("an exit is planned at every step of a pool's move to the release its protocol announced", async () => {
    const NEW_HASH = "4".repeat(64);
    const moving = registry([
      entry({
        executableOwner: undefined,
        executableTag: undefined,
        announcedWasmHash: NEW_HASH,
        announcedVerifiedBy: "what was run",
        announcedExecutableOwner: AQ_RELEASE_OWNER,
        announcedExecutableTag: "amm.constant",
      }),
      entry({
        kind: "executable-owner",
        address: AQ_RELEASE_OWNER,
        wasmHash: "5".repeat(64),
        executableOwner: undefined,
        executableTag: undefined,
        version: "v1",
      }),
    ]);
    const codes = async (over: Partial<FakeAquariusOptions>) => {
      const result = await runExitAdapter(adapter, position, ctx, {
        rpc: rpc(over),
        resolveCode: moving.resolveCode,
        isRegistryFresh: () => true,
      });
      return result.blockers.map((b) => b.code);
    };
    expect(await codes({ poolCode: "wasm" })).toEqual([]);
    expect(await codes({ poolCode: "wasm", poolHash: NEW_HASH })).toEqual([]);
    expect(await codes({ poolHash: NEW_HASH })).toEqual([]);
    expect(await codes({ poolHash: "2".repeat(64) })).toEqual(["exit_unknown_contract_version"]);
    expect(await codes({ poolHash: NEW_HASH, poolTag: "amm.stable" })).toEqual([
      "exit_unknown_contract_version",
    ]);
  });

  describe("footprint hardening: the account's reward keys are offered read-write", () => {
    // Two reward gauges (any contract ids will do; the real ones are one per pool and period).
    const GAUGES = [
      Address.contract(Buffer.alloc(32, 0x11)).toString(),
      Address.contract(Buffer.alloc(32, 0x22)).toString(),
    ];
    const rewardKey = (gauge: string, who: string) =>
      dataKey(gauge, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("UserRewardData"), addr(who)]));
    const addr = (a: string) => new Address(a).toScVal();
    const footprintOf = (txXdr: string) => {
      const tx = v1TransactionFromXdr(txXdr);
      if (tx.ext.type !== "sorobanData") throw new Error("no soroban data");
      const data = tx.ext.sorobanData;
      const b64 = (k: xdr.LedgerKey) => k.toXdr("base64");
      return {
        readOnly: data.resources.footprint.readOnly.map(b64),
        readWrite: data.resources.footprint.readWrite.map(b64),
        writeBytes: data.resources.writeBytes,
        resourceFee: data.resourceFee,
        fee: tx.fee,
      };
    };

    test("the offered withdrawal moves every gauge's per-account reward key from read-only to read-write, and nothing else", async () => {
      const result = await run({ rewardGauges: GAUGES });
      expect(result.blockers).toEqual([]);
      const offered = footprintOf(result.next!.simulation.txXdr);
      const before = sameperiodFootprint(ACCOUNT, GAUGES);
      for (const gauge of GAUGES) {
        const key = rewardKey(gauge, ACCOUNT).toXdr("base64");
        expect(offered.readOnly).not.toContain(key);
        expect(offered.readWrite).toContain(key);
      }
      // The pool instance, a stranger's reward data, and the account's XLM balance stay read-only;
      // the share balance was already writable.
      const promoted = new Set(GAUGES.map((g) => rewardKey(g, ACCOUNT).toXdr("base64")));
      expect(offered.readOnly).toEqual(
        before.readOnly.map((k) => k.toXdr("base64")).filter((k) => !promoted.has(k))
      );
      expect(offered.readWrite.slice(0, 1)).toEqual(before.readWrite.map((k) => k.toXdr("base64")));
      expect(offered.readWrite).toHaveLength(3);
    });

    test("the declared write capacity and the resource fee grow per promoted key, and the total fee follows", async () => {
      const result = await run({ rewardGauges: GAUGES });
      const offered = footprintOf(result.next!.simulation.txXdr);
      expect(offered.writeBytes).toBe(300 + 2 * 512);
      expect(offered.resourceFee).toBe(12_345n + 2n * 300_000n);
      // The inclusion fee is untouched: total = inclusion + resource fee, before and after.
      const untouched = footprintOf((await run()).next!.simulation.txXdr);
      expect(BigInt(offered.fee) - offered.resourceFee).toBe(
        BigInt(untouched.fee) - untouched.resourceFee
      );
      expect(untouched.writeBytes).toBe(300);
    });

    test("a reward key the simulation already has read-write is not listed twice", async () => {
      const result = await run({ rewardGauges: GAUGES });
      const offered = footprintOf(result.next!.simulation.txXdr);
      const key = rewardKey(GAUGES[0]!, ACCOUNT).toXdr("base64");
      expect(offered.readWrite.filter((k) => k === key)).toHaveLength(1);
      // Promoting again finds nothing left to move.
      const tx = TransactionBuilder.fromXdr(
        result.next!.simulation.txXdr,
        "Test SDF Network ; September 2015"
      ) as Transaction;
      expect(promoteRewardKeys(tx, ACCOUNT)).toBe(tx);
    });

    test("with no reward key of the account's in the read-only set, the transaction is returned as is", async () => {
      const result = await run();
      const tx = TransactionBuilder.fromXdr(
        result.next!.simulation.txXdr,
        "Test SDF Network ; September 2015"
      ) as Transaction;
      expect(promoteRewardKeys(tx, ACCOUNT)).toBe(tx);
      const claimed = footprintOf(result.next!.simulation.txXdr);
      expect(claimed.readOnly).toEqual([]);
    });

    test("an automatic restore of the share balance survives the promotion: its index still names that entry", async () => {
      const result = await run({ rewardGauges: GAUGES, simulation: "autoRestore" });
      expect(result.blockers).toEqual([]);
      const txXdr = result.next!.simulation.txXdr;
      expect(restoredIndexes(txXdr)).toEqual([0]);
      const offered = footprintOf(txXdr);
      expect(offered.readWrite[0]).toBe(
        sameperiodFootprint(ACCOUNT, GAUGES).readWrite[0]!.toXdr("base64")
      );
      expect(offered.readWrite).toHaveLength(3);
    });

    test("the hardened transaction still passes the runner's intent, auth, and fee checks - the call itself is unchanged", async () => {
      const result = await run({ rewardGauges: GAUGES, reward: 9n });
      expect(result.blockers).toEqual([]);
      expect(result.next?.step.kind).toBe("claim");
      expect(result.next?.intent.args).toEqual([ACCOUNT]);
      // The simulation's authorization tree (the account's own credentials, through to the share
      // token's burn on a withdrawal) travels with the offered bytes.
      const withdraw = await run({ rewardGauges: GAUGES });
      const body = v1TransactionFromXdr(withdraw.next!.simulation.txXdr).operations[0]!.body;
      if (body.type !== "invokeHostFunction") throw new Error("not an invoke host function op");
      const op = body.invokeHostFunctionOp;
      expect(op.auth).toHaveLength(1);
      expect(op.auth[0]!.rootInvocation.subInvocations).toHaveLength(1);
    });
  });
});
