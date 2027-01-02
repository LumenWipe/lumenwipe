import { afterAll, beforeAll, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { HttpException, Logger } from "@nestjs/common";
import { Keypair, Networks, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import type { AccountState, TransactionsResponse } from "@lumenwipe/types";
import { CloseService } from "@/close/close.service";
import {
  defaultClock,
  defaultCloseBuilder,
  defaultCloseReader,
  defaultExchangeRegistry,
  defaultRpcServerFactory,
  submitterFor,
  type CloseBuilderPort,
  type CloseReaderPort,
} from "@/common/ports";
import { HORIZON_CATCH_UP_MS, HORIZON_CATCH_UP_RETRY_MS } from "@/config/constants";
import {
  HORIZON_FALLBACKS,
  PATH_ROUTING_API_URLS,
  RPC_FALLBACKS,
  RPC_URLS,
} from "@/config/networks";
import * as contractRegistry from "@/lib/contract-registry";
import { DESTINATION_ACK_CHOICE, destinationDecisionId } from "@/lib/close-api/decisions";
import { mapDomainError, TRANSACTION_ERRORS } from "@/lib/close-api/domain-errors";
import { confirmIfStale, startRound } from "@/lib/close-api/round-start";
import { pinHorizonSource } from "@/lib/stellar/provider-failover";
import { IssuerReadError } from "@/lib/close-api/issuance-preflight";
import {
  getRpcServer,
  noteTransactionLedger,
  readLatestLedger,
  requestLedger,
  resetRpcProviders,
} from "@/lib/stellar/rpc";
import { AccountNotFoundError, AccountStateChangedError } from "@/lib/utils/errors";
import { inertStats } from "../support/close-controller";
import { fakeFetch, neverAnswers } from "../support/fetch";
import { inRequestContext } from "../support/request-context";
import { quietRound } from "../support/round-start";
import { unhandledDuring } from "../support/unhandled-rejections";
import {
  asksForTheAccount,
  HOLDER,
  horizonAnswer,
  rpcAnswer,
  type LedgerState,
} from "./fixtures/changing-ledger";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { virtualTime } from "./fixtures/virtual-time";

const HORIZON = "https://horizon.test";
const RPC = "https://rpc-a.test";
const DEST = Keypair.random().publicKey();
const HOLDS_NOTHING: LedgerState = { number: 200, sequence: 100, shares: 0n, tokens: 0n };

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
  setSystemTime();
  globalThis.fetch = saved.fetch;
  PATH_ROUTING_API_URLS.testnet = saved.horizon;
  RPC_URLS.testnet = saved.rpc;
  RPC_FALLBACKS.testnet = saved.fallbacks;
});

const isForHorizon = (url: string): boolean => new URL(url).hostname.startsWith("horizon");

/** What both providers say about `ledger`. */
const answerFrom = (ledger: LedgerState, url: string, init?: RequestInit): Response =>
  isForHorizon(url)
    ? horizonAnswer(url.slice(new URL(url).origin.length), ledger)
    : rpcAnswer(String(init?.body), ledger);

const close = (
  reader: Partial<CloseReaderPort> = {},
  builder: Partial<CloseBuilderPort> = {}
): Promise<unknown> =>
  new CloseService(
    inertStats(),
    { ...defaultCloseReader, ...reader },
    { ...defaultCloseBuilder, ...builder },
    submitterFor(defaultRpcServerFactory),
    defaultExchangeRegistry,
    defaultClock
  ).transactions("testnet", {
    source: HOLDER,
    destination: DEST,
    decisions: [{ id: destinationDecisionId(DEST), choice: DESTINATION_ACK_CHOICE }],
  });

