import { expect, test } from "bun:test";
import type { DefiPosition } from "@/types/account";
import {
  describeDefiPosition,
  formatPositionAmount,
  positionContracts,
} from "@/lib/plan/describe-position";

const POOL = "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const XLM = { symbol: "XLM", decimals: 7, usdPrice: null, priceSource: null };

const supply: DefiPosition = {
  protocol: "blend",
  positionType: "supply",
  contractAddress: POOL,
  assetAddress: XLM_SAC,
  bTokenAmount: "99000000",
  usdValue: null,
};

test("names the asset from the enrichment map, and falls back to a short contract id without it", () => {
  expect(describeDefiPosition(supply, { [XLM_SAC]: XLM }, "en")).toBe("Blend supply · XLM");
  expect(describeDefiPosition(supply, {}, "en")).toBe(
    `Blend supply · ${XLM_SAC.slice(0, 8)}…${XLM_SAC.slice(-8)}`
  );
});

test("a backstop deposit says so, and a borrow is a borrow", () => {
  expect(describeDefiPosition({ ...supply, isBackstop: true }, {}, "en")).toContain("(backstop)");
  const borrow: DefiPosition = {
    protocol: "blend",
    positionType: "borrow",
    contractAddress: POOL,
    assetAddress: XLM_SAC,
    dTokenAmount: "1",
    usdValue: null,
  };
  expect(describeDefiPosition(borrow, { [XLM_SAC]: XLM }, "en")).toBe("Blend borrow · XLM");
});

test("LP, stake, and vault positions each read as what they are", () => {
  const lp: DefiPosition = {
    protocol: "soroswap",
    positionType: "lp",
    contractAddress: POOL,
    shareAmount: "42",
    usdValue: null,
  };
  const stake: DefiPosition = {
    protocol: "phoenix",
    positionType: "stake",
    contractAddress: POOL,
    stakedAmount: "7",
    stakedAtEpoch: "1700000000",
    usdValue: null,
  };
  const cdp: DefiPosition = {
    protocol: "fxdao",
    positionType: "cdp",
    contractAddress: POOL,
    denomination: "USD",
    collateralAmount: "100",
    debtAmount: "40",
    usdValue: null,
  };
  expect(describeDefiPosition(lp, {}, "en")).toBe("Soroswap LP position · 42 shares");
  expect(describeDefiPosition(stake, {}, "en")).toBe("Phoenix stake · 7");
  expect(describeDefiPosition(cdp, {}, "en")).toBe("FxDAO vault · USD · collateral 100, debt 40");
});

test("a position in a concentrated pool names the pool and never its liquidity", () => {
  const ranges: DefiPosition = {
    protocol: "aquarius",
    positionType: "lp",
    contractAddress: POOL,
    shareAmount: "1469601558",
    poolType: "concentrated",
    usdValue: null,
  };
  const pool = `${POOL.slice(0, 8)}…${POOL.slice(-8)}`;
  expect(describeDefiPosition(ranges, {}, "en")).toBe(`Aquarius · ${pool} · LP position`);
  expect(describeDefiPosition(ranges, {}, "es")).toBe(`Aquarius · ${pool} · Posición de LP`);
});

test("positionContracts lists each pool once, in first-seen order", () => {
  const other = {
    ...supply,
    contractAddress: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
  };
  expect(positionContracts([supply, other, supply])).toEqual([POOL, other.contractAddress]);
});

test("with display data it reads the way the protocol's own UI would", () => {
  const shown: DefiPosition = {
    ...supply,
    display: {
      pool: "Comet",
      asset: "XLM",
      amount: "10.0100015",
      collateralAmount: "2",
      yieldPct: "3.99",
      yieldKind: "earned",
    },
  };
  expect(describeDefiPosition(shown, {}, "en")).toBe(
    "Blend · Comet · Supply · 10.0100015 XLM (2.00 as collateral) · 3.99% APY"
  );
  const debt: DefiPosition = {
    protocol: "blend",
    positionType: "borrow",
    contractAddress: POOL,
    assetAddress: XLM_SAC,
    dTokenAmount: "1",
    usdValue: null,
    display: {
      pool: null,
      asset: "USDC",
      amount: "1000",
      collateralAmount: null,
      yieldPct: "5.50",
      yieldKind: "paid",
    },
  };
  expect(describeDefiPosition(debt, {}, "en")).toBe(
    `Blend · ${POOL.slice(0, 8)}…${POOL.slice(-8)} · Borrow · 1,000.00 USDC · 5.50% APY paid`
  );
});

test("display gaps degrade one field at a time, never to a wrong number", () => {
  const partial: DefiPosition = {
    ...supply,
    isBackstop: true,
    display: {
      pool: "Comet",
      asset: null,
      amount: null,
      collateralAmount: null,
      yieldPct: null,
      yieldKind: null,
    },
  };
  expect(describeDefiPosition(partial, {}, "en")).toBe("Blend · Comet · Backstop deposit");
});

test("formatPositionAmount keeps up to seven decimals, at least two, with thousands separators", () => {
  expect(formatPositionAmount("10")).toBe("10.00");
  expect(formatPositionAmount("10.0100015")).toBe("10.0100015");
  expect(formatPositionAmount("1234567.5")).toBe("1,234,567.50");
  // Dust is never rounded away to a misleading zero.
  expect(formatPositionAmount("0.00000001")).toBe("0.00000001");
  expect(formatPositionAmount("0")).toBe("0.00");
});
