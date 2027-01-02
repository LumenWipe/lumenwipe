import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import type { rpc, Transaction } from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  POLL_INTERVAL_MS,
  RPC_READ_TIMEOUT_MS,
  SETTLE_WINDOW_MS,
  SUBMIT_BUDGET_MS,
} from "@/config/constants";
import { lastTransactionLedger, noteTransactionLedger, resetRpcProviders } from "@/lib/stellar/rpc";
import { serializeResultXdr, submitAndWait, type SubmitClock } from "@/lib/stellar/submit";
import { TxPendingError, TxSubmitError, TxUnsettledError } from "@/lib/utils/errors";
import {
  failedTransaction,
  missingTransaction,
  sendResult,
  successfulTransaction,
} from "../support/rpc-fixtures";
import { fakeRpcServer } from "../support/rpc-server";

const SOURCE = Keypair.random();

function signedWith(...operations: xdr.Operation[]): Transaction {
  const builder = new TransactionBuilder(new Account(SOURCE.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  });
  for (const operation of operations) builder.addOperation(operation);
  const tx = builder.setTimeout(30).build();
  tx.sign(SOURCE);
  return tx;
}

const BUMP = Operation.bumpSequence({ bumpTo: "200" });
const RELAY = Keypair.random().publicKey();
const MERGE = Operation.accountMerge({ destination: RELAY });
const RELAYED = Operation.payment({
  source: RELAY,
  destination: Keypair.random().publicKey(),
  asset: Asset.native(),
  amount: "5",
});

const ENVELOPE = ((): { signed: string; hash: string } => {
  const tx = signedWith(BUMP);
  return { signed: tx.toXDR(), hash: Buffer.from(tx.hash()).toString("hex") };
})();

function fakeClock(): SubmitClock & { slept: number[] } {
  let now = 0;
  const slept: number[] = [];
  return {
    slept,
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
    },
  };
}

const RESULTS: Record<string, () => xdr.TransactionResultResult> = {
  txBadSeq: () => xdr.TransactionResultResult.txBadSeq(),
  txNoAccount: () => xdr.TransactionResultResult.txNoAccount(),
  txTooLate: () => xdr.TransactionResultResult.txTooLate(),
  txInsufficientFee: () => xdr.TransactionResultResult.txInsufficientFee(),
  txFeeBumpInnerFailed: () =>
    xdr.TransactionResultResult.txFeeBumpInnerFailed(
      new xdr.InnerTransactionResultPair({
        transactionHash: new xdr.Hash(Buffer.alloc(32)),
        result: new xdr.InnerTransactionResult({
          feeCharged: 100n,
          result: xdr.InnerTransactionResultResult.txBadSeq(),
          ext: xdr.InnerTransactionResultExt.v0(),
        }),
      })
    ),
};

function rejected(type: string): rpc.Api.SendTransactionResponse {
  const errorResult = new xdr.TransactionResult({
    feeCharged: 100n,
    result: RESULTS[type]!(),
    ext: xdr.TransactionResultExt.v0(),
  });
  return { ...sendResult("ERROR"), errorResult };
}

const pending = sendResult("PENDING");
const notFound = missingTransaction();
const success = successfulTransaction({ ledger: 77 });

interface Script {
  /** Answers in order; the last repeats. A thrown value is rethrown. */
  reads: Array<rpc.Api.GetTransactionResponse | Error>;
  sends: Array<rpc.Api.SendTransactionResponse | Error>;
}

