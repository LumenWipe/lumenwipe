import { describe, expect, test } from "bun:test";
import { Test } from "@nestjs/testing";
import { HttpException } from "@nestjs/common";
import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import type {
  AccountState,
  BatchPlanResult,
  DecisionAnswer,
  PlanResponse,
  TransactionsResponse,
} from "@lumenwipe/types";
import { CloseController } from "@/close/close.controller";
import { StatsService } from "@/stats/stats.service";
import { CloseService } from "@/close/close.service";
import {
  CLOCK,
  CLOSE_BUILDER,
  CLOSE_READER,
  EXCHANGE_REGISTRY,
  TRANSACTION_SUBMITTER,
  type CloseBuilderPort,
  type CloseReaderPort,
  type ExchangeRegistryPort,
} from "@/common/ports";
import { servedRegistry, type RegistryEntry } from "@/lib/exchange-registry";
import {
  AccountNotFoundError,
  InvalidXdrError,
  TxSubmitError,
  TxPendingError,
} from "@/lib/utils/errors";
import { InvalidSignatureError } from "@/lib/stellar/signature";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { DIRECT_READ_FALLBACK_TIMEOUT_MS } from "@/lib/defi-positions/resolve-defi-positions";
import { CloseBuildError, buildCloseTransactions } from "@/lib/close-api/build-transactions";
import {
  DEFI_POSITIONS_ACK_CHOICE,
  DESTINATION_ACK_CHOICE,
  claimableBalanceDecisionId,
  decisionIdFor,
  defiPositionsDecisionId,
  destinationDecisionId,
  ISSUER_SUPPLY_ACK_CHOICE,
  issuerSupplyDecisionId,
  TRANSFER_CHOICE,
} from "@/lib/close-api/decisions";
import { BATCH_PLAN_MAX_ADDRESSES, planBatch } from "@/lib/close-api/batch-plan";
import { readAccountState } from "@/lib/close-api/read-account";
import { buildAccountPlan } from "@/lib/close-api/account-plan";
import type { RoundStart } from "@/lib/close-api/round-start";
import { validateTransferDestinations } from "@/lib/close-api/transfer-destinations";
import { readAccountStateFrom, readTrustlinesOnly } from "@/lib/stellar/account-state";
import { submitAndWait } from "@/lib/stellar/submit";
import { computePlanHash } from "@/lib/close-api/plan-response";
import { mapDomainError, TRANSACTION_ERRORS } from "@/lib/close-api/domain-errors";
import { quietRound } from "../support/round-start";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { fakeClock } from "./fixtures/fake-providers";
import { OFFLINE_SOROBAN_TOKENS } from "./fixtures/fake-soroban-tokens";
import { mockRpc, phoenixLpEntries } from "./fixtures/testnet-direct-read-helpers";
import { authorizationOf } from "./fixtures/trustline";
import { readKillSwitches, type KillSwitches } from "@/config/kill-switches";
import { fakeFetch } from "../support/fetch";
import { successfulTransaction } from "../support/rpc-fixtures";
import { fakeRpcServer } from "../support/rpc-server";
import { C_ADDRESS, W_ADDRESS, tampered } from "./fixtures/contract-addresses";
import { UNSUPPORTED_ADDRESS_MESSAGES } from "@/lib/utils/validation";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const HASH = "c".repeat(64);
const TEXT_EXCHANGE = servedRegistry().entries.find((e) => e.memoType === "text")!;
const ID_EXCHANGE = servedRegistry().entries.find((e) => e.memoType === "id")!;
const ACK: DecisionAnswer = { id: destinationDecisionId(DEST), choice: DESTINATION_ACK_CHOICE };
const USDC = `USDC:${ISSUER}`;

function accountState(over: Partial<AccountState> = {}): AccountState {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "77",
    nativeBalanceLumens: "5.0000000",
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
    defiPositions: emptyDefiPositionsResult(SOURCE),
    defiPositionsWarnings: [],
    ...over,
  };
}

const TX = [{ marker: "tx" }] as unknown as TransactionsResponse["transactions"];
const BUILT = { transactions: [], requiresAnotherCall: false, remainingSteps: 0 };

type Reader = typeof readAccountState;
type Planner = typeof buildAccountPlan;
type BatchPlanner = typeof planBatch;
type Builder = typeof buildCloseTransactions;
type TransferCheck = typeof validateTransferDestinations;
type TrustlineReader = typeof readTrustlinesOnly;
type Submitter = typeof submitAndWait;

interface Fakes {
  readAccountState: Reader;
  buildAccountPlan: Planner;
  planBatch: BatchPlanner;
  buildCloseTransactions: Builder;
  mergeProblems: RoundStart["mergeProblems"];
  validateTransferDestinations: TransferCheck;
  readTrustlinesOnly: TrustlineReader;
  submitAndWait: Submitter;
  record: StatsService["record"];
  rememberBuilt: StatsService["rememberBuilt"];
  lookup: (address: string) => RegistryEntry | null;
  isFresh: () => boolean;
  readMemoRequired: (address: string) => Promise<boolean>;
}

const unexpected = (name: string) => () => {
  throw new Error(`unexpected call to ${name}`);
};

function defaults(): Fakes {
  return {
    readAccountState: async () => accountState(),
    buildAccountPlan: unexpected("buildAccountPlan") as Planner,
    planBatch: unexpected("planBatch") as BatchPlanner,
    buildCloseTransactions: async () => BUILT,
    mergeProblems: async () => [],
    validateTransferDestinations: async () => [],
    readTrustlinesOnly: unexpected("readTrustlinesOnly") as TrustlineReader,
    submitAndWait: unexpected("submitAndWait") as Submitter,
    record: async () => "counted",
    rememberBuilt: async () => undefined,
    lookup: (address) => servedRegistry().entries.find((e) => e.address === address) ?? null,
    isFresh: () => true,
    readMemoRequired: async () => false,
  };
}

async function makeController(overrides: Partial<Fakes> = {}): Promise<{
  controller: CloseController;
  fakes: Fakes;
}> {
  const fakes = { ...defaults(), ...overrides };
  const module = await Test.createTestingModule({
    controllers: [CloseController],
    providers: [
      CloseService,
      {
        provide: StatsService,
        useValue: { record: fakes.record, rememberBuilt: fakes.rememberBuilt },
      },
      {
        provide: CLOSE_READER,
        useValue: {
          readAccountState: fakes.readAccountState,
          readTrustlinesOnly: fakes.readTrustlinesOnly,
          buildAccountPlan: fakes.buildAccountPlan,
          planBatch: fakes.planBatch,
          readMemoRequired: (address: string) => fakes.readMemoRequired(address),
        } satisfies CloseReaderPort,
      },
      {
        provide: CLOSE_BUILDER,
        useValue: {
          startRound: () => quietRound({ mergeProblems: fakes.mergeProblems }),
          buildCloseTransactions: fakes.buildCloseTransactions,
          validateTransferDestinations: fakes.validateTransferDestinations,
        } satisfies CloseBuilderPort,
      },
      { provide: TRANSACTION_SUBMITTER, useValue: { submitAndWait: fakes.submitAndWait } },
      {
        provide: EXCHANGE_REGISTRY,
        useValue: {
          lookup: fakes.lookup,
          isFresh: fakes.isFresh,
          requiresMediator: (address: string) => fakes.lookup(address)?.requiresMediator ?? false,
        } satisfies ExchangeRegistryPort,
      },
      { provide: CLOCK, useValue: () => new Date() },
    ],
  }).compile();
  return { controller: module.get(CloseController), fakes };
}

