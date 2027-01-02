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
import {
  MEDIATOR_PUBLIC_KEYS,
  PATH_ROUTING_API_URLS,
  RPC_FALLBACKS,
  RPC_URLS,
} from "@/config/networks";
import * as contractRegistry from "@/lib/contract-registry";
import * as exchangeRegistry from "@/lib/exchange-registry";
import {
  assetDecisionId,
  DESTINATION_ACK_CHOICE,
  destinationDecisionId,
  tokenDecisionId,
  TRANSFER_CHOICE,
} from "@/lib/close-api/decisions";
import {
  detectDefiPositionsViaDirectRead,
  POOL_CATALOGUE_TTL_MS,
} from "@/lib/defi-positions/testnet-direct-read";
import { resetRpcProviders } from "@/lib/stellar/rpc";
import { inertStats } from "../support/close-controller";
import { fakeFetch } from "../support/fetch";
import { inRequestContext } from "../support/request-context";
import {
  asksForTheToken,
  HOLDER,
  horizonAnswer,
  LINE_ASSET,
  PAID_TOKEN,
  RECEIVER,
  rpcAnswer,
  UPGRADED_IN,
  type LedgerState,
} from "./fixtures/changing-ledger";

const HORIZON = "https://horizon.test";
const RPC = "https://rpc-a.test";
const DEST = Keypair.random().publicKey();
/** Is paid by the relay account, into which the account merges. */
const EXCHANGE = Keypair.random().publicKey();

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

interface Change {
  before: LedgerState;
  now: LedgerState;
  /** Where the account's XLM goes, `DEST` when absent. */
  destination?: string;
}

const CHANGES: Record<string, Change> = {
  "it left its pool": { ...TAKEN_OUT, now: { ...TAKEN_OUT.now, sequence: 101 } },
  "somebody else took it out of its pool": TAKEN_OUT,
  "it entered a pool": { ...PUT_IN, now: { ...PUT_IN.now, sequence: 101 } },
  "somebody else put its tokens into a pool": PUT_IN,
  "somebody else put their own into a pool for it": { ...PUT_IN, before: IN_NONE },
  ...Object.fromEntries(
    (["of the pool", "of what names its code"] as const).map((ammUpgrade) => [
      `an upgrade ${ammUpgrade} moved its shares`,
      {
        before: { ...IN_NONE, ammShares: 7n },
        now: { ...IN_NONE, number: UPGRADED_IN, ammShares: 7n, ammUpgrade },
      },
    ])
  ),
};

const PAID_IN_XLM = {
  before: IN_THE_POOL,
  now: { number: 200, sequence: 100, shares: 0n, tokens: 0n, xlm: 90 },
};
const SENT_XLM = { before: IN_NONE, now: { ...IN_NONE, number: 200, xlm: 90 } };

/** Changes the account's own entry shows. What a pool pays in XLM shows nowhere else. */
const IN_THE_ACCOUNT: Record<string, Change> = {
  "it left its pool": CHANGES["it left its pool"]!,
  "it entered a pool": CHANGES["it entered a pool"]!,
  "it took XLM out of its pool": { ...PAID_IN_XLM, now: { ...PAID_IN_XLM.now, sequence: 101 } },
  "somebody else took XLM out of its pool": PAID_IN_XLM,
  "somebody else did, and it closes to an exchange": { ...PAID_IN_XLM, destination: EXCHANGE },
  // Nothing has to be taken out first here, so a round nobody tells of these does merge.
  "it was sent XLM, and it closes to an exchange": { ...SENT_XLM, destination: EXCHANGE },
  "it was sent XLM, and has a trustline to empty": {
    before: { ...SENT_XLM.before, line: 30 },
    now: { ...SENT_XLM.now, line: 30 },
  },
};

/** How much later than now it is for the service. From the start, more than a list of pools lasts that
 *  another file may have left in this process. */
let elapsedMs = 2 * POOL_CATALOGUE_TTL_MS;

