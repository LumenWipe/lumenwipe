import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { HttpException } from "@nestjs/common";
import { Address, Keypair } from "@stellar/stellar-sdk";
import type {
  AccountState,
  DecisionAnswer,
  DefiPosition,
  SorobanTokensResult,
} from "@lumenwipe/types";
import { CloseService } from "@/close/close.service";
import {
  defaultClock,
  defaultCloseBuilder,
  defaultCloseReader,
  defaultExchangeRegistry,
  defaultRpcServerFactory,
  submitterFor,
  type CloseBuilderPort,
} from "@/common/ports";
import { ALL_ON } from "@/config/kill-switches";
import { buildAccountPlan } from "@/lib/close-api/account-plan";
import {
  DESTINATION_ACK_CHOICE,
  LEAVE_CHOICE,
  TOKEN_DISCOVERED_CHOICE,
  TRANSFER_CHOICE,
  destinationDecisionId,
  tokenDecisionId,
} from "@/lib/close-api/decisions";
import { TRANSACTION_ERRORS, mapDomainError } from "@/lib/close-api/domain-errors";
import * as readAccount from "@/lib/close-api/read-account";
import { servedRegistry } from "@/lib/exchange-registry";
import * as rpcModule from "@/lib/stellar/rpc";
import { discoverSorobanTokens } from "@/lib/stellar/soroban-tokens";
import { latestLedger } from "../support/rpc-fixtures";
import { fakeRpcServer } from "../support/rpc-server";
import { inertStats } from "../support/close-controller";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { fakeSorobanDeps } from "./fixtures/fake-soroban-tokens";
import { stubIssuance } from "./fixtures/issuance";
import { stubLedgerConfirmation } from "./fixtures/ledger-confirmation";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const WALLET = Keypair.random().publicKey();
const EXCHANGE = servedRegistry().entries.find((e) => e.memoType === "text")!.address;
const contract = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();
const TOKEN = contract(3);
const POOL = contract(4);
const SHORT = `${TOKEN.slice(0, 4)}…${TOKEN.slice(-4)}`;

beforeEach(() => {
  stubIssuance();
  stubLedgerConfirmation();
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    fakeRpcServer({ getLatestLedger: () => Promise.resolve(latestLedger(1000)) })
  );
});
afterEach(() => {
  mock.restore();
});

/** What the ledger answers about a token of which the account holds 100. */
const FAULTS = {
  "the balance call fails": (deps) => {
    deps.rpc.simulateTransaction = () => Promise.reject(new Error("503"));
  },
  "the contract instances cannot be read": (deps) => {
    deps.rpc.getLedgerEntries = () => Promise.reject(new Error("503"));
  },
} satisfies Record<string, (deps: ReturnType<typeof fakeSorobanDeps>) => void>;

async function tokensRead(
  balance: bigint | null,
  options: { fault?: keyof typeof FAULTS; named?: boolean; positions?: DefiPosition[] } = {}
): Promise<SorobanTokensResult> {
  const deps = fakeSorobanDeps({
    world: { tokens: [{ contract: TOKEN, balance }] },
    ...((options.named ?? true) ? { manualCandidates: [TOKEN] } : { listCandidates: [TOKEN] }),
    positions: options.positions,
  });
  if (options.fault) FAULTS[options.fault](deps);
  return discoverSorobanTokens(SOURCE, "testnet", deps);
}

function stateWith(sorobanTokens: SorobanTokensResult | undefined): AccountState {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "77",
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
    defiPositions: emptyDefiPositionsResult(SOURCE),
    defiPositionsWarnings: [],
    sorobanTokens,
  };
}

const answer = (choice: string, params?: DecisionAnswer["params"]): DecisionAnswer => ({
  id: tokenDecisionId(TOKEN),
  choice,
  ...(params ? { params } : {}),
});
const SEND = answer(TRANSFER_CHOICE, { destination: WALLET });
const LEAVE = answer(LEAVE_CHOICE);
const NAMED_ONLY = answer(TOKEN_DISCOVERED_CHOICE);
const HOLDING_ANSWERS = {
  "a transfer": SEND,
  "a conversion": answer("convert_to_xlm", { minAmountOut: "100" }),
  "an answer that only names it": NAMED_ONLY,
};

type Built = Parameters<CloseBuilderPort["buildCloseTransactions"]>;

/** One `close/transactions` call: what reached the builder, or the refusal in its place. */
async function build(state: AccountState, ...answers: DecisionAnswer[]) {
  const built: Built[] = [];
  const service = new CloseService(
    inertStats(),
    {
      ...defaultCloseReader,
      readAccountState: async () => state,
      readMemoRequired: async () => false,
      readTrustlinesOnly: async (address) => ({ address, trustlines: [], memoRequired: false }),
    },
    {
      ...defaultCloseBuilder,
      assessMergePreflight: async () => [],
      buildCloseTransactions: async (...args) => {
        built.push(args);
        return { transactions: [], requiresAnotherCall: false, remainingSteps: 0 };
      },
    },
    submitterFor(defaultRpcServerFactory),
    defaultExchangeRegistry,
    defaultClock
  );
  const refusal = await service
    .transactions("testnet", {
      source: SOURCE,
      destination: DEST,
      decisions: [...answers, { id: destinationDecisionId(DEST), choice: DESTINATION_ACK_CHOICE }],
    })
    .then(
      () => null,
      (e: unknown) => {
        const mapped = mapDomainError(TRANSACTION_ERRORS, e);
        if (mapped) return mapped;
        if (!(e instanceof HttpException)) throw e;
        const { error } = e.getResponse() as { error: { code: string; message: string } };
        return { status: e.getStatus(), ...error };
      }
    );
  return { built, refusal };
}