describe("the requests of a round that merges", () => {
  const ANSWER_MS = 100;
  interface Sent {
    at: number;
    what: string;
    body: string;
  }

  /** Each request and when it left, with providers that take `ANSWER_MS` to answer one, and
   *  `eventsMs` to answer for events. */
  async function play(eventsMs = ANSWER_MS): Promise<{ sent: Sent[]; took: number }> {
    const clock = virtualTime();
    const sent: Sent[] = [];
    globalThis.fetch = fakeFetch(async (url, init) => {
      const what = isForHorizon(url) ? url.slice(HORIZON.length) : "rpc";
      const body = String(init?.body);
      sent.push({ at: clock.elapsed(), what, body });
      const answerMs = body.includes("getEvents") ? eventsMs : ANSWER_MS;
      await new Promise((resolve) => setTimeout(resolve, answerMs));
      return answerFrom(HOLDS_NOTHING, url, init);
    });
    try {
      await inRequestContext(() => close());
      return { sent, took: clock.elapsed() };
    } finally {
      clock.restore();
    }
  }

  test("the account is the first thing Horizon is asked for, with all that needs only the addresses", async () => {
    resetRpcProviders();
    const { sent } = await play();
    const [first, ...others] = sent
      .filter(({ at, what }) => at === 0 && what !== "rpc")
      .map(({ what }) => what);
    expect(first).toBe(`/accounts/${HOLDER}`);
    expect(new Set(others)).toEqual(
      new Set([`/accounts/${DEST}`, `/assets?asset_issuer=${HOLDER}&limit=200`])
    );
  });

  test("they leave in four waves, once the process knows which pools there are", async () => {
    resetRpcProviders();
    await play();
    const { sent, took } = await play();
    expect(new Set(sent.map(({ at }) => at / ANSWER_MS))).toEqual(new Set([0, 1, 2, 3]));
    expect(took).toBe(4 * ANSWER_MS);
  });

  test("the ledger is asked for the account beside the token balances, however long the positions take", async () => {
    resetRpcProviders();
    await play();
    const { sent } = await play(5 * ANSWER_MS);
    const firstAt = (isMeant: (body: string) => boolean): number | undefined =>
      sent.find(({ what, body }) => what === "rpc" && isMeant(body))?.at;
    expect(firstAt((body) => body.includes("simulateTransaction"))).toBe(6 * ANSWER_MS);
    expect(firstAt(asksForTheAccount)).toBe(6 * ANSWER_MS);
  });
});

