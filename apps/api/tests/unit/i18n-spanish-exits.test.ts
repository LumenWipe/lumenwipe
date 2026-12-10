import { describe, expect, setSystemTime, test } from "bun:test";
import { Address, StrKey } from "@stellar/stellar-sdk";
import type { AccountState, DefiPosition } from "@lumenwipe/types";
import { render, textsOf, localized, english, text } from "@/i18n/text";
import { MESSAGES } from "@/i18n/messages";
import { EXIT_MESSAGES } from "@/i18n/messages/exits";
import { runExitAdapter, soroswapExitAdapter } from "@/lib/defi-exits";
import {
  buildExitRound,
  ExitRoundBlockedError,
  type ExitRoundDeps,
} from "@/lib/defi-exits/exit-round";
import { planExitSteps } from "@/lib/defi-exits/plan-exits";
import {
  deriveLeavePositionDecisionPoints,
  LEAVE_POSITION_CHOICE,
  leavePositionDecisionId,
} from "@/lib/close-api/decisions";
import { computePlanHash } from "@/lib/close-api/plan-response";
import { SorobanFeeSurgeError } from "@/lib/stellar/soroban-fee";
import { EXITS_TEXT_SCENARIOS } from "../support/response-text/exits";
import { respondIn } from "../support/request-context";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { harnessContext, registryKnowing } from "./fixtures/exit-adapter-harness";
import {
  fakeExitAdapter,
  fakeExitRpc,
  fakeSupplyPosition,
  POSITION_CONTRACT,
} from "./fixtures/fake-exit-adapter";

type Field = { path: string; text: string };

const LOCALIZED = /^(?:title|description|message|note|reason|summary)$/;

/** Words that would only be there if an English fragment slipped into a Spanish sentence. */
const ENGLISH = /\b(?:the|of|and|with|your|this|that|to)\b/;

function textFields(value: unknown, path = ""): Field[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => textFields(item, `${path}[${i}]`));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    typeof item === "string" && LOCALIZED.test(key)
      ? [{ path: `${path}.${key}`, text: item }]
      : textFields(item, `${path}.${key}`)
  );
}

async function expectSpanish(run: () => unknown): Promise<void> {
  const english = textFields(await respondIn("en", run));
  expect(english.length).toBeGreaterThan(0);
  const spanish = new Map(textFields(await respondIn("es", run)).map((f) => [f.path, f.text]));
  for (const { path, text: en } of english) {
    expect(spanish.get(path), path).toBeString();
    expect(spanish.get(path), path).not.toBe(en);
    expect(spanish.get(path), path).not.toMatch(ENGLISH);
  }
}

/**
 * The round's refusals are recorded as the error's own English and read in Spanish below from
 * the error; the plan scenarios built on a hand-written block keep that block's English reason
 * and are read in Spanish below with a block that keeps its message.
 */
const ELSEWHERE =
  /^exits\.(?:round\.(?:blocked|leaveEligible|unsupported|fallback)|planExits\.(?:blocked|leavable|leftBehind)|round\.summary)$/;

describe("DeFi exit text read in Spanish", () => {
  for (const [name, run] of Object.entries(EXITS_TEXT_SCENARIOS)) {
    if (ELSEWHERE.test(name)) continue;
    test(name, () => expectSpanish(run));
  }
});

const account = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const contract = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();
const SOURCE = account(1);
const DEST = account(2);

function accountWith(positions: DefiPosition[]): AccountState {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "100",
    nativeBalanceLumens: "50.0000000",
    dataEntries: [],
    signers: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }],
    thresholds: { low: 0, med: 1, high: 1 },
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
    defiPositions: { ...emptyDefiPositionsResult(SOURCE), positions },
    defiPositionsWarnings: [],
  };
}

const keptBlock = (leaveEligible = true) => {
  const message = text("exit.run.simulationFailed", { kind: "withdraw", protocol: "blend" });
  return localized(
    { code: "exit_simulation_failed", message: english(message), leaveEligible },
    { message }
  );
};

