import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { Logger } from "@nestjs/common";
import { Keypair, Networks, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { CloseService } from "@/close/close.service";
import {
  defaultClock,
  defaultCloseBuilder,
  defaultCloseReader,
  defaultExchangeRegistry,
  defaultRpcServerFactory,
  submitterFor,
} from "@/common/ports";
import { RPC_BEHIND_RETRY_MS } from "@/config/constants";
import { PATH_ROUTING_API_URLS, RPC_FALLBACKS, RPC_URLS } from "@/config/networks";
import * as contractRegistry from "@/lib/contract-registry";
import {
  DESTINATION_ACK_CHOICE,
  destinationDecisionId,
  tokenDecisionId,
  TRANSFER_CHOICE,
} from "@/lib/close-api/decisions";
import { resetRpcProviders } from "@/lib/stellar/rpc";
import { inertStats } from "../support/close-controller";
import { fakeFetch } from "../support/fetch";
import { inRequestContext } from "../support/request-context";
import {
  HOLDER,
  horizonAnswer,
  PAID_TOKEN,
  rpcAnswer,
  type LedgerState,
} from "./fixtures/changing-ledger";

const HORIZON = "https://horizon.test";
const RPC = "https://rpc-a.test";
const DEST = Keypair.random().publicKey();
const WALLET = Keypair.random().publicKey();

const IN_THE_POOL = { number: 199, sequence: 100, shares: 7n, tokens: 0n };
const PAID_OUT = { number: 200, shares: 0n, tokens: 500n };
/** The account has just left its pool, and what that paid out has to move before the merge. */
const EXITS: Record<string, LedgerState> = {
  "in a transaction of its own": { ...PAID_OUT, sequence: 101 },
  "in a transaction somebody else sent": { ...PAID_OUT, sequence: 100 },
};

const saved = {
  fetch: globalThis.fetch,
  horizon: PATH_ROUTING_API_URLS.testnet,
  rpc: RPC_URLS.testnet,
  fallbacks: RPC_FALLBACKS.testnet,
};

beforeAll(() => {
  spyOn(contractRegistry, "isRegistryFresh").mockReturnValue(true);
  spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  PATH_ROUTING_API_URLS.testnet = HORIZON;
  RPC_URLS.testnet = RPC;
  RPC_FALLBACKS.testnet = [];
});

afterAll(() => {
  mock.restore();
  globalThis.fetch = saved.fetch;
  PATH_ROUTING_API_URLS.testnet = saved.horizon;
  RPC_URLS.testnet = saved.rpc;
  RPC_FALLBACKS.testnet = saved.fallbacks;
});

/** One whole round, with RPC request number `late` answered by a node still at the ledger before. */
async function play(
  now: LedgerState,
  late: number | null,
  deadlineMs?: number
): Promise<{ requests: number; merge: Transaction | undefined; built: boolean }> {
  resetRpcProviders();
  let requests = 0;
  globalThis.fetch = fakeFetch((url, init) =>
    new URL(url).origin === HORIZON
      ? horizonAnswer(url.slice(HORIZON.length), now)
      : rpcAnswer(String(init?.body), requests++ === late ? IN_THE_POOL : now)
  );
  const service = new CloseService(
    inertStats(),
    defaultCloseReader,
    defaultCloseBuilder,
    submitterFor(defaultRpcServerFactory),
    defaultExchangeRegistry,
    defaultClock
  );
  const round = await inRequestContext(
    () =>
      service.transactions("testnet", {
        source: HOLDER,
        destination: DEST,
        decisions: [
          { id: destinationDecisionId(DEST), choice: DESTINATION_ACK_CHOICE },
          {
            id: tokenDecisionId(PAID_TOKEN),
            choice: TRANSFER_CHOICE,
            params: { destination: WALLET },
          },
        ],
      }),
    deadlineMs
  ).catch(() => null);
  const merge = (round?.transactions ?? [])
    .map(({ xdr }) => TransactionBuilder.fromXDR(xdr, Networks.TESTNET) as Transaction)
    .find((tx) => tx.operations.some(({ type }) => type === "accountMerge"));
  return { requests, merge, built: round !== null };
}

test("one answer from a node a ledger behind never leads to a merge that leaves something there", async () => {
  for (const [exit, now] of Object.entries(EXITS)) {
    // The second sweep of a process asks at once for what the first one learned to ask for.
    await play(now, null);
    const { requests, built } = await play(now, null);
    expect({ exit, built, asksEnough: requests > 10 }).toEqual({
      exit,
      built: true,
      asksEnough: true,
    });
    const leaving: number[] = [];
    for (let late = 0; late < requests; late++) {
      // With so little time a read is not asked again, so each round either ends or goes on with it.
      const { merge } = await play(now, late, RPC_BEHIND_RETRY_MS);
      if (merge?.sequence === String(now.sequence + 1)) leaving.push(late);
    }
    expect({ exit, leaving }).toEqual({ exit, leaving: [] });
  }
});

test("a round goes on once the node that was behind has caught up", async () => {
  const now = EXITS["in a transaction of its own"]!;
  await play(now, null);
  const { requests } = await play(now, null);
  const last = await play(now, requests - 1);
  expect(last.built).toBe(true);
  expect(last.requests).toBe(requests + 1);
});
