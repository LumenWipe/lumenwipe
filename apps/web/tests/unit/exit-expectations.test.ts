import { describe, expect, test } from "bun:test";
import { Asset, Networks } from "@stellar/stellar-sdk";
import type { AccountState } from "@/types/account";
import { exitExpectations } from "@/lib/stellar/exit-expectations";
import embeddedRegistry from "@registry/contract-registry.json";
import {
  conversionContractsFor,
  exitContractsFor,
  isContractRegistryUsable,
  registryContractsFor,
} from "@/lib/contract-registry";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { freshAccount } from "./fixtures/account";
import { authorizationOf } from "./fixtures/trustline";

const ACCOUNT = "GBUYBKHUCCAKG4LM76DONHABFRZSZEHK7ARNEEXBZ3CMVIYKZXPLPVRG";
const BLEND_POOL = "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF";
const PAIR = "CAAZMNZDUPXEPLLJOGVQYQOJPXFYDZRYX2AMSXFYNP7Q5IKY7WCH2ZV4";
/** The bundled registry's Soroswap testnet router. */
const SOROSWAP_ROUTER = "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD";
/** The bundled registry's Blend V2 testnet backstop. */
const BLEND_BACKSTOP = "CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA";
const TOKEN_0 = "CBRQHWJDLPYVR4BSVUUWJCZGG4N4FF3CUZKDGRVTE36FAWNEJZEMQRME";
const TOKEN_1 = "CCZGLAUBDKJSQK72QOZHVU7CUWKW45OZWYWCLL27AEK74U2OIBK6LXF2";
const ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

function state(positions: AccountState["defiPositions"]["positions"]): AccountState {
  return freshAccount(ACCOUNT, {
    trustlines: [
      {
        asset: `USDC:${ISSUER}`,
        code: "USDC",
        issuer: ISSUER,
        balance: "1",
        ...authorizationOf(true),
      },
    ],
    defiPositions: { ...emptyDefiPositionsResult(ACCOUNT), positions },
  });
}

test("no account read vouches for nothing", () => {
  expect(exitExpectations(null, "testnet")).toEqual({
    exitContracts: [],
    conversionContracts: [],
    heldTokenContracts: [],
    positionTokenContracts: [],
    exitFunctions: {},
    xlmContract: Asset.native().contractId(Networks.TESTNET),
    registryContracts: registryContractsFor("testnet"),
    protectedTokenContracts: [Asset.native().contractId(Networks.TESTNET)],
    xbullAssets: {},
    ownTokensByContract: {},
    shareTokenContracts: [],
    debtTokenContracts: [],
    repayTokensByPool: {},
  });
});

test("XLM and every trustline are protected tokens; the xBull table is bundled for mainnet only", () => {
  const e = exitExpectations(state([]), "testnet");
  expect(e.protectedTokenContracts).toEqual([
    Asset.native().contractId(Networks.TESTNET),
    new Asset("USDC", ISSUER).contractId(Networks.TESTNET),
  ]);
  expect(e.xbullAssets).toEqual({});
  const mainnet = exitExpectations(state([]), "mainnet");
  expect(mainnet.xbullAssets["0"]).toBe(Asset.native().contractId(Networks.PUBLIC));
  expect(mainnet.registryContracts).toContain(
    "CCKXBE5GKJOCE7IKL64HLYKW3IJSUPVOLC4CS77GQT5QQHDZLDYV3DFT"
  );
});

test("a Blend position pins its pool and the bundled backstop, each to its own calls; XLM and every trustline are held tokens", () => {
  const e = exitExpectations(
    state([
      {
        protocol: "blend",
        positionType: "supply",
        contractAddress: BLEND_POOL,
        assetAddress: TOKEN_0,
        bTokenAmount: "1",
        usdValue: null,
      },
    ]),
    "testnet"
  );
  expect(e.exitContracts).toEqual([BLEND_POOL, BLEND_BACKSTOP]);
  expect(e.heldTokenContracts).toEqual([
    Asset.native().contractId(Networks.TESTNET),
    new Asset("USDC", ISSUER).contractId(Networks.TESTNET),
  ]);
  expect(e.positionTokenContracts).toEqual([]);
  expect(e.exitFunctions).toEqual({
    [BLEND_POOL]: ["submit", "claim"],
    [BLEND_BACKSTOP]: ["withdraw"],
  });
});

