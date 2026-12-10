import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Logger } from "@nestjs/common";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import type { AccountState } from "@lumenwipe/types";
import { analyzeAccount } from "@/account/analyze-account";
import * as accountState from "@/lib/stellar/account-state";
import {
  RECENT_CLOSE_WINDOW_MS,
  closeActivityOf,
  isCloseShaped,
  readRecentCloseActivity,
  type HorizonTransactionRecord,
} from "@/lib/stellar/recent-close-activity";
import { horizonGet } from "@/lib/stellar/horizon-http";
import { resetUpstreamHolds } from "@/lib/stellar/upstream-client";
import { fakeFetch } from "../support/fetch";

const OWNER = Keypair.random();
const OTHER = Keypair.random();
const ISSUER = Keypair.random().publicKey();
const ASSET = new Asset("LWR", ISSUER);
const NOW = Date.parse("2026-12-10T12:00:00Z");
/** What the analysis returns is not read here, only what it asked for. */
const UNREAD: unknown = {};

afterEach(() => {
  mock.restore();
  resetUpstreamHolds();
});

function envelope(ops: xdr.Operation[], source: Keypair = OWNER): string {
  const builder = new TransactionBuilder(new Account(source.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  }).setTimeout(0);
  ops.forEach((op) => builder.addOperation(op));
  return builder.build().toEnvelope().toXDR("base64");
}

function feeBumped(inner: string): string {
  const tx = TransactionBuilder.fromXDR(inner, Networks.TESTNET);
  return TransactionBuilder.buildFeeBumpTransaction(OTHER, "200", tx as never, Networks.TESTNET)
    .toEnvelope()
    .toXDR("base64");
}

const removeTrustline = Operation.changeTrust({ asset: ASSET, limit: "0" });
const cancelOffer = Operation.manageSellOffer({
  selling: ASSET,
  buying: Asset.native(),
  amount: "0",
  price: "1",
  offerId: "42",
});
const deleteData = Operation.manageData({ name: "k", value: null });
const removeSigner = Operation.setOptions({
  signer: { ed25519PublicKey: OTHER.publicKey(), weight: 0 },
});
const resetThresholds = Operation.setOptions({
  lowThreshold: 0,
  medThreshold: 1,
  highThreshold: 1,
});
const claim = Operation.claimClaimableBalance({ balanceId: "00000000" + "c".repeat(64) });
const addTrustline = Operation.changeTrust({ asset: ASSET });
const returnToIssuer = Operation.payment({ destination: ISSUER, asset: ASSET, amount: "5" });

describe("a transaction is close-shaped", () => {
  test.each([
    ["a trustline removal", [removeTrustline]],
    ["an offer cancel", [cancelOffer]],
    ["a data entry deletion", [deleteData]],
    ["a signer removal with the threshold reset", [removeSigner, resetThresholds]],
    ["a claim beside an own entry removed", [claim, deleteData]],
    ["a return to the issuer, then the trustline removal", [returnToIssuer, removeTrustline]],
  ])("%s", (_name, ops) => {
    expect(isCloseShaped(envelope(ops), OWNER.publicKey(), "testnet")).toBe(true);
  });

  test("sent through a fee bump, by the inner transaction's source", () => {
    expect(
      isCloseShaped(feeBumped(envelope([removeTrustline])), OWNER.publicKey(), "testnet")
    ).toBe(true);
  });
});

describe("a transaction is not close-shaped", () => {
  test.each([
    ["a payment alone, which removes nothing", [returnToIssuer]],
    ["a trustline added alone", [addTrustline]],
    ["a claim alone (an airdrop picked up)", [claim]],
    ["a trustline added, then a claim, as any wallet does it", [addTrustline, claim]],
    [
      "a removal beside a new offer",
      [
        removeTrustline,
        Operation.manageSellOffer({
          selling: ASSET,
          buying: Asset.native(),
          amount: "1",
          price: "1",
        }),
      ],
    ],
    [
      "a removal beside a data entry written",
      [removeTrustline, Operation.manageData({ name: "k", value: "v" })],
    ],
    [
      "a removal beside an account created",
      [
        removeTrustline,
        Operation.createAccount({ destination: OTHER.publicKey(), startingBalance: "1" }),
      ],
    ],
    [
      "a removal beside a signer added",
      [
        removeTrustline,
        Operation.setOptions({ signer: { ed25519PublicKey: OTHER.publicKey(), weight: 1 } }),
      ],
    ],
    [
      "a removal beside a home domain set",
      [removeTrustline, Operation.setOptions({ homeDomain: "example.com" })],
    ],
    [
      "a removal acting for another account",
      [Operation.changeTrust({ asset: ASSET, limit: "0", source: OTHER.publicKey() })],
    ],
  ])("%s", (_name, ops) => {
    expect(isCloseShaped(envelope(ops), OWNER.publicKey(), "testnet")).toBe(false);
  });

  test("sent by another account", () => {
    expect(isCloseShaped(envelope([removeTrustline], OTHER), OWNER.publicKey(), "testnet")).toBe(
      false
    );
  });

  test("an envelope that cannot be read", () => {
    expect(isCloseShaped("not xdr", OWNER.publicKey(), "testnet")).toBe(false);
  });
});

