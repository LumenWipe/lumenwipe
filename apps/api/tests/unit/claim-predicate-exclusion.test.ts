import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Keypair, TransactionBuilder, Networks } from "@stellar/stellar-sdk";
import type { AccountState, ClaimableBalance, ClaimPredicate, Trustline } from "@lumenwipe/types";
import { CLAIM_PREDICATE_MARGIN_SECONDS } from "@/config/constants";
import {
  claimStatus,
  claimableFromEpoch,
  isCurrentlyClaimable,
  predicateHoldsThroughWindow,
  selectionFitsStatus,
} from "@/lib/stellar/claim-predicates";
import {
  claimedAmountsPerAsset,
  deriveClaimableBalanceDecisionPoints,
} from "@/lib/close-api/decisions";
import { buildPlan } from "@/lib/stellar/tx-builder";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { ledgerEntries, ledgerRpcServer } from "./fixtures/ledger-trustlines";
import { latestLedger } from "../support/rpc-fixtures";
import { stubIssuance } from "./fixtures/issuance";
import { stubLedgerConfirmation } from "./fixtures/ledger-confirmation";
import { authorizationOf } from "./fixtures/trustline";
import * as rpcModule from "@/lib/stellar/rpc";
import { ALL_ON } from "@/config/kill-switches";
import { fakeRpcServer } from "../support/rpc-server";

beforeEach(() => {
  stubIssuance();
  stubLedgerConfirmation();
  stubLedgerConfirmation();
});
afterEach(() => mock.restore());

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const NOW = 1_800_000_000;
const MARGIN = CLAIM_PREDICATE_MARGIN_SECONDS;

const before = (epoch: number): ClaimPredicate => ({
  type: "before_absolute_time",
  absBeforeEpoch: String(epoch),
});
const notBefore = (epoch: number): ClaimPredicate => ({ type: "not", predicate: before(epoch) });

function balance(hex: string, predicate: ClaimPredicate, asset = "native"): ClaimableBalance {
  return {
    id: `00000000${hex.repeat(64)}`,
    asset,
    amount: "10.0000000",
    claimants: [{ destination: SOURCE, predicate }],
    sponsor: null,
  };
}

function state(balances: ClaimableBalance[], over: Partial<AccountState> = {}): AccountState {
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
    claimableBalances: balances,
    subEntryMismatch: false,
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
    defiPositions: emptyDefiPositionsResult(SOURCE),
    defiPositionsWarnings: [],
    ledgerCloseTime: NOW,
    ...over,
  };
}

test("predicate window › expired abs_before, future not(before) and rel_before are not claimable", () => {
  expect(predicateHoldsThroughWindow(before(NOW - 1), NOW)).toBe(false);
  expect(predicateHoldsThroughWindow(notBefore(NOW + 3600), NOW)).toBe(false);
  expect(
    predicateHoldsThroughWindow(
      { type: "before_relative_time", relBeforeSeconds: "60", deadlineEpoch: String(NOW - 5) },
      NOW
    )
  ).toBe(false);
});

test("predicate window › a balance about to expire inside the margin is excluded", () => {
  expect(predicateHoldsThroughWindow(before(NOW + MARGIN - 1), NOW)).toBe(false);
  expect(predicateHoldsThroughWindow(before(NOW + MARGIN + 1), NOW)).toBe(true);
});

test("predicate window › unknown ledger time only trusts an unconditional predicate", () => {
  expect(predicateHoldsThroughWindow({ type: "unconditional" }, undefined)).toBe(true);
  expect(predicateHoldsThroughWindow(before(NOW + 100_000), undefined)).toBe(false);
  expect(predicateHoldsThroughWindow({ type: "unconditional" }, null)).toBe(true);
});

test("claimableFromEpoch › names the date a vesting balance opens, null when it never will", () => {
  expect(claimableFromEpoch(notBefore(NOW + 3600), NOW)).toBe(NOW + 3600);
  expect(claimableFromEpoch(before(NOW - 10), NOW)).toBeNull();
  const window: ClaimPredicate = {
    type: "and",
    predicates: [notBefore(NOW + 100), before(NOW + 1000)],
  };
  expect(claimableFromEpoch(window, NOW)).toBe(NOW + 100);
});

