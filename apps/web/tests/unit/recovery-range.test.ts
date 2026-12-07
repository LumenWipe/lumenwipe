import { expect, test } from "bun:test";
import type { PlanResponse } from "@lumenwipe/sdk";
import { classicFloorFromQuote } from "@/lib/api/close-decisions";
import { recoveryRange } from "@/lib/plan/expected-receive";
import { BASE_FEE_STROOPS } from "@/config/constants";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { planEstimate } from "./fixtures/fresh-plan";
import { freshAccount } from "./fixtures/account";

const SOURCE = "GSOURCE0000000000000000000000000000000000000000000000000";
const TOKEN = "CTOKEN00000000000000000000000000000000000000000000000000";
const BALANCE = BigInt(125_000_000); // 12.5 XLM
const PLAN_FEE = BigInt(500);
const FEE = PLAN_FEE + BigInt(BASE_FEE_STROOPS);
const LOW = BALANCE - FEE;

type DecisionPoint = PlanResponse["decisionPoints"][number];

function plan(over: Partial<PlanResponse> = {}): PlanResponse {
  return {
    planHash: "h",
    status: "ready",
    steps: [],
    decisionPoints: [],
    blockers: [],
    estimate: planEstimate(PLAN_FEE.toString(), "3"),
    execution: { estimatedTransactionCount: null, transactions: [] },
    ...over,
  };
}

const classic = (asset: string, quote?: Record<string, string>): DecisionPoint => ({
  id: `asset:${asset}`,
  type: "asset_disposition",
  subject: { kind: "classic_asset", asset, balance: "5", ...(quote ? { quote } : {}) },
  options: [{ id: "convert_to_xlm" }, { id: "transfer" }],
  default: "",
  required: true,
});

const noRoute = (asset: string): DecisionPoint => ({
  id: `asset:${asset}`,
  type: "asset_disposition",
  subject: { kind: "classic_asset", asset, balance: "5" },
  options: [{ id: "transfer" }],
  default: "",
  required: true,
});

const token: DecisionPoint = {
  id: `asset:${TOKEN}`,
  type: "asset_disposition",
  subject: {
    kind: "soroban_token",
    contract: TOKEN,
    symbol: "TKN",
    decimals: 7,
    balance: "10000000",
    quote: { amountOut: "31000000", minAmountOut: "30000000", provider: "soroswap" },
  },
  options: [{ id: "convert_to_xlm" }, { id: "transfer" }],
  default: "",
  required: true,
};

const claim = (
  balanceId: string,
  options: string[],
  currentlyClaimable = true,
  amount = "5.0000000"
): DecisionPoint => ({
  id: `claim:${balanceId}`,
  type: "claimable_balance",
  subject: {
    kind: "claimable_balance",
    balanceId,
    asset: "native",
    amount,
    currentlyClaimable,
    predicate: { type: "unconditional" },
  },
  options: options.map((id) => ({ id })),
  default: "",
  required: true,
});

const account = freshAccount(SOURCE);

test("with nothing to convert the range is one figure: the balance less the fees", () => {
  const range = recoveryRange(account, plan());
  expect(range).toEqual({
    lowStroops: LOW.toString(),
    highStroops: LOW.toString(),
    feeStroops: FEE.toString(),
    convertedAssets: 0,
    unquotedSwaps: 0,
    unconvertibleAssets: 0,
    leavesOutDefiExits: false,
    blockers: 0,
  });
});

test("both figures add the XLM a pool withdrawal pays in, at its minimum", () => {
  const range = recoveryRange(
    freshAccount(SOURCE, {
      poolShares: [
        {
          poolId: "ab".repeat(32),
          balance: "10.0000000",
          pool: {
            assetA: "native",
            assetB: "USDC:GISSUER",
            fee: 30,
            reserveA: "10000000000",
            reserveB: "5000000000",
            totalShares: "1000000000",
          },
        },
      ],
    }),
    plan()
  )!;
  expect(range.lowStroops).toBe((LOW + BigInt(990_000_000)).toString());
  expect(range.highStroops).toBe(range.lowStroops);
});