describe("a round that comes right after a transaction of its account", () => {
  const SENT_ONE: LedgerState = { ...HOLDS_NOTHING, number: 201, sequence: 101 };

  /** What a provider has `ms` after the round began. */
  type View = (ms: number) => LedgerState;
  const always =
    (ledger: LedgerState): View =>
    () =>
      ledger;
  const lateBy =
    (lagMs: number, ledger = SENT_ONE): View =>
    (ms) =>
      ms < lagMs ? HOLDS_NOTHING : ledger;

  interface Sent {
    at: number;
    url: string;
    body: string;
  }

  interface Scene {
    horizon: View;
    rpc?: View;
    /** The ledger this process knows the transaction is in, null when it does not. */
    sentIn?: number | null;
    answerMs?: number;
    rpcMs?: number;
    /** Takes the place of the provider's own answer. */
    instead?: (request: Sent) => Response | undefined;
    ask?: () => Promise<string>;
  }

  /** Builds a round, and says which sequence number it is for. */
  async function build(): Promise<string> {
    const { transactions } = (await close()) as TransactionsResponse;
    const built = TransactionBuilder.fromXDR(transactions[0]!.xdr, Networks.TESTNET) as Transaction;
    return built.sequence;
  }

  /** How the round ends, when, and when each request left. */
  async function play({
    horizon,
    rpc = always(SENT_ONE),
    sentIn = SENT_ONE.number,
    answerMs = 100,
    rpcMs = answerMs,
    instead = () => undefined,
    ask = build,
  }: Scene): Promise<{ ends: unknown; took: number; sent: Sent[] }> {
    resetRpcProviders();
    const clock = virtualTime();
    const sent: Sent[] = [];
    globalThis.fetch = fakeFetch(async (url, init) => {
      const request = { at: clock.elapsed(), url, body: String(init?.body) };
      sent.push(request);
      const [view, takes] = isForHorizon(url) ? [horizon, answerMs] : [rpc, rpcMs];
      await new Promise((resolve) => setTimeout(resolve, takes));
      const ledger = view(request.at);
      return instead(request) ?? answerFrom(ledger, url, init);
    });
    try {
      if (sentIn !== null) noteTransactionLedger("testnet", HOLDER, sentIn);
      const round = inRequestContext(ask);
      const ends = await round.catch(() => codeOf(round));
      return { ends, took: clock.elapsed(), sent };
    } finally {
      clock.restore();
    }
  }

  const asksHorizonForIt = ({ url }: Sent): boolean => url === `${HORIZON}/accounts/${HOLDER}`;
  const bodiesAskedAt = (sent: Sent[]): number[] => sent.filter(asksHorizonForIt).map((r) => r.at);

  test.each([1, 1_300, 3_200, HORIZON_CATCH_UP_MS - 100])(
    "waits for a Horizon that is %d ms late and is built on that transaction",
    async (lagMs) => {
      const inTime = await play({ horizon: always(SENT_ONE) });
      expect(inTime.ends).toBe("102");
      const late = await play({ horizon: lateBy(lagMs) });
      expect(late.ends).toBe("102");
      const waited = late.took - inTime.took;
      expect(waited).toBeGreaterThanOrEqual(lagMs);
      expect(waited).toBeLessThanOrEqual(lagMs + HORIZON_CATCH_UP_RETRY_MS + 200);
    }
  );

  test("waits for one that is two ledgers behind", async () => {
    const now = { ...SENT_ONE, number: 202 };
    const { ends } = await play({ horizon: lateBy(700, now), rpc: always(now), sentIn: 202 });
    expect(ends).toBe("102");
  });

  test("asks for nothing more than any other round when Horizon is there", async () => {
    await play({ horizon: always(SENT_ONE) });
    const other = await play({ horizon: always(SENT_ONE), sentIn: null });
    const { sent, took } = await play({ horizon: always(SENT_ONE) });
    expect([sent.length, took]).toEqual([other.sent.length, other.took]);
  });

  test("asks for the account alone until it is there, and only then for what it holds", async () => {
    const now = { ...SENT_ONE, number: 202 };
    const { ends, sent } = await play({ horizon: lateBy(700, now), rpc: always(now) });
    expect(ends).toBe("102");
    expect(bodiesAskedAt(sent)).toEqual([0, 400, 800]);
    expect(sent.filter(({ at }) => at > 0 && at < 900).every(asksHorizonForIt)).toBe(true);
    const lists = sent.filter(({ url }) => /\/offers\?|\/claimable_balances\?/.test(url));
    expect(lists.map(({ at }) => at)).toEqual([900, 900]);
  });

  test.each([100, 1_000, 2_000])(
    "is refused five seconds later when Horizon does not get there, with answers that take %d ms",
    async (answerMs) => {
      const { ends, took } = await play({ horizon: always(HOLDS_NOTHING), answerMs });
      expect(ends).toBe("state_changed");
      expect(took).toBeGreaterThanOrEqual(HORIZON_CATCH_UP_MS);
      expect(took).toBeLessThan(HORIZON_CATCH_UP_MS + HORIZON_CATCH_UP_RETRY_MS + answerMs);
    }
  );

  test("learns that the account is gone when that transaction closed it", async () => {
    const { ends, sent } = await play({
      horizon: lateBy(700),
      instead: (request) =>
        asksHorizonForIt(request) && request.at >= 700
          ? new Response("", { status: 404 })
          : undefined,
    });
    expect(ends).toBe("account_not_found");
    expect(bodiesAskedAt(sent)).toEqual([0, 400, 800]);
  });

  test("is not built on a used sequence number when the RPC is late too", async () => {
    const late = await play({ horizon: lateBy(700), rpc: lateBy(1_500) });
    expect(late.ends).toBe("102");
    // Nothing says then that what Horizon has is from before it, but the RPC.
    const unsaid = ({ url }: Sent): Response | undefined => {
      if (!isForHorizon(url)) return undefined;
      const { body, status } = answerFrom(HOLDS_NOTHING, url);
      return new Response(body, { status });
    };
    const silent = await play({
      horizon: always(HOLDS_NOTHING),
      rpc: lateBy(3_000),
      instead: unsaid,
    });
    expect([silent.ends, bodiesAskedAt(silent.sent)]).toEqual(["state_changed", [0]]);
    const farBehind = await play({
      horizon: always(HOLDS_NOTHING),
      rpc: lateBy(3_000, { ...SENT_ONE, number: 203 }),
      rpcMs: 200,
      sentIn: 203,
    });
    expect([farBehind.ends, bodiesAskedAt(farBehind.sent)]).toEqual(["state_changed", [0]]);
  });

  describe("with a second RPC provider, which has the first reads wait for the probe", () => {
    beforeAll(() => {
      RPC_FALLBACKS.testnet = [{ url: "https://rpc-b.test", headers: {} }];
    });
    afterAll(() => {
      RPC_FALLBACKS.testnet = [];
    });

    test("is not built on a used sequence number when Horizon is three ledgers behind", async () => {
      const { ends } = await play({
        horizon: always(HOLDS_NOTHING),
        rpc: lateBy(3_000, { ...SENT_ONE, number: 203 }),
        rpcMs: 200,
        sentIn: 203,
      });
      expect(ends).not.toBe("101");
    });
  });

  test("takes nothing from before the account when that is from after the transaction", async () => {
    const [then, now] = [202, 203].map((number) => ({ ...SENT_ONE, number }));
    const { ends, took } = await play({
      horizon: always(now!),
      rpc: (ms) => (ms < 1_500 ? then! : now!),
    });
    expect(ends).toBe("102");
    expect(took).toBeGreaterThanOrEqual(1_500);
  });

  test("does not wait when nobody told this process about it, which is refused for now", async () => {
    const { ends, sent } = await play({ horizon: always(HOLDS_NOTHING), sentIn: null });
    expect([ends, bodiesAskedAt(sent)]).toEqual(["state_changed", [0]]);
  });

  test("waits for the second provider when the first one does not answer", async () => {
    const fallbacks = HORIZON_FALLBACKS.testnet;
    HORIZON_FALLBACKS.testnet = [{ url: "https://horizon-b.test", headers: {} }];
    try {
      const { ends } = await play({
        horizon: lateBy(700),
        instead: ({ url }) =>
          new URL(url).origin === HORIZON ? new Response("", { status: 503 }) : undefined,
      });
      expect(ends).toBe("102");
    } finally {
      HORIZON_FALLBACKS.testnet = fallbacks;
    }
  });

  test("does not hold up what only shows the account", async () => {
    const show = { buildsNothing: true };
    const { ends, sent } = await play({
      horizon: always(HOLDS_NOTHING),
      ask: async () =>
        (await defaultCloseReader.readAccountState(HOLDER, "testnet", [], show)).sequence,
    });
    expect([ends, bodiesAskedAt(sent)]).toEqual(["100", [0]]);
  });

  describe("with two nodes behind one Horizon address", () => {
    const isAbout = ({ url }: Sent, path: string): boolean => url.includes(path);

    /** Horizon's answers for the account come from a node that has the transaction, and the ones about
     *  `path` from one that gets there `lagMs` after the round began. */
    const withOneBehind = (path: string, lagMs: number, had = HOLDS_NOTHING): Scene => ({
      horizon: always(SENT_ONE),
      instead: (request) =>
        isForHorizon(request.url) && isAbout(request, path) && request.at < lagMs
          ? answerFrom(had, request.url)
          : undefined,
    });

    test.each([
      { lagMs: 900, ends: "102" },
      { lagMs: 3_900, ends: "102" },
      { lagMs: 10_000, ends: "service_unavailable" },
    ])("lists that are $lagMs ms behind it: $ends", async ({ lagMs, ends }) => {
      const round = await play(withOneBehind("/claimable_balances?", lagMs));
      expect(round.ends).toBe(ends);
      expect(round.took).toBeLessThan(HORIZON_CATCH_UP_MS + 2_000);
    });

    test("an account that comes from the one behind once its lists do not", async () => {
      const { ends } = await play({
        horizon: always(SENT_ONE),
        instead: (request) => {
          const { at, url } = request;
          const isBehind = asksHorizonForIt(request)
            ? at > 0 && at < 1_700
            : isAbout(request, "/claimable_balances?") && at < 900;
          return isBehind ? answerFrom(HOLDS_NOTHING, url) : undefined;
        },
      });
      expect(ends).toBe("102");
    });

    test.each([
      { lagMs: 900, ends: "102" },
      { lagMs: 3_900, ends: "102" },
      { lagMs: 10_000, ends: "issuer_read_failed" },
    ])("what it issued, $lagMs ms behind it: $ends", async ({ lagMs, ends }) => {
      const round = await play(withOneBehind("/assets?", lagMs));
      expect(round.ends).toBe(ends);
      expect(round.took).toBeLessThan(HORIZON_CATCH_UP_MS + 2_000);
      expect(round.sent.filter((request) => isAbout(request, "/assets?")).length).toBeLessThan(8);
    });
  });
});