function stub({ reads, sends }: Script) {
  const counts = { reads: 0, sends: 0 };
  const take = <T>(list: T[], i: number): T => list[Math.min(i, list.length - 1)]!;
  const server = fakeRpcServer({
    getTransaction: async () => {
      const answer = take(reads, counts.reads++);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    sendTransaction: async () => {
      const answer = take(sends, counts.sends++);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  return { server, counts };
}

const run = (script: Script, clock = fakeClock(), next: rpc.Server | null = null) => {
  const { server, counts } = stub(script);
  const result = submitAndWait(
    ENVELOPE.signed,
    "testnet",
    undefined,
    () => server,
    () => next,
    clock
  );
  return { result, counts, clock };
};

describe("an answer short of acceptance is settled by hash", () => {
  beforeEach(resetRpcProviders);

  test("a refusal by a node from before the account's last transaction is sent again", async () => {
    noteTransactionLedger("testnet", SOURCE.publicKey(), 76);
    for (const type of ["txBadSeq", "txFeeBumpInnerFailed"]) {
      const behind = { ...rejected(type), latestLedger: 75 };
      const { result, counts } = run({ reads: [notFound, success], sends: [behind, pending] });
      expect((await result).ledger).toBe(77);
      expect(counts.sends).toBe(2);
    }
  });

  test("a node that stays before that transaction leaves the outcome unsettled", async () => {
    noteTransactionLedger("testnet", SOURCE.publicKey(), 76);
    const behind = { ...rejected("txBadSeq"), latestLedger: 75 };
    const { result, counts } = run({ reads: [notFound], sends: [behind] });
    await expect(result).rejects.toBeInstanceOf(TxUnsettledError);
    expect(counts.sends).toBe(3);
  });

  test("a refusal by a node that has the account's last transaction is not sent again", async () => {
    noteTransactionLedger("testnet", SOURCE.publicKey(), 76);
    const upToDate = { ...rejected("txBadSeq"), latestLedger: 76 };
    const { result, counts } = run({ reads: [notFound], sends: [upToDate, pending] });
    await expect(result).rejects.toMatchObject({ resultCode: "tx_bad_seq" });
    expect(counts.sends).toBe(1);
  });

  test("NOT_FOUND, then ERROR(tx_bad_seq), then SUCCESS by hash is a success", async () => {
    const { result, counts } = run({
      reads: [notFound, success],
      sends: [rejected("txBadSeq")],
    });
    expect((await result).ledger).toBe(77);
    expect(counts.sends).toBe(1);
  });

  test("ERROR(tx_no_account) from re-sending a merge that landed is a success", async () => {
    const { result } = run({
      reads: [notFound, notFound, success],
      sends: [rejected("txNoAccount")],
    });
    expect((await result).ledger).toBe(77);
  });

  test("tx_too_late and an inner fee-bump failure are read by hash too", async () => {
    for (const type of ["txTooLate", "txFeeBumpInnerFailed"]) {
      const { result } = run({ reads: [notFound, success], sends: [rejected(type)] });
      expect((await result).ledger).toBe(77);
    }
  });

  test("a rejection that cannot mean the transaction landed is not read by hash", async () => {
    const { result, counts } = run({
      reads: [notFound, success],
      sends: [rejected("txInsufficientFee")],
    });
    await expect(result).rejects.toBeInstanceOf(TxSubmitError);
    expect(counts.reads).toBe(1);
  });

  test("a resend the network keeps busy, then refuses for its fee, says nothing changed and to rebuild", async () => {
    const { result, counts, clock } = run({
      reads: [notFound],
      sends: [
        sendResult("TRY_AGAIN_LATER"),
        sendResult("TRY_AGAIN_LATER"),
        rejected("txInsufficientFee"),
      ],
    });
    const failure = await result.catch((e: unknown) => e);
    expect(failure).toMatchObject({ resultCode: "tx_insufficient_fee" });
    expect((failure as TxSubmitError).message).toMatch(/Nothing changed on the account/);
    expect((failure as TxSubmitError).message).toMatch(/retry to build it again/);
    expect(counts).toEqual({ reads: 1, sends: 3 });
    expect(clock.slept).toEqual([4_000, 4_000]);
  });

  test("the original rejection stands when the window shows nothing", async () => {
    const { result, clock } = run({ reads: [notFound], sends: [rejected("txBadSeq")] });
    await expect(result).rejects.toMatchObject({ resultCode: "tx_bad_seq" });
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(SETTLE_WINDOW_MS);
  });

  test("a thrown send followed by SUCCESS by hash is a success, sent once", async () => {
    const { result, counts } = run({
      reads: [notFound, success],
      sends: [new Error("socket hang up")],
    });
    expect((await result).ledger).toBe(77);
    expect(counts.sends).toBe(1);
  });

  test("a thrown send with nothing on the ledger is retryable and names the hash", async () => {
    const { result, counts } = run({ reads: [notFound], sends: [new Error("socket hang up")] });
    const failure = await result.catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(TxUnsettledError);
    expect((failure as TxUnsettledError).txHash).toHaveLength(64);
    expect(counts.sends).toBe(1);
  });

  test("a by-hash read that fails after a thrown send leaves the outcome unsettled", async () => {
    const { result } = run({
      reads: [notFound, new Error("rpc down")],
      sends: [new Error("socket hang up")],
    });
    await expect(result).rejects.toBeInstanceOf(TxUnsettledError);
  });

  test("the next provider gets exactly one by-hash read and no send", async () => {
    const next = stub({ reads: [success], sends: [new Error("must not send")] });
    const { result, counts } = run(
      { reads: [notFound], sends: [new Error("socket hang up")] },
      fakeClock(),
      next.server
    );
    expect((await result).ledger).toBe(77);
    expect(next.counts).toEqual({ reads: 1, sends: 0 });
    expect(counts.sends).toBe(1);
  });

  test("TRY_AGAIN_LATER, what re-sending a confirmed transaction answers, reads by hash", async () => {
    const { result, counts } = run({
      reads: [notFound, success],
      sends: [sendResult("TRY_AGAIN_LATER")],
    });
    expect((await result).ledger).toBe(77);
    expect(counts.sends).toBe(3);
  });

  test("TRY_AGAIN_LATER with nothing on the ledger stays an unsettled, retryable failure", async () => {
    const { result } = run({ reads: [notFound], sends: [sendResult("TRY_AGAIN_LATER")] });
    await expect(result).rejects.toBeInstanceOf(TxUnsettledError);
  });
});

describe("the pre-check", () => {
  test("a confirmed transaction is reported without a send", async () => {
    const { result, counts } = run({ reads: [success], sends: [new Error("must not send")] });
    expect((await result).ledger).toBe(77);
    expect(counts.sends).toBe(0);
  });

  test("a transaction that failed on the ledger is reported without a send", async () => {
    const { result, counts } = run({
      reads: [failedTransaction()],
      sends: [new Error("must not send")],
    });
    await expect(result).rejects.toBeInstanceOf(TxSubmitError);
    expect(counts.sends).toBe(0);
  });
});

describe("the budget", () => {
  test("polling that does not conclude is pending with the envelope's hash", async () => {
    const { signed, hash } = ENVELOPE;
    const { server, counts } = stub({ reads: [notFound], sends: [pending] });
    const clock = fakeClock();
    const failure = await submitAndWait(
      signed,
      "testnet",
      undefined,
      () => server,
      () => null,
      clock
    ).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(TxPendingError);
    expect((failure as TxPendingError).txHash).toBe(hash);
    expect(clock.now()).toBeLessThan(SUBMIT_BUDGET_MS);
    expect(counts.reads).toBeLessThanOrEqual(1 + Math.ceil(SUBMIT_BUDGET_MS / POLL_INTERVAL_MS));
  });

  test("a poll read that fails is not a failure: polling goes on to the verdict", async () => {
    const { result } = run({
      reads: [notFound, new Error("rpc down"), notFound, success],
      sends: [pending],
    });
    expect((await result).ledger).toBe(77);
  });

  test("a failed verdict while polling is a rejection", async () => {
    const { result } = run({ reads: [notFound, failedTransaction()], sends: [pending] });
    await expect(result).rejects.toBeInstanceOf(TxSubmitError);
  });

  test("a send that outlives the budget is awaited, then answered as pending", async () => {
    const clock = fakeClock();
    let finished = false;
    const server = fakeRpcServer({
      getTransaction: async () => notFound,
      sendTransaction: async () => {
        await clock.sleep(SUBMIT_BUDGET_MS + 1_000);
        finished = true;
        return pending;
      },
    });
    await expect(
      submitAndWait(
        ENVELOPE.signed,
        "testnet",
        undefined,
        () => server,
        () => null,
        clock
      )
    ).rejects.toBeInstanceOf(TxPendingError);
    expect(finished).toBe(true);
  });

  test("no retry after TRY_AGAIN_LATER starts unless a full send still fits the budget", async () => {
    const clock = fakeClock();
    const script: Script = { reads: [notFound], sends: [sendResult("TRY_AGAIN_LATER")] };
    const { server, counts } = stub(script);
    const slowFirstRead = fakeRpcServer({
      getTransaction: async () => {
        await clock.sleep(SUBMIT_BUDGET_MS - 12_000);
        return server.getTransaction("");
      },
      sendTransaction: server.sendTransaction.bind(server),
    });
    await expect(
      submitAndWait(
        ENVELOPE.signed,
        "testnet",
        undefined,
        () => slowFirstRead,
        () => null,
        clock
      )
    ).rejects.toBeInstanceOf(TxUnsettledError);
    expect(counts.sends).toBe(1);
  });
});

/** `tx` with its fee paid by another account. */
function sponsored(tx: Transaction): string {
  const sponsor = Keypair.random();
  const bumped = TransactionBuilder.buildFeeBumpTransaction(sponsor, "200", tx, Networks.TESTNET);
  bumped.sign(sponsor);
  return bumped.toXDR();
}

describe("how soon a verdict is given", () => {
  /** When a transaction that shows up `after` ms after its send is answered for. */
  async function answeredAt(
    signed: string,
    after: number,
    sent: rpc.Api.SendTransactionResponse | Error = pending
  ): Promise<number> {
    const clock = fakeClock();
    let sentAt: number | null = null;
    const server = fakeRpcServer({
      getTransaction: async () =>
        sentAt !== null && clock.now() >= sentAt + after ? success : notFound,
      sendTransaction: async () => {
        sentAt = clock.now();
        if (sent instanceof Error) throw sent;
        return sent;
      },
    });
    await submitAndWait(
      signed,
      "testnet",
      undefined,
      () => server,
      () => null,
      clock
    );
    return clock.now();
  }

  test.each<[string, string]>([
    ["a merge", signedWith(MERGE).toXDR()],
    ["a merge after the cleanup", signedWith(BUMP, MERGE).toXDR()],
    ["a merge and the payment a relay makes with it", signedWith(MERGE, RELAYED).toXDR()],
    ["a cleanup, a merge and that payment", signedWith(BUMP, MERGE, RELAYED).toXDR()],
    ["a merge with a sponsored fee", sponsored(signedWith(MERGE, RELAYED))],
    ["a transaction that more of the close comes after", ENVELOPE.signed],
    ["one of those with a sponsored fee", sponsored(signedWith(BUMP))],
  ])("%s is asked for every half second", async (_which, signed) => {
    for (const after of [400, 3_100, 5_900]) {
      expect((await answeredAt(signed, after)) - after).toBeLessThanOrEqual(500);
      const unanswered = await answeredAt(signed, after, new Error("socket hang up"));
      expect(unanswered - after).toBeLessThanOrEqual(500);
    }
  });

  test("a merge is looked for until the time of its submit is up", async () => {
    const lastRead = SUBMIT_BUDGET_MS - POLL_INTERVAL_MS;
    expect(await answeredAt(signedWith(MERGE).toXDR(), lastRead)).toBe(lastRead);
  });

  test("a merge that never shows up is asked about no more than twice a second", async () => {
    const { server, counts } = stub({ reads: [notFound], sends: [pending] });
    await expect(
      submitAndWait(
        signedWith(MERGE).toXDR(),
        "testnet",
        undefined,
        () => server,
        () => null,
        fakeClock()
      )
    ).rejects.toBeInstanceOf(TxPendingError);
    expect(counts.reads).toBeLessThanOrEqual(1 + SUBMIT_BUDGET_MS / POLL_INTERVAL_MS);
    expect(POLL_INTERVAL_MS).toBeGreaterThanOrEqual(500);
  });
});

describe("the ledger of the last transaction of an account", () => {
  const landed = (ledger: number): Script => ({
    reads: [successfulTransaction({ ledger })],
    sends: [new Error("must not send")],
  });
  const failure = failedTransaction({ ledger: 77 });
  const known = (): number => lastTransactionLedger("testnet", SOURCE.publicKey());

  beforeEach(resetRpcProviders);
  afterEach(() => void setSystemTime());

  test.each<[string, Script]>([
    ["had landed before", landed(77)],
    ["had failed before", { reads: [failure], sends: [new Error("must not send")] }],
    ["shows up later", { reads: [notFound, notFound, success], sends: [pending] }],
    ["shows up as failed", { reads: [notFound, failure], sends: [pending] }],
    [
      "was sent with no answer",
      { reads: [notFound, success], sends: [new Error("socket closed")] },
    ],
    ["is refused the second time", { reads: [notFound, success], sends: [rejected("txBadSeq")] }],
    [
      "a busy node puts off",
      { reads: [notFound, success], sends: [sendResult("TRY_AGAIN_LATER")] },
    ],
  ])("is known when it %s", async (_how, script) => {
    await run(script).result.catch(() => undefined);
    expect(known()).toBe(77);
  });

  test("is known for the account whose transaction it was, whoever paid its fee", async () => {
    const { server } = stub(landed(77));
    await submitAndWait(
      sponsored(signedWith(BUMP)),
      "testnet",
      undefined,
      () => server,
      () => null,
      fakeClock()
    );
    expect(known()).toBe(77);
  });

  test("is not known when nobody has seen the transaction", async () => {
    await run({ reads: [notFound], sends: [pending] }).result.catch(() => undefined);
    expect(known()).toBe(0);
  });

  test("does not go back when an older transaction is sent again", async () => {
    await run(landed(77)).result;
    await run(landed(70)).result;
    expect(known()).toBe(77);
  });

  test("is one for each account and network", async () => {
    await run(landed(77)).result;
    expect(lastTransactionLedger("testnet", RELAY)).toBe(0);
    noteTransactionLedger("testnet", RELAY, 78);
    expect([known(), lastTransactionLedger("testnet", RELAY)]).toEqual([77, 78]);
    expect(lastTransactionLedger("mainnet", SOURCE.publicKey())).toBe(0);
  });

  test("is known for a minute", async () => {
    const now = Date.now();
    setSystemTime(now);
    await run(landed(77)).result;
    setSystemTime(now + 59_999);
    expect(known()).toBe(77);
    setSystemTime(now + 60_000);
    expect(known()).toBe(0);
  });
});

describe("retry and status", () => {
  const submitWith = (script: Script) => {
    const { server, counts } = stub(script);
    const statuses: string[] = [];
    const clock = fakeClock();
    const result = submitAndWait(
      ENVELOPE.signed,
      "testnet",
      (status) => statuses.push(status),
      () => server,
      () => null,
      clock
    );
    return { result, counts, statuses, clock };
  };

  test("a send accepted after TRY_AGAIN_LATER is polled to its confirmation", async () => {
    const { result, counts, statuses, clock } = submitWith({
      reads: [notFound, notFound, success],
      sends: [sendResult("TRY_AGAIN_LATER"), sendResult("TRY_AGAIN_LATER"), pending],
    });
    expect((await result).ledger).toBe(77);
    expect(counts.sends).toBe(3);
    expect(clock.slept.slice(0, 2)).toEqual([4_000, 4_000]);
    expect(statuses).toEqual([
      "Submitting to Stellar network...",
      "Network busy, retrying (1/3)…",
      "Network busy, retrying (2/3)…",
      "Waiting for ledger confirmation...",
    ]);
  });

  test("the third TRY_AGAIN_LATER ends the retries without a fourth send", async () => {
    const { result, counts, statuses } = submitWith({
      reads: [notFound],
      sends: [sendResult("TRY_AGAIN_LATER")],
    });
    await expect(result).rejects.toBeInstanceOf(TxUnsettledError);
    expect(counts.sends).toBe(3);
    expect(statuses.filter((s) => s.startsWith("Network busy"))).toHaveLength(2);
  });

  test("DUPLICATE is polled like an accepted send", async () => {
    const { result, counts, statuses } = submitWith({
      reads: [notFound, success],
      sends: [sendResult("DUPLICATE")],
    });
    expect(await result).toEqual({ txHash: ENVELOPE.hash, ledger: 77, confirmed: success });
    expect(counts.sends).toBe(1);
    expect(statuses.at(-1)).toBe("Waiting for ledger confirmation...");
  });

  test("a transaction already confirmed reports it and sends nothing", async () => {
    const { result, counts, statuses } = submitWith({ reads: [success], sends: [pending] });
    expect((await result).ledger).toBe(77);
    expect(counts.sends).toBe(0);
    expect(statuses).toEqual(["Submitting to Stellar network...", "Already confirmed."]);
  });

  test("a result that cannot be serialized reads as no result", () => {
    expect(serializeResultXdr(undefined)).toBe("");
    expect(serializeResultXdr("AAAA")).toBe("AAAA");
    expect(serializeResultXdr({ toXDR: () => "BBBB" })).toBe("BBBB");
    expect(
      serializeResultXdr({
        toXDR: () => {
          throw new Error("not xdr");
        },
      })
    ).toBe("");
    expect(serializeResultXdr({})).toBe("");
  });
});

describe("the budgets nest", () => {
  const web = resolve(import.meta.dir, "../../../web");
  const read = (path: string) => readFileSync(resolve(web, path), "utf8");

  test("API budget < SDK timeout < route maxDuration < browser timeout", () => {
    const route = read("app/api/v1/[network]/submit/route.ts");
    const maxDuration = Number(/export const maxDuration = (\d+)/.exec(route)?.[1]) * 1000;
    const sdkTimeout = Number(
      /timeout: ([\d_]+)/.exec(read("lib/api/server-client.ts"))?.[1]?.replace("_", "")
    );
    const browser = Number(
      /SUBMIT_TIMEOUT_MS = ([\d_]+)/
        .exec(read("lib/stellar/submit-via-api.ts"))?.[1]
        ?.replace("_", "")
    );
    expect(SUBMIT_BUDGET_MS + RPC_READ_TIMEOUT_MS).toBeLessThanOrEqual(sdkTimeout);
    expect(sdkTimeout).toBeLessThan(maxDuration);
    expect(maxDuration).toBeLessThan(browser);
  });
});
