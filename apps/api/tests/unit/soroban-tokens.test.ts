/**
 * Soroban token discovery: candidates from every source are confirmed on the ledger, classic
 * assets and share tokens never appear, what could not be read is said, and no source failure
 * ever hides what another source found.
 */
import { describe, expect, spyOn, test } from "bun:test";
import {
  Address,
  Asset,
  Keypair,
  nativeToScVal,
  Networks,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import type {
  AquariusLpPosition,
  BlendSupplyPosition,
  FxdaoCdpPosition,
  PhoenixLpPosition,
  SorobanTokenSource,
} from "@lumenwipe/types";
import {
  BALANCE_CONCURRENCY,
  EVENTS_LEDGERS,
  EVENTS_MAX_PAGES,
  EVENTS_PAGE_LIMIT,
  INDEXER_MAX_PAGES,
  INDEXER_PAGE_LIMIT,
  INDEXER_TIMEOUT_MS,
  MAX_CANDIDATES,
  RECENT_LEDGER_MARGIN,
  SOROBAN_TOKENS_BUDGET_MS,
  UnreadTokensError,
  defaultSorobanTokensDeps,
  discoverSorobanTokens,
  startTokenReads,
} from "@/lib/stellar/soroban-tokens";
import {
  ACCOUNT,
  calledFunction,
  fakeSorobanDeps,
  indexerMovementsBody,
  type FakeCredit,
  type FakeSorobanWorld,
  type FakeToken,
} from "./fixtures/fake-soroban-tokens";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { ARCHIVED } from "./fixtures/entry-archival";
import { contractSimulation } from "./fixtures/fake-exit-adapter";
import { latestLedger } from "../support/rpc-fixtures";
import { unhandledDuring } from "../support/unhandled-rejections";

const token = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();
const NATIVE_A = token(1);
const NATIVE_B = token(2);
const SAC = token(3);
const GHOST = token(4);
const BROKEN = token(5);
const SHARE = token(6);
const LATEST = 1_000_000;

const POOL_POSITION: AquariusLpPosition = {
  protocol: "aquarius",
  positionType: "lp",
  contractAddress: token(9),
  shareAmount: "1",
  usdValue: null,
  tokens: [],
  shareToken: SHARE,
};

const held = (contract: string, balance: bigint, over: Partial<FakeToken> = {}): FakeToken => ({
  contract,
  balance,
  symbol: "TKN",
  decimals: 7,
  ...over,
});

describe("Soroban token discovery", () => {
  test("defaultSorobanTokensDeps disables the events scan unless a caller explicitly asks for it", () => {
    expect(defaultSorobanTokensDeps("mainnet", []).scanEvents).toBe(false);
    expect(defaultSorobanTokensDeps("mainnet", [], [], { scanEvents: true }).scanEvents).toBe(true);
  });

  test("no source reads a third-party indexer: the deps carry the RPC and nothing to fetch with", () => {
    const deps = defaultSorobanTokensDeps("mainnet", []);
    expect("fetch" in deps).toBe(false);
    expect("explorerBaseUrl" in deps).toBe(false);
  });

  test("merges lists, positions, and recent events into candidates, and reports only what the ledger confirms", async () => {
    const position: AquariusLpPosition = {
      protocol: "aquarius",
      positionType: "lp",
      contractAddress: token(9),
      shareAmount: "1",
      usdValue: null,
      tokens: [NATIVE_B, SAC],
      shareToken: SHARE,
    };
    const deps = fakeSorobanDeps({
      world: {
        latestLedger: LATEST,
        tokens: [
          held(NATIVE_A, 1_500_000n, { symbol: "ALPHA", decimals: 6 }),
          held(NATIVE_B, 42n),
          held(SAC, 10n, { isStellarAsset: true }),
          held(SHARE, 7n),
          { contract: GHOST, exists: false, balance: 1n },
          held(token(7), 0n),
        ],
        events: [NATIVE_A, SAC, SHARE, token(7)].map((contract) => ({ contract })),
      },
      listCandidates: [GHOST, NATIVE_B],
      positions: [position],
    });
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(result.tokens).toEqual([
      {
        contract: NATIVE_A,
        balance: "1500000",
        symbol: "ALPHA",
        decimals: 6,
        sources: ["events"],
      },
      {
        contract: NATIVE_B,
        balance: "42",
        symbol: "TKN",
        decimals: 7,
        sources: ["positions", "list"],
      },
    ]);
    // The share token is the position itself; the Stellar asset's balance is its trustline; the
    // ghost is not on the ledger; the empty one holds nothing. None is a token to decide about.
    expect(result.tokens.map((t) => t.contract)).not.toContain(SHARE);
    expect(result.unreadable).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.coverage.map((c) => `${c.source}:${c.status}`).sort()).toEqual(
      ["events:ok", "indexer:skipped", "list:ok", "manual:skipped", "positions:ok"].sort()
    );
    expect(result.eventsScanned).toEqual({
      fromLedger: LATEST - EVENTS_LEDGERS + 1,
      toLedger: LATEST,
    });
  });

  test("a Blend position's asset is a candidate too: the exit pays it out", async () => {
    const supply: BlendSupplyPosition = {
      protocol: "blend",
      positionType: "supply",
      contractAddress: token(9),
      assetAddress: NATIVE_A,
      bTokenAmount: "1",
      usdValue: null,
    };
    const deps = fakeSorobanDeps({
      world: { tokens: [held(NATIVE_A, 5n)] },
      positions: [supply],
    });
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(result.tokens.map((t) => [t.contract, t.sources])).toEqual([[NATIVE_A, ["positions"]]]);
  });

  // The tokens of the real exits in apps/web/tests/unit/fixtures/real-exit-envelopes.ts, with the
  // credit older than what the event scan covers: the position itself is what names the token.
  describe("with nothing in the recent events", () => {
    const PHOENIX_POOL = "CA4V7YVUC3EE2EFVTEYJ47ZD34K4DCAKEYV6AHRR73KTKO5GDGNZLLMT";
    const PHOENIX_SHARE = "CDZPFQQU6EZVRKC7CJD6I6KIBKTBI76TLC75HA72PWLTCJ446ZNLNRGR";
    const FXDAO_VAULT = "CBETTPAGB46UYACPNU7MFH4D26TTNCDZXOKJ5N3C7PYKU22AIC4C573N";
    const FXDAO_USD = "CAEGVALLV7CA2SIFEDJNA52RKGUWRQWQXM5YNFUH7TH5G6X6QXMRQM4L";
    const phoenix: PhoenixLpPosition = {
      protocol: "phoenix",
      positionType: "lp",
      contractAddress: PHOENIX_POOL,
      shareAmount: "388315",
      shareToken: PHOENIX_SHARE,
      usdValue: null,
    };
    const fxdao: FxdaoCdpPosition = {
      protocol: "fxdao",
      positionType: "cdp",
      contractAddress: FXDAO_VAULT,
      denomination: "usd",
      collateralAmount: "199000000",
      debtAmount: "100000000",
      debtToken: FXDAO_USD,
      usdValue: null,
    };
    const quiet = (positions: Array<PhoenixLpPosition | FxdaoCdpPosition>, extra = {}) =>
      fakeSorobanDeps({
        world: {
          latestLedger: LATEST,
          tokens: [held(PHOENIX_SHARE, 388315n), held(FXDAO_USD, 100000000n)],
          events: [],
        },
        positions,
        ...extra,
      });

    test("an FxDAO vault's stablecoin is still confirmed on the ledger, through the position", async () => {
      const result = await discoverSorobanTokens(ACCOUNT, "testnet", quiet([fxdao]));
      expect(result.tokens.map((t) => [t.contract, t.balance, t.sources])).toEqual([
        [FXDAO_USD, "100000000", ["positions"]],
      ]);
    });

    test("a Phoenix share token is never a token to decide about, whoever proposes it", async () => {
      const proposedEverywhere = fakeSorobanDeps({
        world: {
          latestLedger: LATEST,
          tokens: [held(PHOENIX_SHARE, 388315n)],
          events: [{ contract: PHOENIX_SHARE }],
        },
        listCandidates: [PHOENIX_SHARE],
        manualCandidates: [PHOENIX_SHARE],
        positions: [phoenix],
      });
      for (const deps of [quiet([phoenix]), proposedEverywhere]) {
        const result = await discoverSorobanTokens(ACCOUNT, "mainnet", deps);
        expect(result.tokens).toEqual([]);
        expect(result.unreadable).toEqual([]);
      }
    });
  });

  test("the event scan skipped on request: a close round re-confirms known balances, it does not go looking", async () => {
    const deps = fakeSorobanDeps({
      world: { latestLedger: LATEST, tokens: [held(NATIVE_A, 5n)] },
      listCandidates: [NATIVE_A],
    });
    deps.scanEvents = false;
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(deps.rpc.eventRequests).toEqual([]);
    expect(result.coverage.find((c) => c.source === "events")).toEqual({
      source: "events",
      status: "skipped",
      detail: "not requested",
    });
    expect(result.eventsScanned).toBeNull();
    expect(result.tokens.map((t) => t.contract)).toEqual([NATIVE_A]);
    expect(result.warnings).toEqual([]);
  });

  test("a token that will not report a balance, or never answers, is unreadable and named in a warning", async () => {
    const deps = fakeSorobanDeps({
      world: {
        tokens: [
          { contract: BROKEN, balance: null },
          { contract: GHOST, balance: 1n, hangs: true },
          held(NATIVE_A, 9n),
        ],
      },
      listCandidates: [BROKEN, GHOST, NATIVE_A],
    });
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(result.tokens.map((t) => t.contract)).toEqual([NATIVE_A]);
    expect(result.unreadable).toEqual([BROKEN, GHOST].sort());
    const warning = result.warnings.find((w) => w.code === "soroban_tokens_unreadable");
    expect(warning?.message).toContain("2 token contract(s)");
    expect(warning?.message).toContain(BROKEN.slice(0, 4));
  }, 15_000);

  describe("a read to build a round on", () => {
    type Deps = ReturnType<typeof fakeSorobanDeps>;
    type Sources = Partial<Pick<Deps, "listCandidates" | "manualCandidates" | "positions">>;
    /** Changes what the provider answers about one contract, or about them all. */
    type Fault = (deps: Deps, contract?: string) => void;
    const OUTAGE = new UpstreamError("rate_limited", "rpc");
    const never = (): Promise<never> => new Promise(() => undefined);
    const refuse = (error: Error) => (): Promise<never> => Promise.reject(error);

    /** Answers the simulations about the contract, or leaves one to the ledger with null. */
    const calls =
      (answer: (tx: Transaction) => Promise<rpc.Api.SimulateTransactionResponse> | null): Fault =>
      (deps, contract) => {
        const { simulateTransaction } = deps.rpc;
        deps.rpc.simulateTransaction = (tx) => {
          const asked = calledFunction(tx as Transaction)?.contract;
          const about = contract === undefined || contract === asked;
          return (about ? answer(tx as Transaction) : null) ?? simulateTransaction(tx);
        };
      };
    const failing = (error: string) => async (): Promise<rpc.Api.SimulateTransactionResponse> =>
      rpc.parseRawSimulation({ id: "1", latestLedger: 100, events: [], error });
    const returning = (value: xdr.ScVal) => async () => contractSimulation("ok", [], "1000", value);
    /** The ways a balance can get no answer, and the outage each one is. */
    const UNANSWERED: Record<string, { kind: string; happens: Fault }> = {
      "the provider refuses it": { kind: "rate_limited", happens: calls(refuse(OUTAGE)) },
      "the provider fails": { kind: "unavailable", happens: calls(refuse(new Error("internal"))) },
      "the provider fails, and answers with it as a contract does": {
        kind: "unavailable",
        happens: calls(failing("could not read the ledger state at ledger 100: no such ledger")),
      },
      "the provider's host fails inside": {
        kind: "unavailable",
        happens: calls(failing("HostError: Error(Context, InternalError)")),
      },
      "the answer has no result": {
        kind: "unavailable",
        happens: calls(async () => ({ ...contractSimulation("ok", [], "0"), result: undefined })),
      },
      "it takes too long": { kind: "timeout", happens: calls(never) },
      "the provider leaves the contract out": {
        kind: "unavailable",
        happens: (deps, contract) => {
          const { getLedgerEntries } = deps.rpc;
          const kept = (key: xdr.LedgerKey): boolean =>
            contract !== undefined &&
            key.type === "contractData" &&
            Address.fromScAddress(key.contractData.contract).toString() !== contract;
          deps.rpc.getLedgerEntries = (...keys) => getLedgerEntries(...keys.filter(kept));
        },
      },
    };
    /** How a read ends for an account that holds 9 of NATIVE_A and none of NATIVE_B. */
    async function ending(
      sources: Sources,
      happens: (deps: Deps) => void = () => undefined,
      mustFinish = true
    ): Promise<unknown> {
      const world = { tokens: [held(NATIVE_A, 9n), held(NATIVE_B, 0n)] };
      const deps = fakeSorobanDeps({ world, budgetMs: 60 });
      Object.assign(deps, sources, { mustFinish });
      happens(deps);
      const reads = startTokenReads(ACCOUNT, "testnet", deps, false);
      return discoverSorobanTokens(ACCOUNT, "testnet", deps, reads).then(
        ({ tokens, unreadable }) => ({ held: tokens.map((t) => t.contract), unreadable }),
        (error: unknown) => {
          if (error instanceof UnreadTokensError) return { unread: error.contracts };
          return error instanceof UpstreamError ? error.kind : error;
        }
      );
    }
    /** How it ends with these sources for each way to get no answer, about `contract` or any. */
    const endings = async (sources: Sources, contract?: string, mustFinish = true) =>
      Object.fromEntries(
        await Promise.all(
          Object.entries(UNANSWERED).map(async ([why, { happens }]): Promise<[string, unknown]> => [
            why,
            await ending(sources, (deps) => happens(deps, contract), mustFinish),
          ])
        )
      );
    const each = (end: unknown) =>
      Object.fromEntries(Object.keys(UNANSWERED).map((why) => [why, end]));

    const LISTED = { listCandidates: [NATIVE_B, NATIVE_A] };
    const PAID = {
      listCandidates: [NATIVE_B],
      positions: [{ ...POOL_POSITION, tokens: [NATIVE_A] }],
    };
    const NAMED = { manualCandidates: [NATIVE_A], listCandidates: [NATIVE_B] };
    const UNREAD = { held: [], unreadable: [NATIVE_A] };

    test("ends at a token nobody answered for, by name, unless the user named it already", async () => {
      const [listed, paid, both, named, namedToo, analysis] = await Promise.all([
        endings(LISTED, NATIVE_A),
        endings(PAID, NATIVE_A),
        endings({ ...PAID, ...LISTED }, NATIVE_A),
        endings(NAMED, NATIVE_A),
        endings({ ...PAID, ...LISTED, manualCandidates: [NATIVE_A] }, NATIVE_A),
        endings(LISTED, NATIVE_A, false),
      ]);
      expect({ listed, paid, both, named, namedToo, analysis }).toEqual({
        listed: each({ unread: [NATIVE_A] }),
        paid: each({ unread: [NATIVE_A] }),
        both: each({ unread: [NATIVE_A] }),
        named: each(UNREAD),
        namedToo: each(UNREAD),
        analysis: each(UNREAD),
      });
    });

    test("names every token nobody answered for but those the user named, who may be leaving them", async () => {
      const read = calls((tx) => {
        const asked = calledFunction(tx)?.contract;
        return asked === NATIVE_B ? null : Promise.reject(OUTAGE);
      });
      const sources = { manualCandidates: [GHOST], listCandidates: [NATIVE_A, NATIVE_B, BROKEN] };
      expect(await ending(sources, read)).toEqual({ unread: [NATIVE_A, BROKEN] });
    });

    test("asks once more for a balance nobody answered for, which an analysis does not", async () => {
      const asked: string[] = [];
      const times = (n: number): Fault =>
        calls((tx) => {
          const call = calledFunction(tx)!;
          if (call.contract !== NATIVE_A || call.fn !== "balance") return null;
          asked.push(call.fn);
          return asked.length <= n ? Promise.reject(OUTAGE) : null;
        });
      const READ = { held: [NATIVE_A], unreadable: [] };
      for (const [mustFinish, failures, ends, reads] of [
        [true, 0, READ, 1],
        [true, 1, READ, 2],
        [true, 2, { unread: [NATIVE_A] }, 2],
        [false, 1, UNREAD, 1],
      ] as const) {
        asked.length = 0;
        expect(await ending(LISTED, times(failures), mustFinish)).toEqual(ends);
        expect(asked).toHaveLength(reads);
      }
    });

    test("asks again only when every token had its turn, so no second ask takes another's time", async () => {
      const lost = Array.from({ length: BALANCE_CONCURRENCY }, (_, i) => token(100 + i));
      const asked: string[] = [];
      const read = calls((tx) => {
        const { contract, fn } = calledFunction(tx)!;
        if (fn !== "balance") return null;
        asked.push(contract);
        return asked.length <= lost.length ? Promise.reject(OUTAGE) : null;
      });
      const sources = { listCandidates: [...lost, NATIVE_A] };
      expect(await ending(sources, read)).toEqual({ held: [NATIVE_A], unreadable: [] });
      expect(asked).toEqual([...lost, NATIVE_A, ...lost]);
    });

    test("asks last for what the user named, so one that never answers takes no time from the rest", async () => {
      const silent = Array.from({ length: 2 * BALANCE_CONCURRENCY }, (_, i) => token(100 + i));
      /** Every silent token takes its share of the time, and half of them take it all. */
      const read = (deps: Deps): void => {
        let now = 0;
        deps.now = () => now;
        calls((tx) => {
          if (!silent.includes(calledFunction(tx)!.contract)) return null;
          now += deps.budgetMs / BALANCE_CONCURRENCY;
          return never();
        })(deps);
      };
      const all = { held: [NATIVE_A], unreadable: [...silent].sort() };
      const listed = { manualCandidates: silent, listCandidates: [NATIVE_A] };
      const namedFirst = { manualCandidates: [NATIVE_A, ...silent] };
      // An analysis has nothing it cannot do without, and starts with what the user asked for.
      const analysis = { manualCandidates: [NATIVE_A], listCandidates: silent };
      const ends = [ending(listed, read), ending(namedFirst, read), ending(analysis, read, false)];
      expect(await Promise.all(ends)).toEqual([all, all, all]);
    });

    test("ends with the outage when nobody answered for any token", async () => {
      const outages = Object.fromEntries(
        Object.entries(UNANSWERED).map(([why, { kind }]) => [why, kind])
      );
      // What the user named is left to the caller, and there is nothing else to stop for.
      const ONLY_NAMED = { manualCandidates: [NATIVE_A] };
      expect(await Promise.all([endings(LISTED), endings(NAMED), endings(ONLY_NAMED)])).toEqual([
        outages,
        outages,
        each(UNREAD),
      ]);

      const instances: Record<string, Deps["rpc"]["getLedgerEntries"]> = {
        rate_limited: refuse(OUTAGE),
        unavailable: refuse(new Error("internal")),
        timeout: never,
      };
      await Promise.all(
        Object.entries(instances).map(async ([kind, getLedgerEntries]) => {
          const read = (sources: Sources, mustFinish = true) =>
            ending(sources, (deps) => Object.assign(deps.rpc, { getLedgerEntries }), mustFinish);
          const ends = [
            read(LISTED),
            read(NAMED),
            read(ONLY_NAMED),
            read({ ...ONLY_NAMED, listCandidates: [NATIVE_A] }),
            read({ listCandidates: [NATIVE_A] }, false),
          ];
          expect(await Promise.all(ends)).toEqual([kind, kind, UNREAD, UNREAD, UNREAD]);
        })
      );
    });

    test("names the tokens it had no time left to ask about", async () => {
      const listed = Array.from({ length: BALANCE_CONCURRENCY + 2 }, (_, i) => token(100 + i));
      const clock = { now: 0 };
      const world = { tokens: listed.map((c) => held(c, 0n)) };
      const deps = fakeSorobanDeps({ world, listCandidates: listed, budgetMs: 1_000, clock });
      const { simulateTransaction } = deps.rpc;
      deps.rpc.simulateTransaction = async (tx) => {
        const answer = await simulateTransaction(tx);
        clock.now += 1_000;
        return answer;
      };
      const read = discoverSorobanTokens(
        ACCOUNT,
        "testnet",
        { ...deps, mustFinish: true },
        startTokenReads(ACCOUNT, "testnet", deps, false)
      );
      const late = await read.catch((error: unknown) => error);
      expect(late).toBeInstanceOf(UnreadTokensError);
      expect(late).toMatchObject({ contracts: listed.slice(BALANCE_CONCURRENCY) });
    });

    test("goes on when the token itself gives no balance, when it is not there, and when all was read", async () => {
      const entry = new xdr.ScMapEntry({ key: xdr.ScVal.scvVoid(), val: xdr.ScVal.scvVoid() });
      const twiceTheSameKey = xdr.ScVal.scvMap([entry, entry]);
      expect(() => scValToNative(twiceTheSameKey)).toThrow();
      const own: Record<string, Fault> = {
        "its call fails": calls(failing("HostError: Error(Contract, #3)")),
        "its call fails inside another error": calls(
          failing("simulation: HostError: Error(Value, InvalidInput)")
        ),
        "its call fails, and the log tells of an internal error": calls(
          failing("HostError: Error(Contract, #3)\n\n0: HostError: Error(Context, InternalError)")
        ),
        "it answers no number": calls(returning(xdr.ScVal.scvVoid())),
        "it answers less than nothing": calls(returning(nativeToScVal(-1n, { type: "i128" }))),
        "its answer cannot be decoded": calls(returning(twiceTheSameKey)),
      };
      for (const [why, happens] of Object.entries(own)) {
        const ends = await ending(LISTED, (deps) => happens(deps, NATIVE_A));
        expect({ why, ends }).toEqual({ why, ends: UNREAD });
      }
      expect(await ending({ listCandidates: [NATIVE_A, GHOST] })).toEqual({
        held: [NATIVE_A],
        unreadable: [],
      });
    });

    test("a contract the provider leaves out is unread when it answers anything, and ends it only with a balance", async () => {
      const leftOut = UNANSWERED["the provider leaves the contract out"]!.happens;
      for (const [what, value, listed] of [
        ["nothing", xdr.ScVal.scvVoid(), UNREAD],
        ["less than nothing", nativeToScVal(-1n, { type: "i128" }), UNREAD],
        ["a balance", nativeToScVal(9n, { type: "i128" }), { unread: [NATIVE_A] }],
      ] as const) {
        const read = (sources: Sources) =>
          ending(sources, (deps) => {
            leftOut(deps, NATIVE_A);
            calls(returning(value))(deps, NATIVE_A);
          });
        const ends = await Promise.all([read(NAMED), read(LISTED)]);
        expect({ what, ends }).toEqual({ what, ends: [UNREAD, listed] });
      }
    });

    test("does not need the symbol nor the decimals of a token", async () => {
      for (const fn of ["symbol", "decimals"]) {
        const deps = fakeSorobanDeps({
          world: { tokens: [held(NATIVE_A, 9n)] },
          listCandidates: [NATIVE_A],
        });
        const { simulateTransaction } = deps.rpc;
        deps.rpc.simulateTransaction = (tx) =>
          calledFunction(tx as Transaction)?.fn === fn
            ? Promise.reject(OUTAGE)
            : simulateTransaction(tx);
        const read = { ...deps, mustFinish: true };
        const { tokens } = await discoverSorobanTokens(ACCOUNT, "testnet", read);
        const known = { contract: NATIVE_A, balance: "9", symbol: "TKN", decimals: 7 };
        expect(tokens).toEqual([{ ...known, [fn]: null, sources: ["list"] }]);
      }
    });

    test("reads the listed tokens and those of an exit however many the user names", async () => {
      const named = Array.from({ length: MAX_CANDIDATES }, (_, i) => token(100 + i));
      const all = [...named, NATIVE_A, NATIVE_B, GHOST];
      const deps = fakeSorobanDeps({
        world: { tokens: all.map((c) => held(c, 1n)), events: [{ contract: GHOST }] },
        manualCandidates: named,
        listCandidates: [NATIVE_A],
        positions: [{ ...POOL_POSITION, tokens: [NATIVE_B] }],
      });
      const read = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
      expect(read.tokens.map((t) => t.contract)).toEqual(all.sort());
      expect(read.warnings).toEqual([]);
    });
  });

  test("a token without readable metadata is still held: symbol and decimals come back null", async () => {
    const deps = fakeSorobanDeps({
      world: { tokens: [held(NATIVE_A, 11n, { symbol: null, decimals: null })] },
      listCandidates: [NATIVE_A],
    });
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(result.tokens[0]).toEqual({
      contract: NATIVE_A,
      balance: "11",
      symbol: null,
      decimals: null,
      sources: ["list"],
    });
  });

  test("a token whose entries are archived is held like a live one; one the ledger does not hold is not", async () => {
    const discover = (world: Parameters<typeof fakeSorobanDeps>[0]["world"]) =>
      discoverSorobanTokens(
        ACCOUNT,
        "testnet",
        fakeSorobanDeps({ world, listCandidates: [NATIVE_A] })
      );
    const live = await discover({ tokens: [held(NATIVE_A, 11n)] });
    expect(live.tokens.map((t) => t.balance)).toEqual(["11"]);
    for (const archival of ARCHIVED) {
      expect(await discover({ tokens: [held(NATIVE_A, 11n)], archival })).toEqual(live);
    }
    const absent = await discover({ tokens: [{ ...held(NATIVE_A, 11n), exists: false }] });
    expect(absent.tokens).toEqual([]);
  });

  test("the candidate cap leaves out only what a search found and says how many were left unchecked", async () => {
    const many = Array.from({ length: MAX_CANDIDATES + 5 }, (_, i) => token(100 + i));
    const manual = token(200);
    const deps = fakeSorobanDeps({
      world: {
        tokens: [...many, manual, NATIVE_A, NATIVE_B].map((c) => held(c, 1n)),
        events: [NATIVE_A, ...many].map((contract) => ({ contract })),
      },
      manualCandidates: [manual],
      listCandidates: [NATIVE_A],
      positions: [{ ...POOL_POSITION, tokens: [NATIVE_B] }],
    });
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(result.tokens).toHaveLength(MAX_CANDIDATES + 3);
    const sources = Object.fromEntries(result.tokens.map((t) => [t.contract, t.sources]));
    expect(sources).toMatchObject({
      [manual]: ["manual"],
      [NATIVE_A]: ["list", "events"],
      [NATIVE_B]: ["positions"],
    });
    expect(result.warnings.map((w) => w.code)).toEqual(["soroban_tokens_capped"]);
    expect(result.warnings[0]!.message).toContain("5 possible token contract(s)");
    expect(result.warnings[0]!.message).toContain(`at most ${MAX_CANDIDATES} are read`);
  });

  test("malformed candidates are ignored, and the RPC failing to serve the instances is a loud warning, not an empty result", async () => {
    const deps = fakeSorobanDeps({
      world: { tokens: [held(NATIVE_A, 1n)] },
      listCandidates: [
        "not-a-contract",
        "GBUYBKHUCCAKG4LM76DONHABFRZSZEHK7ARNEEXBZ3CMVIYKZXPLPVRG",
        NATIVE_A,
      ],
    });
    deps.rpc.getLedgerEntries = async () => {
      throw new Error("rpc down");
    };
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(result.tokens).toEqual([]);
    expect(result.unreadable).toEqual([NATIVE_A]);
    expect(result.warnings.map((w) => w.code)).toEqual(["soroban_tokens_unreadable"]);
    expect(result.warnings[0]!.message).toContain("rpc down");
  });

  test("a contract the user typed in that is not a Soroban token here is told back by name, never dropped in silence", async () => {
    const deps = fakeSorobanDeps({
      world: {
        latestLedger: LATEST,
        tokens: [held(NATIVE_A, 1n), { contract: SAC, isStellarAsset: true, balance: 9n }],
      },
      manualCandidates: [NATIVE_A, GHOST, SAC],
    });
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(result.tokens.map((t) => t.contract)).toEqual([NATIVE_A]);
    const warning = result.warnings.find((w) => w.code === "soroban_tokens_manual_ignored");
    expect(warning?.message).toContain(`${GHOST.slice(0, 4)}…${GHOST.slice(-4)} is not a contract`);
    expect(warning?.message).toContain(`${SAC.slice(0, 4)}…${SAC.slice(-4)} is a Stellar asset's`);
    expect(result.unreadable).toEqual([]);
  });

  test("a symbol is shown only when it is plain printable text; anything else, and a decoder failure, read as none", async () => {
    const deps = fakeSorobanDeps({
      world: {
        latestLedger: LATEST,
        tokens: [
          held(NATIVE_A, 1n, { symbol: "  OK  " }),
          held(NATIVE_B, 1n, { symbol: "bad\u0000\u0001name" }),
          held(GHOST, 1n, { symbol: "ünïcødé" }),
        ],
      },
      listCandidates: [NATIVE_A, NATIVE_B, GHOST],
    });
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    const symbolOf = (c: string): string | null | undefined =>
      result.tokens.find((t) => t.contract === c)?.symbol;
    expect(symbolOf(NATIVE_A)).toBe("OK");
    expect(symbolOf(NATIVE_B)).toBeNull();
    expect(symbolOf(GHOST)).toBeNull();
    expect(result.tokens).toHaveLength(3);
  });

  test("a position's own contract is never a held token, even when the event scan proposes it", async () => {
    const pair = token(9);
    const position = {
      protocol: "soroswap",
      type: "lp",
      contractAddress: pair,
      tokens: [NATIVE_A, NATIVE_B],
    } as unknown as AquariusLpPosition;
    const deps = fakeSorobanDeps({
      world: {
        latestLedger: LATEST,
        tokens: [held(pair, 1n), held(NATIVE_A, 1n)],
        events: [{ contract: pair }, { contract: NATIVE_A }],
      },
      positions: [position],
    });
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(result.tokens.map((t) => t.contract)).toEqual([NATIVE_A]);
  });

  test("when the sources spend the whole budget, the unprobed tokens are unreadable for that reason, not missing", async () => {
    const clock = { now: 1_700_000_000_000 };
    const deps = fakeSorobanDeps({
      world: { latestLedger: LATEST, tokens: [held(NATIVE_A, 1n), held(NATIVE_B, 2n)] },
      listCandidates: [NATIVE_B],
      positions: [{ ...POOL_POSITION, tokens: [NATIVE_A] }],
      budgetMs: 1_000,
      clock,
    });
    const latest = deps.latestLedger;
    deps.latestLedger = async () => {
      const ledger = await latest();
      clock.now += 2_000; // the event scan alone overran the budget
      return ledger;
    };
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    // The listed one did not wait for the scan, so it was read in time.
    expect(result.tokens.map((t) => t.contract)).toEqual([NATIVE_B]);
    expect(result.unreadable).toEqual([NATIVE_A]);
    expect(result.warnings.find((w) => w.code === "soroban_tokens_unreadable")?.message).toContain(
      `${NATIVE_A.slice(0, 4)}…${NATIVE_A.slice(-4)}`
    );
  });

  test("a position's payout token the account does not hold yet is listed with a zero balance and its metadata", async () => {
    const position = {
      protocol: "aquarius",
      type: "lp",
      contractAddress: token(20),
      tokens: [NATIVE_A, NATIVE_B],
    } as unknown as AquariusLpPosition;
    const deps = fakeSorobanDeps({
      world: {
        latestLedger: LATEST,
        tokens: [held(NATIVE_A, 0n, { symbol: "AAA", decimals: 7 }), held(NATIVE_B, 3n)],
      },
      listCandidates: [GHOST],
      positions: [position],
    });
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(result.tokens).toEqual([
      { contract: NATIVE_A, balance: "0", symbol: "AAA", decimals: 7, sources: ["positions"] },
      { contract: NATIVE_B, balance: "3", symbol: "TKN", decimals: 7, sources: ["positions"] },
    ]);
  });

  test("an empty balance from any other source is not listed at all", async () => {
    const deps = fakeSorobanDeps({
      world: { latestLedger: LATEST, tokens: [held(NATIVE_A, 0n)] },
      listCandidates: [NATIVE_A],
    });
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(result.tokens).toEqual([]);
  });
});