test("a Soroswap LP position pins the pair AND the bundled router, and allows the pair's tokens", () => {
  const e = exitExpectations(
    state([
      {
        protocol: "soroswap",
        positionType: "lp",
        contractAddress: PAIR,
        shareAmount: "1",
        usdValue: null,
        tokens: [TOKEN_0, TOKEN_1],
      },
    ]),
    "testnet"
  );
  expect(e.exitContracts).toEqual([PAIR, SOROSWAP_ROUTER]);
  expect(e.positionTokenContracts).toEqual([TOKEN_0, TOKEN_1]);
  // The pair is a position but never a call target; only the router\'s remove_liquidity is.
  expect(e.exitFunctions).toEqual({ [PAIR]: [], [SOROSWAP_ROUTER]: ["remove_liquidity"] });
});

test("routers and backstops come only from the bundled registry, for the network and protocols asked, for protocols that call them, and only while it is valid", () => {
  expect(exitContractsFor("testnet", ["soroswap"], "router")).toEqual([
    { address: SOROSWAP_ROUTER, protocol: "soroswap" },
  ]);
  expect(exitContractsFor("testnet", ["blend"], "router")).toEqual([]);
  // The registry lists an Aquarius router, but an Aquarius exit never calls it.
  expect(exitContractsFor("testnet", ["aquarius"], "router")).toEqual([]);
  expect(exitContractsFor("testnet", ["blend"], "backstop")).toEqual([
    { address: BLEND_BACKSTOP, protocol: "blend" },
  ]);
  expect(exitContractsFor("testnet", ["soroswap"], "backstop")).toEqual([]);
  expect(exitContractsFor("mainnet", ["soroswap"], "router")).toEqual([
    { address: "CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH", protocol: "soroswap" },
  ]);
  expect(exitContractsFor("mainnet", ["blend"], "backstop").map((b) => b.address)).toEqual([
    "CAO3AGAMZVRMHITL36EJ2VZQWKYRPWMQAPDQD5YEOF3GIF7T44U4JAL3",
    "CAQQR5SWBXKIGZKPBZDH3KM5GQ5GUTPKB7JAFCINLZBC5WXPJKRG3IM7",
    "CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ",
  ]);
  const later = new Date("2100-01-01T00:00:00Z");
  expect(isContractRegistryUsable(later)).toBe(false);
  expect(exitContractsFor("testnet", ["soroswap"], "router", later)).toEqual([]);
  expect(exitContractsFor("testnet", ["blend"], "backstop", later)).toEqual([]);
});

test("a Phoenix stake contract comes only from the bundled registry, for the network and protocols asked", () => {
  const PHOENIX_STAKE = "CBYFZPJ2DP5IK74JOXUPUM2RAM7N42OVOLK7K5UOIK7QQQKQTN2PZJWU";
  expect(exitContractsFor("testnet", ["phoenix"], "stake")).toEqual([
    { address: PHOENIX_STAKE, protocol: "phoenix" },
  ]);
  expect(exitContractsFor("testnet", ["blend"], "stake")).toEqual([]);
  // FxDAO's exit never calls a second contract, so it never pulls in a stake entry either.
  expect(exitContractsFor("testnet", ["fxdao"], "stake")).toEqual([]);
});

test("an Aquarius LP position pins its pool, allows withdraw and claim on it, and treats its share token and pool tokens as places a withdrawal may touch", () => {
  const SHARE_TOKEN = "CAN7DMIQH7FGKNYCUQMWECJJ74EKN5JATVVUOVTXOWLQGZCWAFWANG5P";
  const e = exitExpectations(
    state([
      {
        protocol: "aquarius",
        positionType: "lp",
        contractAddress: PAIR,
        shareAmount: "1",
        usdValue: null,
        tokens: [TOKEN_0, TOKEN_1],
        shareToken: SHARE_TOKEN,
        poolType: "constant_product",
      },
    ]),
    "testnet"
  );
  // The pool is called directly; the Aquarius router is never a call target.
  expect(e.exitContracts).toEqual([PAIR]);
  expect(e.exitFunctions).toEqual({ [PAIR]: ["withdraw", "claim"] });
  expect(e.positionTokenContracts).toEqual([TOKEN_0, TOKEN_1, SHARE_TOKEN]);
  expect(Object.values(e.ownTokensByContract)).toEqual([[SHARE_TOKEN]]);
  expect(e.shareTokenContracts).toEqual([SHARE_TOKEN]);
  expect(e.debtTokenContracts).toEqual([]);
});