async function expectFail(
  promise: Promise<unknown>,
  status: number,
  code: string,
  message?: string,
  details?: unknown
): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(HttpException);
  const e = err as HttpException;
  expect(e.getStatus()).toBe(status);
  const { error } = e.getResponse() as {
    error: { code: string; message: string; details?: unknown };
  };
  expect(error.code).toBe(code);
  if (message !== undefined) expect(error.message).toBe(message);
  if (details !== undefined) expect(error.details).toEqual(details);
}

const INVALID_SOURCE = "A valid source account (G...) is required.";
const INVALID_DEST = "Destination must be a valid account (G...).";

describe("plan", () => {
  test("P1 a missing or malformed source is refused", async () => {
    const { controller } = await makeController();
    await expectFail(controller.plan("testnet", {}), 400, "invalid_source", INVALID_SOURCE);
    await expectFail(controller.plan("testnet", { source: 7 }), 400, "invalid_source");
    await expectFail(controller.plan("testnet", { source: "nope" }), 400, "invalid_source");
  });

  test("P2 a malformed destination is refused", async () => {
    const { controller } = await makeController();
    await expectFail(
      controller.plan("testnet", { source: SOURCE, destination: "nope" }),
      400,
      "invalid_destination",
      INVALID_DEST
    );
  });

  test("P3 malformed decisions are refused", async () => {
    const { controller } = await makeController();
    await expectFail(
      controller.plan("testnet", { source: SOURCE, decisions: "nope" }),
      400,
      "invalid_decisions"
    );
  });

  test("P4 a valid request returns the built plan, a non-string destination counting as none", async () => {
    const plan = { marker: "plan" } as unknown as PlanResponse;
    const calls: unknown[][] = [];
    const { controller } = await makeController({
      buildAccountPlan: async (...args) => {
        calls.push(args);
        return plan;
      },
    });
    const decisions = [ACK];
    expect(await controller.plan("testnet", { source: SOURCE, destination: DEST, decisions })).toBe(
      plan
    );
    expect(await controller.plan("testnet", { source: SOURCE, destination: 5 })).toBe(plan);
    expect(calls).toEqual([
      [SOURCE, DEST, decisions, "testnet", readKillSwitches("testnet")],
      [SOURCE, null, [], "testnet", readKillSwitches("testnet")],
    ]);
  });

  test("P4b the switches are read on each request, so a flipped variable reaches the next plan and build", async () => {
    const planned: KillSwitches[] = [];
    const built: KillSwitches[] = [];
    const { controller } = await makeController({
      buildAccountPlan: async (...args) => {
        planned.push(args[4]);
        return { marker: "plan" } as unknown as PlanResponse;
      },
      buildCloseTransactions: (async (...args: unknown[]) => {
        built.push(args[0] as KillSwitches);
        return BUILT;
      }) as unknown as Builder,
    });
    const saved = process.env.MEDIATOR_FORWARD_ENABLED;
    try {
      delete process.env.MEDIATOR_FORWARD_ENABLED;
      await controller.plan("testnet", { source: SOURCE, destination: DEST });
      await controller.transactions("testnet", {
        source: SOURCE,
        destination: DEST,
        decisions: [ACK],
      });
      process.env.MEDIATOR_FORWARD_ENABLED = "false";
      await controller.plan("testnet", { source: SOURCE, destination: DEST });
      await controller.transactions("testnet", {
        source: SOURCE,
        destination: DEST,
        decisions: [ACK],
      });
    } finally {
      if (saved === undefined) delete process.env.MEDIATOR_FORWARD_ENABLED;
      else process.env.MEDIATOR_FORWARD_ENABLED = saved;
    }
    expect(planned.map((s) => s.mediatorForward)).toEqual([true, false]);
    expect(built.map((s) => s.mediatorForward)).toEqual([true, false]);
  });

  test("P5 an HttpException from the planner passes through unchanged", async () => {
    const { controller } = await makeController({
      buildAccountPlan: async () => {
        throw new HttpException({ error: { code: "x", message: "y" } }, 418);
      },
    });
    await expectFail(controller.plan("testnet", { source: SOURCE }), 418, "x", "y");
  });

  test("P6 a domain error is rethrown for the filter to map", async () => {
    const error = new AccountNotFoundError(SOURCE);
    const { controller } = await makeController({
      buildAccountPlan: async () => {
        throw error;
      },
    });
    await expect(controller.plan("testnet", { source: SOURCE })).rejects.toBe(error);
  });

  test("P7 an unexpected failure becomes a plain plan_failed 500", async () => {
    const { controller } = await makeController({
      buildAccountPlan: async () => {
        throw new Error("secret internals");
      },
    });
    await expectFail(
      controller.plan("testnet", { source: SOURCE }),
      500,
      "plan_failed",
      "Failed to build the close plan."
    );
  });
});

describe("batchPlan", () => {
  const NEEDS_LIST = "A non-empty array of source accounts (G...) is required.";

  test("B1 a missing, non-array or empty list is refused", async () => {
    const { controller } = await makeController();
    await expectFail(controller.batchPlan("testnet", {}), 400, "invalid_addresses", NEEDS_LIST);
    await expectFail(
      controller.batchPlan("testnet", { addresses: "x" }),
      400,
      "invalid_addresses",
      NEEDS_LIST
    );
    await expectFail(
      controller.batchPlan("testnet", { addresses: [] }),
      400,
      "invalid_addresses",
      NEEDS_LIST
    );
  });

  test("B2 more than the maximum is refused", async () => {
    const { controller } = await makeController();
    await expectFail(
      controller.batchPlan("testnet", {
        addresses: new Array(BATCH_PLAN_MAX_ADDRESSES + 1).fill(SOURCE),
      }),
      400,
      "too_many_addresses",
      `At most ${BATCH_PLAN_MAX_ADDRESSES} addresses are allowed per batch.`
    );
  });

  test("B3 an entry that is not a valid G address is refused", async () => {
    const { controller } = await makeController();
    const message = "Every address must be a valid Stellar account (G...).";
    await expectFail(
      controller.batchPlan("testnet", { addresses: [SOURCE, "nope"] }),
      400,
      "invalid_addresses",
      message
    );
    await expectFail(
      controller.batchPlan("testnet", { addresses: [SOURCE, 3] }),
      400,
      "invalid_addresses",
      message
    );
  });

  test("B4 a malformed destination is refused", async () => {
    const { controller } = await makeController();
    await expectFail(
      controller.batchPlan("testnet", { addresses: [SOURCE], destination: "nope" }),
      400,
      "invalid_destination",
      INVALID_DEST
    );
  });

  test("B5 the results are wrapped, a non-string destination counting as none", async () => {
    const results = [{ marker: "result" }] as unknown as BatchPlanResult[];
    const calls: unknown[][] = [];
    const { controller } = await makeController({
      planBatch: (async (...args: unknown[]) => {
        calls.push(args);
        return results;
      }) as unknown as BatchPlanner,
    });
    expect(
      await controller.batchPlan("testnet", { addresses: [SOURCE], destination: DEST })
    ).toEqual({ results });
    expect(await controller.batchPlan("testnet", { addresses: [SOURCE] })).toEqual({ results });
    expect(calls).toEqual([
      [[SOURCE], DEST, "testnet", readKillSwitches("testnet")],
      [[SOURCE], null, "testnet", readKillSwitches("testnet")],
    ]);
  });
});

