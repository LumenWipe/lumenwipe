import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Address, StrKey } from "@stellar/stellar-sdk";
import type { AccountState, Trustline } from "@lumenwipe/types";
import registryJson from "@/config/exchange-registry.json";
import { ALL_ON } from "@/config/kill-switches";
import { buildPlan } from "@/lib/stellar/tx-builder";
import { localize } from "@/i18n/localize";
import { buildAccountPlan } from "@/lib/close-api/account-plan";
import { TRANSFER_CHOICE, decisionIdFor } from "@/lib/close-api/decisions";
import { assessMergePreflight } from "@/lib/close-api/merge-preflight";
import * as readAccountModule from "@/lib/close-api/read-account";
import {
  assessLiveTransferDestination,
  validateTransferDestinations,
  type AccountReader,
} from "@/lib/close-api/transfer-destinations";
import * as accountStateModule from "@/lib/stellar/account-state";
import * as rpcModule from "@/lib/stellar/rpc";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { stubIssuance } from "./fixtures/issuance";
import { stubLedgerConfirmation } from "./fixtures/ledger-confirmation";
import { fakeRpcServer } from "../support/rpc-server";
import { latestLedger } from "../support/rpc-fixtures";
import { PLAN_TEXT_SCENARIOS } from "../support/plan-text-scenarios";

type Field = { path: string; text: string };

const LOCALIZED = /^(?:title|description|message|note)$/;

/** Words that would only be there if an English fragment slipped into a Spanish sentence. */
const ENGLISH = /\b(?:the|of|and|with|your|this|that|to)\b/;

/** Every string under a localized field name, by its path, so English and Spanish line up. */
function textFields(value: unknown, path = ""): Field[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => textFields(item, `${path}[${i}]`));
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    typeof item === "string" && LOCALIZED.test(key)
      ? [{ path: `${path}.${key}`, text: item }]
      : textFields(item, `${path}.${key}`)
  );
}

function expectSpanish(english: unknown): void {
  const fields = textFields(english);
  expect(fields.length).toBeGreaterThan(0);
  const spanish = new Map(
    textFields(localize(english, "es")).map((f) => [f.path, f.text] as const)
  );
  for (const { path, text } of fields) {
    expect(spanish.get(path), path).toBeString();
    expect(spanish.get(path), path).not.toBe(text);
    expect(spanish.get(path), path).not.toMatch(ENGLISH);
  }
}

/**
 * The recorded merge and transfer problems drop their codes, and with them the messages kept beside
 * each one, so they are read in Spanish below from the functions themselves and through the plan
 * that carries them. The recorded oversized-account error and price-source message are English
 * strings the recording builds itself; their Spanish is checked where they are written.
 */
const ELSEWHERE = /^(?:merge\.|transfer\.|errors\.accountTooLarge$|errors\.priceSource$)/;

describe("a plan read in Spanish", () => {
  for (const [name, run] of Object.entries(PLAN_TEXT_SCENARIOS)) {
    if (ELSEWHERE.test(name)) continue;
    test(name, async () => expectSpanish(await run()));
  }
});

const account = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const SOURCE = account(1);
const DEST = account(2);
const ISSUER = account(3);
const RELAY = account(7);
const FEE_ACCOUNT = account(8);
const EXCHANGE = registryJson.entries[0]!.address;

function trustline(code: string, balance: string, over: Partial<Trustline> = {}): Trustline {
  return {
    asset: `${code}:${ISSUER}`,
    balance,
    authorized: true,
    authorization: "authorized",
    clawbackEnabled: false,
    issuer: ISSUER,
    code,
    ...over,
  };
}

