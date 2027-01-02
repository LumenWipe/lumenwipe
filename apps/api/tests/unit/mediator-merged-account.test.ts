import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { HttpException, Logger } from "@nestjs/common";
import {
  Account,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { defaultAccountReader, defaultClock, defaultExchangeRegistry } from "@/common/ports";
import { RPC_URLS } from "@/config/networks";
import { servedRegistry } from "@/lib/exchange-registry";
import { noteTransactionLedger, resetRpcProviders } from "@/lib/stellar/rpc";
import { MediatorSigningService } from "@/mediator/mediator-signing.service";
import { fakeFetch } from "../support/fetch";
import { inRequestContext } from "../support/request-context";
import { HOLDER, rpcAnswer, type LedgerState } from "./fixtures/changing-ledger";
import { virtualTime } from "./fixtures/virtual-time";

// The account a co-sign is judged against, read by the API's own reader from RPC nodes that can be
// behind the transaction they are asked about.

const RELAY = Keypair.random();
const EXCHANGE = servedRegistry().entries[0]!.address;

/** The ledger the forward was built on: 50 XLM, all of it sent on but the fee. */
const BUILT_ON: LedgerState = { number: 200, sequence: 100, shares: 0n, tokens: 0n, xlm: 50 };
const PAID_SINCE: LedgerState = { ...BUILT_ON, number: 201, xlm: 75 };
/** Before the account's last transaction, which sent 10 XLM away. */
const BEFORE: LedgerState = { ...BUILT_ON, number: 199, sequence: 99, xlm: 60 };

const realFetch = globalThis.fetch;
let clock: ReturnType<typeof virtualTime>;

beforeEach(() => {
  resetRpcProviders();
  spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  clock = virtualTime();
});

afterEach(() => {
  clock.restore();
  mock.restore();
  globalThis.fetch = realFetch;
});

/** Each read of the ledger is answered from the next of `nodes`, and from the last one on. */
function answerFrom(...nodes: LedgerState[]): { asked: string[] } {
  const asked: string[] = [];
  globalThis.fetch = fakeFetch((url, init) => {
    asked.push(new URL(url).origin);
    return rpcAnswer(String(init?.body), nodes[Math.min(asked.length, nodes.length) - 1]!);
  });
  return { asked };
}

/** "signed", or how it was refused. */
async function cosign(): Promise<unknown> {
  const source = new Account(HOLDER, String(BUILT_ON.sequence));
  const transaction = new TransactionBuilder(source, {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.accountMerge({ destination: RELAY.publicKey() }))
    .addOperation(
      Operation.payment({
        source: RELAY.publicKey(),
        destination: EXCHANGE,
        asset: Asset.native(),
        amount: "49.9999800",
      })
    )
    .addMemo(Memo.text("deposit-4411"))
    .setTimeout(300)
    .build()
    .toXDR();
  const service = new MediatorSigningService(
    { keypair: () => RELAY, configuredPublicKey: () => RELAY.publicKey() },
    defaultExchangeRegistry,
    defaultClock,
    defaultAccountReader
  );
  try {
    await inRequestContext(() => service.sign("testnet", { transaction }));
    return "signed";
  } catch (error) {
    if (!(error instanceof HttpException)) throw error;
    return { status: error.getStatus(), ...(error.getResponse() as { error: object }).error };
  }
}

test("the account is read from the RPC, which the transaction was built on, and from nothing else", async () => {
  const { asked } = answerFrom(BUILT_ON);
  expect(await cosign()).toBe("signed");
  expect(asked).toEqual([new URL(RPC_URLS.testnet).origin]);
});

test("XLM that arrived since is not left behind", async () => {
  answerFrom(PAID_SINCE);
  expect(await cosign()).toMatchObject({ status: 409, code: "state_changed" });
});

test("an RPC node that has not got to the account's last transaction is asked again until it has", async () => {
  noteTransactionLedger("testnet", HOLDER, BUILT_ON.number);
  const { asked } = answerFrom(BEFORE, BEFORE, BUILT_ON);
  expect(await cosign()).toBe("signed");
  expect(asked).toHaveLength(3);
});

test("one that never gets there is an outage, whether or not this process sent that transaction", async () => {
  const unread = {
    status: 503,
    code: "service_unavailable",
    message: "The account being closed could not be read from the network. Retry in a moment.",
  };
  for (const isKnown of [true, false]) {
    resetRpcProviders();
    if (isKnown) noteTransactionLedger("testnet", HOLDER, BUILT_ON.number);
    answerFrom(BEFORE);
    expect([isKnown, await cosign()]).toEqual([isKnown, unread]);
  }
});