test("claimStatus › a closed predicate wins over a missing trustline; no own claimant is blocked", () => {
  const s = state([]);
  expect(claimStatus(balance("a", before(NOW - 1), "USDC:GX"), s, NOW)).toBe("predicate_blocked");
  expect(claimStatus(balance("b", { type: "unconditional" }, "USDC:GX"), s, NOW)).toBe(
    "needs_trustline"
  );
  const stranger: ClaimableBalance = {
    ...balance("c", { type: "unconditional" }),
    claimants: [{ destination: DEST, predicate: { type: "unconditional" } }],
  };
  expect(isCurrentlyClaimable(stranger, s, NOW)).toBe(false);
});

const ISSUER = Keypair.random().publicKey();
const USDX = `USDX:${ISSUER}`;
const ANY_TIME: ClaimPredicate = { type: "unconditional" };

function usdxLine(authorized: boolean): Trustline {
  return {
    asset: USDX,
    balance: "0.0000000",
    ...authorizationOf(authorized),
    issuer: ISSUER,
    code: "USDX",
  };
}

test("claimStatus › the trustline decides: none, one the issuer does not authorize, one that works", () => {
  const b = balance("a", ANY_TIME, USDX);
  const other = { ...usdxLine(true), asset: `USDX:${DEST}`, issuer: DEST };
  const statusWith = (...trustlines: Trustline[]): string =>
    claimStatus(b, { address: SOURCE, trustlines }, NOW);
  expect(statusWith()).toBe("needs_trustline");
  expect(statusWith(other)).toBe("needs_trustline");
  expect(statusWith(other, usdxLine(false))).toBe("not_authorized");
  expect(statusWith(other, usdxLine(true))).toBe("claimable");
});

test("claimStatus › an issuer claims its own asset without a trustline, when its time has come", () => {
  const own = `OWN:${SOURCE}`;
  expect(claimStatus(balance("a", ANY_TIME, own), state([]), NOW)).toBe("claimable");
  expect(claimStatus(balance("a", notBefore(NOW + 60), own), state([]), NOW)).toBe(
    "predicate_blocked"
  );
});

const NOT_AUTHORIZED =
  "The issuer of USDX does not authorize this account's trustline, so this balance cannot be " +
  "claimed now.";

test("decisions › a balance whose issuer does not authorize the trustline can only be left, and says why", () => {
  const held = state([balance("a", ANY_TIME, USDX)], { trustlines: [usdxLine(false)] });
  const [d] = deriveClaimableBalanceDecisionPoints(held);
  expect(d!.options.map((o) => [o.id, o.note])).toEqual([
    [
      "forfeit",
      `${NOT_AUTHORIZED} Leaves 10.0000000 USDX unclaimed; permanently inaccessible once the ` +
        "account is merged.",
    ],
  ]);
  expect(d!.default).toBe("");
  expect(d!.subject).toMatchObject({ currentlyClaimable: false, claimableFromEpoch: null });
});

test("buildPlan › it blocks with the issuer's reason, and adding a trustline does not answer it", () => {
  const b = balance("a", ANY_TIME, USDX);
  const held = state([b], { trustlines: [usdxLine(false)] });
  for (const answers of [{}, { [b.id]: "add_trustline_then_claim" as const }]) {
    const plan = buildPlan(ALL_ON, held, false, false, answers);
    expect(plan.blockers.map((x) => [x.code, x.message])).toEqual([
      [
        "claimable_balance_unclaimable",
        `${NOT_AUTHORIZED} Closing the account now would make 10.0000000 USDX permanently ` +
          "inaccessible.",
      ],
    ]);
    expect(plan.steps.map((st) => st.type)).not.toContain("CLAIM_BALANCES");
  }
  expect(selectionFitsStatus("add_trustline_then_claim", "not_authorized")).toBe(false);
  expect(selectionFitsStatus("claim", "not_authorized")).toBe(false);
  expect(selectionFitsStatus("forfeit", "not_authorized")).toBe(true);
});