function state(over: Partial<AccountState> = {}): AccountState {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "100",
    nativeBalanceLumens: "500.0000000",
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

describe("merge and transfer problems read in Spanish", () => {
  test("every merge destination problem", async () => {
    const merge = (over: Partial<AccountState>, destination: string | null, exists = true) =>
      assessMergePreflight(state(over), destination, "testnet", {
        accountExists: async () => exists,
        latestLedger: async () => 10,
        mediator: () => RELAY,
        feeAccount: () => FEE_ACCOUNT,
      });
    expectSpanish([
      ...(await merge({}, SOURCE)),
      ...(await merge({}, RELAY)),
      ...(await merge({}, FEE_ACCOUNT)),
      ...(await merge({}, DEST, false)),
      ...(await merge({ sequence: String((11n << 32n) - 1n) }, null)),
      ...(await merge({ sequence: String(13n << 32n) }, null)),
    ]);
  });

  test("every transfer destination problem", async () => {
    const token = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();
    const reads: Record<string, Awaited<ReturnType<AccountReader>>> = {
      [account(32)]: { trustlines: [], memoRequired: true },
      [account(33)]: { trustlines: [] },
      [account(34)]: {
        trustlines: [trustline("D", "0", { authorized: false, authorization: "unauthorized" })],
      },
      [account(35)]: {
        trustlines: [
          trustline("E", "5.0000000", { limit: "6.0000000", buyingLiabilities: "0.5000000" }),
        ],
      },
      [account(36)]: { trustlines: [], memoRequired: true },
    };
    const problems = await validateTransferDestinations(
      {
        [`A:${ISSUER}`]: SOURCE,
        [`B:${ISSUER}`]: EXCHANGE,
        [`C:${ISSUER}`]: account(31),
        [`M:${ISSUER}`]: account(32),
        [`N:${ISSUER}`]: account(33),
        [`D:${ISSUER}`]: account(34),
        [`E:${ISSUER}`]: account(35),
        [token(10)]: SOURCE,
        [token(11)]: EXCHANGE,
        [token(12)]: account(37),
        [token(13)]: account(36),
      },
      [trustline("E", "2.0000000")],
      SOURCE,
      "testnet",
      async (address) => reads[address] ?? null
    );
    expect(problems).toHaveLength(11);
    expectSpanish(problems);
  });

  test("every live transfer check", () => {
    const line = { balance: 50n, limit: 100n, buyingLiabilities: 20n, authorized: true };
    expectSpanish([
      assessLiveTransferDestination(`L:${ISSUER}`, DEST, null, 10n),
      assessLiveTransferDestination(`L:${ISSUER}`, DEST, { ...line, authorized: false }, 10n),
      assessLiveTransferDestination(`L:${ISSUER}`, DEST, line, 40n),
    ]);
  });
});

describe("the plan carries the paused-path blockers in Spanish", () => {
  test("every one buildPlan rebuilds from the kill switches", () => {
    const token = Address.contract(Buffer.alloc(32, 10)).toString();
    const pool = Address.contract(Buffer.alloc(32, 20)).toString();
    const paused = buildPlan(
      {
        ...ALL_ON,
        mediatorForward: false,
        sorobanConversion: false,
        feeSponsorship: false,
        pausedExits: new Set(["blend"]),
      },
      state({
        nativeBalanceLumens: "1.0000000",
        sorobanTokens: {
          tokens: [{ contract: token, balance: "100", symbol: "AAA", decimals: 7, sources: [] }],
          unreadable: [],
          coverage: [],
          eventsScanned: null,
          warnings: [],
        },
        defiPositions: {
          ...emptyDefiPositionsResult(SOURCE),
          positions: [
            {
              protocol: "blend",
              positionType: "supply",
              contractAddress: pool,
              assetAddress: token,
              bTokenAmount: "1",
              usdValue: null,
            },
          ],
        },
      }),
      true,
      false,
      {},
      undefined,
      { [token]: "convert" }
    );
    const switched = paused.blockers.filter((b) =>
      [
        "exchange_forward_paused",
        "defi_exit_paused",
        "soroban_token_conversion_unavailable",
      ].includes(b.code ?? "")
    );
    expect(switched).toHaveLength(3);
    expectSpanish(switched);
  });
});

describe("the plan carries the merge and transfer problems in Spanish", () => {
  afterEach(() => mock.restore());

  test("both reach the response with their messages", async () => {
    stubIssuance();
    stubLedgerConfirmation();
    stubLedgerConfirmation();
    spyOn(readAccountModule, "readAccountState").mockResolvedValue(
      state({ trustlines: [trustline("USDC", "1.0000000", { limit: "10" })], numSubEntries: 1 })
    );
    spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
      fakeRpcServer({ getLatestLedger: () => Promise.resolve(latestLedger(10)) })
    );
    spyOn(accountStateModule, "readTrustlinesOnly").mockResolvedValue(null);
    const plan = await buildAccountPlan(
      SOURCE,
      SOURCE,
      [
        {
          id: decisionIdFor(`USDC:${ISSUER}`),
          choice: TRANSFER_CHOICE,
          params: { destination: SOURCE },
        },
      ],
      "testnet",
      ALL_ON
    );
    const carried = plan.blockers.filter((b) =>
      ["destination_is_source", "transfer_destination_is_source"].includes(b.code)
    );
    expect(carried.map((b) => b.code).sort()).toEqual([
      "destination_is_source",
      "transfer_destination_is_source",
    ]);
    expectSpanish(carried);
  });
});
