import { Address, StrKey } from "@stellar/stellar-sdk";
import { HttpException } from "@nestjs/common";
import type {
  AccountState,
  ClaimableBalance,
  DefiPositionsResult,
  SponsoredEntry,
  Trustline,
} from "@lumenwipe/types";
import { ALL_ON, type KillSwitches } from "@/config/kill-switches";
import { OP_BATCH_LIMIT } from "@/config/constants";
import { buildPlan } from "@/lib/stellar/tx-builder";
import type { OwnedEntry } from "@/lib/stellar/sponsorship";
import type { SponsorshipAffordability } from "@/lib/stellar/sponsorship-affordability";
import { assemblePlanResponse } from "@/lib/close-api/plan-response";
import { killSwitchBlockers } from "@/lib/kill-switches/blockers";
import { assessDefiPositionsGate } from "@/lib/defi-positions/positions-gate";
import { DEGRADED_SOURCE_CONFIRMED } from "@/lib/defi-positions/resolve-defi-positions";
import { DestinationReadError, LedgerReadError } from "@/lib/close-api/merge-preflight";
import {
  assessLiveTransferDestination,
  validateTransferDestinations,
} from "@/lib/close-api/transfer-destinations";
import { assessIssuanceBlockers } from "@/lib/close-api/issuance-blocker";
import { IssuerReadError } from "@/lib/close-api/issuance-preflight";
import {
  conversionImpactBlockers,
  deriveBulkClaimDecisionPoints,
  deriveClaimableBalanceDecisionPoints,
  deriveDecisionPoints,
  deriveDefiPositionsDecisionPoints,
  deriveDestinationDecisionPoints,
  deriveIssuerSupplyDecisionPoints,
  deriveLeavePositionDecisionPoints,
  deriveTokenDecisionPoints,
  PRICE_SOURCE_UNAVAILABLE,
  UnsupportedTransferDestinationError,
  type TokenQuoteSummary,
} from "@/lib/close-api/decisions";
import { mapDomainError, PLAN_ERRORS } from "@/lib/close-api/domain-errors";
import { planBatch } from "@/lib/close-api/batch-plan";
import { PlanSupersededError } from "@/lib/close-api/plan-lanes";
import { TruncatedCollectionError } from "@/lib/stellar/horizon-http";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import {
  AccountNotFoundError,
  AccountStateChangedError,
  UnusableProviderResponseError,
} from "@/lib/utils/errors";
import registryJson from "@/config/exchange-registry.json";
import { closeControllerWith, inertStats } from "./close-controller";
import { assessMergePreflight } from "./round-start";
import { emptyDefiPositionsResult } from "../unit/fixtures/defi-positions";
import { poolShare, poolState } from "../unit/fixtures/liquidity-pools";

/** Deterministic addresses: messages quote shortened addresses, so random keys would not record. */
const account = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const contract = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();

export const SOURCE = account(1);
const DEST = account(2);
const ISSUER = account(3);
const OWNER = account(4);
const OTHER_OWNER = account(5);
const COSIGNER = account(6);
const RELAY = account(7);
const FEE_ACCOUNT = account(8);
const EXCHANGE = registryJson.entries[0]!.address;
const TOKEN_A = contract(10);
const TOKEN_B = contract(11);
const TOKEN_C = contract(12);
const TOKEN_D = contract(13);
const TOKEN_E = contract(14);
const LEDGER_TIME = 1_800_000_000;
const ONE_XLM = 10_000_000n;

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

function balance(
  n: number,
  asset: string,
  amount: string,
  predicate?: ClaimableBalance["claimants"][number]["predicate"]
): ClaimableBalance {
  return {
    id: `00000000${n.toString(16).padStart(64, "0")}`,
    asset,
    amount,
    claimants: [{ destination: SOURCE, predicate: predicate ?? { type: "unconditional" } }],
    sponsor: null,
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
    ledgerCloseTime: LEDGER_TIME,
    ...over,
  };
}

function tokens(
  list: { contract: string; balance: string; symbol: string | null }[]
): Pick<AccountState, "sorobanTokens"> {
  return {
    sorobanTokens: {
      tokens: list.map((t) => ({ ...t, decimals: t.symbol === null ? null : 7, sources: [] })),
      unreadable: [],
      coverage: [],
      eventsScanned: null,
      warnings: [],
    },
  };
}