test("the high figure adds each conversion's floor and the claimable XLM; the low adds neither", () => {
  const range = recoveryRange(
    account,
    plan({
      decisionPoints: [
        classic("USDC:GISSUER", { estimatedReceive: "21000000", minAmountOut: "20000000" }),
        token,
        classic("NOQ:GISSUER"),
        noRoute("ART:GISSUER"),
        claim("bal1", ["claim", "forfeit"]),
        // Offered only as forfeit: the close leaves it, so it is not counted.
        claim("bal2", ["forfeit"], true, "3.0000000"),
        claim("bal3", ["claim", "forfeit"], false),
      ],
    })
  )!;
  const swaps = BigInt(classicFloorFromQuote("20000000")) + BigInt(30_000_000);
  expect(range.lowStroops).toBe(LOW.toString());
  expect(range.highStroops).toBe((LOW + swaps + BigInt(50_000_000)).toString());
  expect(range.convertedAssets).toBe(3);
  expect(range.unquotedSwaps).toBe(1);
  expect(range.unconvertibleAssets).toBe(1);
});

test("a blocked account counts only the blockers that stop a close", () => {
  const range = recoveryRange(
    account,
    plan({
      status: "blocked",
      blockers: [
        { code: "issuer_has_supply", message: "x" },
        { code: "route_lookup_unavailable", message: "x" },
        { code: "claimable_balance_unclaimable", message: "x" },
        { code: "defi_position_left_behind", message: "x" },
      ],
    })
  )!;
  expect(range.blockers).toBe(2);
  expect(range.lowStroops).toBe(LOW.toString());
});

test("DeFi positions are flagged as not counted", () => {
  const defi = emptyDefiPositionsResult(SOURCE);
  const withPosition = freshAccount(SOURCE, {
    defiPositions: { ...defi, positions: [{} as never] },
  });
  expect(recoveryRange(withPosition, plan())!.leavesOutDefiExits).toBe(true);
});

test("an exit's XLM counts in both figures and its swapped asset only in the high one", () => {
  const USDC = "USDC:GISSUER";
  const POOL = "CPHOENIX000000000000000000000000000000000000000000000000";
  const defi = emptyDefiPositionsResult(SOURCE);
  const withPosition = freshAccount(SOURCE, {
    defiPositions: { ...defi, positions: [{} as never] },
  });
  const held = { estimatedReceive: "21000000", minAmountOut: "20000000" };
  const after = { estimatedReceive: "130000000", minAmountOut: "120000000" };
  const range = recoveryRange(
    withPosition,
    plan({
      decisionPoints: [classic(USDC, held)],
      estimate: {
        ...planEstimate(PLAN_FEE.toString(), "3"),
        exitPayouts: {
          targets: [
            {
              protocol: "phoenix",
              contract: POOL,
              parts: [
                { asset: "native", stroops: "57213000" },
                { asset: USDC, stroops: "7303000" },
              ],
            },
          ],
          quotes: { [USDC]: after },
        },
      },
    })
  )!;
  expect(range.lowStroops).toBe((LOW + BigInt(57_213_000)).toString());
  expect(range.highStroops).toBe(
    (LOW + BigInt(57_213_000) + BigInt(classicFloorFromQuote(after.minAmountOut))).toString()
  );
  expect(range.leavesOutDefiExits).toBe(false);
});

test("a plan with no usable fee yields no figure at all", () => {
  expect(
    recoveryRange(
      account,
      plan({
        estimate: {
          feeStroops: "",
          freedReserveXlm: "0",
          feeParts: { classicStroops: "0", sorobanSimulatedStroops: "0", sorobanBoundStroops: "0" },
        },
      })
    )
  ).toBeNull();
});

test("a balance below the fees is never shown as a negative figure", () => {
  const poor = freshAccount(SOURCE, { nativeBalanceLumens: "0.0000100" });
  const range = recoveryRange(poor, plan())!;
  expect(range.lowStroops).toBe("0");
  expect(range.highStroops).toBe("0");
});