const account = (): AccountState => ({
  address: HOLDER,
  network: "testnet",
  sequence: "100",
  nativeBalanceLumens: "50.0000000",
  dataEntries: [],
  signers: [{ key: HOLDER, weight: 1, type: "ed25519_public_key" }],
  thresholds: { low: 0, med: 0, high: 0 },
  numSubEntries: 0,
  numSponsoring: 0,
  sponsoredBy: null,
  authImmutable: false,
  trustlines: [],
  openOffers: [],
  poolShares: [],
  claimableBalances: [],
  subEntryMismatch: false,
  sponsoredEntries: [],
  sponsorshipEnumerationIncomplete: false,
  defiPositions: emptyDefiPositionsResult(HOLDER),
  defiPositionsWarnings: [],
  snapshotLedger: 200,
});

describe("an early look at the account", () => {
  /** The account sent a transaction of its own. */
  const MOVED: LedgerState = { ...HOLDS_NOTHING, number: 201, sequence: 101 };

  /** How a look ends: with the sequence number to build on, or with why there is none. */
  const outcomeOf = (look: Promise<{ sequence: string }>): Promise<unknown> =>
    look.then(
      ({ sequence }) => sequence,
      (error: unknown) => (error as Error).name
    );

  test.each([
    { age: 999, outcome: "100" },
    { age: 1_000, outcome: "AccountStateChangedError" },
  ])("that was asked for $age ms ago: $outcome", async ({ age, outcome }) => {
    resetRpcProviders();
    let ledger = HOLDS_NOTHING;
    globalThis.fetch = fakeFetch((url, init) => answerFrom(ledger, url, init));
    const now = new Date();
    setSystemTime(now);
    await inRequestContext(async () => {
      const round = startRound(HOLDER, DEST, "testnet");
      round.onEntries(account());
      expect(await outcomeOf(round.look(account()))).toBe("100");
      ledger = MOVED;
      setSystemTime(new Date(now.getTime() + age));
      expect(await outcomeOf(round.look(account()))).toBe(outcome);
    });
  });

  interface Timing {
    /** How long each answer takes. */
    answerMs?: number;
    /** And the one about what the account issued. */
    issuedMs?: number;
    /** How long after its start the round hears of the entries. */
    hearsAfterMs?: number;
    /** And how long after that it builds. */
    buildsAfterMs: number;
    numSponsoring?: number;
  }

  /** How often the ledger is asked for the account before the round builds, and in all. */
  async function looksWith({
    answerMs = 1,
    issuedMs = answerMs,
    hearsAfterMs = 0,
    buildsAfterMs,
    numSponsoring = 0,
  }: Timing): Promise<[early: number, all: number]> {
    resetRpcProviders();
    const clock = virtualTime();
    try {
      let looks = 0;
      globalThis.fetch = fakeFetch(async (url, init) => {
        if (!isForHorizon(url) && asksForTheAccount(String(init?.body))) looks += 1;
        const takes = url.includes("/assets?") ? issuedMs : answerMs;
        await new Promise((resolve) => setTimeout(resolve, takes));
        return answerFrom(HOLDS_NOTHING, url, init);
      });
      const holder = { ...account(), numSponsoring };
      const round = startRound(HOLDER, DEST, "testnet");
      await new Promise((resolve) => setTimeout(resolve, hearsAfterMs));
      round.onEntries(holder);
      await new Promise((resolve) => setTimeout(resolve, buildsAfterMs));
      const early = looks;
      await outcomeOf(round.look(holder));
      return [early, looks];
    } finally {
      clock.restore();
    }
  }

  const looksInARequest = (timing: Timing): Promise<[number, number]> =>
    inRequestContext(() => looksWith(timing));

  test("is as old as its question, however late the answer", async () => {
    expect(await looksInARequest({ answerMs: 600, buildsAfterMs: 999 })).toEqual([1, 1]);
    expect(await looksInARequest({ answerMs: 600, buildsAfterMs: 1_000 })).toEqual([1, 2]);
  });

  test("is made again when nothing says which ledger is the newest", async () => {
    expect(await looksWith({ buildsAfterMs: 1 })).toEqual([1, 2]);
  });

  test("waits for the build when the account sponsors others, whom that reads beside it", async () => {
    expect(await looksInARequest({ buildsAfterMs: 100, numSponsoring: 1 })).toEqual([0, 1]);
  });

  test("is made again beside a question about what it issued that the build waits for", async () => {
    expect(await looksInARequest({ hearsAfterMs: 998, buildsAfterMs: 1 })).toEqual([1, 1]);
    expect(await looksInARequest({ hearsAfterMs: 999, buildsAfterMs: 1 })).toEqual([1, 2]);
    // Asked again already, beside the last reads, so the build has nothing to wait for.
    expect(await looksInARequest({ hearsAfterMs: 1_000, buildsAfterMs: 1 })).toEqual([1, 1]);
  });

  test("is made again when the build had to wait for what it issued until a second later", async () => {
    expect(await looksInARequest({ issuedMs: 999, buildsAfterMs: 1 })).toEqual([1, 1]);
    expect(await looksInARequest({ issuedMs: 1_000, buildsAfterMs: 1 })).toEqual([1, 2]);
  });

  test.each([
    { issued: 200, looks: 1 },
    { issued: 199, looks: 2 },
  ])(
    "with the lists from ledger 200 and what it issued from $issued: $looks",
    async ({ issued, looks }) => {
      resetRpcProviders();
      let asked = 0;
      globalThis.fetch = fakeFetch((url, init) => {
        if (!isForHorizon(url) && asksForTheAccount(String(init?.body))) asked += 1;
        const number = url.includes("/assets?") ? issued : 200;
        return answerFrom({ ...HOLDS_NOTHING, number }, url, init);
      });
      await inRequestContext(async () => {
        const round = startRound(HOLDER, DEST, "testnet");
        round.onEntries(account());
        expect(await outcomeOf(round.look(account()))).toBe("100");
      });
      expect(asked).toBe(looks);
    }
  );

  test.each([
    { shown: 200, lists: 200, outcome: "100" },
    { shown: 201, lists: 200, outcome: "AccountStateChangedError" },
    { shown: 200, lists: 201, outcome: "AccountStateChangedError" },
  ])(
    "from ledger 200, with another answer from $shown and the account's lists from $lists: $outcome",
    async ({ shown, lists, outcome }) => {
      resetRpcProviders();
      let ledger = HOLDS_NOTHING;
      globalThis.fetch = fakeFetch((url, init) => answerFrom(ledger, url, init));
      const holder = { ...account(), snapshotLedger: lists };
      await inRequestContext(async () => {
        const round = startRound(HOLDER, DEST, "testnet");
        round.onEntries(holder);
        expect(await outcomeOf(round.look(holder))).toBe("100");
        ledger = { ...MOVED, number: shown };
        await readLatestLedger(getRpcServer("testnet"));
        expect(await outcomeOf(round.look(holder))).toBe(outcome);
      });
    }
  );

  test("names the newest ledger there is by then, not the one the round began on", async () => {
    resetRpcProviders();
    let ledger = HOLDS_NOTHING;
    globalThis.fetch = fakeFetch((url, init) => answerFrom(ledger, url, init));
    await inRequestContext(async () => {
      const round = startRound(HOLDER, DEST, "testnet");
      expect((await requestLedger("testnet")).sequence).toBe(200);
      ledger = { ...HOLDS_NOTHING, number: 201 };
      round.onEntries(account());
      expect((await round.look(account())).latest.sequence).toBe(201);
    });
  });
});