function wire(
  plan: ReturnType<typeof buildPlan>,
  viaMediator = false
): ReturnType<typeof assemblePlanResponse> {
  return assemblePlanResponse({
    buildResult: plan,
    decisionPoints: [],
    planHash: "0".repeat(64),
    estimate: {
      feeStroops: "0",
      freedReserveXlm: "0.0000000",
      feeParts: { classicStroops: "0", sorobanSimulatedStroops: "0", sorobanBoundStroops: "0" },
    },
    execution: { viaMediator, decided: true, normalizationFirst: false },
  });
}

const NO_AFFORDABILITY = { revocable: [], unverifiedOwners: [], unaffordableOwners: new Map() };

function everyClassicThing(): AccountState {
  return state({
    signers: [
      { key: SOURCE, weight: 1, type: "ed25519_public_key" },
      { key: COSIGNER, weight: 1, type: "ed25519_public_key" },
    ],
    dataEntries: [
      { key: "a", value: "" },
      { key: "b", value: "" },
    ],
    openOffers: [{ id: "1", selling: "native", buying: `USDC:${ISSUER}`, amount: "1", price: "1" }],
    trustlines: [
      trustline("USDC", "10.0000000"),
      trustline("EURC", "5.0000000"),
      trustline("BTC", "1.0000000"),
      trustline("ETH", "2.0000000"),
      trustline("ZERO", "0.0000000"),
    ],
    claimableBalances: [
      balance(1, "native", "3.0000000"),
      balance(2, `USDC:${ISSUER}`, "4.0000000"),
    ],
    numSubEntries: 9,
  });
}

const DISPOSITIONS = {
  [`EURC:${ISSUER}`]: "issuer",
  [`BTC:${ISSUER}`]: "transfer",
  [`ETH:${ISSUER}`]: "transfer",
} as const;

function classicPlan(mediatorRequired: boolean, fastPath: boolean): ReturnType<typeof buildPlan> {
  return buildPlan(
    ALL_ON,
    everyClassicThing(),
    mediatorRequired,
    fastPath,
    {},
    {
      revocable: [{ kind: "data_entry", owner: OWNER, name: "x" }],
      unverifiedOwners: [],
      unaffordableOwners: new Map(),
    },
    { ...DISPOSITIONS },
    { [`BTC:${ISSUER}`]: DEST }
  );
}

function fusedPlan(mediatorRequired: boolean): ReturnType<typeof buildPlan> {
  return buildPlan(
    ALL_ON,
    state({ dataEntries: [{ key: "a", value: "" }], numSubEntries: 1 }),
    mediatorRequired,
    true
  );
}

function batchedPlan(): ReturnType<typeof buildPlan> {
  const n = OP_BATCH_LIMIT + 1;
  const range = Array.from({ length: n }, (_, i) => i);
  const claimAssets = range.map((i) => `C${i}:${ISSUER}`);
  const entries: OwnedEntry[] = range.map((i) => ({
    kind: "data_entry",
    owner: OWNER,
    name: `s${i}`,
  }));
  return buildPlan(
    ALL_ON,
    state({
      nativeBalanceLumens: "100000.0000000",
      dataEntries: range.map((i) => ({ key: `k${i}`, value: "" })),
      openOffers: range.map((i) => ({
        id: String(i + 1),
        selling: "native",
        buying: `USDC:${ISSUER}`,
        amount: "1",
        price: "1",
      })),
      trustlines: range.map((i) => trustline(`T${i}`, "0.0000000")),
      claimableBalances: [
        ...claimAssets.map((asset, i) => balance(1000 + i, asset, "1.0000000")),
        ...range.map((i) => balance(2000 + i, "native", "1.0000000")),
      ],
    }),
    false,
    false,
    Object.fromEntries(
      claimAssets.map((_, i) => [balance(1000 + i, "", "").id, "add_trustline_then_claim"])
    ),
    { revocable: entries, unverifiedOwners: [], unaffordableOwners: new Map() }
  );
}

