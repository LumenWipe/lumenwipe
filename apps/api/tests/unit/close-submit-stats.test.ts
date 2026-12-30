import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
  type rpc,
  type Transaction,
} from "@stellar/stellar-sdk";
import { closeControllerWith } from "../support/close-controller";
import { missingTransaction, sendResult, successfulTransaction } from "../support/rpc-fixtures";
import { fakeRpcServer } from "../support/rpc-server";
import * as rpcModule from "@/lib/stellar/rpc";
import * as submitModule from "@/lib/stellar/submit";
import { InMemoryMergeStatsStore } from "@/stats/merge-stats-store";
import { defaultMergeVerifier, StatsService } from "@/stats/stats.service";

const SOURCE = Keypair.random();
const HASH = "c".repeat(64);
const CONFIRMED = successfulTransaction({ ledger: 7, txHash: HASH });

function signedWith(op: xdr.Operation): Transaction {
  const tx = new TransactionBuilder(new Account(SOURCE.publicKey(), "100"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(op)
    .setTimeout(30)
    .build();
  tx.sign(SOURCE);
  return tx;
}

const merge = () =>
  signedWith(Operation.accountMerge({ destination: Keypair.random().publicKey() }));
const hashOf = (tx: Transaction) => Buffer.from(tx.hash()).toString("hex");

function controller(outcome: () => ReturnType<StatsService["record"]>) {
  const calls: Array<Parameters<StatsService["record"]>> = [];
  const stats = {
    record: (...args: Parameters<StatsService["record"]>) => {
      calls.push(args);
      return outcome();
    },
  } as unknown as StatsService;
  return { controller: closeControllerWith(stats), calls };
}

afterEach(() => {
  spyOn(submitModule, "submitAndWait").mockRestore();
  spyOn(rpcModule, "getRpcServer").mockRestore();
});

const confirmedAt7 = () =>
  spyOn(submitModule, "submitAndWait").mockResolvedValue({
    txHash: HASH,
    ledger: 7,
    confirmed: CONFIRMED,
  });

test("a confirmed merge submitted through the API is counted", async () => {
  confirmedAt7();
  const { controller: c, calls } = controller(async () => "counted");
  expect(await c.submit("testnet", { signedXdr: merge().toXDR() })).toEqual({
    status: "success",
    hash: HASH,
    ledger: 7,
  });
  expect(calls).toEqual([["testnet", HASH, CONFIRMED]]);
});

test("a transaction without a merge is never sent to the counter", async () => {
  confirmedAt7();
  const { controller: c, calls } = controller(async () => "counted");
  const signed = signedWith(Operation.bumpSequence({ bumpTo: "200" }));
  await c.submit("testnet", { signedXdr: signed.toXDR() });
  expect(calls).toEqual([]);
});

test("a counter failure never fails a close that already confirmed", async () => {
  confirmedAt7();
  const { controller: c } = controller(async () => {
    throw new Error("firestore down");
  });
  expect((await c.submit("testnet", { signedXdr: merge().toXDR() })).hash).toBe(HASH);
});

describe("which answer a close is counted from", () => {
  const confirmationOf = (tx: Transaction): rpc.Api.GetSuccessfulTransactionResponse =>
    successfulTransaction({
      envelope: tx.toEnvelope(),
      result: new xdr.TransactionResult({
        feeCharged: 100n,
        result: xdr.TransactionResultResult.txSuccess([
          xdr.OperationResult.opInner(
            xdr.OperationResultTr.accountMerge(
              xdr.AccountMergeResult.accountMergeSuccess(45_000_000n)
            )
          ),
        ]),
        ext: xdr.TransactionResultExt.v0(),
      }),
      ledger: 7,
      txHash: hashOf(tx),
    });

  /** A provider that gives `answers` in order and from then on, like a node that is a ledger
   *  behind, does not have the transaction. */
  function providerThatAnswers(answers: rpc.Api.GetTransactionResponse[]) {
    const seen = { reads: 0 };
    const server = fakeRpcServer({
      getTransaction: async () => answers[seen.reads++] ?? missingTransaction(),
      sendTransaction: async () => sendResult("PENDING"),
    });
    spyOn(rpcModule, "getRpcServer").mockImplementation(() => server);
    return { server, seen };
  }

  async function counterThatBuilt(tx: Transaction) {
    const store = new InMemoryMergeStatsStore();
    const stats = new StatsService(store, defaultMergeVerifier, () => new Date());
    await stats.rememberBuilt("testnet", [hashOf(tx)]);
    return { stats, store };
  }

  test.each<[string, (tx: Transaction) => rpc.Api.GetTransactionResponse[]]>([
    ["the one that confirmed it", (tx) => [missingTransaction(), confirmationOf(tx)]],
    ["the one that found it already confirmed", (tx) => [confirmationOf(tx)]],
  ])("%s, with nothing asked again", async (_which, answersFor) => {
    const tx = merge();
    const answers = answersFor(tx);
    const { server, seen } = providerThatAnswers(answers);
    const { stats, store } = await counterThatBuilt(tx);
    const submitted = await closeControllerWith(stats, () => server).submit("testnet", {
      signedXdr: tx.toXDR(),
    });
    expect(submitted).toEqual({ status: "success", hash: hashOf(tx), ledger: 7 });
    expect(await store.totals("testnet")).toEqual({ accountsClosed: 1, xlmStroops: "45000000" });
    expect(seen.reads).toBe(answers.length);
  });

  test("a close reported by its hash alone is read from the network", async () => {
    const tx = merge();
    const { seen } = providerThatAnswers([confirmationOf(tx)]);
    const { stats, store } = await counterThatBuilt(tx);
    expect(await stats.record("testnet", hashOf(tx))).toBe("counted");
    expect((await store.totals("testnet")).accountsClosed).toBe(1);
    expect(seen.reads).toBe(1);
  });
});
