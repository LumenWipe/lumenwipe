import { expect, test } from "bun:test";
import { buildReceiptGroups, type ReceiptSource } from "@/lib/receipt/build-record";
import { receiptGroupView, transactionLabel } from "@/lib/receipt/groups";
import type { AccountState, DefiPosition } from "@/types/account";
import type { ReceiptGroup, ReceiptGroupKey } from "@/types/history";
import type { PlannedStep, StepType } from "@/types/plan";
import { freshAccount } from "./fixtures/account";

const SOURCE = "GSOURCE00000000000000000000000000000000000000000000000000";
const DEST = "GDESTINATION000000000000000000000000000000000000000000000";
const THIRD = "GTHIRDPARTY0000000000000000000000000000000000000000000000";
const ISSUER = "GISSUER000000000000000000000000000000000000000000000000000";
const POOL = "CPOOL0000000000000000000000000000000000000000000000000000";
const ASSET = "CASSET000000000000000000000000000000000000000000000000000";

function step(index: number, type: StepType, over: Partial<PlannedStep> = {}): PlannedStep {
  return {
    index,
    type,
    title: `${type} title`,
    description: "",
    operationCount: 1,
    estimatedFeeLumens: "0.0000100",
    txXdr: null,
    status: "confirmed",
    txHash: `hash${index}`,
    error: null,
    actualFeeLumens: "0.0000100",
    ...over,
  };
}

const POSITIONS: DefiPosition[] = [
  {
    protocol: "blend",
    positionType: "supply",
    contractAddress: POOL,
    assetAddress: ASSET,
    bTokenAmount: "100",
    usdValue: null,
    isBackstop: false,
    display: {
      pool: "Comet",
      asset: "XLM",
      amount: "10",
      collateralAmount: "2",
      yieldPct: "3.99",
      yieldKind: "earned",
      detail: null,
    },
  },
  {
    protocol: "blend",
    positionType: "borrow",
    contractAddress: POOL,
    assetAddress: ASSET,
    dTokenAmount: "5",
    usdValue: null,
  },
];

const account: AccountState = freshAccount(SOURCE, {
  signers: [
    { key: SOURCE, weight: 1, type: "ed25519_public_key" },
    { key: THIRD, weight: 2, type: "ed25519_public_key" },
  ],
  dataEntries: [{ key: "config", value: "c2VjcmV0" }],
  openOffers: [{ id: "7", selling: `USDC:${ISSUER}`, buying: "native", amount: "1", price: "2" }],
  claimableBalances: [{ id: "kept", asset: "native", amount: "5", claimants: [], sponsor: null }],
  trustlines: [
    {
      asset: `USDC:${ISSUER}`,
      balance: "10",
      authorized: true,
      authorization: "authorized",
      clawbackEnabled: false,
      issuer: ISSUER,
      code: "USDC",
    },
  ],
  defiPositions: {
    ...freshAccount(SOURCE).defiPositions,
    positions: POSITIONS,
    enrichment: { [ASSET]: { symbol: "XLM", decimals: 7, usdPrice: null, priceSource: null } },
  },
});

function groups(over: Partial<ReceiptSource> = {}): ReceiptGroup[] {
  return buildReceiptGroups(
    {
      executionPlan: [step(0, "EXIT_POSITIONS", { affectedContract: POOL }), step(1, "MERGE")],
      sourceAddress: SOURCE,
      destinationAddress: DEST,
      memo: null,
      memoType: null,
      planSignature: null,
      mediatorRequired: true,
      accountState: account,
      assetDispositions: { [`USDC:${ISSUER}`]: "transfer" },
      transferDestinations: { [`USDC:${ISSUER}`]: THIRD },
      claimableBalanceSelections: {},
      ...over,
    },
    "closed"
  );
}

/** Every string and number a key holds, other than the names of its fields' fixed values. */
function shownValues(value: unknown, field = ""): string[] {
  if (["type", "form", "kind", "disposition"].includes(field)) return [];
  if (typeof value === "string") return [value];
  if (typeof value === "number") return [String(value)];
  if (Array.isArray(value)) return value.flatMap((v) => shownValues(v));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => shownValues(v, k));
  }
  return [];
}

function englishText(group: ReceiptGroup): string {
  return [
    group.title,
    group.summary,
    ...group.items.flatMap((i) => [i.text, i.detail ?? ""]),
    group.note ?? "",
  ].join("\n");
}

test("each group's key words it exactly as the English it was saved with", () => {
  for (const group of groups()) {
    const { key: _key, ...saved } = group;
    expect(receiptGroupView(group, "en")).toEqual(saved);
  }
});

test("a key holds only values the group's English already shows", () => {
  const built = groups();
  expect(built.map((g) => g.type)).toEqual([
    "EXIT_POSITIONS",
    "NORMALIZE_SIGNERS",
    "REMOVE_DATA_ENTRIES",
    "CANCEL_OFFERS",
    "CLAIM_BALANCES",
    "HANDLE_ASSETS",
    "REMOVE_TRUSTLINES",
    "MERGE",
  ]);
  for (const group of built) {
    const text = englishText(group);
    for (const value of shownValues(group.key)) expect(text).toContain(value);
  }
  const json = JSON.stringify(built.map((g) => g.key));
  for (const hidden of [SOURCE, DEST, THIRD, ISSUER, POOL, ASSET, "c2VjcmV0", "hash0"]) {
    expect(json).not.toContain(hidden);
  }
});