function normalizeFirstPlan(): ReturnType<typeof buildPlan> {
  return buildPlan(
    ALL_ON,
    state({
      signers: [
        { key: SOURCE, weight: 1, type: "ed25519_public_key" },
        { key: COSIGNER, weight: 1, type: "ed25519_public_key" },
      ],
      thresholds: { low: 2, med: 2, high: 2 },
      numSubEntries: 1,
    }),
    false
  );
}

function tokenPlan(): ReturnType<typeof buildPlan> {
  return buildPlan(
    ALL_ON,
    state(
      tokens([
        { contract: TOKEN_A, balance: "12500000", symbol: "AAA" },
        { contract: TOKEN_B, balance: "20000000", symbol: "BBB" },
        { contract: TOKEN_C, balance: "30000000", symbol: "CCC" },
        { contract: TOKEN_D, balance: "40000000", symbol: "DDD" },
        { contract: TOKEN_E, balance: "5", symbol: null },
      ])
    ),
    false,
    false,
    {},
    NO_AFFORDABILITY,
    {
      [TOKEN_A]: "leave",
      [TOKEN_B]: "convert",
      [TOKEN_C]: "transfer",
      [TOKEN_D]: "transfer",
      [TOKEN_E]: "leave",
    },
    { [TOKEN_C]: DEST }
  );
}

function poolPlan(): ReturnType<typeof buildPlan> {
  const usdc = `USDC:${ISSUER}`;
  const own = `OWN:${SOURCE}`;
  const eurc = `EURC:${ISSUER}`;
  const gbp = `GBP:${ISSUER}`;
  const withdrawable = poolState("native", usdc, 1000n * ONE_XLM, 500n * ONE_XLM, 100n * ONE_XLM);
  const issuerSide = poolState("native", own, 1000n * ONE_XLM, 500n * ONE_XLM, 100n * ONE_XLM);
  const empty = poolState("native", eurc, 1000n * ONE_XLM, 500n * ONE_XLM, 100n * ONE_XLM);
  const unauthorized = poolState("native", gbp, 1000n * ONE_XLM, 500n * ONE_XLM, 100n * ONE_XLM);
  const full = poolState(eurc, usdc, 1000n * ONE_XLM, 500n * ONE_XLM, 100n * ONE_XLM);
  return buildPlan(
    ALL_ON,
    state({
      trustlines: [
        trustline("USDC", "0.0000000", { limit: "1000000.0000000" }),
        trustline("EURC", "0.0000000", { limit: "1.0000000" }),
        trustline("GBP", "0.0000000", { authorized: false, authorization: "maintain_liabilities" }),
      ],
      poolShares: [
        poolShare(withdrawable, "10.0000000"),
        poolShare(issuerSide, "10.0000000"),
        poolShare(empty, "0.0000000"),
        poolShare(unauthorized, "10.0000000"),
        poolShare(full, "10.0000000"),
        { poolId: "ab".repeat(32), balance: "1.0000000", pool: null },
      ],
    }),
    false
  );
}

function blockerPlan(): ReturnType<typeof buildPlan> {
  return buildPlan(
    ALL_ON,
    state({
      authImmutable: true,
      subEntryMismatch: true,
      numSponsoring: 2,
      sponsorshipEnumerationIncomplete: true,
      signers: [
        { key: SOURCE, weight: 0, type: "ed25519_public_key" },
        { key: COSIGNER, weight: 1, type: "ed25519_public_key" },
        { key: OTHER_OWNER, weight: 5, type: "ed25519_signed_payload" },
      ],
      thresholds: { low: 0, med: 3, high: 3 },
      trustlines: [
        trustline("LIM", "1.0000000", { authorized: false, authorization: "maintain_liabilities" }),
        trustline("DEA", "2.0000000", { authorized: false, authorization: "unauthorized" }),
      ],
    }),
    false
  );
}

function signerWeightPlan(): ReturnType<typeof buildPlan> {
  return buildPlan(
    ALL_ON,
    state({
      numSponsoring: 1,
      signers: [
        { key: SOURCE, weight: 1, type: "ed25519_public_key" },
        { key: COSIGNER, weight: 1, type: "ed25519_public_key" },
      ],
      thresholds: { low: 0, med: 5, high: 5 },
    }),
    false
  );
}