describe("the last look before a merge", () => {
  const LATER = { ...HOLDS_NOTHING, number: 201 };

  /** How it ends, and how often it asked the ledger for the account, when the round looked at ledger
   *  `looked` `age` ms ago, something it read after that came from `later` and the account's lists
   *  from `lists`. */
  async function lastLook(
    looked: number,
    later: LedgerState,
    lists: number | null = 200,
    age = 0
  ): Promise<[unknown, number]> {
    resetRpcProviders();
    let looks = 0;
    globalThis.fetch = fakeFetch((url, init) => {
      if (!isForHorizon(url) && asksForTheAccount(String(init?.body))) looks += 1;
      return answerFrom(later, url, init);
    });
    return inRequestContext(async () => {
      await readLatestLedger(getRpcServer("testnet"));
      const holder = { ...account(), snapshotLedger: lists ?? undefined };
      setSystemTime(new Date());
      const look = { ledger: looked, askedAt: Date.now() - age };
      const outcome = await confirmIfStale(holder, look, "testnet").then(
        () => "goes on",
        (error: unknown) => (error as Error).name
      );
      return [outcome, looks];
    });
  }

  test("is the one the round has made while nothing newer has come", async () => {
    expect(await lastLook(200, { ...LATER, number: 200, xlm: 90 })).toEqual(["goes on", 0]);
    expect(await lastLook(201, { ...LATER, xlm: 90 })).toEqual(["goes on", 0]);
  });

  test("is another one when something came from a later ledger", async () => {
    expect(await lastLook(200, LATER)).toEqual(["goes on", 1]);
    expect(await lastLook(200, { ...LATER, xlm: 90 })).toEqual(["AccountStateChangedError", 1]);
    expect(await lastLook(200, { ...LATER, sequence: 101 })).toEqual([
      "AccountStateChangedError",
      1,
    ]);
  });

  test("is another one when the account's own lists are from a later ledger", async () => {
    const taken = { ...LATER, number: 200, xlm: 90 };
    expect(await lastLook(200, taken, 201)).toEqual(["AccountStateChangedError", 1]);
    expect(await lastLook(201, taken, 201)).toEqual(["goes on", 0]);
  });

  test("is another one when the first was asked for a second ago", async () => {
    const taken = { ...LATER, number: 200, xlm: 90 };
    expect(await lastLook(200, taken, 200, 999)).toEqual(["goes on", 0]);
    expect(await lastLook(200, taken, 200, 1_000)).toEqual(["AccountStateChangedError", 1]);
  });

  test("is another one when the first did not say its ledger, or the lists theirs", async () => {
    const taken = { ...LATER, number: 200, xlm: 90 };
    expect(await lastLook(NaN, taken)).toEqual(["AccountStateChangedError", 1]);
    expect(await lastLook(200, taken, null)).toEqual(["AccountStateChangedError", 1]);
  });
});