describe("transactions", () => {
  const body = (over: Record<string, unknown> = {}) => ({
    source: SOURCE,
    destination: DEST,
    decisions: [ACK],
    ...over,
  });

  test("T1 a missing or malformed source is refused", async () => {
    const { controller } = await makeController();
    await expectFail(
      controller.transactions("testnet", body({ source: undefined })),
      400,
      "invalid_source",
      INVALID_SOURCE
    );
    await expectFail(
      controller.transactions("testnet", body({ source: "nope" })),
      400,
      "invalid_source"
    );
  });

  test("T2 a missing or malformed destination is refused", async () => {
    const { controller } = await makeController();
    const message = "A valid destination account (G...) is required.";
    await expectFail(
      controller.transactions("testnet", body({ destination: undefined })),
      400,
      "invalid_destination",
      message
    );
    await expectFail(
      controller.transactions("testnet", body({ destination: "nope" })),
      400,
      "invalid_destination",
      message
    );
  });

  test("T3 malformed decisions are refused", async () => {
    const { controller } = await makeController();
    await expectFail(
      controller.transactions("testnet", body({ decisions: 4 })),
      400,
      "invalid_decisions"
    );
  });

  test("T4 an exchange that needs a memo refuses a close without one", async () => {
    const { controller } = await makeController();
    await expectFail(
      controller.transactions("testnet", body({ destination: TEXT_EXCHANGE.address })),
      422,
      "memo_required",
      "This exchange destination requires a deposit memo.",
      { memoType: "text" }
    );
    await expectFail(
      controller.transactions("testnet", body({ destination: ID_EXCHANGE.address, memo: "" })),
      422,
      "memo_required"
    );
  });

  test("T4b a destination that requires a memo on-chain refuses a close without one", async () => {
    const reads: string[] = [];
    const { controller } = await makeController({
      readMemoRequired: async (address) => {
        reads.push(address);
        return true;
      },
    });
    await expectFail(
      controller.transactions("testnet", body()),
      422,
      "memo_required",
      "This destination account states on the network that every payment to it needs a " +
        "memo. Add the memo it gave you, such as an exchange deposit memo, and retry.",
      { memoType: "text" }
    );
    await expectFail(controller.transactions("testnet", body({ memo: "" })), 422, "memo_required");
    expect(reads).toEqual([DEST, DEST]);
    expect((await controller.transactions("testnet", body({ memo: "4411" }))).status).toBe("ready");
    expect(reads).toEqual([DEST, DEST]);
  });

  test("T4c a destination without an on-chain memo requirement closes without a memo", async () => {
    const reads: string[] = [];
    const { controller } = await makeController({
      readMemoRequired: async (address) => {
        reads.push(address);
        return false;
      },
    });
    expect((await controller.transactions("testnet", body())).status).toBe("ready");
    expect(reads).toEqual([DEST]);
  });

  test("T4d a listed exchange's memo rule is not re-read from the ledger", async () => {
    const { controller } = await makeController({
      readMemoRequired: unexpected("readMemoRequired") as Fakes["readMemoRequired"],
    });
    const result = await controller.transactions(
      "testnet",
      body({ destination: TEXT_EXCHANGE.address, memo: "m", decisions: [] })
    );
    expect(result.status).toBe("ready");
  });

  test("T4e an unreadable memo requirement refuses the close", async () => {
    const { controller } = await makeController({
      readMemoRequired: async () => {
        throw new LiveReadError("The destination's memo requirement");
      },
    });
    await expect(controller.transactions("testnet", body())).rejects.toBeInstanceOf(LiveReadError);
  });

  test("T4f an empty memo is built as no memo", async () => {
    const calls: unknown[][] = [];
    const { controller } = await makeController({
      buildCloseTransactions: (async (...args: unknown[]) => {
        calls.push(args);
        return BUILT;
      }) as unknown as Builder,
    });
    expect((await controller.transactions("testnet", body({ memo: "" }))).status).toBe("ready");
    expect((await controller.transactions("testnet", body({ memo: "  " }))).status).toBe("ready");
    expect(calls[0]![5]).toBeNull();
    expect(calls[1]![5]).toBeNull();
  });

  test("T4g a blank memo does not satisfy an on-chain memo requirement", async () => {
    const { controller } = await makeController({ readMemoRequired: async () => true });
    await expectFail(
      controller.transactions("testnet", body({ memo: " \t" })),
      422,
      "memo_required"
    );
  });

  test("T4h a memo that is not a string is refused", async () => {
    const { controller } = await makeController();
    await expectFail(
      controller.transactions("testnet", body({ memo: 4411 })),
      422,
      "invalid_memo",
      "A memo must be a string."
    );
  });

  test("T4i an unacknowledged destination is refused before its memo requirement is read", async () => {
    const { controller } = await makeController({
      readMemoRequired: unexpected("readMemoRequired") as Fakes["readMemoRequired"],
    });
    await expectFail(
      controller.transactions("testnet", body({ decisions: [] })),
      422,
      "destination_not_acknowledged"
    );
  });

  test("T5 a hash memo is not supported", async () => {
    const { controller } = await makeController({
      lookup: () => ({ ...TEXT_EXCHANGE, memoType: "hash" }),
    });
    await expectFail(
      controller.transactions("testnet", body({ memo: "abc" })),
      422,
      "unsupported_memo_type",
      "Hash memos are not supported."
    );
  });

  test("T6 an id memo must be a uint64", async () => {
    const { controller } = await makeController();
    const message = "This destination requires a numeric id memo within the uint64 range.";
    const to = (memo: string) =>
      controller.transactions("testnet", body({ destination: ID_EXCHANGE.address, memo }));
    await expectFail(to("12ab"), 422, "invalid_memo", message);
    await expectFail(to("18446744073709551616"), 422, "invalid_memo", message);
    expect((await to("18446744073709551615")).status).toBe("ready");
  });

  test("T7 a text memo is limited to 28 bytes", async () => {
    const { controller } = await makeController();
    const to = (memo: string) =>
      controller.transactions("testnet", body({ destination: TEXT_EXCHANGE.address, memo }));
    await expectFail(
      to("a".repeat(29)),
      422,
      "invalid_memo",
      "A text memo must be at most 28 bytes."
    );
    await expectFail(to("é".repeat(15)), 422, "invalid_memo");
    expect((await to("a".repeat(28))).status).toBe("ready");
  });

  test("T6b an id memo with a leading zero is refused, not sent as a different number", async () => {
    const { controller } = await makeController();
    const to = (memo: string) =>
      controller.transactions("testnet", body({ destination: ID_EXCHANGE.address, memo }));
    await expectFail(to("007"), 422, "invalid_memo", "An id memo cannot start with 0.");
    await expectFail(to("00"), 422, "invalid_memo", "An id memo cannot start with 0.");
    expect((await to("0")).status).toBe("ready");
    expect((await to("70")).status).toBe("ready");
  });

  test("T7b an unlisted destination's memo is built with the type the request names", async () => {
    const seen: unknown[] = [];
    const { controller } = await makeController({
      buildCloseTransactions: (async (...args: unknown[]) => {
        seen.push(args[13]);
        return BUILT;
      }) as Builder,
    });
    await controller.transactions("testnet", body({ memo: "4411", memoType: "id" }));
    await controller.transactions("testnet", body({ memo: "4411", memoType: "text" }));
    await controller.transactions("testnet", body({ memo: "4411" }));
    expect(seen).toEqual(["id", "text", null]);
  });

  test("T7c an id memo type for an unlisted destination is validated as an id", async () => {
    const { controller } = await makeController();
    const to = (memo: string) => controller.transactions("testnet", body({ memo, memoType: "id" }));
    await expectFail(
      to("12ab"),
      422,
      "invalid_memo",
      "This destination requires a numeric id memo within the uint64 range."
    );
    await expectFail(to("007"), 422, "invalid_memo");
    expect((await to("18446744073709551615")).status).toBe("ready");
  });

  test("T7d a memo type that is not text or id is a malformed body", async () => {
    const { controller } = await makeController();
    for (const memoType of ["ID", "number", 1, true, {}]) {
      await expectFail(
        controller.transactions("testnet", body({ memo: "1", memoType })),
        400,
        "invalid_body",
        'memoType must be "text" or "id".'
      );
    }
    expect(
      (await controller.transactions("testnet", body({ memo: "1", memoType: null }))).status
    ).toBe("ready");
  });

  test("T7e a hash memo type is not supported", async () => {
    const { controller } = await makeController();
    await expectFail(
      controller.transactions("testnet", body({ memo: "abc", memoType: "hash" })),
      422,
      "unsupported_memo_type",
      "Hash memos are not supported."
    );
  });

  test("T7f a listed exchange refuses a memo type other than the registry's", async () => {
    const { controller } = await makeController();
    await expectFail(
      controller.transactions(
        "testnet",
        body({ destination: ID_EXCHANGE.address, memo: "4411", memoType: "text" })
      ),
      422,
      "invalid_memo",
      "This destination requires an id memo.",
      { memoType: "id" }
    );
    await expectFail(
      controller.transactions(
        "testnet",
        body({ destination: TEXT_EXCHANGE.address, memo: "4411", memoType: "id" })
      ),
      422,
      "invalid_memo",
      undefined,
      { memoType: "text" }
    );
    const same = await controller.transactions(
      "testnet",
      body({ destination: ID_EXCHANGE.address, memo: "4411", memoType: "id" })
    );
    expect(same.status).toBe("ready");
  });

  test("T7g a memo type without a memo has no effect", async () => {
    const { controller } = await makeController();
    const seen: unknown[] = [];
    const { controller: recording } = await makeController({
      buildCloseTransactions: (async (...args: unknown[]) => {
        seen.push(args[5]);
        return BUILT;
      }) as Builder,
    });
    const result = await recording.transactions("testnet", body({ memo: "", memoType: "id" }));
    expect(result.status).toBe("ready");
    expect(seen).toEqual([null]);
    await expectFail(
      controller.transactions(
        "testnet",
        body({ destination: TEXT_EXCHANGE.address, memo: "", memoType: "id" })
      ),
      422,
      "memo_required"
    );
  });

  test("T8 an exchange close is refused once the registry has expired", async () => {
    const { controller } = await makeController({ isFresh: () => false });
    await expectFail(
      controller.transactions("testnet", body({ destination: TEXT_EXCHANGE.address, memo: "m" })),
      503,
      "registry_expired"
    );
  });

  test("T8b a personal-wallet close does not depend on the registry", async () => {
    const { controller } = await makeController({ isFresh: () => false });
    expect((await controller.transactions("testnet", body())).status).toBe("ready");
  });

  test("T9 an unrecognized destination must be acknowledged", async () => {
    const { controller } = await makeController();
    await expectFail(
      controller.transactions("testnet", body({ decisions: [] })),
      422,
      "destination_not_acknowledged",
      undefined,
      { decisionId: destinationDecisionId(DEST), choice: DESTINATION_ACK_CHOICE }
    );
  });

  test("T9b an exchange destination needs no acknowledgement", async () => {
    const { controller } = await makeController();
    const result = await controller.transactions(
      "testnet",
      body({ destination: TEXT_EXCHANGE.address, memo: "m", decisions: [] })
    );
    expect(result.status).toBe("ready");
  });

  test("a round that builds never asks for the read of one that builds nothing", async () => {
    const reads: unknown[][] = [];
    const { controller } = await makeController({
      readAccountState: async (...args) => {
        reads.push(args);
        return accountState();
      },
    });
    await controller.transactions("testnet", body());
    expect(reads).toEqual([[SOURCE, "testnet", [], { onEntries: expect.any(Function) }]]);
  });

  test("T10 a held asset without a disposition answer is reported as missing", async () => {
    const { controller } = await makeController({
      readAccountState: async () =>
        accountState({
          trustlines: [
            {
              asset: USDC,
              balance: "5.0000000",
              limit: "1000",
              ...authorizationOf(true),
              issuer: ISSUER,
              code: "USDC",
            },
          ],
        }),
    });
    await expectFail(
      controller.transactions("testnet", body()),
      422,
      "needs_decisions",
      "Resolve every pending decision before requesting transactions.",
      { missing: [decisionIdFor(USDC)] }
    );
  });

  test("T10b an unclaimable balance without a selection is reported as missing", async () => {
    const id = "0".repeat(72);
    const { controller } = await makeController({
      readAccountState: async () =>
        accountState({
          claimableBalances: [
            { id, asset: USDC, amount: "1.0000000", claimants: [], sponsor: null },
          ],
        }),
    });
    await expectFail(
      controller.transactions("testnet", body()),
      422,
      "needs_decisions",
      undefined,
      { missing: [claimableBalanceDecisionId(id)] }
    );
  });

  test("T10c a claim answer for a balance that needs a trustline is refused, not merged around", async () => {
    const id = "1".repeat(72);
    const { controller } = await makeController({
      readAccountState: async () =>
        accountState({
          claimableBalances: [
            {
              id,
              asset: USDC,
              amount: "1.0000000",
              claimants: [{ destination: SOURCE, predicate: { type: "unconditional" } }],
              sponsor: null,
            },
          ],
        }),
    });
    await expectFail(
      controller.transactions(
        "testnet",
        body({ decisions: [ACK, { id: claimableBalanceDecisionId(id), choice: "claim" }] })
      ),
      422,
      "claimable_balance_not_claimable_now"
    );
  });

  test("T10d add_trustline_then_claim re-sent after the trustline exists is a plain claim, not a mismatch", async () => {
    const id = "2".repeat(72);
    const { controller } = await makeController({
      readAccountState: async () =>
        accountState({
          trustlines: [
            {
              asset: USDC,
              balance: "0.0000000",
              limit: "1000",
              ...authorizationOf(true),
              issuer: ISSUER,
              code: "USDC",
            },
          ],
          claimableBalances: [
            {
              id,
              asset: USDC,
              amount: "1.0000000",
              claimants: [{ destination: SOURCE, predicate: { type: "unconditional" } }],
              sponsor: null,
            },
          ],
        }),
    });
    const result = await controller.transactions(
      "testnet",
      body({
        decisions: [
          ACK,
          { id: claimableBalanceDecisionId(id), choice: "add_trustline_then_claim" },
          { id: decisionIdFor(USDC), choice: "convert_to_xlm" },
        ],
      })
    );
    expect(result).toBeDefined();
  });

  test("T11 a merge preflight problem is reported under its own code", async () => {
    const problem = {
      code: "destination_missing",
      message: "The destination does not exist.",
    } as const;
    const { controller } = await makeController({ mergeProblems: async () => [problem] });
    await expectFail(
      controller.transactions("testnet", body()),
      422,
      "merge_destination_unusable",
      problem.message,
      { problems: [problem] }
    );
    const sequence = { code: "source_sequence_too_far", message: "Too far." } as const;
    const second = await makeController({ mergeProblems: async () => [sequence, problem] });
    await expectFail(
      second.controller.transactions("testnet", body()),
      422,
      "source_sequence_too_far",
      "Too far."
    );
  });

  test("T12 an unusable transfer destination is reported with every problem", async () => {
    const problems = [
      { asset: USDC, destination: DEST, code: "transfer_destination_missing", message: "first" },
      { asset: USDC, destination: DEST, code: "destination_lacks_trustline", message: "second" },
    ] as const;
    const { controller } = await makeController({
      validateTransferDestinations: async () => [...problems],
    });
    await expectFail(
      controller.transactions("testnet", body()),
      422,
      "transfer_destination_unusable",
      "first",
      { problems }
    );
  });

  test("T12b the transfer check reads destinations through the trustline-only reader", async () => {
    const reads: unknown[][] = [];
    const found = { address: DEST, trustlines: [] };
    const { controller } = await makeController({
      readTrustlinesOnly: (async (...args: unknown[]) => {
        reads.push(args);
        return found;
      }) as unknown as TrustlineReader,
      validateTransferDestinations: async (_d, _t, _s, _n, readAccount) => {
        expect(await readAccount(DEST, "testnet")).toEqual(found);
        return [];
      },
    });
    await controller.transactions("testnet", body());
    expect(reads).toEqual([[DEST, "testnet"]]);
  });

  describe("T12c a transfer to an address that cannot credit it is refused before anything is built", () => {
    const TOKEN = "CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV";
    const HOLDING = accountState({
      trustlines: [
        {
          asset: USDC,
          balance: "5.0000000",
          limit: "1000",
          ...authorizationOf(true),
          issuer: ISSUER,
          code: "USDC",
        },
      ],
      sorobanTokens: {
        tokens: [{ contract: TOKEN, balance: "70", symbol: "TKN", decimals: 7, sources: [] }],
        unreadable: [],
        coverage: [],
        eventsScanned: null,
        warnings: [],
      },
    });
    const sending = (classicTo: string, tokenTo: string) =>
      body({
        decisions: [
          ACK,
          { id: decisionIdFor(USDC), choice: TRANSFER_CHOICE, params: { destination: classicTo } },
          { id: decisionIdFor(TOKEN), choice: TRANSFER_CHOICE, params: { destination: tokenTo } },
        ],
      });
    const refusal = async (classicTo: string, tokenTo: string, memoRequired: boolean) => {
      let built = 0;
      const { controller } = await makeController({
        readAccountState: async () => HOLDING,
        validateTransferDestinations,
        readTrustlinesOnly: (async (address: string) => ({
          address,
          trustlines: HOLDING.trustlines,
          memoRequired,
        })) as unknown as TrustlineReader,
        buildCloseTransactions: (async () => {
          built += 1;
          return BUILT;
        }) as unknown as Builder,
      });
      const err = (await controller
        .transactions("testnet", sending(classicTo, tokenTo))
        .catch((e: unknown) => e)) as HttpException;
      expect(built).toBe(0);
      expect(err).toBeInstanceOf(HttpException);
      expect(err.getStatus()).toBe(422);
      const { error } = err.getResponse() as {
        error: { code: string; details: { problems: { asset: string; code: string }[] } };
      };
      expect(error.code).toBe("transfer_destination_unusable");
      return error.details.problems.map((p) => [p.asset, p.code]);
    };

    test("a listed exchange, for a classic asset and for a token", async () => {
      const exchange = TEXT_EXCHANGE.address;
      expect(await refusal(exchange, exchange, false)).toEqual([
        [USDC, "destination_is_exchange"],
        [TOKEN, "destination_is_exchange"],
      ]);
    });

    test("an account whose own data entry requires a memo, for a classic asset and for a token", async () => {
      const wallet = Keypair.random().publicKey();
      expect(await refusal(wallet, wallet, true)).toEqual([
        [USDC, "destination_requires_memo"],
        [TOKEN, "destination_requires_memo"],
      ]);
    });
  });

  describe("T12d a transfer to a contract or muxed contract address is refused before anything is read or built", () => {
    const HOLDING = accountState({
      trustlines: [
        {
          asset: USDC,
          balance: "5.0000000",
          limit: "1000",
          ...authorizationOf(true),
          issuer: ISSUER,
          code: "USDC",
        },
      ],
    });
    const sendingTo = (destination: string) =>
      body({
        decisions: [
          ACK,
          { id: decisionIdFor(USDC), choice: TRANSFER_CHOICE, params: { destination } },
        ],
      });

    for (const [name, address, addressType] of [
      ["muxed contract", W_ADDRESS, "muxed_contract"],
      ["contract", C_ADDRESS, "contract"],
    ] as const) {
      test(`a ${name} destination is the unsupported_address_type 400, not a missing destination`, async () => {
        const calls: string[] = [];
        const { controller } = await makeController({
          readAccountState: async () => HOLDING,
          mergeProblems: async () => {
            calls.push("mergeProblems");
            return [];
          },
          validateTransferDestinations: async () => {
            calls.push("validateTransferDestinations");
            return [];
          },
          buildCloseTransactions: (async () => {
            calls.push("buildCloseTransactions");
            return BUILT;
          }) as unknown as Builder,
        });

        const err = await controller
          .transactions("testnet", sendingTo(address))
          .catch((e: unknown) => e);

        expect(mapDomainError(TRANSACTION_ERRORS, err)).toEqual({
          code: "unsupported_address_type",
          status: 400,
          message: UNSUPPORTED_ADDRESS_MESSAGES[addressType],
          details: { addressType, decisionId: decisionIdFor(USDC) },
        });
        expect(JSON.stringify(mapDomainError(TRANSACTION_ERRORS, err))).not.toContain(address);
        expect(calls).toEqual([]);
      });
    }

    test("a destination that is not a valid strkey is still a missing destination", async () => {
      const { controller } = await makeController({ readAccountState: async () => HOLDING });
      const err = await controller
        .transactions("testnet", sendingTo(tampered(W_ADDRESS)))
        .catch((e: unknown) => e);
      expect(mapDomainError(TRANSACTION_ERRORS, err)?.code).toBe("transfer_destination_missing");
    });

    test("a later account address for the same asset replaces the refused one", async () => {
      const { controller } = await makeController({ readAccountState: async () => HOLDING });
      const result = await controller.transactions(
        "testnet",
        body({
          decisions: [
            ACK,
            {
              id: decisionIdFor(USDC),
              choice: TRANSFER_CHOICE,
              params: { destination: W_ADDRESS },
            },
            { id: decisionIdFor(USDC), choice: TRANSFER_CHOICE, params: { destination: DEST } },
          ],
        })
      );
      expect(result.status).toBe("ready");
    });
  });

  test("T13 a ready close returns the plan hash, the transactions and what remains", async () => {
    const calls: unknown[][] = [];
    const { controller } = await makeController({
      buildCloseTransactions: (async (...args: unknown[]) => {
        calls.push(args);
        return {
          transactions: TX,
          requiresAnotherCall: true,
          remainingSteps: 2,
        };
      }) as unknown as Builder,
    });
    const decisions = [ACK];
    const result = await controller.transactions("testnet", body({ decisions, memo: "note" }));
    expect(result).toEqual({
      planHash: computePlanHash({
        source: SOURCE,
        destination: DEST,
        decisions,
        sourceSequence: "77",
      }),
      status: "ready",
      transactions: TX,
      remaining: { steps: 2, requiresAnotherCall: true },
      sourceAccount: {
        signers: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }],
        thresholds: { low: 0, med: 1, high: 1 },
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toEqual(readKillSwitches("testnet"));
    expect(calls[0]!.slice(2, 6)).toEqual([DEST, {}, "testnet", "note"]);
  });

  test("T13b the issuer-supply acknowledgement reaches the builder only when the caller sent it", async () => {
    const received: unknown[] = [];
    const { controller } = await makeController({
      buildCloseTransactions: (async (...args: unknown[]) => {
        received.push(args[12]);
        return { transactions: TX, requiresAnotherCall: false, remainingSteps: 0 };
      }) as unknown as Builder,
    });
    const answer = { id: issuerSupplyDecisionId(SOURCE), choice: ISSUER_SUPPLY_ACK_CHOICE };
    await controller.transactions("testnet", body({ decisions: [ACK] }));
    await controller.transactions("testnet", body({ decisions: [ACK, answer] }));
    await controller.transactions(
      "testnet",
      body({ decisions: [ACK, { ...answer, id: issuerSupplyDecisionId(DEST) }] })
    );
    expect(received).toEqual([
      { acknowledged: false },
      { acknowledged: true },
      { acknowledged: false },
    ]);
  });

  function builtTx(op: ReturnType<typeof Operation.accountMerge>) {
    const tx = new TransactionBuilder(new Account(SOURCE, "100"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(op)
      .setTimeout(300)
      .build();
    return { tx, entry: { xdr: tx.toXDR(), networkPassphrase: Networks.TESTNET } };
  }

  test("T13c the hash of every built transaction that merges the account is noted for the counter", async () => {
    const merge = builtTx(Operation.accountMerge({ destination: DEST }));
    const other = builtTx(Operation.bumpSequence({ bumpTo: "200" }));
    const noted: Array<[string, readonly string[]]> = [];
    const { controller } = await makeController({
      buildCloseTransactions: (async () => ({
        transactions: [other.entry, merge.entry],
        requiresAnotherCall: false,
        remainingSteps: 0,
      })) as unknown as Builder,
      rememberBuilt: async (network, hashes) => {
        noted.push([network, hashes]);
      },
    });
    await controller.transactions("testnet", body());
    expect(noted).toEqual([["testnet", [Buffer.from(merge.tx.hash()).toString("hex")]]]);
  });

  test("T13d a counter that cannot note the build never refuses the close", async () => {
    const merge = builtTx(Operation.accountMerge({ destination: DEST }));
    const { controller } = await makeController({
      buildCloseTransactions: (async () => ({
        transactions: [merge.entry],
        requiresAnotherCall: false,
        remainingSteps: 0,
      })) as unknown as Builder,
      rememberBuilt: async () => {
        throw new Error("firestore down");
      },
    });
    const result = await controller.transactions("testnet", body());
    expect(result.status).toBe("ready");
    expect(result.transactions).toEqual([merge.entry] as never);
  });

  test("T14 an HttpException from a collaborator passes through unchanged", async () => {
    const { controller } = await makeController({
      readAccountState: async () => {
        throw new HttpException({ error: { code: "x", message: "y" } }, 418);
      },
    });
    await expectFail(controller.transactions("testnet", body()), 418, "x", "y");
  });

  test("T15 a domain error is rethrown for the filter to map", async () => {
    const error = new AccountNotFoundError(SOURCE);
    const { controller } = await makeController({
      readAccountState: async () => {
        throw error;
      },
    });
    await expect(controller.transactions("testnet", body())).rejects.toBe(error);
  });

  test("T16 a build refusal keeps its own code, message and status", async () => {
    const { controller } = await makeController({
      buildCloseTransactions: async () => {
        throw new CloseBuildError("defi_positions_stale", "stale", 422);
      },
    });
    await expectFail(
      controller.transactions("testnet", body()),
      422,
      "defi_positions_stale",
      "stale"
    );
    const other = await makeController({
      buildCloseTransactions: async () => {
        throw new CloseBuildError("quote_drifted", "drifted", 409);
      },
    });
    await expectFail(
      other.controller.transactions("testnet", body()),
      409,
      "quote_drifted",
      "drifted"
    );
  });

  test("T17 an unexpected failure becomes a plain transactions_failed 500", async () => {
    const { controller } = await makeController({
      buildCloseTransactions: async () => {
        throw new Error("secret internals");
      },
    });
    await expectFail(
      controller.transactions("testnet", body()),
      500,
      "transactions_failed",
      "Failed to build the close transactions."
    );
  });
});

describe("transactions verifies the supplied plan hash", () => {
  const decisions = [ACK];
  const body = (over: Record<string, unknown> = {}) => ({
    source: SOURCE,
    destination: DEST,
    decisions,
    ...over,
  });
  const hashAt = (sourceSequence: string, answers: DecisionAnswer[] = decisions) =>
    computePlanHash({ source: SOURCE, destination: DEST, decisions: answers, sourceSequence });

  function counting(sequence: () => string) {
    let builds = 0;
    const fakes: Partial<Fakes> = {
      readAccountState: async () => accountState({ sequence: sequence() }),
      buildCloseTransactions: (async () => {
        builds++;
        return { transactions: TX, requiresAnotherCall: false, remainingSteps: 0 };
      }) as unknown as Builder,
    };
    return { fakes, builds: () => builds };
  }

  test("a hash matching the account as it is now builds the round", async () => {
    const { fakes, builds } = counting(() => "77");
    const { controller } = await makeController(fakes);
    const result = await controller.transactions("testnet", body({ planHash: hashAt("77") }));
    expect(result.planHash).toBe(hashAt("77"));
    expect(builds()).toBe(1);
  });

  test("a hash the account no longer matches is a 409 state_changed and nothing is built", async () => {
    const { fakes, builds } = counting(() => "78");
    const { controller } = await makeController(fakes);
    await expectFail(
      controller.transactions("testnet", body({ planHash: hashAt("77") })),
      409,
      "state_changed"
    );
    expect(builds()).toBe(0);
  });

  test("a request without a hash is built as before", async () => {
    const { fakes, builds } = counting(() => "78");
    const { controller } = await makeController(fakes);
    const result = await controller.transactions("testnet", body());
    expect(result.planHash).toBe(hashAt("78"));
    expect(builds()).toBe(1);
  });

  test("a hash that is not a 64-character hex string is a 400", async () => {
    const { controller } = await makeController();
    for (const planHash of ["abc", 7, "C".repeat(64), null]) {
      await expectFail(
        controller.transactions("testnet", body({ planHash })),
        400,
        "invalid_plan_hash"
      );
    }
  });

  test("the hash ignores the order of the answers and of their fields", async () => {
    const convert: DecisionAnswer = {
      id: `asset:${USDC}`,
      choice: "convert",
      params: { provider: "soroswap", minAmountOut: "5" },
    };
    const reordered = [
      { params: { minAmountOut: "5", provider: "soroswap" }, choice: "convert", id: convert.id },
      ACK,
    ] as DecisionAnswer[];
    const { controller } = await makeController(counting(() => "77").fakes);
    const result = await controller.transactions(
      "testnet",
      body({ decisions: reordered, planHash: hashAt("77", [ACK, convert]) })
    );
    expect(result.planHash).toBe(hashAt("77", [ACK, convert]));
  });

  test("a multi-round close: round two is hashed from its own state and a legitimate change between rounds is no 409", async () => {
    let sequence = "77";
    const { fakes, builds } = counting(() => sequence);
    const { controller } = await makeController(fakes);
    const planned = hashAt("77");

    const first = await controller.transactions("testnet", body({ planHash: planned }));
    expect(first.planHash).toBe(planned);

    sequence = "78";
    const second = await controller.transactions("testnet", body());
    expect(second.planHash).toBe(hashAt("78"));
    expect(second.planHash).not.toBe(planned);
    expect(builds()).toBe(2);

    await expectFail(
      controller.transactions("testnet", body({ planHash: planned })),
      409,
      "state_changed"
    );
  });

  test("a stale round from lagging providers is a 503 even against a newer plan hash", async () => {
    const lagging = (url: string | URL | Request): Response => {
      const path = String(url);
      const collection = path.includes("/offers") || path.includes("/claimable_balances");
      const account = {
        sequence: "76",
        subentry_count: 0,
        thresholds: { low_threshold: 0, med_threshold: 1, high_threshold: 1 },
        signers: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }],
        balances: [{ asset_type: "native", balance: "5.0000000" }],
        data: {},
        flags: { auth_immutable: false },
        num_sponsoring: 0,
      };
      return new Response(JSON.stringify(collection ? { _embedded: { records: [] } } : account), {
        status: 200,
        headers: { "Latest-Ledger": "100" },
      });
    };
    const fetch = fakeFetch(async (url: string) => lagging(url));
    const { fakes, builds } = counting(() => "77");
    const { controller } = await makeController({
      ...fakes,
      readAccountState: () =>
        readAccountStateFrom(
          SOURCE,
          "testnet",
          { baseUrl: "https://horizon-a.test", fetch },
          { octopos: { baseUrl: "" }, directRead: { registryEntries: [] } },
          {
            ...OFFLINE_SOROBAN_TOKENS,
            fallbacks: [{ baseUrl: "https://horizon-b.test", fetch }],
            referenceLedger: async () => 200,
            ledgerCloseTime: async () => null,
          }
        ),
    });
    const failure = await controller
      .transactions("testnet", body({ planHash: hashAt("77") }))
      .catch((e: unknown) => e);
    expect(mapDomainError(TRANSACTION_ERRORS, failure)).toMatchObject({
      code: "service_unavailable",
      status: 503,
    });
    expect(builds()).toBe(0);
  });
});

describe("transactions rests on a position check that finished", () => {
  const POOL = "CBCFTQSPDBAIZ6R6PJQKSQWKNKWH2QIV3I4J72SHWBIK3ADRRAM5A6GD";
  const SHARE = "CDZPFQQU6EZVRKC7CJD6I6KIBKTBI76TLC75HA72PWLTCJ446ZNLNRGR";
  const CODE = "3".repeat(64);
  const CHECKED_BY_HAND: DecisionAnswer = {
    id: defiPositionsDecisionId(SOURCE),
    choice: DEFI_POSITIONS_ACK_CHOICE,
  };
  /** How the ledger read of the positions ends. */
  const CHECKS = {
    finishes: mockRpc(phoenixLpEntries(POOL, CODE, SHARE, SOURCE, 0n)),
    fails: fakeRpcServer({
      getLedgerEntries: () => Promise.reject(new UpstreamError("unavailable", "rpc")),
    }),
    "never ends": fakeRpcServer({ getLedgerEntries: () => new Promise(() => undefined) }),
  };

  const notTracked = fakeFetch(async () => {
    const answer = { positions: [], source: "not-tracked", timestamp: null, queryKeys: {} };
    return new Response(JSON.stringify(answer));
  });

  /** One round for an account with a trustline that the indexer does not track: whether it was
   *  built, and why not. */
  async function round(
    network: "testnet" | "mainnet",
    check: keyof typeof CHECKS,
    decisions: DecisionAnswer[]
  ) {
    const horizon = fakeFetch(async (url: string) => {
      const list = url.includes("/offers") || url.includes("/claimable_balances");
      const empty = { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER };
      const account = {
        sequence: "77",
        subentry_count: 1,
        thresholds: { low_threshold: 0, med_threshold: 1, high_threshold: 1 },
        signers: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }],
        balances: [
          { asset_type: "native", balance: "5.0000000" },
          { ...empty, balance: "0.0000000", limit: "100", is_authorized: true },
        ],
        data: {},
        flags: { auth_immutable: false },
        num_sponsoring: 0,
      };
      return new Response(JSON.stringify(list ? { _embedded: { records: [] } } : account));
    });
    const entry = {
      network,
      protocol: "phoenix",
      kind: "pool",
      address: POOL,
      wasmHash: CODE,
      version: "v1",
      label: "test fixture",
      verifiedLive: true,
    } as const;
    let builds = 0;
    const { controller } = await makeController({
      readAccountState: () =>
        readAccountStateFrom(
          SOURCE,
          network,
          { baseUrl: "https://horizon.test", fetch: horizon },
          {
            octopos: { baseUrl: "https://octopos.test", fetch: notTracked },
            directRead: { rpc: CHECKS[check], registryEntries: [entry] },
          },
          OFFLINE_SOROBAN_TOKENS
        ),
      buildCloseTransactions: async () => {
        builds++;
        return BUILT;
      },
    });
    const clock = fakeClock(2 * DIRECT_READ_FALLBACK_TIMEOUT_MS);
    try {
      const refusal = await controller
        .transactions(network, { source: SOURCE, destination: DEST, decisions })
        .then(
          () => null,
          (e: unknown) => mapDomainError(TRANSACTION_ERRORS, e)
        );
      return { builds, refusal: refusal && { code: refusal.code, status: refusal.status } };
    } finally {
      clock.restore();
    }
  }

  const REFUSED = { builds: 0, refusal: { code: "service_unavailable" as const, status: 503 } };

  test("nothing is built while the check fails, whatever the user confirmed by hand", async () => {
    for (const decisions of [[ACK], [ACK, CHECKED_BY_HAND]]) {
      expect(await round("mainnet", "fails", decisions)).toEqual(REFUSED);
      expect(await round("mainnet", "never ends", decisions)).toEqual(REFUSED);
      expect(await round("testnet", "fails", decisions)).toEqual(REFUSED);
    }
  });

  test("a check that finished is what the user's confirmation is about", async () => {
    for (const network of ["mainnet", "testnet"] as const) {
      expect(await round(network, "finishes", [ACK, CHECKED_BY_HAND])).toEqual({
        builds: 1,
        refusal: null,
      });
    }
  });
});