describe("the activity counts recent, successful close-shaped transactions", () => {
  const at = (msAgo: number): string => new Date(NOW - msAgo).toISOString();
  const closing = envelope([removeTrustline]);

  test("counts them and names the latest", () => {
    const records: HorizonTransactionRecord[] = [
      { successful: true, created_at: at(60_000), envelope_xdr: closing },
      {
        successful: true,
        created_at: at(3_600_000),
        envelope_xdr: envelope([addTrustline, claim]),
      },
      { successful: true, created_at: at(5_400_000), envelope_xdr: envelope([cancelOffer]) },
      { successful: true, created_at: at(7_200_000), envelope_xdr: envelope([returnToIssuer]) },
    ];
    expect(closeActivityOf(records, OWNER.publicKey(), "testnet", NOW)).toEqual({
      transactions: 2,
      lastAt: at(60_000),
    });
  });

  test("leaves out failed ones, ones older than the window, and unreadable records", () => {
    const records: HorizonTransactionRecord[] = [
      { successful: false, created_at: at(60_000), envelope_xdr: closing },
      { successful: true, created_at: at(RECENT_CLOSE_WINDOW_MS + 1), envelope_xdr: closing },
      { successful: true, created_at: "not a date", envelope_xdr: closing },
      { successful: true, created_at: at(60_000) },
    ];
    expect(closeActivityOf(records, OWNER.publicKey(), "testnet", NOW)).toBeNull();
  });

  test("is read once, newest first, from the account's transactions", async () => {
    const calls: string[] = [];
    const fetch = fakeFetch(async (input: string | URL | Request) => {
      calls.push(String(input));
      return Response.json({
        _embedded: {
          records: [{ successful: true, created_at: at(60_000), envelope_xdr: closing }],
        },
      });
    });
    const read = await readRecentCloseActivity(
      OWNER.publicKey(),
      "testnet",
      { baseUrl: "https://horizon.example", fetch },
      () => NOW
    );
    expect(read).toEqual({ transactions: 1, lastAt: at(60_000) });
    expect(calls).toEqual([
      `https://horizon.example/accounts/${OWNER.publicKey()}/transactions?order=desc&limit=20`,
    ]);
  });

  test("a read that fails is no activity, never a failed analysis", async () => {
    const fetch = fakeFetch(async () => new Response("down", { status: 400 }));
    expect(
      await readRecentCloseActivity(OWNER.publicKey(), "testnet", {
        baseUrl: "https://horizon.example",
        fetch,
        client: { sleep: async () => {} },
      })
    ).toBeNull();
  });
});

test("a refused read is no activity, and holds nothing back from the reads that follow", async () => {
  let refuse = true;
  const fetch = fakeFetch(async () =>
    refuse
      ? new Response("slow down", { status: 429, headers: { "Retry-After": "60" } })
      : Response.json({ ok: true })
  );
  const deps = { baseUrl: "https://horizon.example", fetch };
  expect(await readRecentCloseActivity(OWNER.publicKey(), "testnet", deps)).toBeNull();
  refuse = false;
  expect(await horizonGet(`/accounts/${OWNER.publicKey()}`, deps)).toEqual({ ok: true });
});

test("the account analysis asks the read for the activity", async () => {
  const read = spyOn(accountState, "getAccountState").mockResolvedValue(UNREAD as AccountState);
  await analyzeAccount(OWNER.publicKey(), "testnet", [], new Logger("test"));
  expect(read.mock.calls[0]?.[2]).toMatchObject({ recentCloseActivity: true });
});