const saved = {
  fetch: globalThis.fetch,
  horizon: PATH_ROUTING_API_URLS.testnet,
  rpc: RPC_URLS.testnet,
  fallbacks: RPC_FALLBACKS.testnet,
  relay: MEDIATOR_PUBLIC_KEYS.testnet,
  relaySecret: process.env.MEDIATOR_SECRET_TESTNET,
};

beforeAll(() => {
  const now = Date.now.bind(Date);
  spyOn(Date, "now").mockImplementation(() => now() + elapsedMs);
  spyOn(contractRegistry, "isRegistryFresh").mockReturnValue(true);
  spyOn(exchangeRegistry, "requiresMediatorForAddress").mockImplementation(
    (address) => address === EXCHANGE
  );
  spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  const relay = Keypair.random();
  MEDIATOR_PUBLIC_KEYS.testnet = relay.publicKey();
  process.env.MEDIATOR_SECRET_TESTNET = relay.secret();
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
  MEDIATOR_PUBLIC_KEYS.testnet = saved.relay;
  if (saved.relaySecret === undefined) delete process.env.MEDIATOR_SECRET_TESTNET;
  else process.env.MEDIATOR_SECRET_TESTNET = saved.relaySecret;
});

interface Views {
  horizon: LedgerState;
  /** The ledger that answers an RPC request, by its place in the round. */
  rpc: (request: number) => LedgerState;
}

interface Played {
  requests: number;
  /** Whether its first look at the positions took the list of pools from an earlier round. */
  remembers: boolean;
  /** The RPC request that first asks how much of the token the account holds. */
  tokenAskedAt: number;
  merge: Transaction | undefined;
  built: boolean;
}