describe("the event scan", () => {
  const SCANNED = { fromLedger: LATEST - EVENTS_LEDGERS + 1, toLedger: LATEST };
  const discover = async (world: Partial<FakeSorobanWorld>, listCandidates: string[] = []) => {
    const deps = fakeSorobanDeps({
      world: { latestLedger: LATEST, tokens: [], ...world },
      listCandidates,
    });
    const result = await discoverSorobanTokens(ACCOUNT, "mainnet", deps);
    const coverage = result.coverage.find((c) => c.source === "events")!;
    return { deps, result, coverage, found: result.tokens.map((t) => t.contract).sort() };
  };
  const classicAssets = (count: number) =>
    Array.from({ length: count }, (_, i) => {
      const asset = new Asset(`A${i}`, Keypair.random().publicKey());
      return { contract: asset.contractId(Networks.PUBLIC), asset: `A${i}:${asset.getIssuer()}` };
    });

  test("asks for the three shapes of a credit at once, each up to the newest ledger", async () => {
    const { deps } = await discover({});
    const who = new Address(ACCOUNT).toScVal().toXDR("base64");
    const transfer = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
    const mint = xdr.ScVal.scvSymbol("mint").toXDR("base64");
    const ask = { startLedger: SCANNED.fromLedger, endLedger: undefined, cursor: undefined };
    expect(deps.rpc.eventRequests).toEqual([
      { ...ask, topics: [[transfer, "*", who, "**"]] },
      { ...ask, topics: [[mint, who, "**"]] },
      { ...ask, topics: [[mint, "*", who, "**"]] },
    ]);
  });

  test("no search of the events or of the indexer waits for another one", async () => {
    const deps = fakeSorobanDeps({
      world: { latestLedger: LATEST, tokens: [held(NATIVE_A, 1n)], indexer: {} },
    });
    const { getEvents } = deps.rpc;
    const ask = deps.indexer!.fetch;
    let asked = 0;
    let letGo = (): void => {};
    const allAsked = new Promise<void>((resolve) => (letGo = resolve));
    const oneOfFive = async (): Promise<void> => {
      if (++asked === 5) letGo();
      await allAsked;
    };
    deps.rpc.getEvents = (request) => oneOfFive().then(() => getEvents(request));
    deps.indexer!.fetch = ((url: string, init: RequestInit) =>
      oneOfFive().then(() => ask(url, init))) as typeof fetch;
    const result = await discoverSorobanTokens(ACCOUNT, "mainnet", deps);
    expect(asked).toBe(5);
    expect(result.coverage.filter((c) => c.status === "failed")).toEqual([]);
  });

  test("finds a credit of any shape, from the first ledger of the scan to the newest one", async () => {
    const [older, first, newest, admin] = [token(10), token(11), token(12), token(13)];
    const { found, result, coverage } = await discover({
      tokens: [older, first, newest, admin].map((c) => held(c, 1n)),
      events: [
        { contract: older, ledger: SCANNED.fromLedger - 1 },
        { contract: first, ledger: SCANNED.fromLedger, shape: "mint" },
        { contract: newest, ledger: LATEST },
        { contract: admin, ledger: LATEST - 7, shape: "adminMint" },
      ],
    });
    expect(found).toEqual([first, newest, admin].sort());
    expect(result.eventsScanned).toEqual(SCANNED);
    expect(coverage).toEqual({ source: "events", status: "ok" });
  });

  test("reads a busy shape page by page, whatever the RPC's cursor looks like", async () => {
    for (const mark of ["", "opaque "]) {
      const full = Array<FakeCredit>(EVENTS_PAGE_LIMIT).fill({
        contract: NATIVE_A,
        ledger: LATEST,
      });
      const deps = fakeSorobanDeps({
        world: {
          latestLedger: LATEST,
          tokens: [held(NATIVE_A, 1n), held(NATIVE_B, 2n)],
          events: [...full, { contract: NATIVE_B }],
        },
      });
      const { getEvents } = deps.rpc;
      deps.rpc.getEvents = async (request) => {
        const { filters, limit } = request;
        const cursor = request.cursor?.slice(mark.length);
        const answer = await getEvents(cursor ? { cursor, filters, limit } : request);
        return { ...answer, cursor: mark + answer.cursor };
      };
      const result = await discoverSorobanTokens(ACCOUNT, "mainnet", deps);
      expect(result.tokens.map((t) => t.contract).sort()).toEqual([NATIVE_A, NATIVE_B].sort());
      expect(deps.rpc.eventRequests.map((r) => r.cursor).filter(Boolean)).toHaveLength(1);
      expect(result.eventsScanned).toEqual(SCANNED);
    }
  });

  test("a page the RPC cut short is not taken for the last one", async () => {
    const tokens = [token(10), token(11), token(12)];
    const { found, result, deps } = await discover({
      tokens: tokens.map((c) => held(c, 1n)),
      events: tokens.map((contract, i) => ({ contract, ledger: LATEST - 10 + i })),
      eventsPerAnswer: 2,
    });
    expect(found).toEqual([...tokens].sort());
    expect(deps.rpc.eventRequests).toHaveLength(4);
    expect(result.eventsScanned).toEqual(SCANNED);
  });

  test("ledgers that closed since the scan was planned are read too, and it says so", async () => {
    const deps = fakeSorobanDeps({
      world: {
        latestLedger: LATEST + 2,
        tokens: [held(NATIVE_A, 1n)],
        events: [{ contract: NATIVE_A }],
      },
    });
    deps.latestLedger = async () => latestLedger(LATEST);
    const result = await discoverSorobanTokens(ACCOUNT, "mainnet", deps);
    expect(result.tokens.map((t) => t.contract)).toEqual([NATIVE_A]);
    expect(result.eventsScanned).toEqual({ ...SCANNED, toLedger: LATEST + 2 });
  });

  test("a ledger read minutes ago starts the scan, which does not wait for the newest one", async () => {
    const recent = LATEST - 120;
    const fromLedger = recent - RECENT_LEDGER_MARGIN - EVENTS_LEDGERS + 1;
    const [first, newest] = [token(10), token(11)];
    const deps = fakeSorobanDeps({
      world: {
        latestLedger: LATEST,
        tokens: [first, newest].map((c) => held(c, 1n)),
        events: [{ contract: first, ledger: fromLedger }, { contract: newest }],
      },
    });
    const { promise, resolve } = Promise.withResolvers<ReturnType<typeof latestLedger>>();
    deps.recentLedger = () => recent;
    deps.latestLedger = () => promise;
    const discovery = discoverSorobanTokens(ACCOUNT, "mainnet", deps);
    await Bun.sleep(1);
    expect(deps.rpc.eventRequests.map((r) => r.startLedger)).toEqual(Array(3).fill(fromLedger));
    resolve(latestLedger(LATEST));
    const result = await discovery;
    expect(result.tokens.map((t) => t.contract).sort()).toEqual([first, newest].sort());
    expect(result.eventsScanned).toEqual({ fromLedger, toLedger: LATEST });
    expect(deps.rpc.eventRequests).toHaveLength(3);
  });

  test("started from a ledger the provider has not reached, the scan is made again from its newest", async () => {
    // How far ahead of the provider the recent ledger is, and how much earlier than it has to the
    // scan starts then. The first is as far as a provider's health check lets it be behind.
    for (const [ahead, earlier] of [
      [6, RECENT_LEDGER_MARGIN - 6],
      [RECENT_LEDGER_MARGIN, 0],
      [RECENT_LEDGER_MARGIN + 1, null],
      [2 * EVENTS_LEDGERS, null],
    ] as const) {
      const deps = fakeSorobanDeps({
        world: {
          latestLedger: LATEST,
          tokens: [held(NATIVE_A, 1n)],
          events: [{ contract: NATIVE_A, ledger: SCANNED.fromLedger }],
        },
      });
      deps.recentLedger = () => LATEST + ahead;
      const result = await discoverSorobanTokens(ACCOUNT, "mainnet", deps);
      expect([ahead, result.tokens.map((t) => t.contract)]).toEqual([ahead, [NATIVE_A]]);
      expect([ahead, result.eventsScanned]).toEqual([
        ahead,
        { ...SCANNED, fromLedger: SCANNED.fromLedger - (earlier ?? 0) },
      ]);
      expect(result.coverage).toContainEqual({ source: "events", status: "ok" });
      expect([ahead, deps.rpc.eventRequests.length]).toEqual([ahead, earlier === null ? 6 : 3]);
    }
  });

  test("the ledgers a search did not reach are read after it, and what it found stays", async () => {
    const early = LATEST - 1;
    // The newest ledger the provider has for each of the three searches, and then for the three that
    // go on from there. The first of each three is the one that sees a transfer.
    for (const [recent, searched, goneOn, toLedger] of [
      [null, [early, early, early], [LATEST, LATEST, LATEST], LATEST],
      [LATEST, [early, early, early], [LATEST, LATEST + 1, LATEST], LATEST],
      [LATEST, [LATEST, early, LATEST], [LATEST, LATEST, LATEST], LATEST],
      [LATEST, [early, early, early], [LATEST, early, LATEST], early],
      [LATEST, [early, early, early], [early, early, early], early],
    ] as const) {
      const newest = [...searched, ...goneOn];
      const world = {
        latestLedger: LATEST,
        tokens: [held(NATIVE_A, 1n), held(NATIVE_B, 1n)],
        events: [
          { contract: NATIVE_A, ledger: early },
          { contract: NATIVE_B, ledger: LATEST },
        ],
      };
      const deps = fakeSorobanDeps({ world });
      const { getEvents } = deps.rpc;
      deps.recentLedger = () => recent;
      deps.latestLedger = () => Promise.resolve(latestLedger(LATEST));
      deps.rpc.getEvents = (request) => {
        world.latestLedger = newest[deps.rpc.eventRequests.length]!;
        return getEvents(request);
      };
      const { tokens, eventsScanned, coverage } = await discoverSorobanTokens(
        ACCOUNT,
        "mainnet",
        deps
      );
      const starts = deps.rpc.eventRequests.map(({ startLedger }) => startLedger!);
      expect([newest, starts.slice(3)]).toEqual([newest, [early, early, early]]);
      expect([newest, eventsScanned]).toEqual([newest, { fromLedger: starts[0]!, toLedger }]);
      const found = goneOn[0] === LATEST ? [NATIVE_A, NATIVE_B] : [NATIVE_A];
      expect([newest, tokens.map((t) => t.contract).sort()]).toEqual([newest, found.sort()]);
      expect(coverage).toContainEqual({ source: "events", status: "ok" });
    }
  });

  test("a search that cannot go on to the newest ledger says so, and keeps what it found", async () => {
    const world: FakeSorobanWorld = {
      latestLedger: LATEST - 1,
      tokens: [held(NATIVE_A, 1n)],
      events: [{ contract: NATIVE_A, ledger: LATEST - 1 }],
    };
    const deps = fakeSorobanDeps({ world });
    const { getEvents } = deps.rpc;
    deps.latestLedger = () => Promise.resolve(latestLedger(LATEST));
    deps.rpc.getEvents = (request) => {
      if (deps.rpc.eventRequests.length === 3) {
        world.eventsRefused = { shape: "transfer", error: "The data provider is unavailable." };
      }
      return getEvents(request);
    };
    const { tokens, eventsScanned, coverage, warnings } = await discoverSorobanTokens(
      ACCOUNT,
      "mainnet",
      deps
    );
    expect(deps.rpc.eventRequests).toHaveLength(6);
    expect(tokens.map((t) => t.contract)).toEqual([NATIVE_A]);
    expect(eventsScanned).toBeNull();
    expect(coverage).toContainEqual({
      source: "events",
      status: "failed",
      detail: "The data provider is unavailable.",
    });
    expect(warnings.map(({ code }) => code)).toEqual(["soroban_tokens_partial"]);
  });

  test("a page may take all the time the scan has, since the wait for a provider is part of it", async () => {
    const timer = spyOn(globalThis, "setTimeout");
    try {
      await discover({});
      const waits = timer.mock.calls.map(([, ms]) => ms);
      // All of the budget but the six seconds kept for the balances.
      expect(waits.filter((ms) => ms === SOROBAN_TOKENS_BUDGET_MS - 6_000)).toHaveLength(3);
    } finally {
      timer.mockRestore();
    }
  });

  test("past its page limit it says how far it got, and keeps what it found", async () => {
    const pages = Array.from({ length: EVENTS_MAX_PAGES * EVENTS_PAGE_LIMIT }, (_, i) => ({
      contract: NATIVE_A,
      ledger: LATEST - 100 + Math.floor(i / EVENTS_PAGE_LIMIT),
    }));
    const { found, coverage, result, deps } = await discover({
      tokens: [held(NATIVE_A, 1n), held(NATIVE_B, 2n)],
      events: [...pages, { contract: NATIVE_B }],
    });
    expect(found).toEqual([NATIVE_A]);
    expect(deps.rpc.eventRequests).toHaveLength(EVENTS_MAX_PAGES + 2);
    expect(coverage).toEqual({
      source: "events",
      status: "ok",
      detail: `${EVENTS_MAX_PAGES} pages read; newer events were not`,
    });
    expect(result.eventsScanned).toEqual({
      ...SCANNED,
      toLedger: LATEST - 100 + EVENTS_MAX_PAGES - 2,
    });
    const refused = await discover({
      events: pages,
      eventsRefused: { error: "busy", shape: "mint" },
    });
    expect(refused.coverage).toEqual({ source: "events", status: "failed", detail: "busy" });
  });

  test("a classic asset's own contract is recognized from its event, and not looked up", async () => {
    const native = { contract: Asset.native().contractId(Networks.PUBLIC), asset: "native" };
    const assets = [native, ...classicAssets(2)];
    const deps = fakeSorobanDeps({
      world: {
        latestLedger: LATEST,
        tokens: assets.map(({ contract }) => held(contract, 9n, { isStellarAsset: true })),
        events: assets.map((asset, i) => ({ ...asset, shape: i === 1 ? "mint" : "transfer" })),
      },
    });
    let lookups = 0;
    const entries = deps.rpc.getLedgerEntries;
    deps.rpc.getLedgerEntries = (...keys) => {
      lookups += keys.length;
      return entries(...keys);
    };
    const result = await discoverSorobanTokens(ACCOUNT, "mainnet", deps);
    expect([result.tokens, result.unreadable, result.warnings]).toEqual([[], [], []]);
    expect(lookups).toBe(0);
  });

  test("a contract that only claims to be a classic asset's is still a token", async () => {
    const [asset] = classicAssets(1);
    const claims = [asset!.asset, "native", "XLM", "not an asset", `A0:${NATIVE_A}`, ""];
    const liars = claims.map((_, i) => token(20 + i));
    const { found } = await discover({
      tokens: liars.map((c) => held(c, 1n)),
      events: liars.map((contract, i) => ({ contract, asset: claims[i] })),
    });
    expect(found).toEqual([...liars].sort());
  });

  test("the classic assets an account receives never hide a token", async () => {
    const { found } = await discover({
      tokens: [held(NATIVE_A, 1n)],
      events: [{ contract: NATIVE_A, ledger: LATEST - 50 }, ...classicAssets(MAX_CANDIDATES + 10)],
    });
    expect(found).toEqual([NATIVE_A]);
  });

  test("of more tokens than are read, the last ones to arrive are kept and the rest are counted", async () => {
    const many = Array.from({ length: MAX_CANDIDATES + 10 }, (_, i) => token(100 + i));
    const { found, result } = await discover({
      tokens: many.map((c) => held(c, 1n)),
      events: many.map((contract, i) => ({
        contract,
        ledger: LATEST - 100 + i,
        shape: i % 2 === 0 ? ("transfer" as const) : ("mint" as const),
      })),
    });
    expect(found).toEqual(many.slice(10).sort());
    expect(result.warnings.map((w) => w.code)).toEqual(["soroban_tokens_capped"]);
    expect(result.warnings[0]!.message).toContain("10 possible token contract(s)");
  });

  test("a token that arrived again counts by its last time", async () => {
    const many = Array.from({ length: MAX_CANDIDATES }, (_, i) => token(100 + i));
    const { found } = await discover({
      tokens: [NATIVE_A, NATIVE_B, ...many].map((c) => held(c, 1n)),
      events: [
        { contract: NATIVE_A, ledger: LATEST - 900 },
        { contract: NATIVE_A, ledger: LATEST, shape: "mint" },
        { contract: NATIVE_B, ledger: LATEST - 900, shape: "mint" },
        { contract: NATIVE_B, ledger: LATEST },
        ...many.map((contract, i) => ({ contract, ledger: LATEST - 100 + i })),
      ],
    });
    expect(found).toEqual([NATIVE_A, NATIVE_B, ...many.slice(2)].sort());
  });

  test("a shape the RPC refuses is a failed source with a readable reason, and costs nothing else", async () => {
    const error = "[-32001] request exceeded processing limit threshold";
    for (const shape of ["transfer", "mint", "adminMint"] as const) {
      const { found, result, coverage } = await discover(
        {
          tokens: [held(NATIVE_A, 1n), held(NATIVE_B, 2n)],
          events: [{ contract: NATIVE_B, shape: shape === "transfer" ? "mint" : "transfer" }],
          eventsRefused: { error, shape },
        },
        [NATIVE_A]
      );
      // What the other sources knew and what the rest of the scan found still count.
      expect(found).toEqual([NATIVE_A, NATIVE_B].sort());
      expect(result.eventsScanned).toBeNull();
      expect(coverage).toEqual({ source: "events", status: "failed", detail: error });
    }
  });

  test("a page that fails after the first keeps what the earlier ones found", async () => {
    const deps = fakeSorobanDeps({
      world: {
        latestLedger: LATEST,
        tokens: [held(NATIVE_A, 1n)],
        events: Array.from({ length: EVENTS_PAGE_LIMIT }, () => ({ contract: NATIVE_A })),
      },
    });
    const { getEvents } = deps.rpc;
    deps.rpc.getEvents = (request) =>
      "cursor" in request && request.cursor
        ? Promise.reject(new Error("socket hang up"))
        : getEvents(request);
    const result = await discoverSorobanTokens(ACCOUNT, "mainnet", deps);
    expect(result.tokens.map((t) => t.contract)).toEqual([NATIVE_A]);
    expect(result.coverage).toContainEqual({
      source: "events",
      status: "failed",
      detail: "socket hang up",
    });
  });

  test("a failed scan is a plain warning naming the source, never a hidden balance", async () => {
    const { found, result, coverage } = await discover(
      { tokens: [held(NATIVE_A, 3n)], eventsRefused: { error: "socket hang up" } },
      [NATIVE_A]
    );
    expect(found).toEqual([NATIVE_A]);
    expect(coverage).toEqual({ source: "events", status: "failed", detail: "socket hang up" });
    expect(result.warnings.map((w) => w.code)).toEqual(["soroban_tokens_partial"]);
    expect(result.warnings[0]!.message).toContain("(events)");
  });

  test("the event scan yields to the time budget instead of eating the analysis", async () => {
    const clock = { now: 1_700_000_000_000 };
    const deps = fakeSorobanDeps({
      world: { latestLedger: LATEST, tokens: [held(NATIVE_A, 5n)] },
      listCandidates: [NATIVE_A],
      // LEDGER_READS_RESERVE_MS (6s) is held back for the balance reads, so a 5s budget leaves
      // the scan nothing at all - reading what the account holds outranks looking for more.
      budgetMs: 5_000,
      clock,
    });
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(deps.rpc.eventRequests).toEqual([]);
    // The balance the other sources already knew about still comes back: a scan that ran out of
    // time degrades the search, it does not fail the analysis.
    expect(result.tokens.map((t) => t.contract)).toEqual([NATIVE_A]);
    const events = result.coverage.find((c) => c.source === "events")!;
    expect(events.status).toBe("failed");
    expect(events.detail).toBe("time budget");
  });
});