describe("a whole round whose account the ledger does not confirm", () => {
  /** What it is refused with, and how often it asked the ledger for the account. */
  async function refusal(rpc: (body: string) => Response): Promise<[code: unknown, looks: number]> {
    resetRpcProviders();
    let looks = 0;
    globalThis.fetch = fakeFetch((url, init) => {
      if (isForHorizon(url)) return answerFrom(HOLDS_NOTHING, url, init);
      const body = String(init?.body);
      if (asksForTheAccount(body)) looks += 1;
      return rpc(body);
    });
    return [await codeOf(inRequestContext(() => close())), looks];
  }

  test("is refused when it has moved on though Horizon does not show it yet", async () => {
    const moved = { ...HOLDS_NOTHING, number: 201, sequence: 101 };
    expect(await refusal((body) => rpcAnswer(body, moved))).toEqual(["state_changed", 1]);
  });

  test("is refused as an outage when the ledger does not say", async () => {
    const refused = { jsonrpc: "2.0", id: 1, error: { code: -32_600, message: "no" } };
    const [code] = await refusal((body) =>
      asksForTheAccount(body) ? Response.json(refused) : rpcAnswer(body, HOLDS_NOTHING)
    );
    expect(code).toBe("service_unavailable");
  });
});

test("reads that fail in a round refused for something else end without a sound", async () => {
  resetRpcProviders();
  globalThis.fetch = fakeFetch(() => new Response("no", { status: 400 }));
  const unhandled = await unhandledDuring(async () => {
    startRound(HOLDER, DEST, "testnet").onEntries(account());
  });
  expect(unhandled).toEqual([]);
});

