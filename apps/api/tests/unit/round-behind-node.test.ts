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
  asksForTheToken,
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

/** What the last ledger brought, and how the one before it still shows the account. */
const IN_THE_POOL = { number: 199, sequence: 100, shares: 7n, tokens: 0n };
const IN_NONE = { number: 199, sequence: 100, shares: 0n, tokens: 0n };
const TAKEN_OUT = {
  before: IN_THE_POOL,
  now: { number: 200, sequence: 100, shares: 0n, tokens: 500n },
};
/** By a call the account signed and somebody else sent, so its sequence stays where it was. */
const PUT_IN = {
  before: { ...IN_NONE, tokens: 500n },
  now: { number: 200, sequence: 100, shares: 7n, tokens: 0n },
};
const CHANGES: Record<string, { before: LedgerState; now: LedgerState }> = {
  "it left its pool": { ...TAKEN_OUT, now: { ...TAKEN_OUT.now, sequence: 101 } },
  "somebody else took it out of its pool": TAKEN_OUT,
  "it entered a pool": { ...PUT_IN, now: { ...PUT_IN.now, sequence: 101 } },
  "somebody else put its tokens into a pool": PUT_IN,
  "somebody else put their own into a pool for it": { ...PUT_IN, before: IN_NONE },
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

interface Views {
  horizon: LedgerState;
  /** The ledger that answers an RPC request, by its place in the round. */
  rpc: (request: number) => LedgerState;
}

interface Played {
  requests: number;
  /** The RPC request that first asks how much of the token the account holds. */
  tokenAskedAt: number;
  merge: Transaction | undefined;
  built: boolean;
}

/** One whole round. */
async function play({ horizon, rpc }: Views, deadlineMs?: number): Promise<Played> {
  resetRpcProviders();
  let requests = 0;
  let tokenAskedAt = Infinity;
  globalThis.fetch = fakeFetch((url, init) => {
    if (new URL(url).origin === HORIZON) return horizonAnswer(url.slice(HORIZON.length), horizon);
    const body = String(init?.body);
    if (asksForTheToken(body)) tokenAskedAt = Math.min(tokenAskedAt, requests);
    return rpcAnswer(body, rpc(requests++));
  });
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
  return { requests, tokenAskedAt, merge, built: round !== null };
}

/** Plays the round once for each place `viewsAt` can put a change at, as long as it falls inside the
 *  round, and gives those that led to a merge which goes through and leaves something behind. */
async function leavingAt(
  now: LedgerState,
  viewsAt: (request: number) => Views
): Promise<{ played: number; leaving: number[] }> {
  const leaving: number[] = [];
  for (let request = 0; ; request++) {
    // With so little time a read is not asked again, so each round either ends or goes on with it.
    const { requests, merge } = await play(viewsAt(request), RPC_BEHIND_RETRY_MS);
    if (merge?.sequence === String(now.sequence + 1)) leaving.push(request);
    if (request >= requests) return { played: request, leaving };
  }
}

const NOTHING_LEFT = { played: expect.any(Number), leaving: [] };

test("answers from a node a ledger behind never lead to a merge that leaves something there", async () => {
  for (const [change, { before, now }] of Object.entries(CHANGES)) {
    const one = await leavingAt(now, (late) => ({
      horizon: now,
      rpc: (request) => (request === late ? before : now),
    }));
    const first = await leavingAt(now, (last) => ({
      horizon: now,
      rpc: (request) => (request <= last ? before : now),
    }));
    expect({ change, one, first }).toEqual({ change, one: NOTHING_LEFT, first: NOTHING_LEFT });
    expect(one.played).toBeGreaterThan(10);
  }
});

test("a position somebody else takes out before Horizon shows it leaves nothing behind", async () => {
  const { before, now } = TAKEN_OUT;
  const whileBuilding = await leavingAt(now, (landsAt) => ({
    horizon: before,
    rpc: (request) => (request < landsAt ? before : now),
  }));
  const one = await leavingAt(now, (late) => ({
    horizon: before,
    rpc: (request) => (request === late ? before : now),
  }));
  expect({ whileBuilding, one }).toEqual({ whileBuilding: NOTHING_LEFT, one: NOTHING_LEFT });
  expect(whileBuilding.played).toBeGreaterThan(10);
});

test("tokens a round has seen never go into a pool behind its back", async () => {
  const { before, now } = PUT_IN;
  const { played, leaving } = await leavingAt(now, (landsAt) => ({
    horizon: before,
    rpc: (request) => (request < landsAt ? before : now),
  }));
  const { tokenAskedAt } = await play({ horizon: before, rpc: () => before });
  expect(leaving.filter((landsAt) => landsAt > tokenAskedAt)).toEqual([]);
  expect(played).toBeGreaterThan(tokenAskedAt + 5);
});

test("a round goes on once the node that was behind has caught up", async () => {
  const { before, now } = CHANGES["it left its pool"]!;
  const upToDate = { horizon: now, rpc: () => now };
  // The second sweep of a process asks at once for what the first one learned to ask for.
  await play(upToDate);
  const { requests } = await play(upToDate);
  const last = await play({
    horizon: now,
    rpc: (request) => (request === requests - 1 ? before : now),
  });
  expect(last.built).toBe(true);
  expect(last.requests).toBe(requests + 1);
});