test("the issuer's own asset is claimed without a trustline, and there is nothing to decide about it after", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(SOURCE, ledgerEntries({}), NOW)
  );
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");
  const own = balance("a", ANY_TIME, `OWN:${SOURCE}`);
  const held = state([own, balance("b", ANY_TIME)]);
  const [d] = deriveClaimableBalanceDecisionPoints(held);
  expect([d!.default, d!.options.map((o) => o.id)]).toEqual(["claim", ["claim", "forfeit"]]);
  expect([...claimedAmountsPerAsset(held, {})]).toEqual([]);
  expect(buildPlan(ALL_ON, held, false).blockers).toEqual([]);

  const { transactions } = await buildCloseTransactions(ALL_ON, held, DEST, {}, "testnet");
  expect(transactions.flatMap((t) => t.intent.operations.map((o) => o.type))).toEqual([
    "claim_claimable_balance",
    "claim_claimable_balance",
  ]);
});

test("decisions › an expired balance offers only forfeit with no default and says it is closed", () => {
  const [d] = deriveClaimableBalanceDecisionPoints(state([balance("a", before(NOW - 1))]));
  expect(d!.options.map((o) => o.id)).toEqual(["forfeit"]);
  expect(d!.default).toBe("");
  expect(d!.options[0]!.note).toContain("can no longer be claimed");
});

test("decisions › a vesting balance states the date it becomes claimable", () => {
  const opens = Date.UTC(2027, 0, 15, 12, 30) / 1000;
  const [d] = deriveClaimableBalanceDecisionPoints(
    state([balance("a", notBefore(opens))], { ledgerCloseTime: opens - 86_400 })
  );
  expect(d!.options.map((o) => o.id)).toEqual(["forfeit"]);
  expect(d!.options[0]!.note).toContain("2027-01-15 12:30 UTC");
  expect(d!.subject.claimableFromEpoch).toBe(opens);
});

test("buildPlan › an expired balance blocks with its own message and is not claimed by default", () => {
  const s = state([balance("a", before(NOW - 1))]);
  const plan = buildPlan(ALL_ON, s, false);
  expect(plan.blockers.map((b) => b.code)).toContain("claimable_balance_unclaimable");
  expect(plan.blockers[0]!.message).toContain("can no longer be claimed");
  expect(plan.steps.some((st) => st.type === "CLAIM_BALANCES")).toBe(false);
});

test("buildPlan › forfeiting the expired balance leaves only the acknowledged warning", () => {
  const b = balance("a", before(NOW - 1));
  const plan = buildPlan(ALL_ON, state([b]), false, false, { [b.id]: "forfeit" });
  expect(plan.blockers.map((x) => x.code)).toEqual(["claimable_balance_forfeited"]);
});

test("buildPlan › unknown ledger time fails closed for a time-bound balance", () => {
  const s = state([balance("a", before(NOW + 10_000_000))], { ledgerCloseTime: undefined });
  expect(buildPlan(ALL_ON, s, false).blockers.map((b) => b.code)).toContain(
    "claimable_balance_unclaimable"
  );
});

function claimIds(xdr: string): number {
  return TransactionBuilder.fromXDR(xdr, Networks.TESTNET).operations.filter(
    (o) => o.type === "claimClaimableBalance"
  ).length;
}

test("buildCloseTransactions › one expired and one good balance claim only the good one", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(SOURCE, ledgerEntries({}), NOW)
  );
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");
  const expired = balance("a", before(NOW - 1));
  const good = balance("b", { type: "unconditional" });
  const result = await buildCloseTransactions(
    ALL_ON,
    state([expired, good]),
    DEST,
    {},
    "testnet",
    null,
    {
      [expired.id]: "forfeit",
    }
  );
  expect(result.requiresAnotherCall).toBe(true);
  expect(result.transactions).toHaveLength(1);
  expect(claimIds(result.transactions[0]!.xdr)).toBe(1);
});