test("a round nobody told of the account's entries looks at them when it builds", async () => {
  resetRpcProviders();
  const moved = { ...HOLDS_NOTHING, number: 201, sequence: 101 };
  globalThis.fetch = fakeFetch((url, init) => answerFrom(moved, url, init));
  const { look } = startRound(HOLDER, DEST, "testnet");
  await expect(look(account())).rejects.toThrow(AccountStateChangedError);
});

describe("what the account has issued, asked for beside the account", () => {
  const OTHER = "https://horizon-b.test";
  const ISSUED = {
    accounts: { authorized: 1, authorized_to_maintain_liabilities: 0, unauthorized: 0 },
    balances: {
      authorized: "10.0000000",
      authorized_to_maintain_liabilities: "0.0000000",
      unauthorized: "0.0000000",
    },
    num_claimable_balances: 0,
    num_liquidity_pools: 0,
    num_contracts: 0,
    claimable_balances_amount: "0.0000000",
    liquidity_pools_amount: "0.0000000",
    contracts_amount: "0.0000000",
  };

  /** Horizon from `ledger` on its first answer, when the account had issued nothing yet. It fails to
   *  give the one numbered `fails`. */
  function horizonFrom(ledger: number | undefined, fails?: number): string[] {
    const asked: string[] = [];
    globalThis.fetch = fakeFetch((url) => {
      if (!url.includes("/assets?")) return new Response("no", { status: 400 });
      asked.push(new URL(url).origin);
      if (asked.length === fails) return new Response("no", { status: 400 });
      const isFirst = asked.length === 1;
      const from = isFirst ? ledger : 200;
      return Response.json(
        { _embedded: { records: isFirst ? [] : [ISSUED] } },
        from === undefined ? {} : { headers: { "Latest-Ledger": String(from) } }
      );
    });
    return asked;
  }

  const readFrom = (snapshotLedger: number | undefined): AccountState => ({
    ...account(),
    snapshotLedger,
  });
  const SOMETHING = { assetCount: 1, holderCount: 1 };

  test.each([
    { early: 200, since: 200, requests: 1, answer: null },
    { early: 199, since: 200, requests: 2, answer: SOMETHING },
    { early: undefined, since: 200, requests: 2, answer: SOMETHING },
    { early: 199, since: undefined, requests: 2, answer: SOMETHING },
  ])(
    "an answer from ledger $early counts for an account read at $since: $requests",
    async ({ early, since, requests, answer }) => {
      const asked = horizonFrom(early);
      const { issuance } = startRound(HOLDER, DEST, "testnet");
      expect(await issuance(readFrom(since))).toEqual(answer);
      expect(asked).toHaveLength(requests);
    }
  );

  test.each([
    { age: 999, requests: 1, answer: null },
    { age: 1_000, requests: 2, answer: SOMETHING },
  ])("an answer asked for $age ms before the build: $requests", async (played) => {
    const asked = horizonFrom(200);
    const now = new Date();
    setSystemTime(now);
    const { issuance } = startRound(HOLDER, DEST, "testnet");
    setSystemTime(new Date(now.getTime() + played.age));
    expect(await issuance(readFrom(200))).toEqual(played.answer);
    expect(asked).toHaveLength(played.requests);
  });

  test.each([
    { age: 999, requests: 1, answer: null },
    { age: 1_000, requests: 2, answer: SOMETHING },
  ])(
    "an answer asked for $age ms before the last reads of the account leave: $requests",
    async ({ age, requests, answer }) => {
      const asked = horizonFrom(200);
      const now = new Date();
      setSystemTime(now);
      const round = startRound(HOLDER, DEST, "testnet");
      setSystemTime(new Date(now.getTime() + age));
      round.onEntries(account());
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(asked).toHaveLength(requests);
      expect(await round.issuance(readFrom(200))).toEqual(answer);
      expect(asked).toHaveLength(requests);
    }
  );

  test("a question that is a second old is not waited for", async () => {
    const clock = virtualTime();
    try {
      let asked = 0;
      globalThis.fetch = fakeFetch((url, init) => {
        if (!url.includes("/assets?")) return new Response("no", { status: 400 });
        if (++asked === 1) return neverAnswers(url, init);
        return Response.json(
          { _embedded: { records: [ISSUED] } },
          { headers: { "Latest-Ledger": "200" } }
        );
      });
      const { issuance } = startRound(HOLDER, DEST, "testnet");
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const builds = Date.now();
      expect(await issuance(readFrom(200))).toEqual(SOMETHING);
      expect(Date.now() - builds).toBe(0);
    } finally {
      clock.restore();
    }
  });

  test("an answer is as old as its oldest page", async () => {
    const pages = [
      { from: 199, records: Array.from({ length: 200 }, () => ISSUED) },
      { from: 200, records: [] },
    ];
    let asked = 0;
    globalThis.fetch = fakeFetch((url) => {
      if (!url.includes("/assets?")) return new Response("no", { status: 400 });
      const { from, records } = pages[asked++] ?? { from: 200, records: [ISSUED] };
      return Response.json(
        { _embedded: { records }, _links: { next: { href: `${url}&cursor=${asked}` } } },
        { headers: { "Latest-Ledger": String(from) } }
      );
    });
    const { issuance } = startRound(HOLDER, DEST, "testnet");
    expect(await issuance(readFrom(200))).toEqual(SOMETHING);
    expect(asked).toBe(3);
  });

  test("a read that failed is made again, and only once the account is there", async () => {
    const asked = horizonFrom(200, 1);
    const { issuance } = startRound(HOLDER, DEST, "testnet");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(asked).toHaveLength(1);
    expect(await issuance(readFrom(200))).toEqual(SOMETHING);
    expect(asked).toHaveLength(2);
  });

  /** The answer for an account that turned out to come from another provider. */
  const fromTheOther = (): Promise<unknown> =>
    inRequestContext(async () => {
      const { issuance } = startRound(HOLDER, DEST, "testnet");
      pinHorizonSource("testnet", { baseUrl: OTHER, fetch: globalThis.fetch });
      return issuance(readFrom(200));
    });

  test("an account read from another provider has that one asked", async () => {
    const asked = horizonFrom(200);
    expect(await fromTheOther()).toEqual(SOMETHING);
    expect(asked).toEqual([HORIZON, OTHER]);
  });

  test("a second read that fails is a failure, whatever the first one said", async () => {
    horizonFrom(199, 2);
    const { issuance } = startRound(HOLDER, DEST, "testnet");
    await expect(issuance(readFrom(200))).rejects.toThrow(IssuerReadError);
    horizonFrom(200, 2);
    await expect(fromTheOther()).rejects.toThrow(IssuerReadError);
  });
});