/** One whole round of a close to `destination`, which sends what else the account holds to `RECEIVER`. */
async function play(
  { horizon, rpc }: Views,
  deadlineMs?: number,
  destination = DEST
): Promise<Played> {
  resetRpcProviders();
  let requests = 0;
  let remembers = false;
  let tokenAskedAt = Infinity;
  globalThis.fetch = fakeFetch((url, init) => {
    if (new URL(url).origin === HORIZON) return horizonAnswer(url.slice(HORIZON.length), horizon);
    const body = String(init?.body);
    if (asksForTheToken(body)) tokenAskedAt = Math.min(tokenAskedAt, requests);
    // A list is checked with this. The round's second look does it too, with the list of its first.
    if (tokenAskedAt === Infinity && body.includes('"getEvents"')) remembers = true;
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
  const keep = { choice: TRANSFER_CHOICE, params: { destination: RECEIVER } };
  const round = await inRequestContext(
    () =>
      service.transactions("testnet", {
        source: HOLDER,
        destination,
        decisions: [
          { id: destinationDecisionId(destination), choice: DESTINATION_ACK_CHOICE },
          { id: tokenDecisionId(PAID_TOKEN), ...keep },
          { id: assetDecisionId(LINE_ASSET.toString()), ...keep },
        ],
      }),
    deadlineMs
  ).catch(() => null);
  const merge = (round?.transactions ?? [])
    .map(({ xdr }) => TransactionBuilder.fromXDR(xdr, Networks.TESTNET) as Transaction)
    .find((tx) => tx.operations.some(({ type }) => type === "accountMerge"));
  return { requests, remembers, tokenAskedAt, merge, built: round !== null };
}

/** The list of pools a round starts with: none, one read well before the change, or one read right after
 *  it. */
const LISTS = { none: null, old: 150, new: 200 };

/** Leaves the process with that list, as an earlier look at the positions on that ledger would. */
async function startWithList(ledger: number | null, now: LedgerState): Promise<void> {
  elapsedMs += POOL_CATALOGUE_TTL_MS;
  if (ledger === null) return;
  const ammUpgrade = ledger < now.number ? undefined : now.ammUpgrade;
  const earlier = { ...IN_NONE, number: ledger, ammUpgrade };
  resetRpcProviders();
  globalThis.fetch = fakeFetch((_url, init) => rpcAnswer(String(init?.body), earlier));
  await detectDefiPositionsViaDirectRead(HOLDER, "testnet");
}

/** One place in the round where the ledger can change, and how the round played with it ended. */
interface Place {
  list: string;
  request: number;
  /** Whether the round had asked about the token by then. */
  afterToken: boolean;
  /** Whether the round had an answer from after it. */
  isTold: boolean;
  /** Whether it led to a merge that goes through and leaves something behind. */
  leaves: boolean;
  merges: boolean;
}

/** Plays the round for each place `viewsAt` can put a change at, as long as it falls inside the
 *  round, with each of the lists. */
async function placesIn(
  now: LedgerState,
  viewsAt: (request: number) => Views,
  destination?: string
): Promise<Place[]> {
  const places: Place[] = [];
  for (const [list, ledger] of Object.entries(LISTS)) {
    for (let request = 0, last = false; !last; request++) {
      await startWithList(ledger, now);
      // With so little time a read is not asked again, so each round either ends or goes on with it.
      const round = await play(viewsAt(request), RPC_BEHIND_RETRY_MS, destination);
      expect({ list, request, remembers: round.remembers }).toEqual({
        list,
        request,
        remembers: ledger !== null,
      });
      places.push({
        list,
        request,
        afterToken: request > round.tokenAskedAt,
        isTold: request < round.requests,
        leaves: round.merge?.sequence === String(now.sequence + 1),
        merges: round.merge !== undefined,
      });
      last = request >= round.requests;
    }
  }
  return places;
}

const leaving = (places: Place[]): Place[] => places.filter(({ leaves }) => leaves);
const PLACES_AT_LEAST = 10 * Object.keys(LISTS).length;

test("answers from a node a ledger behind never lead to a merge that leaves something there", async () => {
  for (const [change, { before, now }] of Object.entries(CHANGES)) {
    const one = await placesIn(now, (late) => ({
      horizon: now,
      rpc: (request) => (request === late ? before : now),
    }));
    const first = await placesIn(now, (last) => ({
      horizon: now,
      rpc: (request) => (request <= last ? before : now),
    }));
    expect({ change, one: leaving(one), first: leaving(first) }).toEqual({
      change,
      one: [],
      first: [],
    });
    expect(one.length).toBeGreaterThan(PLACES_AT_LEAST);
  }
}, 60_000);

test("a position somebody else takes out before Horizon shows it leaves nothing behind", async () => {
  const { before, now } = TAKEN_OUT;
  const whileBuilding = await placesIn(now, (landsAt) => ({
    horizon: before,
    rpc: (request) => (request < landsAt ? before : now),
  }));
  const one = await placesIn(now, (late) => ({
    horizon: before,
    rpc: (request) => (request === late ? before : now),
  }));
  expect(leaving(whileBuilding)).toEqual([]);
  expect(leaving(one)).toEqual([]);
  expect(whileBuilding.length).toBeGreaterThan(PLACES_AT_LEAST);
});

test("tokens a round has seen never go into a pool behind its back", async () => {
  const { before, now } = PUT_IN;
  const places = await placesIn(now, (landsAt) => ({
    horizon: before,
    rpc: (request) => (request < landsAt ? before : now),
  }));
  const afterToken = places.filter((place) => place.afterToken);
  expect(leaving(afterToken)).toEqual([]);
  expect(afterToken.length).toBeGreaterThan(4 * Object.keys(LISTS).length);
});

test("a round never merges once an answer came from after the account changed", async () => {
  for (const [change, { before, now, destination }] of Object.entries(IN_THE_ACCOUNT)) {
    const places = await placesIn(
      now,
      (landsAt) => ({ horizon: before, rpc: (request) => (request < landsAt ? before : now) }),
      destination
    );
    const told = places.filter((place) => place.isTold);
    expect({ change, merges: told.filter((place) => place.merges) }).toEqual({
      change,
      merges: [],
    });
    expect(told.length).toBeGreaterThan(PLACES_AT_LEAST);
    const untold = places.filter((place) => !place.isTold);
    const mergesUntold = before.shares + before.tokens === 0n;
    expect({ change, merges: untold.map((place) => place.merges) }).toEqual({
      change,
      merges: Object.keys(LISTS).map(() => mergesUntold),
    });
  }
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