test("buildCloseTransactions › an expired balance with no answer is refused, never merged around", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(SOURCE, ledgerEntries({}), NOW)
  );
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");
  await expect(
    buildCloseTransactions(ALL_ON, state([balance("a", before(NOW - 1))]), DEST, {}, "testnet")
  ).rejects.toMatchObject({ code: "claimable_balance_not_claimable_now" });
});

test("buildCloseTransactions › a balance claimable at plan time that closed by build time is refused", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(SOURCE, ledgerEntries({}), NOW + 300)
  );
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");
  const flips = balance("a", before(NOW + 400));
  await expect(
    buildCloseTransactions(ALL_ON, state([flips]), DEST, {}, "testnet", null, {})
  ).rejects.toMatchObject({ code: "claimable_balance_not_claimable_now" });
});

test("buildCloseTransactions › a claim answer for a balance that needs a trustline is refused", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(SOURCE, ledgerEntries({}), NOW)
  );
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");
  const needsTrustline = balance("a", { type: "unconditional" }, "USDC:GX");
  await expect(
    buildCloseTransactions(ALL_ON, state([needsTrustline]), DEST, {}, "testnet", null, {
      [needsTrustline.id]: "claim",
    })
  ).rejects.toMatchObject({ code: "claimable_balance_not_claimable_now" });
});

test("buildCloseTransactions › an explicit forfeit of a closed balance still builds the merge", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(SOURCE, ledgerEntries({}), NOW)
  );
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");
  const closed = balance("a", before(NOW - 1));
  const result = await buildCloseTransactions(ALL_ON, state([closed]), DEST, {}, "testnet", null, {
    [closed.id]: "forfeit",
  });
  const types = result.transactions.flatMap((t) =>
    TransactionBuilder.fromXDR(t.xdr, Networks.TESTNET).operations.map((o) => o.type)
  );
  expect(types).toContain("accountMerge");
  expect(types).not.toContain("claimClaimableBalance");
});

test("buildCloseTransactions › a stale claim answer for a balance now closed is refused, not skipped", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(SOURCE, ledgerEntries({}), NOW)
  );
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");
  const aboutToExpire = balance("a", before(NOW + 30));
  await expect(
    buildCloseTransactions(ALL_ON, state([aboutToExpire]), DEST, {}, "testnet", null, {
      [aboutToExpire.id]: "claim",
    })
  ).rejects.toMatchObject({ code: "claimable_balance_not_claimable_now" });
});

const INT64_MAX = "9223372036854775807";

test("an absurdly distant opening date cannot break the plan or the decisions", () => {
  const far: ClaimPredicate = {
    type: "not",
    predicate: { type: "before_absolute_time", absBeforeEpoch: INT64_MAX },
  };
  const s = state([balance("a", far)]);
  expect(claimableFromEpoch(far, NOW)).toBeNull();
  const [d] = deriveClaimableBalanceDecisionPoints(s);
  expect(d!.options.map((o) => o.id)).toEqual(["forfeit"]);
  expect(d!.options[0]!.note).toContain("can no longer be claimed");
  expect(buildPlan(ALL_ON, s, false).blockers.map((b) => b.code)).toContain(
    "claimable_balance_unclaimable"
  );
});

test.each([["NaN"], ["0"], ["-5"], [""]])(
  "buildCloseTransactions › an unusable ledger close time (%p) is unknown, so a time-bound balance is refused",
  async (closeTime) => {
    spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
      fakeRpcServer({
        ...ledgerRpcServer(SOURCE, ledgerEntries({}), NOW),
        getLatestLedger: () => Promise.resolve({ ...latestLedger(1000), closeTime }),
      })
    );
    const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");
    await expect(
      buildCloseTransactions(
        ALL_ON,
        state([balance("a", before(NOW + 100_000))]),
        DEST,
        {},
        "testnet"
      )
    ).rejects.toMatchObject({ code: "claimable_balance_not_claimable_now" });
  }
);