/** The code a round is refused with. */
async function codeOf(round: Promise<unknown>): Promise<unknown> {
  const error: unknown = await round.catch((e: unknown) => e);
  return error instanceof HttpException
    ? (error.getResponse() as { error: { code: string } }).error.code
    : mapDomainError(TRANSACTION_ERRORS, error)?.code;
}

/** What can refuse a round, in the order it is judged. */
const REASONS = [
  "memo_required",
  "account_not_found",
  "merge_destination_unusable",
  "transfer_destination_unusable",
  "state_changed",
] as const;

const NO_LINE = {
  asset: `USDC:${HOLDER}`,
  destination: DEST,
  code: "destination_lacks_trustline" as const,
  message: "It cannot hold it.",
};

/** A round in which everything from the reason at `first` on goes wrong, the last one soonest. */
function refusedFrom(first: number): Promise<unknown> {
  const inTurn = async (reason: (typeof REASONS)[number]): Promise<boolean> => {
    const place = REASONS.indexOf(reason);
    for (let turns = 3 * (REASONS.length - place); turns > 0; turns--) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    return place >= first;
  };
  return close(
    {
      readMemoRequired: () => inTurn("memo_required"),
      readAccountState: async () => {
        if (await inTurn("account_not_found")) throw new AccountNotFoundError(HOLDER);
        return account();
      },
    },
    {
      startRound: () => {
        // Each is under way from here on, as the real ones are.
        const merge = inTurn("merge_destination_unusable");
        const moved = inTurn("state_changed");
        return quietRound({
          mergeProblems: async () =>
            (await merge) ? [{ code: "destination_missing", message: "It is not there." }] : [],
          look: async ({ sequence }) => {
            if (await moved) throw new AccountStateChangedError("its sequence moved");
            const latest = { sequence: 200, closeTime: "0" };
            return { sequence, ledger: 200, latest, askedAt: Date.now() };
          },
        });
      },
      validateTransferDestinations: async () =>
        (await inTurn("transfer_destination_unusable")) ? [NO_LINE] : [],
    }
  );
}

test("a round with several reasons against it is refused for the first it judges, though it knows the others sooner", async () => {
  const codes: unknown[] = [];
  const unhandled = await unhandledDuring(async () => {
    for (const first of REASONS.keys()) codes.push(await codeOf(refusedFrom(first)));
  });
  expect(codes).toEqual([...REASONS]);
  expect(unhandled).toEqual([]);
});

test("a destination that needs a memo refuses the round without waiting for the account", async () => {
  const neverRead = (): Promise<AccountState> => new Promise(() => undefined);
  const refused = close(
    { readMemoRequired: async () => true, readAccountState: neverRead },
    { startRound: () => quietRound() }
  );
  expect(await codeOf(refused)).toBe("memo_required");
});