describe("tokens read before any position is known", () => {
  /** The functions simulated so far, and how many `balance` calls were ever open at once. */
  function watchBalances(deps: ReturnType<typeof fakeSorobanDeps>) {
    const seen = { asked: [] as string[], open: 0, most: 0 };
    const simulate = deps.rpc.simulateTransaction;
    deps.rpc.simulateTransaction = async (...args) => {
      const call = calledFunction(args[0] as Transaction)!;
      seen.asked.push(`${call.fn} ${call.contract}`);
      if (call.fn !== "balance") return simulate(...args);
      seen.most = Math.max(seen.most, ++seen.open);
      await new Promise((resolve) => setTimeout(resolve, 1));
      seen.open--;
      return simulate(...args);
    };
    return seen;
  }

  test("the ones the lists and the user name are read at once, and discovery asks for them no more", async () => {
    const deps = fakeSorobanDeps({
      world: { tokens: [held(NATIVE_A, 5n), held(NATIVE_B, 0n)] },
      listCandidates: [NATIVE_A, "not-a-contract"],
      manualCandidates: [NATIVE_B, NATIVE_A],
    });
    const seen = watchBalances(deps);
    let instanceReads = 0;
    const entries = deps.rpc.getLedgerEntries;
    deps.rpc.getLedgerEntries = (...keys) => {
      instanceReads++;
      return entries(...keys);
    };
    const reads = startTokenReads(ACCOUNT, "testnet", deps);
    expect(seen.asked).toEqual([`balance ${NATIVE_B}`, `balance ${NATIVE_A}`]);
    expect(instanceReads).toBe(1);
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps, reads);
    expect(result.tokens).toEqual([
      { contract: NATIVE_A, balance: "5", symbol: "TKN", decimals: 7, sources: ["manual", "list"] },
    ]);
    expect(seen.asked.filter((c) => c.startsWith("balance"))).toHaveLength(2);
    expect(instanceReads).toBe(1);
  });

  test("held back, nothing shows what the account holds until discovery asks, and never of a Stellar asset", async () => {
    const stellarAsset = held(SAC, 1n, { isStellarAsset: true });
    const deps = fakeSorobanDeps({
      world: {
        tokens: [held(NATIVE_A, 5n), stellarAsset],
        indexer: {},
      },
      listCandidates: [NATIVE_A, SAC, GHOST],
    });
    const seen = watchBalances(deps);
    const reads = startTokenReads(ACCOUNT, "testnet", deps, false);
    await reads.named.instances;
    expect([seen.asked, deps.rpc.eventRequests, deps.indexerCalls]).toEqual([[], [], []]);
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps, reads);
    expect(result.tokens.map((t) => t.contract)).toEqual([NATIVE_A]);
    // The ledger holds no GHOST, and its call says that it is not there.
    expect(seen.asked.filter((c) => c.startsWith("balance"))).toEqual([
      `balance ${NATIVE_A}`,
      `balance ${GHOST}`,
    ]);
    expect([deps.rpc.eventRequests.length, deps.indexerCalls.length]).toEqual([3, 2]);
  });

  test("a listed token that an exit pays out is named even when the account holds none", async () => {
    const deps = fakeSorobanDeps({
      world: { tokens: [held(NATIVE_A, 0n, { symbol: "AAA" }), held(NATIVE_B, 3n)] },
      listCandidates: [NATIVE_A, NATIVE_B],
    });
    const reads = startTokenReads(ACCOUNT, "testnet", deps);
    const positions = [{ ...POOL_POSITION, tokens: [NATIVE_A, NATIVE_B] }];
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", { ...deps, positions }, reads);
    const sources: SorobanTokenSource[] = ["positions", "list"];
    expect(result.tokens).toEqual([
      { contract: NATIVE_A, balance: "0", symbol: "AAA", decimals: 7, sources },
      { contract: NATIVE_B, balance: "3", symbol: "TKN", decimals: 7, sources },
    ]);
  });

  test("the concurrency ceiling holds over the listed tokens and the ones positions add", async () => {
    const listed = Array.from({ length: BALANCE_CONCURRENCY + 3 }, (_, i) => token(100 + i));
    const paidOut = Array.from({ length: BALANCE_CONCURRENCY + 3 }, (_, i) => token(150 + i));
    const deps = fakeSorobanDeps({
      world: { tokens: [...listed, ...paidOut].map((c) => held(c, 1n)) },
      listCandidates: listed,
      positions: [{ ...POOL_POSITION, tokens: paidOut }],
    });
    const seen = watchBalances(deps);
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(result.tokens).toHaveLength(listed.length + paidOut.length);
    expect(seen.most).toBe(BALANCE_CONCURRENCY);
  });

  test("what failed ahead is asked again once the positions are known", async () => {
    const refuse = (): Promise<never> => Promise.reject(new Error("rpc down"));
    for (const failing of ["instances", "balances"]) {
      const deps = fakeSorobanDeps({
        world: { tokens: [held(NATIVE_A, 5n)] },
        listCandidates: [NATIVE_A],
      });
      const healthy = { ...deps.rpc };
      if (failing === "instances") deps.rpc.getLedgerEntries = refuse;
      else deps.rpc.simulateTransaction = refuse;
      const reads = startTokenReads(ACCOUNT, "testnet", deps);
      await reads.holdings!.probes;
      Object.assign(deps.rpc, healthy);
      const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps, reads);
      expect(result.tokens.map((t) => [t.contract, t.balance])).toEqual([[NATIVE_A, "5"]]);
      expect([result.unreadable, result.warnings]).toEqual([[], []]);
    }
  });

  test("what a token refused ahead is not asked again, nor one that is not there", async () => {
    const deps = fakeSorobanDeps({
      world: { tokens: [{ contract: BROKEN, balance: null }] },
      listCandidates: [BROKEN],
      manualCandidates: [GHOST],
    });
    const seen = watchBalances(deps);
    const result = await discoverSorobanTokens(ACCOUNT, "testnet", deps);
    expect(result.unreadable).toEqual([BROKEN]);
    expect(seen.asked).toEqual([`balance ${GHOST}`, `balance ${BROKEN}`]);
  });

  test("instances that fail to load, ahead and again or after detection, leave every token unreadable", async () => {
    for (const failing of [[1, 3], [2]]) {
      const deps = fakeSorobanDeps({
        world: { tokens: [held(NATIVE_A, 1n), held(NATIVE_B, 2n)] },
        listCandidates: [NATIVE_A],
      });
      const entries = deps.rpc.getLedgerEntries;
      let read = 0;
      deps.rpc.getLedgerEntries = async (...keys) => {
        if (failing.includes(++read)) throw new Error("rpc down");
        return entries(...keys);
      };
      const reads = startTokenReads(ACCOUNT, "testnet", deps);
      const positions = [{ ...POOL_POSITION, tokens: [NATIVE_B] }];
      const result = await discoverSorobanTokens(ACCOUNT, "testnet", { ...deps, positions }, reads);
      expect(result.tokens).toEqual([]);
      expect([...result.unreadable].sort()).toEqual([NATIVE_A, NATIVE_B].sort());
      expect(result.warnings.map((w) => w.code)).toEqual(["soroban_tokens_unreadable"]);
    }
  });
});