async function plan(state: AccountState, ...answers: DecisionAnswer[]) {
  spyOn(readAccount, "readAccountState").mockResolvedValue(state);
  return buildAccountPlan(SOURCE, null, answers, "testnet", ALL_ON);
}

const UNREAD = expect.objectContaining({
  code: "soroban_token_unreadable",
  message: expect.stringContaining(SHORT),
});
/** A refused build also says which answer gets past it. */
const REFUSED = expect.objectContaining({
  code: "soroban_token_unreadable",
  message: expect.stringContaining(SHORT),
  status: 422,
  details: { decisionIds: [tokenDecisionId(TOKEN)], choice: LEAVE_CHOICE },
});

/** Every way a token the account holds can end with no balance read. */
const UNSETTLED: { why: string; balance: bigint | null; fault?: keyof typeof FAULTS }[] = [
  { why: "the token does not answer its balance", balance: null },
  { why: "the balance call fails", balance: 100n, fault: "the balance call fails" },
  { why: "no instance", balance: 100n, fault: "the contract instances cannot be read" },
];

test("a token the answers name and no read settled refuses the build and blocks the plan", async () => {
  for (const { why, balance, fault } of UNSETTLED) {
    const state = stateWith(await tokensRead(balance, { fault }));
    for (const [name, held] of Object.entries(HOLDING_ANSWERS)) {
      const { built, refusal } = await build(state, held);
      const { status, blockers } = await plan(state, held);
      expect({ why, name, built, refusal, status, blockers }).toEqual({
        why,
        name,
        built: [],
        refusal: REFUSED,
        status: "blocked",
        blockers: [UNREAD],
      });
    }
  }
});

test("a token the user chose to leave holds nothing up, read or not", async () => {
  for (const { why, balance, fault } of UNSETTLED) {
    const state = stateWith(await tokensRead(balance, { fault }));
    const { built, refusal } = await build(state, NAMED_ONLY, SEND, LEAVE);
    const { blockers } = await plan(state, LEAVE);
    expect({ why, rounds: built.length, refusal, blockers }).toEqual({
      why,
      rounds: 1,
      refusal: null,
      blockers: [],
    });
  }
});

test("an account read that carries no tokens settles none of them", async () => {
  const { built, refusal } = await build(stateWith(undefined), SEND);
  expect(refusal).toEqual(REFUSED);
  expect(built).toEqual([]);
});

test("a token already moved holds nothing up, though its answers still travel", async () => {
  const state = stateWith(await tokensRead(0n));

  const { built, refusal } = await build(state, NAMED_ONLY, SEND);
  expect(refusal).toBeNull();
  expect(built).toHaveLength(1);
  expect((await plan(state, NAMED_ONLY, SEND)).blockers).toEqual([]);
});

test("an unreadable token no answer names stays the warning it is", async () => {
  const state = stateWith(await tokensRead(null, { named: false }));

  expect(state.sorobanTokens!.unreadable).toEqual([TOKEN]);
  expect((await build(state)).refusal).toBeNull();
  expect((await plan(state)).blockers).toEqual([]);
});

/** A position whose exit pays the token to an account that holds none of it yet. */
const arriving = async (): Promise<AccountState> =>
  stateWith(
    await tokensRead(0n, {
      named: false,
      positions: [
        {
          protocol: "soroswap",
          type: "lp",
          contractAddress: POOL,
          tokens: [TOKEN],
        } as unknown as DefiPosition,
      ],
    })
  );

test("a token only an exit pays in is asked for by id before the exit is built", async () => {
  for (const answers of [[], [NAMED_ONLY]]) {
    const { built, refusal } = await build(await arriving(), ...answers);
    expect(refusal).toMatchObject({
      status: 422,
      code: "needs_decisions",
      details: { missing: [tokenDecisionId(TOKEN)] },
    });
    expect(built).toEqual([]);
  }
});

test("a transfer of it with no destination is refused, and stays pending in the plan", async () => {
  const state = await arriving();
  const nowhere = answer(TRANSFER_CHOICE);

  const { built, refusal } = await build(state, nowhere);
  expect(refusal).toMatchObject({ status: 422, code: "transfer_destination_missing" });
  expect(built).toEqual([]);
  expect((await plan(state, nowhere)).status).toBe("needs_decisions");
});

test("a transfer of it to an exchange is refused, and blocks the plan", async () => {
  const state = await arriving();
  const deposit = answer(TRANSFER_CHOICE, { destination: EXCHANGE });

  const { built, refusal } = await build(state, deposit);
  expect(refusal).toMatchObject({ status: 422, code: "transfer_destination_unusable" });
  expect(built).toEqual([]);
  expect((await plan(state, deposit)).blockers).toContainEqual(
    expect.objectContaining({ code: "destination_is_exchange", asset: TOKEN })
  );
});

test("once answered, it reaches the builder with its destination", async () => {
  const { built, refusal } = await build(await arriving(), SEND);
  expect(refusal).toBeNull();
  const [, , , dispositions, , , , transferDestinations] = built[0]!;
  expect(dispositions).toEqual({ [TOKEN]: "transfer" });
  expect(transferDestinations).toEqual({ [TOKEN]: WALLET });
});