test("a Phoenix LP position's share token and an FxDAO vault's stablecoin are that position's own tokens", () => {
  const PHOENIX_POOL = "CA4V7YVUC3EE2EFVTEYJ47ZD34K4DCAKEYV6AHRR73KTKO5GDGNZLLMT";
  const PHOENIX_SHARE = "CDZPFQQU6EZVRKC7CJD6I6KIBKTBI76TLC75HA72PWLTCJ446ZNLNRGR";
  const VAULT = "CBETTPAGB46UYACPNU7MFH4D26TTNCDZXOKJ5N3C7PYKU22AIC4C573N";
  const STABLE = "CAEGVALLV7CA2SIFEDJNA52RKGUWRQWQXM5YNFUH7TH5G6X6QXMRQM4L";
  const e = exitExpectations(
    state([
      {
        protocol: "phoenix",
        positionType: "lp",
        contractAddress: PHOENIX_POOL,
        shareAmount: "1",
        shareToken: PHOENIX_SHARE,
        usdValue: null,
      },
      {
        protocol: "fxdao",
        positionType: "cdp",
        contractAddress: VAULT,
        denomination: "usd",
        collateralAmount: "100",
        debtAmount: "50",
        debtToken: STABLE,
        usdValue: null,
      },
    ]),
    "testnet"
  );
  expect(e.positionTokenContracts).toEqual([PHOENIX_SHARE, STABLE]);
  expect(e.ownTokensByContract).toEqual({ [PHOENIX_POOL]: [PHOENIX_SHARE], [VAULT]: [STABLE] });
  expect(e.shareTokenContracts).toEqual([PHOENIX_SHARE]);
  expect(e.debtTokenContracts).toEqual([STABLE]);
  // Neither is a balance the account holds: that comes only from the read's own token list.
  expect(e.heldTokenContracts).not.toContain(PHOENIX_SHARE);
  expect(e.heldTokenContracts).not.toContain(STABLE);
});

test("a Phoenix position pins its pool and the bundled registry's stake contract, each to its own call", () => {
  const PHOENIX_POOL = "CA4V7YVUC3EE2EFVTEYJ47ZD34K4DCAKEYV6AHRR73KTKO5GDGNZLLMT";
  const PHOENIX_STAKE = "CBYFZPJ2DP5IK74JOXUPUM2RAM7N42OVOLK7K5UOIK7QQQKQTN2PZJWU";
  const e = exitExpectations(
    state([
      {
        protocol: "phoenix",
        positionType: "stake",
        contractAddress: PHOENIX_POOL,
        stakedAmount: "1",
        stakedAtEpoch: "1700000000",
        usdValue: null,
      },
    ]),
    "testnet"
  );
  expect(e.exitContracts).toEqual([PHOENIX_POOL, PHOENIX_STAKE]);
  expect(e.exitFunctions).toEqual({
    [PHOENIX_POOL]: ["withdraw_liquidity"],
    [PHOENIX_STAKE]: ["unbond"],
  });
});

test("a Phoenix stake carries its pool's share token, so a read holding only stakes admits it", () => {
  const PHOENIX_POOL = "CA4V7YVUC3EE2EFVTEYJ47ZD34K4DCAKEYV6AHRR73KTKO5GDGNZLLMT";
  const PHOENIX_SHARE = "CDZPFQQU6EZVRKC7CJD6I6KIBKTBI76TLC75HA72PWLTCJ446ZNLNRGR";
  const stake = (stakedAtEpoch: string) => ({
    protocol: "phoenix" as const,
    positionType: "stake" as const,
    contractAddress: PHOENIX_POOL,
    stakedAmount: "1",
    stakedAtEpoch,
    shareToken: PHOENIX_SHARE,
    usdValue: null,
  });
  const e = exitExpectations(state([stake("1700000000"), stake("1700000100")]), "testnet");
  expect(e.positionTokenContracts).toEqual([PHOENIX_SHARE]);
  expect(e.ownTokensByContract).toEqual({ [PHOENIX_POOL]: [PHOENIX_SHARE] });
  expect(e.shareTokenContracts).toEqual([PHOENIX_SHARE]);
  expect(e.heldTokenContracts).not.toContain(PHOENIX_SHARE);
});

test("a FxDAO vault position pins only the vault itself, to pay_debt - no router, backstop, or stake", () => {
  const VAULT = "CBUZ5NJKA5PRS4TBPHWMN4JGGRVIOQOKI4JUYLA2IXS3BEJKQKEWFW7D";
  const e = exitExpectations(
    state([
      {
        protocol: "fxdao",
        positionType: "cdp",
        contractAddress: VAULT,
        denomination: "USDx",
        collateralAmount: "100",
        debtAmount: "50",
        usdValue: null,
      },
    ]),
    "testnet"
  );
  expect(e.exitContracts).toEqual([VAULT]);
  expect(e.exitFunctions).toEqual({ [VAULT]: ["pay_debt"] });
});