/** One owner of its own for each of the entries. */
const shortOwners = (
  entries: SponsoredEntry[],
  shortfallXlm: string
): SponsorshipAffordability["unaffordableOwners"] =>
  new Map(
    entries.flatMap((entry) =>
      entry.kind === "claimable_balance"
        ? []
        : [[entry.owner, { entries: [entry], shortfallXlm }] as const]
    )
  );

function sponsorshipPlan(): ReturnType<typeof buildPlan> {
  const kinds: SponsoredEntry[] = [
    { kind: "account", owner: account(41) },
    { kind: "trustline", owner: account(42), asset: `USDC:${ISSUER}` },
    { kind: "pool_share_trustline", owner: account(43), poolId: "cd".repeat(32) },
    { kind: "offer", owner: account(44), offerId: "77" },
    { kind: "data_entry", owner: account(45), name: "note" },
    { kind: "signer", owner: account(46), signerKey: COSIGNER },
  ];
  return buildPlan(
    ALL_ON,
    state({
      numSponsoring: 7,
      sponsoredEntries: [...kinds, { kind: "claimable_balance", balanceId: "00".repeat(36) }],
    }),
    false,
    false,
    {},
    {
      revocable: [],
      unverifiedOwners: [OTHER_OWNER],
      unaffordableOwners: shortOwners(kinds, "1.5000000"),
    }
  );
}

/** Balances an account sponsors, by what each waits for: others, an answer, its issuer, its time.
 *  And one that somebody else sponsors, which waits for its issuer too. */
function sponsoredBalancesPlan(): ReturnType<typeof buildPlan> {
  const claimable = [
    balance(61, "native", "3.0000000"),
    balance(62, "native", "4.0000000", {
      type: "not",
      predicate: {
        type: "before_absolute_time",
        absBeforeEpoch: String(LEDGER_TIME + 864_000),
      },
    }),
    balance(63, `USDC:${ISSUER}`, "5.0000000"),
  ];
  const ids = [balance(60, "native", "2.0000000"), ...claimable].map((b) => b.id);
  return buildPlan(
    ALL_ON,
    state({
      numSponsoring: ids.length,
      trustlines: [
        trustline("USDC", "0.0000000", { authorized: false, authorization: "unauthorized" }),
      ],
      claimableBalances: [...claimable, balance(64, `USDC:${ISSUER}`, "6.0000000")],
      sponsoredEntries: ids.map((balanceId) => ({ kind: "claimable_balance", balanceId })),
    }),
    false,
    false,
    { [claimable[0]!.id]: "forfeit" }
  );
}

/** An account that sponsors more than a plan can spell out. */
function sponsorshipInBulkPlan(): ReturnType<typeof buildPlan> {
  const balances = [1, 2, 3].map((n): SponsoredEntry => ({
    kind: "claimable_balance",
    balanceId: String(n).padStart(72, "0"),
  }));
  const several: SponsoredEntry[] = [
    { kind: "account", owner: OWNER },
    { kind: "data_entry", owner: OWNER, name: "note" },
  ];
  const lines = Array.from({ length: 12 }, (_, i): SponsoredEntry => ({
    kind: "trustline",
    owner: account(50 + i),
    asset: `USDC:${ISSUER}`,
  }));
  return buildPlan(
    ALL_ON,
    state({ numSponsoring: 18, sponsoredEntries: [...balances, ...several, ...lines] }),
    false,
    false,
    {},
    {
      revocable: [],
      unverifiedOwners: [OTHER_OWNER, account(70)],
      unaffordableOwners: new Map([
        [OWNER, { entries: several, shortfallXlm: "1.5000000" }],
        ...shortOwners(lines, "0.5000000"),
      ]),
    }
  );
}

