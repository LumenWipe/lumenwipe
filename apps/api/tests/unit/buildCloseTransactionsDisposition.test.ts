import { afterEach, expect, mock, spyOn, test, beforeEach } from "bun:test";
import * as pathFinding from "@/lib/stellar/path-finding";
import type { PathResult } from "@/lib/stellar/path-finding";
import * as rpcModule from "@/lib/stellar/rpc";
import {
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
  Networks,
} from "@stellar/stellar-sdk";
import { AssetRouteLostError } from "@/lib/utils/errors";
import type { AccountState, Trustline } from "@lumenwipe/types";
import { buildCloseTransactions } from "@/lib/close-api/build-transactions";
import { MissingTransferDestinationError } from "@/lib/close-api/decisions";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { ledgerEntries, ledgerRpcServer } from "./fixtures/ledger-trustlines";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { authorizationOf } from "./fixtures/trustline";
import { stubIssuance } from "./fixtures/issuance";
import { stubLedgerConfirmation } from "./fixtures/ledger-confirmation";
import { ALL_ON } from "@/config/kill-switches";

beforeEach(() => {
  stubIssuance();
  stubLedgerConfirmation();
  stubLedgerConfirmation();
});

// Regression coverage for the close build honoring the per-asset disposition decided on the
// analyze page. The bug: a non-convertible asset the user chose to "return to issuer" was
// re-quoted via the convert branch at build time and raised AssetRouteLostError instead of
// producing an issuer payment. An unavailable price source is covered in
// price-source-unavailable.test.ts.

const SOURCE = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const NOSWAP = `NOSWAP:${ISSUER}`;

function trustline(over: Partial<Trustline> = {}): Trustline {
  return {
    asset: NOSWAP,
    balance: "10.0000000",
    limit: "922337203685.4775807",
    ...authorizationOf(true),
    issuer: ISSUER,
    code: "NOSWAP",
    ...over,
  };
}

function accountState(trustlines = [trustline()]): AccountState {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "100",
    nativeBalanceLumens: "5.0000000",
    dataEntries: [],
    signers: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }],
    thresholds: { low: 0, med: 1, high: 1 },
    numSubEntries: trustlines.length,
    numSponsoring: 0,
    sponsoredBy: null,
    authImmutable: false,
    trustlines,
    openOffers: [],
    poolShares: [],
    claimableBalances: [],
    subEntryMismatch: false,
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
    defiPositions: emptyDefiPositionsResult(SOURCE),
    defiPositionsWarnings: [],
  };
}

afterEach(() => {
  mock.restore();
});

function opsOf(xdr: string) {
  return TransactionBuilder.fromXDR(xdr, Networks.TESTNET).operations;
}

test("close build › issuer disposition returns the balance to the issuer without re-quoting", async () => {
  // No route exists for this asset. With a "convert" decision this would raise
  // AssetRouteLostError; with the user's "issuer" decision it must not even ask.
  const fetcher = mock(() => Promise.resolve<PathResult>({ kind: "none", reason: "no_market" }));
  spyOn(pathFinding, "fetchConversionPath").mockImplementation(
    fetcher as unknown as typeof pathFinding.fetchConversionPath
  );
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(
      SOURCE,
      ledgerEntries(() => ({ balance: 100000000n }))
    )
  );

  const result = await buildCloseTransactions(
    ALL_ON,
    accountState(),
    DEST,
    { [NOSWAP]: "issuer" },
    "testnet"
  );

  // The issuer decision must not trigger a conversion re-quote at build time.
  expect(fetcher).not.toHaveBeenCalled();

  // The close must contain a payment of the full balance back to the issuer,
  // the changeTrust removal, and the account merge - and no path payment.
  const ops = opsOf(result.transactions[0]!.xdr);
  const payment = ops.find((o) => o.type === "payment");
  expect(payment).toBeDefined();
  expect((payment as Operation.Payment).destination).toBe(ISSUER);
  expect((payment as Operation.Payment).amount).toBe("10.0000000");
  expect(ops.some((o) => o.type === "pathPaymentStrictSend")).toBe(false);
  expect(ops.some((o) => o.type === "changeTrust")).toBe(true);
  expect(ops.some((o) => o.type === "accountMerge")).toBe(true);
});

test("close build › a genuinely lost route for a convert asset still surfaces AssetRouteLostError", async () => {
  // Safety invariant: the issuer fix must not mask a lost route for an asset the
  // user actually wants converted. Default disposition is "convert".
  const fetcher = mock(() => Promise.resolve<PathResult>({ kind: "none", reason: "no_market" }));
  spyOn(pathFinding, "fetchConversionPath").mockImplementation(
    fetcher as unknown as typeof pathFinding.fetchConversionPath
  );
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(
      SOURCE,
      ledgerEntries(() => ({ balance: 100000000n }))
    )
  );

  await expect(
    buildCloseTransactions(ALL_ON, accountState(), DEST, { [NOSWAP]: "convert" }, "testnet")
  ).rejects.toThrow(AssetRouteLostError);
});