describe("a leave-behind reason keeps its Spanish from the block to the decision", () => {
  const pool = contract(60);
  const positions = [{ ...fakeSupplyPosition(), contractAddress: pool, usdValue: "3.00" }];
  const planned = (leftBehind: string[]) =>
    planExitSteps(positions, 0, {
      blocked: new Map([[pool, keptBlock()]]),
      leftBehind: new Set(leftBehind),
    });

  test("the blocker and the leavable target", async () => {
    await expectSpanish(() => planned([]));
    await expectSpanish(() => planned([pool]));
  });

  test("the decision that offers to leave it behind", async () => {
    await expectSpanish(
      () => deriveLeavePositionDecisionPoints(SOURCE, planned([]).leavable)[0]!.subject
    );
  });

  test("a block that is not leave-eligible passes its message on", async () => {
    await expectSpanish(() =>
      planExitSteps(positions, 0, {
        blocked: new Map([[pool, keptBlock(false)]]),
        leftBehind: new Set(),
      })
    );
  });
});

const WASM_HASH = "c".repeat(64);

function roundDeps(over: Partial<Parameters<typeof fakeExitRpc>[0]> = {}): ExitRoundDeps {
  const rpc = fakeExitRpc({ liveWasmHash: WASM_HASH, liveBalance: "750000000", ...over });
  const registry = registryKnowing(POSITION_CONTRACT, WASM_HASH, "blend");
  return {
    rpc,
    now: new Date("2026-09-02T12:00:00Z"),
    runExitAdapter: (_adapter, position, ctx) =>
      runExitAdapter(fakeExitAdapter(), position, ctx, {
        rpc,
        resolveCode: registry.resolveCode,
        isRegistryFresh: () => true,
      }),
  };
}