function claimsPlan(): ReturnType<typeof buildPlan> {
  const future = {
    type: "not" as const,
    predicate: {
      type: "before_absolute_time" as const,
      absBeforeEpoch: String(LEDGER_TIME + 3600),
    },
  };
  const expired = {
    type: "before_absolute_time" as const,
    absBeforeEpoch: String(LEDGER_TIME - 3600),
  };
  return buildPlan(
    ALL_ON,
    state({
      claimableBalancesMore: true,
      claimableBalances: [
        balance(1, `FOR:${ISSUER}`, "1.0000000"),
        balance(2, `FUT:${ISSUER}`, "2.0000000", future),
        balance(3, `EXP:${ISSUER}`, "3.0000000", expired),
        balance(4, `NEW:${ISSUER}`, "4.0000000"),
      ],
    }),
    false,
    false,
    { [balance(1, "", "").id]: "forfeit" }
  );
}

function claimsUnknownTimePlan(): ReturnType<typeof buildPlan> {
  const future = {
    type: "not" as const,
    predicate: { type: "before_absolute_time" as const, absBeforeEpoch: String(LEDGER_TIME) },
  };
  return buildPlan(
    ALL_ON,
    state({
      ledgerCloseTime: undefined,
      claimableBalances: [balance(5, `UNK:${ISSUER}`, "1.0000000", future)],
    }),
    false
  );
}

function shortAccountPlan(): ReturnType<typeof buildPlan> {
  return buildPlan(
    { ...ALL_ON, feeSponsorConfigured: false },
    state({
      nativeBalanceLumens: "1.0000000",
      claimableBalances: [
        balance(6, `SHO:${ISSUER}`, "1.0000000"),
        balance(7, `SHT:${ISSUER}`, "1.0000000"),
      ],
      ...tokens([{ contract: TOKEN_A, balance: "100", symbol: "AAA" }]),
    }),
    false,
    false,
    { [balance(7, "", "").id]: "add_trustline_then_claim" },
    NO_AFFORDABILITY,
    { [TOKEN_A]: "transfer" },
    { [TOKEN_A]: DEST }
  );
}

function switchBlockers(
  switches: KillSwitches,
  over: Partial<AccountState>,
  viaMediator: boolean,
  dispositions: Record<string, string> = {}
): unknown {
  return killSwitchBlockers(state(over), switches, {
    viaMediator,
    dispositions,
    conversionProviders: {},
    claimableBalanceSelections: {},
  });
}

function gate(
  result: Partial<DefiPositionsResult>,
  trustlineCount?: number,
  verified = false
): unknown {
  return assessDefiPositionsGate(
    { ...emptyDefiPositionsResult(SOURCE), timestamp: "2027-01-01T00:00:00.000Z", ...result },
    new Date("2027-01-01T01:00:00.000Z"),
    trustlineCount,
    verified
  );
}

const DETECTED = {
  source: DEGRADED_SOURCE_CONFIRMED,
  timestamp: null,
  positions: [
    {
      protocol: "blend",
      positionType: "supply",
      contractAddress: contract(20),
      assetAddress: contract(21),
      bTokenAmount: "1",
      usdValue: null,
    },
  ],
} as unknown as Partial<DefiPositionsResult>;

/** The problem codes are renamed on their own; what is recorded here is the text around them. */
function withoutCodes<T extends { code: string }>(problems: (T | null)[]): Omit<T, "code">[] {
  return problems.flatMap((problem) => {
    if (problem === null) return [];
    const copy: Partial<T> = { ...problem };
    delete copy.code;
    return [copy as Omit<T, "code">];
  });
}

async function merge(
  over: Partial<AccountState>,
  destination: string | null,
  exists = true
): Promise<unknown> {
  return withoutCodes(
    await assessMergePreflight(state(over), destination, "testnet", {
      accountExists: async () => exists,
      latestLedger: async () => 10,
      mediator: () => RELAY,
      feeAccount: () => FEE_ACCOUNT,
    })
  );
}