describe("submit", () => {
  function signed(): string {
    const tx = new TransactionBuilder(new Account(SOURCE, "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.bumpSequence({ bumpTo: "200" }))
      .setTimeout(30)
      .build();
    return tx.toXDR();
  }

  const CONFIRMED = {
    txHash: HASH,
    ledger: 9,
    confirmed: successfulTransaction({ ledger: 9, txHash: HASH }),
  };

  const submitFailing = async (error: unknown) =>
    (
      await makeController({
        submitAndWait: async () => {
          throw error;
        },
      })
    ).controller.submit("testnet", { signedXdr: signed() });

  test("U1 a missing or empty envelope is refused", async () => {
    const { controller } = await makeController();
    const message = "A signed transaction envelope (signedXdr) is required.";
    await expectFail(controller.submit("testnet", {}), 400, "invalid_signed_xdr", message);
    await expectFail(controller.submit("testnet", { signedXdr: "" }), 400, "invalid_signed_xdr");
    await expectFail(controller.submit("testnet", { signedXdr: 4 }), 400, "invalid_signed_xdr");
  });

  test("U2 a confirmed submission returns its hash and ledger", async () => {
    const { controller } = await makeController({
      submitAndWait: async () => CONFIRMED,
    });
    expect(await controller.submit("testnet", { signedXdr: signed() })).toEqual({
      status: "success",
      hash: HASH,
      ledger: 9,
    });
  });

  test("U3 a missing signature is a plain 400", async () => {
    await expectFail(
      submitFailing(new InvalidSignatureError("bad")),
      400,
      "invalid_signature",
      "The transaction is missing a valid signature."
    );
  });

  test("U4 a confirmation timeout is a 504 naming the hash as pending", async () => {
    const details = await submitFailing(new TxPendingError(HASH)).catch(
      (e: HttpException) => (e.getResponse() as { error: { details: unknown } }).error.details
    );
    expect(details).toEqual({ status: "pending", hash: HASH });
    await expectFail(
      submitFailing(new TxPendingError(HASH)),
      504,
      "confirmation_timeout",
      "The transaction was submitted and is not confirmed yet. Look it up by hash before doing anything else."
    );
  });

  test("U5 a network rejection surfaces its reason and result code", async () => {
    await expectFail(
      submitFailing(new TxSubmitError("Insufficient balance.", "tx_insufficient_balance")),
      422,
      "submit_rejected",
      "Insufficient balance.",
      { resultCode: "tx_insufficient_balance" }
    );
    const bare = await submitFailing(new TxSubmitError("Rejected.", null)).then(
      () => null,
      (e: unknown) => e as HttpException
    );
    expect((bare!.getResponse() as { error: Record<string, unknown> }).error).toEqual({
      code: "submit_rejected",
      message: "Rejected.",
    });
  });

  test("U6 an undecodable envelope is a plain 400", async () => {
    await expectFail(
      submitFailing(new InvalidXdrError()),
      400,
      "invalid_signed_xdr",
      "The transaction envelope could not be decoded."
    );
  });

  test("U7 an unexpected failure becomes a plain submit_failed 502", async () => {
    await expectFail(
      submitFailing(new Error("secret internals")),
      502,
      "submit_failed",
      "Failed to submit the transaction."
    );
  });

  test("U8 an HttpException passes through unchanged", async () => {
    await expectFail(
      submitFailing(new HttpException({ error: { code: "x", message: "y" } }, 418)),
      418,
      "x",
      "y"
    );
  });

  test("U9 a merge is counted after it confirms and a counter failure never fails the close", async () => {
    const counted: Array<[string, string]> = [];
    const { controller } = await makeController({
      submitAndWait: async () => CONFIRMED,
      record: async (network, hash) => {
        counted.push([network, hash]);
        throw new Error("store down");
      },
    });
    const mergeXdr = new TransactionBuilder(new Account(SOURCE, "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.accountMerge({ destination: DEST }))
      .setTimeout(30)
      .build()
      .toXDR();
    expect(await controller.submit("testnet", { signedXdr: mergeXdr })).toEqual({
      status: "success",
      hash: HASH,
      ledger: 9,
    });
    expect(counted).toEqual([["testnet", HASH]]);
  });
});