function routeAt(destMin: string): PathResult {
  return {
    kind: "route",
    path: {
      fromAsset: NOSWAP,
      toAsset: "native",
      path: [],
      estimatedReceive: destMin,
      destMin,
    },
  };
}

test("close build › each line goes as its own answer says, in the account's order, and all are removed", async () => {
  const lineOf = (code: string, balance: string): Trustline =>
    trustline({ asset: `${code}:${ISSUER}`, code, balance });
  const lines = [
    lineOf("FIRST", "1.0000000"),
    lineOf("BACK", "2.0000000"),
    lineOf("EMPTY", "0.0000000"),
    lineOf("LAST", "3.0000000"),
  ];
  const asked = spyOn(pathFinding, "fetchConversionPath").mockImplementation(
    async (fromAsset, amount) => ({
      kind: "route",
      path: { fromAsset, toAsset: "native", path: [], estimatedReceive: amount, destMin: amount },
    })
  );
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(SOURCE, ledgerEntries({}))
  );
  const { transactions } = await buildCloseTransactions(
    ALL_ON,
    accountState(lines),
    DEST,
    { [`FIRST:${ISSUER}`]: "convert", [`BACK:${ISSUER}`]: "issuer", [`LAST:${ISSUER}`]: "convert" },
    "testnet"
  );
  expect(asked.mock.calls.map(([asset, amount]) => [asset.split(":")[0], amount])).toEqual([
    ["FIRST", "1.0000000"],
    ["LAST", "3.0000000"],
  ]);
  const ops = opsOf(transactions[0]!.xdr);
  const spent = ops.flatMap((o) => {
    if (o.type === "payment") return [[o.asset.getCode(), o.amount]];
    return o.type === "pathPaymentStrictSend"
      ? [[o.sendAsset.getCode(), o.sendAmount, o.destMin]]
      : [];
  });
  expect(spent).toEqual([
    ["FIRST", "1.0000000", "1.0000000"],
    ["BACK", "2.0000000"],
    ["LAST", "3.0000000", "3.0000000"],
  ]);
  expect(ops.filter((o) => o.type === "changeTrust")).toHaveLength(lines.length);
});

test("close build › a transfer with nowhere to go is refused before any route is judged", async () => {
  spyOn(pathFinding, "fetchConversionPath").mockRejectedValue(
    new UpstreamError("unavailable", "paths")
  );
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(SOURCE, ledgerEntries({}))
  );
  const [sold, sent] = ["SOLD", "SENT"].map((code) =>
    trustline({ asset: `${code}:${ISSUER}`, code })
  );
  await expect(
    buildCloseTransactions(
      ALL_ON,
      accountState([sold!, sent!]),
      DEST,
      { [sold!.asset]: "convert", [sent!.asset]: "transfer" },
      "testnet"
    )
  ).rejects.toThrow(MissingTransferDestinationError);
});

test("close build › a conversion is refused when the route no longer clears the minimum the plan showed", async () => {
  spyOn(pathFinding, "fetchConversionPath").mockResolvedValue(routeAt("4.9999999"));
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(
      SOURCE,
      ledgerEntries(() => ({ balance: 100000000n }))
    )
  );

  const build = (floor: bigint) =>
    buildCloseTransactions(
      ALL_ON,
      accountState(),
      DEST,
      { [NOSWAP]: "convert" },
      "testnet",
      null,
      {},
      {},
      {},
      {},
      {
        classicFloors: { [NOSWAP]: floor },
      }
    );
  await expect(build(50_000_000n)).rejects.toMatchObject({ code: "quote_drifted", status: 409 });
  const result = await build(49_999_999n);
  const conversion = opsOf(result.transactions[0]!.xdr).find(
    (o) => o.type === "pathPaymentStrictSend"
  ) as Operation.PathPaymentStrictSend;
  expect(conversion.destMin).toBe("4.9999999");
});

test("close build › an unlisted destination's memo goes on chain with the type the caller named", async () => {
  spyOn(pathFinding, "fetchConversionPath").mockImplementation((() =>
    Promise.resolve<PathResult>({
      kind: "none",
      reason: "no_market",
    })) as unknown as typeof pathFinding.fetchConversionPath);
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(
      SOURCE,
      ledgerEntries(() => ({ balance: 100000000n }))
    )
  );
  const memoOf = async (memoType: "text" | "id" | null) => {
    const result = await buildCloseTransactions(
      ALL_ON,
      accountState(),
      DEST,
      { [NOSWAP]: "issuer" },
      "testnet",
      "4411",
      {},
      {},
      {},
      {},
      {},
      false,
      {},
      memoType
    );
    const { memo } = TransactionBuilder.fromXDR(
      result.transactions[0]!.xdr,
      Networks.TESTNET
    ) as Transaction;
    const value =
      memo.value instanceof Uint8Array ? Buffer.from(memo.value).toString() : String(memo.value);
    return { type: memo.type, value };
  };

  expect(await memoOf("id")).toEqual({ type: "id", value: "4411" });
  expect(await memoOf("text")).toEqual({ type: "text", value: "4411" });
  expect(await memoOf(null)).toEqual({ type: "text", value: "4411" });
});