async function transfers(): Promise<unknown> {
  const reads: Record<
    string,
    Awaited<ReturnType<Parameters<typeof validateTransferDestinations>[4]>>
  > = {
    [account(30)]: null,
    [account(31)]: { trustlines: [], memoRequired: true },
    [account(32)]: { trustlines: [] },
    [account(33)]: {
      trustlines: [trustline("D", "0", { authorized: false, authorization: "unauthorized" })],
    },
    [account(34)]: { trustlines: [trustline("E", "5.0000000", { limit: "6.0000000" })] },
    [account(35)]: {
      trustlines: [
        trustline("F", "5.0000000", { limit: "6.0000000", buyingLiabilities: "0.5000000" }),
      ],
    },
    [account(36)]: null,
    [account(37)]: { trustlines: [], memoRequired: true },
  };
  return withoutCodes(
    await validateTransferDestinations(
      {
        [`A:${ISSUER}`]: SOURCE,
        [`B:${ISSUER}`]: EXCHANGE,
        [`C:${ISSUER}`]: account(30),
        [`M:${ISSUER}`]: account(31),
        [`N:${ISSUER}`]: account(32),
        [`D:${ISSUER}`]: account(33),
        [`E:${ISSUER}`]: account(34),
        [`F:${ISSUER}`]: account(35),
        [TOKEN_A]: SOURCE,
        [TOKEN_B]: EXCHANGE,
        [TOKEN_C]: account(36),
        [TOKEN_D]: account(37),
      },
      [trustline("E", "2.0000000"), trustline("F", "2.0000000")],
      SOURCE,
      "testnet",
      async (address) => reads[address] ?? null
    )
  );
}

const quote = (flags: TokenQuoteSummary["flags"]): TokenQuoteSummary => ({
  amountOut: "100",
  minAmountOut: "99",
  platform: "aggregator",
  provider: "soroswap",
  route: [],
  priceImpactBps: null,
  flags,
});

const FLAGGED_TOKENS = tokens([
  { contract: TOKEN_A, balance: "100", symbol: "AAA" },
  { contract: TOKEN_B, balance: "100", symbol: "BBB" },
  { contract: TOKEN_C, balance: "100", symbol: "CCC" },
  { contract: TOKEN_D, balance: "100", symbol: "DDD" },
  { contract: TOKEN_E, balance: "100", symbol: null },
]);
const FLAGGED_QUOTES = {
  [TOKEN_A]: quote(["high_impact"]),
  [TOKEN_B]: quote(["provider_disagreement"]),
  [TOKEN_C]: quote(["impact_unknown"]),
  [TOKEN_D]: quote([]),
};

function envelope(error: Error): unknown {
  return mapDomainError(PLAN_ERRORS, error);
}

async function refusal(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (e) {
    if (e instanceof HttpException) return e.getResponse();
    throw e;
  }
  throw new Error("expected a refusal");
}

/**
 * Every plan-time text the API writes, each under a stable name: steps, blockers, decision notes
 * and plan-time errors. `i18n-golden.test.ts` holds the English to what was recorded before the
 * text moved into the message catalog; the Spanish tests run the same scenarios.
 */