test("the fields of each key are pinned", () => {
  const byType = Object.fromEntries(groups().map((g) => [g.type, g.key]));
  expect(Object.keys(byType.EXIT_POSITIONS!).sort()).toEqual(["pools", "positions", "type"]);
  expect(Object.keys(byType.NORMALIZE_SIGNERS!).sort()).toEqual(["signers", "type"]);
  expect(Object.keys(byType.REMOVE_DATA_ENTRIES!).sort()).toEqual(["names", "type"]);
  expect(Object.keys(byType.CANCEL_OFFERS!).sort()).toEqual(["offers", "type"]);
  expect(Object.keys(byType.CLAIM_BALANCES!).sort()).toEqual(["balances", "type"]);
  expect(Object.keys(byType.HANDLE_ASSETS!).sort()).toEqual(["assets", "type"]);
  expect(Object.keys(byType.REMOVE_TRUSTLINES!).sort()).toEqual(["codes", "type"]);
  expect(Object.keys(byType.MERGE!).sort()).toEqual(["destination", "relay", "type"]);
  expect(byType.NORMALIZE_SIGNERS).toEqual({
    type: "NORMALIZE_SIGNERS",
    signers: [{ key: "GTHIRDPA…00000000", weight: 2 }],
  });
  expect(byType.CANCEL_OFFERS).toEqual({
    type: "CANCEL_OFFERS",
    offers: [{ amount: "1", selling: "USDC", buying: "XLM" }],
  });
  expect(byType.HANDLE_ASSETS).toEqual({
    type: "HANDLE_ASSETS",
    assets: [{ code: "USDC", disposition: "transfer", destination: "GTHIRDPA…00000000" }],
  });
  expect(byType.MERGE).toEqual({ type: "MERGE", destination: "GDESTINA…00000000", relay: true });
  expect(byType.EXIT_POSITIONS).toEqual({
    type: "EXIT_POSITIONS",
    pools: 1,
    positions: [
      {
        line: {
          protocol: "Blend",
          form: "display",
          pool: "Comet",
          kind: "supply",
          held: { amount: "10.00", asset: "XLM", collateral: "2.00" },
          apy: { pct: "3.99", paid: false },
          detail: null,
        },
        contract: null,
      },
      {
        line: { protocol: "Blend", form: "borrow", symbol: "XLM" },
        contract: "CPOOL000…00000000",
      },
    ],
  });
});

test("a group is worded in the reader's language when it has a key", () => {
  const byType = Object.fromEntries(groups().map((g) => [g.type, receiptGroupView(g, "es")]));
  expect(byType.HANDLE_ASSETS!.items).toEqual([{ text: "USDC → enviado a GTHIRDPA…00000000" }]);
  expect(byType.NORMALIZE_SIGNERS!.items[0]!.detail).toBe("peso 2");
  expect(byType.MERGE!.summary).toBe("a través de la relay account hacia GDESTINA…00000000");
  expect(byType.EXIT_POSITIONS!.items[0]!.text).toBe(
    "Blend · Comet · Suministro · 10.00 XLM (2.00 como colateral) · 3.99% APY"
  );
});

test("a group saved without a key, or with one this version cannot read, shows its English", () => {
  const [first] = groups();
  const { key: _key, ...old } = first!;
  expect(receiptGroupView(old, "es")).toEqual(old);
  const broken = { ...old, key: { type: "EXIT_POSITIONS" } as unknown as ReceiptGroupKey };
  expect(receiptGroupView(broken, "es")).toEqual(old);
  const unknown = { ...old, key: { type: "LATER_GROUP" } as unknown as ReceiptGroupKey };
  expect(receiptGroupView(unknown, "es")).toEqual(old);
});

test("a transaction label is worded again only when this version wrote it", () => {
  const tx = { txHash: "h", stepTypes: ["CANCEL_OFFERS", "MERGE"], stepTitles: [] };
  expect(transactionLabel({ ...tx, label: "Cancel offers · Merge account" }, "es")).toBe(
    "Cancelar las órdenes abiertas · Cerrar la cuenta y enviar los XLM"
  );
  expect(
    transactionLabel(
      { ...tx, label: "Cancel the open orders · Close the account and send the XLM" },
      "es"
    )
  ).toBe("Cancelar las órdenes abiertas · Cerrar la cuenta y enviar los XLM");
  expect(transactionLabel({ ...tx, label: "Merge into GDEST" }, "es")).toBe("Merge into GDEST");
  expect(
    transactionLabel({ txHash: "h", label: "Old step", stepTypes: ["OLD"], stepTitles: [] }, "es")
  ).toBe("Old step");
  const edited = { txHash: "h", label: "Edited", stepTitles: [] } as unknown as Parameters<
    typeof transactionLabel
  >[0];
  expect(transactionLabel(edited, "es")).toBe("Edited");
});