async function refusal(
  deps: ExitRoundDeps,
  positions: DefiPosition[]
): Promise<ExitRoundBlockedError> {
  try {
    await buildExitRound(accountWith(positions), "testnet", "100", 1000, deps);
  } catch (e) {
    if (e instanceof ExitRoundBlockedError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("an exit round's refusal reads in Spanish, its code and English unchanged", () => {
  test("a blocker the runner reports, with and without the leave-behind hint", async () => {
    for (const simulation of ["error", "restore"] as const) {
      const e = await refusal(roundDeps({ simulation }), [fakeSupplyPosition()]);
      const es = render(textsOf(e)!.message!, "es");
      expect(es).not.toMatch(ENGLISH);
      expect(es).toEndWith("Vuelve a analizar la cuenta para elegir si la dejas atrás.");
      expect(english(textsOf(e)!.message!)).toBe(e.message);
    }
  });

  test("a protocol no adapter exits, and a runner that explains nothing", async () => {
    const unsupported = { ...fakeSupplyPosition(), protocol: "xbull" } as unknown as DefiPosition;
    const none: ExitRoundDeps = {
      rpc: fakeExitRpc({ liveWasmHash: null, liveBalance: "0" }),
      runExitAdapter: async () => ({
        contract: POSITION_CONTRACT,
        resolution: null,
        plan: [],
        next: null,
        blockers: [],
      }),
    };
    for (const e of [
      await refusal(none, [unsupported]),
      await refusal(none, [fakeSupplyPosition()]),
    ]) {
      const es = render(textsOf(e)!.message!, "es");
      expect(es).not.toBe(e.message);
      expect(es).not.toMatch(ENGLISH);
    }
  });

  test("the fee surge the runner passes on", () => {
    const e = new SorobanFeeSurgeError();
    expect(render(textsOf(e)!.message!, "es")).toStartWith("Las comisiones de Soroban");
  });
});

describe("what an exit round builds is the same in every language", () => {
  test("the transaction, its sequence and its validity", async () => {
    setSystemTime(new Date("2026-09-02T12:00:00Z"));
    try {
      const buildIn = (language: string) =>
        respondIn(language, async () => {
          const round = await buildExitRound(
            accountWith([fakeSupplyPosition()]),
            "testnet",
            "100",
            1234,
            roundDeps()
          );
          const { xdr, sourceSequence, validUntilLedger, covers, coversTargets } =
            round!.transaction;
          return { xdr, sourceSequence, validUntilLedger, covers, coversTargets };
        });
      const en = await buildIn("en");
      expect(await buildIn("es")).toEqual(en);
      expect((en as { validUntilLedger: number }).validUntilLedger).toBe(1234);
    } finally {
      setSystemTime();
    }
  });

  test("the summary of the exit it builds keeps its Spanish", async () => {
    const pair = contract(61);
    const step = soroswapExitAdapter().plan(
      {
        protocol: "soroswap",
        positionType: "lp",
        contractAddress: pair,
        shareAmount: "1",
        usdValue: null,
      },
      {
        status: "loaded",
        pair,
        router: contract(62),
        token0: contract(63),
        token1: contract(64),
        reserve0: 1_000_000n,
        reserve1: 1_000_000n,
        totalSupply: 1_000_000n,
        shares: 100_000n,
        stellarAssetTokens: new Set(),
        kLast: 0n,
        feesEnabled: false,
      },
      { version: "v1", kind: "pair" },
      harnessContext({ account: SOURCE })
    ).steps[0]!;
    const built = await respondIn("en", async () => {
      const exit = await runExitAdapter(
        fakeExitAdapter(),
        fakeSupplyPosition(),
        harnessContext({ account: SOURCE }),
        {
          rpc: roundDeps().rpc,
          resolveCode: registryKnowing(POSITION_CONTRACT, WASM_HASH, "blend").resolveCode,
          isRegistryFresh: () => true,
        }
      );
      return exit.next!.simulation.txXdr;
    });
    const deps: ExitRoundDeps = {
      rpc: roundDeps().rpc,
      runExitAdapter: async () => ({
        contract: pair,
        resolution: null,
        plan: [step],
        next: {
          step,
          build: { source: "external", provider: "soroswap", envelopeXdr: built as string },
          intent: { contract: pair, function: "f", args: [], minReceived: [], recipient: SOURCE },
          simulation: { minResourceFee: "0", latestLedger: 1, txXdr: built as string },
        },
        blockers: [],
      }),
    };
    const position: DefiPosition = {
      protocol: "soroswap",
      positionType: "lp",
      contractAddress: pair,
      shareAmount: "1",
      usdValue: null,
    };
    await expectSpanish(async () => {
      const round = await buildExitRound(accountWith([position]), "testnet", "100", 1234, deps);
      return { summary: round!.transaction.intent };
    });
  });

  test("the plan hash of a close that leaves a position behind", async () => {
    const hashIn = (language: string) =>
      respondIn(language, () => ({
        hash: computePlanHash({
          source: SOURCE,
          destination: DEST,
          decisions: [
            { id: leavePositionDecisionId(SOURCE, contract(60)), choice: LEAVE_POSITION_CHOICE },
          ],
          sourceSequence: "100",
        }),
      }));
    expect(await hashIn("es")).toEqual(await hashIn("en"));
  });
});

describe("the exit catalog", () => {
  test("every exit message is registered", () => {
    for (const key of Object.keys(EXIT_MESSAGES)) expect(MESSAGES).toHaveProperty([key]);
  });

  test("every adapter phase is worded in both languages", () => {
    for (const phase of ["plan", "assess", "build", "assemble", "harden"] as const) {
      const t = text("exit.run.adapterError", { phase, protocol: "blend" });
      expect(render(t, "en")).not.toContain("undefined");
      expect(render(t, "es")).not.toContain("undefined");
      expect(render(t, "es")).not.toMatch(ENGLISH);
    }
  });

  test("a one-day wait and a one-second wait are singular in Spanish", () => {
    expect(
      render(text("exit.blend.backstopCoolingDown", { amount: "1", pool: "P", days: 1 }), "es")
    ).toContain("1 día.");
    expect(render(text("exit.backstop.coolingDown", { remaining: 1 }), "es")).toContain(
      "1 segundo "
    );
  });
});