test("a registered contract running a no-exit version is nothing an exit may touch, though it is verified live", () => {
  // The mainnet FxDAO vault: pinned and verified live so its code is recognized, but its version
  // is listed in noExitVersions, so no value-moving list may name it.
  const vault = "CCUN4RXU5VNDHSF4S4RKV4ZJYMX2YWKOH6L4AKEKVNVDQ7HY5QIAO4UB";
  const entry = (
    embeddedRegistry as {
      noExitVersions: Record<string, string[]>;
      entries: Array<{ address: string; network: string; version: string; verifiedLive: boolean }>;
    }
  ).entries.find((e) => e.network === "mainnet" && e.address === vault);
  expect(entry?.verifiedLive).toBe(true);
  expect(embeddedRegistry.noExitVersions.fxdao).toContain(entry!.version);
  expect(registryContractsFor("mainnet")).not.toContain(vault);
  expect(registryContractsFor("mainnet").length).toBeGreaterThan(0);
  for (const kind of ["router", "backstop", "stake"] as const) {
    expect(exitContractsFor("mainnet", ["fxdao"], kind).map((c) => c.address)).not.toContain(vault);
  }
  expect(conversionContractsFor("mainnet")).not.toContain(vault);
  expect(
    exitExpectations(
      state([
        {
          protocol: "fxdao",
          positionType: "cdp",
          contractAddress: vault,
          denomination: "USD",
          collateralAmount: "1",
          debtAmount: "1",
          usdValue: null,
        },
      ]),
      "mainnet"
    ).registryContracts
  ).not.toContain(vault);
});

test("a Soroban token balance the analysis confirmed is a held token contract an exit may reference; an older read adds none", () => {
  const TOKEN = "CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV";
  const withTokens: AccountState = {
    ...state([]),
    sorobanTokens: {
      tokens: [
        { contract: TOKEN, balance: "1", symbol: "deJTRSY", decimals: 7, sources: ["explorer"] },
      ],
      unreadable: [],
      coverage: [],
      eventsScanned: null,
      warnings: [],
    },
  };
  expect(exitExpectations(withTokens, "testnet").heldTokenContracts).toContain(TOKEN);
  expect(exitExpectations(state([]), "testnet").heldTokenContracts).not.toContain(TOKEN);
});

describe("repayTokensByPool", () => {
  const OTHER_POOL = "CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS";
  const blend = (positionType: string, contractAddress: string, assetAddress: string) => ({
    protocol: "blend",
    positionType,
    contractAddress,
    assetAddress,
    usdValue: null,
  });
  const read = (...positions: object[]) =>
    exitExpectations(state(positions as AccountState["defiPositions"]["positions"]), "testnet")
      .repayTokensByPool;

  test("lists each borrow under the pool that position names", () => {
    expect(
      read(
        blend("borrow", BLEND_POOL, TOKEN_0),
        blend("borrow", BLEND_POOL, TOKEN_1),
        blend("borrow", OTHER_POOL, TOKEN_1)
      )
    ).toEqual({ [BLEND_POOL]: [TOKEN_0, TOKEN_1], [OTHER_POOL]: [TOKEN_1] });
  });

  test("a supply, or a position of another protocol, opens nothing", () => {
    expect(
      read(
        blend("supply", BLEND_POOL, TOKEN_0),
        { ...blend("borrow", PAIR, TOKEN_0), protocol: "fxdao" },
        { protocol: "soroswap", positionType: "lp", contractAddress: PAIR, tokens: [TOKEN_0] }
      )
    ).toEqual({});
  });

  test("a pool named after an object property stays a plain key", () => {
    const repay = read(blend("borrow", "__proto__", TOKEN_0));
    expect(Object.keys(repay)).toEqual(["__proto__"]);
    expect(repay[BLEND_POOL]).toBeUndefined();
  });
});

test("the testnet release owner the registry pins Aquarius pools to is nothing an exit may touch", () => {
  const owner = (
    embeddedRegistry as { entries: Array<{ address: string; network: string; kind: string }> }
  ).entries.find((e) => e.network === "testnet" && e.kind === "executable-owner");
  expect(owner).toBeDefined();
  expect(registryContractsFor("testnet")).not.toContain(owner!.address);
  expect(registryContractsFor("testnet").length).toBeGreaterThan(0);
  for (const kind of ["router", "backstop", "stake"] as const) {
    expect(
      exitContractsFor("testnet", ["aquarius", "blend", "soroswap", "phoenix", "fxdao"], kind).map(
        (c) => c.address
      )
    ).not.toContain(owner!.address);
  }
  expect(conversionContractsFor("testnet")).not.toContain(owner!.address);
});