export const PLAN_TEXT_SCENARIOS: Record<string, () => unknown> = {
  "plan.direct": () => wire(classicPlan(false, false)),
  "plan.mediator": () => wire(classicPlan(true, false), true),
  "plan.fused.direct": () => wire(fusedPlan(false)),
  "plan.fused.mediator": () => wire(fusedPlan(true), true),
  "plan.batched": () => wire(batchedPlan()),
  "plan.normalizeFirst": () => wire(normalizeFirstPlan()),
  "plan.tokens": () => wire(tokenPlan()),
  "plan.pools": () => wire(poolPlan()),
  "plan.blockers": () => wire(blockerPlan()),
  "plan.signerWeight": () => wire(signerWeightPlan()),
  "plan.sponsorship": () => wire(sponsorshipPlan()),
  "plan.sponsorshipInBulk": () => wire(sponsorshipInBulkPlan()),
  "plan.sponsoredBalances": () => wire(sponsoredBalancesPlan()),
  "plan.sponsorshipUnknown": () =>
    wire(buildPlan(ALL_ON, state({ sponsorshipEnumerationIncomplete: true }), false)),
  "plan.claims": () => wire(claimsPlan()),
  "plan.claimsUnknownTime": () => wire(claimsUnknownTimePlan()),
  "plan.shortAccount": () => wire(shortAccountPlan()),
  "switches.relayMissing": () => switchBlockers({ ...ALL_ON, mediatorConfigured: false }, {}, true),
  "switches.forwardPaused": () => switchBlockers({ ...ALL_ON, mediatorForward: false }, {}, true),
  "switches.conversionPaused": () =>
    switchBlockers(
      { ...ALL_ON, sorobanConversion: false },
      tokens([
        { contract: TOKEN_A, balance: "100", symbol: "AAA" },
        { contract: TOKEN_B, balance: "100", symbol: null },
      ]),
      false,
      { [TOKEN_A]: "convert", [TOKEN_B]: "convert" }
    ),
  "switches.sponsorshipPaused": () =>
    switchBlockers(
      { ...ALL_ON, feeSponsorship: false },
      {
        nativeBalanceLumens: "1.0000000",
        dataEntries: [{ key: "a", value: "" }],
        numSubEntries: 1,
      },
      false
    ),
  "switches.noSponsor": () =>
    switchBlockers(
      { ...ALL_ON, feeSponsorConfigured: false },
      {
        nativeBalanceLumens: "1.0000000",
        dataEntries: [{ key: "a", value: "" }],
        numSubEntries: 1,
      },
      false
    ),
  "gate.unavailable": () => gate({ timestamp: null }),
  "gate.unavailableSweep": () => gate({ timestamp: null, source: DEGRADED_SOURCE_CONFIRMED }, 2),
  "gate.verified": () => gate({ timestamp: null }, 2, true),
  "gate.verifiedSweep": () => gate({ timestamp: null, source: DEGRADED_SOURCE_CONFIRMED }, 2, true),
  "gate.noTrustlines": () => gate({ timestamp: null, source: DEGRADED_SOURCE_CONFIRMED }, 0),
  "gate.detected": () => gate(DETECTED, 0),
  "gate.detectedWithTrustlines": () => gate(DETECTED, 2),
  "gate.stale": () => gate({ timestamp: "2026-12-31T00:00:00.000Z" }),
  "gate.unparseable": () => gate({ timestamp: "not a date" }),
  "gate.unrecognized": () =>
    gate({
      unrecognizedPositions: [{ protocol: "blend", reason: "unknown reserve" }],
    } as unknown as Partial<DefiPositionsResult>),
  "merge.source": () => merge({}, SOURCE),
  "merge.relay": () => merge({}, RELAY),
  "merge.feeAccount": () => merge({}, FEE_ACCOUNT),
  "merge.missing": () => merge({}, DEST, false),
  "merge.sequenceNext": () => merge({ sequence: String((11n << 32n) - 1n) }, null),
  "merge.sequenceFar": () => merge({ sequence: String(13n << 32n) }, null),
  "transfer.problems": () => transfers(),
  "transfer.liveMissing": () =>
    withoutCodes([assessLiveTransferDestination(`L:${ISSUER}`, DEST, null, 10n)]),
  "transfer.liveUnauthorized": () =>
    withoutCodes([
      assessLiveTransferDestination(
        `L:${ISSUER}`,
        DEST,
        { balance: 0n, limit: 100n, buyingLiabilities: 0n, authorized: false },
        10n
      ),
    ]),
  "transfer.liveLimit": () =>
    withoutCodes([
      assessLiveTransferDestination(
        `L:${ISSUER}`,
        DEST,
        { balance: 50n, limit: 100n, buyingLiabilities: 20n, authorized: true },
        40n
      ),
    ]),
  "issuance.one": () => assessIssuanceBlockers({ assetCount: 1, holderCount: 1 }, false),
  "issuance.many": () => assessIssuanceBlockers({ assetCount: 2, holderCount: 3 }, false),
  conversionImpact: () =>
    conversionImpactBlockers(
      FLAGGED_TOKENS,
      FLAGGED_QUOTES,
      { [TOKEN_A]: "convert", [TOKEN_B]: "convert", [TOKEN_C]: "convert" },
      []
    ),
  "notes.destination": () => deriveDestinationDecisionPoints(DEST, "testnet"),
  "notes.defiPositions": () => deriveDefiPositionsDecisionPoints(SOURCE, true),
  "notes.issuerSupply": () =>
    deriveIssuerSupplyDecisionPoints(SOURCE, { assetCount: 1, holderCount: 2 }),
  "notes.leavePosition": () =>
    deriveLeavePositionDecisionPoints(SOURCE, [
      {
        protocol: "blend",
        label: "Blend",
        contract: contract(20),
        positionCount: 1,
        usdValue: "12.34",
        code: "exit_simulation_failed",
        reason: "r",
      },
      {
        protocol: "blend",
        label: "Blend",
        contract: contract(21),
        positionCount: 2,
        usdValue: null,
        code: "exit_simulation_failed",
        reason: "r",
      },
    ]),
  "notes.tokens": () => deriveTokenDecisionPoints(FLAGGED_TOKENS, FLAGGED_QUOTES),
  "notes.assets": () =>
    deriveDecisionPoints(
      state({
        trustlines: [
          trustline("CON", "1.0000000"),
          trustline("NOR", "1.0000000"),
          trustline("DUS", "0.0000001"),
        ],
      }),
      { [`CON:${ISSUER}`]: true },
      {},
      new Set(),
      new Set([`DUS:${ISSUER}`])
    ),
  "notes.claims": () => {
    const future = {
      type: "not" as const,
      predicate: {
        type: "before_absolute_time" as const,
        absBeforeEpoch: String(LEDGER_TIME + 60),
      },
    };
    return [
      ...deriveClaimableBalanceDecisionPoints(
        state({
          trustlines: [trustline("HAS", "0.0000000")],
          claimableBalances: [
            balance(1, "native", "1.0000000"),
            balance(2, `HAS:${ISSUER}`, "1.0000000"),
            balance(3, `NEW:${ISSUER}`, "1.0000000"),
            balance(4, `FUT:${ISSUER}`, "1.0000000", future),
          ],
        })
      ),
      ...deriveClaimableBalanceDecisionPoints(
        state({
          nativeBalanceLumens: "1.0000000",
          claimableBalances: [balance(5, `SHO:${ISSUER}`, "1.0000000")],
        })
      ),
      ...deriveBulkClaimDecisionPoints(
        state({
          claimableBalances: [
            balance(6, `NEW:${ISSUER}`, "1.0000000"),
            balance(7, `NEW:${ISSUER}`, "1.0000000"),
          ],
        })
      ),
    ];
  },
  "errors.accountNotFound": () => envelope(new AccountNotFoundError(SOURCE)),
  "errors.accountTooLarge": () =>
    envelope(new TruncatedCollectionError("This account has more than 10000 entries in /offers.")),
  "errors.stateChanged": () => envelope(new AccountStateChangedError("sequence")),
  "errors.providerUnusable": () =>
    envelope(new UnusableProviderResponseError(SOURCE, ["sequence", "balances"])),
  "errors.destinationRead": () => envelope(new DestinationReadError(DEST)),
  "errors.issuerRead": () => envelope(new IssuerReadError()),
  "errors.ledgerRead": () => envelope(new LedgerReadError()),
  "errors.upstream": () =>
    (["rate_limited", "timeout", "unavailable", "bad_response"] as const).map((kind) =>
      envelope(new UpstreamError(kind, "horizon"))
    ),
  "errors.unsupportedDestination": () =>
    (["contract", "muxed_contract"] as const).map((kind) =>
      envelope(new UnsupportedTransferDestinationError(`A:${ISSUER}`, kind))
    ),
  "errors.superseded": () => envelope(new PlanSupersededError()),
  "errors.priceSource": () => PRICE_SOURCE_UNAVAILABLE,
  "errors.batch": async () =>
    planBatch([SOURCE, DEST], null, "testnet", ALL_ON, {
      buildAccountPlan: async (address) => {
        throw address === SOURCE ? new AccountNotFoundError(SOURCE) : new Error("unexpected");
      },
    }),
  "errors.validation": async () => {
    const controller = closeControllerWith(inertStats());
    return [
      await refusal(() => controller.plan("testnet", { source: "nope" })),
      await refusal(() => controller.plan("testnet", { source: SOURCE, destination: "nope" })),
      await refusal(() => controller.batchPlan("testnet", { addresses: [] })),
      await refusal(() =>
        controller.batchPlan("testnet", {
          addresses: Array.from({ length: 21 }, (_, i) => account(40 + i)),
        })
      ),
      await refusal(() => controller.batchPlan("testnet", { addresses: ["nope"] })),
      await refusal(() =>
        controller.batchPlan("testnet", { addresses: [SOURCE], destination: "nope" })
      ),
    ];
  },
};