test("token reads started ahead for an account that then could not be read fail in silence", async () => {
  const deps = fakeSorobanDeps({ world: { tokens: [] }, listCandidates: [NATIVE_A] });
  const down = (): Promise<never> => Promise.reject(new Error("rpc down"));
  const never = (): Promise<never> => new Promise(() => undefined);
  deps.latestLedger = down;
  deps.rpc.getLedgerEntries = down;
  deps.rpc.simulateTransaction = down;
  for (const recent of [null, LATEST]) {
    deps.recentLedger = () => recent;
    const unhandled = await unhandledDuring(async () => {
      startTokenReads(ACCOUNT, "testnet", { ...deps, rpc: { ...deps.rpc, getEvents: never } });
    });
    expect(unhandled).toEqual([]);
  }
});

describe("the indexer source", () => {
  const page = (assets: string[], cursor: string | null = null) => ({
    status: 200,
    body: indexerMovementsBody(assets, cursor),
  });
  /** A full page, so there may be more after it. */
  const fullPage = (cursor: string, ...tokens: string[]) =>
    page([...tokens, ...Array<string>(INDEXER_PAGE_LIMIT - tokens.length).fill("native")], cursor);
  const discover = async (options: Parameters<typeof fakeSorobanDeps>[0]) => {
    const deps = fakeSorobanDeps(options);
    const result = await discoverSorobanTokens(ACCOUNT, "mainnet", deps);
    const coverage = result.coverage.find((c) => c.source === "indexer")!;
    return { deps, result, coverage, found: result.tokens.map((t) => t.contract).sort() };
  };

  test("a token only the indexer knows is listed once the ledger confirms it, and nothing it names skips that read", async () => {
    const { deps, result, coverage } = await discover({
      world: {
        tokens: [held(NATIVE_A, 5n), held(NATIVE_B, 9n), held(token(7), 0n), held(token(8), 4n)],
        indexer: {
          transfer: [
            page([
              NATIVE_B,
              NATIVE_A,
              token(7),
              GHOST,
              "native",
              "USDC-GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
            ]),
          ],
          mint: [page([token(8)])],
        },
      },
      listCandidates: [NATIVE_A],
    });
    expect(Object.fromEntries(result.tokens.map((t) => [t.contract, t.sources]))).toEqual({
      [NATIVE_A]: ["list", "indexer"],
      [NATIVE_B]: ["indexer"],
      [token(8)]: ["indexer"],
    });
    expect(coverage).toEqual({ source: "indexer", status: "ok" });
    expect(result.warnings).toEqual([]);
    expect(deps.indexerCalls.map((c) => c.kind)).toEqual(["transfer", "mint"]);
    for (const call of deps.indexerCalls) {
      const url = new URL(call.url);
      const path = `https://indexer.test/v1/accounts/${ACCOUNT}/movements`;
      expect(url.origin + url.pathname).toBe(path);
      expect(url.searchParams.get("direction")).toBe("received");
      expect(url.searchParams.get("limit")).toBe(String(INDEXER_PAGE_LIMIT));
      expect(call.authorization).toBe("Bearer sip_test");
    }
  });

  test("a client without a key sends no authorization header", async () => {
    const { deps } = await discover({ world: { tokens: [], indexer: {} }, indexerApiKey: null });
    expect(deps.indexerCalls.map((c) => c.authorization)).toEqual([null, null]);
  });

  test("it reads at most its page budget of each kind, following the cursor, and says older movements were left unread", async () => {
    const pages = Array.from({ length: INDEXER_MAX_PAGES + 2 }, (_, i) =>
      i === 1 ? fullPage(`c${i}`, NATIVE_B) : fullPage(`c${i}`)
    );
    const { deps, result, coverage, found } = await discover({
      world: { tokens: [held(NATIVE_B, 1n)], indexer: { transfer: pages } },
    });
    const transfers = deps.indexerCalls.filter((c) => c.kind === "transfer");
    expect(transfers.map((c) => new URL(c.url).searchParams.get("cursor"))).toEqual([
      null,
      ...Array.from({ length: INDEXER_MAX_PAGES - 1 }, (_, i) => `c${i}`),
    ]);
    expect(deps.indexerCalls).toHaveLength(INDEXER_MAX_PAGES + 1);
    expect(found).toEqual([NATIVE_B]);
    expect(coverage).toEqual({
      source: "indexer",
      status: "ok",
      detail: `transfer: ${INDEXER_MAX_PAGES} pages read; older movements were not`,
    });
    expect(result.warnings).toEqual([]);
  });

  test("a short page with a cursor is not the last one", async () => {
    const { found, coverage } = await discover({
      world: {
        tokens: [held(NATIVE_A, 1n), held(NATIVE_B, 2n)],
        indexer: { transfer: [page([NATIVE_A], "c0"), page([NATIVE_B])] },
      },
    });
    expect(found).toEqual([NATIVE_A, NATIVE_B].sort());
    expect(coverage).toEqual({ source: "indexer", status: "ok" });
  });

  test("it reads no further once a kind has named as many as are read, and says what each kind left", async () => {
    const flood = Array.from({ length: MAX_CANDIDATES }, (_, i) => token(100 + i));
    const { deps, coverage } = await discover({
      world: {
        tokens: [],
        indexer: {
          transfer: [fullPage("c0", ...flood), page([])],
          mint: Array.from({ length: INDEXER_MAX_PAGES }, (_, i) => fullPage(`c${i}`)),
        },
      },
    });
    expect(deps.indexerCalls.filter((c) => c.kind === "transfer")).toHaveLength(1);
    expect(coverage.detail).toBe(
      `transfer: candidate cap; mint: ${INDEXER_MAX_PAGES} pages read; older movements were not`
    );
  });

  test("a page that fails after the first keeps what the earlier pages proposed", async () => {
    for (const [answer, why] of [
      [{ status: 502, body: {} }, "indexer responded 502"],
      [{ status: 200, body: { data: {} } }, "indexer answered without movements"],
    ] as const) {
      const { found, coverage } = await discover({
        world: {
          tokens: [held(NATIVE_B, 1n)],
          indexer: { mint: [fullPage("c0", NATIVE_B), answer] },
        },
      });
      expect(found).toEqual([NATIVE_B]);
      expect(coverage).toEqual({
        source: "indexer",
        status: "ok",
        detail: `mint: stopped after 1 page(s): ${why}`,
      });
    }
  });

  test("a page that never comes ends with the source's time, and keeps what the others proposed", async () => {
    const deps = fakeSorobanDeps({
      world: {
        tokens: [held(NATIVE_A, 1n), held(NATIVE_B, 2n)],
        indexer: { transfer: [fullPage("c0", NATIVE_A)], mint: [page([NATIVE_B])] },
      },
    });
    const answer = deps.indexer!.fetch;
    deps.indexer!.fetch = ((url: string, init: RequestInit) =>
      new URL(url).searchParams.has("cursor")
        ? new Promise((_, reject) =>
            init.signal!.addEventListener("abort", () => reject(new Error("aborted")))
          )
        : answer(url, init)) as typeof fetch;
    const { setTimeout } = globalThis;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms: number
    ) => setTimeout(run, ms === INDEXER_TIMEOUT_MS ? 20 : ms)) as typeof setTimeout);
    try {
      const result = await discoverSorobanTokens(ACCOUNT, "mainnet", deps);
      expect(result.tokens.map((t) => t.contract).sort()).toEqual([NATIVE_A, NATIVE_B].sort());
      expect(result.coverage).toContainEqual({
        source: "indexer",
        status: "ok",
        detail: "transfer: stopped after 1 page(s): time budget",
      });
    } finally {
      timers.mockRestore();
    }
  });

  test("one kind that fails leaves the other's tokens; both, only the coverage entry", async () => {
    for (const answer of [
      { throws: "socket hang up" },
      { status: 503, body: {} },
      { status: 200, body: { data: { movements: "nope" } } },
    ]) {
      const world = { tokens: [held(NATIVE_A, 3n), held(NATIVE_B, 1n)] };
      const one = await discover({
        world: { ...world, indexer: { transfer: [answer], mint: [page([NATIVE_B])] } },
        listCandidates: [NATIVE_A],
      });
      expect(one.found).toEqual([NATIVE_A, NATIVE_B].sort());
      expect(one.coverage.status).toBe("ok");
      expect(one.coverage.detail).toStartWith("transfer: ");
      const both = await discover({
        world: { ...world, indexer: { transfer: [answer], mint: [answer] } },
        listCandidates: [NATIVE_A],
      });
      expect(both.found).toEqual([NATIVE_A]);
      expect(both.coverage.status).toBe("failed");
      expect([one.result.warnings, both.result.warnings]).toEqual([[], []]);
    }
  });

  test("the classic assets it lists never hide a token", async () => {
    const assets = Array.from({ length: MAX_CANDIDATES + 10 }, (_, i) => `A${i}:${ACCOUNT}`);
    const { found, coverage } = await discover({
      world: {
        tokens: [held(NATIVE_A, 1n)],
        indexer: { transfer: [page(assets, "c0"), page([NATIVE_A])] },
      },
    });
    expect(found).toEqual([NATIVE_A]);
    expect(coverage).toEqual({ source: "indexer", status: "ok" });
  });

  test("its candidates rank last, so a flood from it cannot push out the other sources' under the cap", async () => {
    const flood = Array.from({ length: MAX_CANDIDATES }, (_, i) => token(100 + i));
    const { found, result, coverage } = await discover({
      world: {
        tokens: [held(NATIVE_A, 2n), held(NATIVE_B, 2n)],
        events: [{ contract: NATIVE_B }],
        indexer: { transfer: [page(flood)] },
      },
      listCandidates: [NATIVE_A],
    });
    expect(found).toEqual([NATIVE_A, NATIVE_B].sort());
    expect(coverage).toEqual({ source: "indexer", status: "ok" });
    expect(result.warnings.map((w) => w.code)).toContain("soroban_tokens_capped");
  });

  test("of more tokens than are read, the last ones received of either kind are kept and the rest are counted", async () => {
    const many = Array.from({ length: MAX_CANDIDATES + 20 }, (_, i) => token(100 + i));
    const half = many.length / 2;
    const { found, result } = await discover({
      world: {
        tokens: many.map((c) => held(c, 1n)),
        indexer: { transfer: [page(many.slice(0, half))], mint: [page(many.slice(half))] },
      },
    });
    const kept = MAX_CANDIDATES / 2;
    expect(found).toEqual([...many.slice(0, kept), ...many.slice(half, half + kept)].sort());
    expect(result.warnings.map((w) => w.code)).toEqual(["soroban_tokens_capped"]);
    expect(result.warnings[0]!.message).toContain("20 possible token contract(s)");
  });

  test("an account the indexer has never seen proposes nothing and is not a failure", async () => {
    const never = [{ status: 404, body: { title: "Not found" } }];
    const { found, coverage } = await discover({
      world: { tokens: [], indexer: { transfer: never, mint: never } },
    });
    expect(coverage).toEqual({ source: "indexer", status: "ok" });
    expect(found).toEqual([]);
  });

  test("the default deps use the indexer only with a key, per network, and never when a caller turns it off", () => {
    const saved = process.env.STELLARINDEX_API_KEY;
    try {
      delete process.env.STELLARINDEX_API_KEY;
      expect(defaultSorobanTokensDeps("mainnet", []).indexer).toBeNull();
      process.env.STELLARINDEX_API_KEY = " sip_abc ";
      expect(defaultSorobanTokensDeps("mainnet", []).indexer).toMatchObject({
        baseUrl: "https://api.stellarindex.io/v1",
        apiKey: "sip_abc",
      });
      expect(defaultSorobanTokensDeps("testnet", []).indexer).toMatchObject({
        baseUrl: "https://api.testnet.stellarindex.io/v1",
        apiKey: null,
      });
      expect(defaultSorobanTokensDeps("mainnet", [], [], { useIndexer: false }).indexer).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.STELLARINDEX_API_KEY;
      else process.env.STELLARINDEX_API_KEY = saved;
    }
  });
});
