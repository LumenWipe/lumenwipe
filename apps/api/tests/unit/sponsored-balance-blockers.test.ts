import { describe, expect, test } from "bun:test";
import { Keypair } from "@stellar/stellar-sdk";
import type {
  AccountState,
  ClaimableBalance,
  ClaimPredicate,
  PlanBlocker,
  SponsoredEntry,
  Trustline,
} from "@lumenwipe/types";
import { ALL_ON } from "@/config/kill-switches";
import { render, textsOf } from "@/i18n/text";
import { buildPlan } from "@/lib/stellar/tx-builder";
import { assessSponsoredBalanceBlockers } from "@/lib/stellar/tx-builder/sponsorship";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { authorizationOf } from "./fixtures/trustline";

// A claimable balance the account sponsors ends only with its claim, so the merge fails while one
// is left. What decides is who claims it: the close itself, the account later, or somebody else.

const ACCOUNT = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const USDC = `USDC:${ISSUER}`;
const EURC = `EURC:${ISSUER}`;
const CODE = "sponsorship_claimable_balance_unrevocable" as const;
/** 2027-01-01 00:00 UTC. */
const NOW = Date.UTC(2027, 0, 1) / 1000;
const DAY = 86_400;

const ALWAYS: ClaimPredicate = { type: "unconditional" };
const from = (epoch: number): ClaimPredicate => ({
  type: "not",
  predicate: { type: "before_absolute_time", absBeforeEpoch: String(epoch) },
});
const before = (epoch: number): ClaimPredicate => ({
  type: "before_absolute_time",
  absBeforeEpoch: String(epoch),
});

const idOf = (n: number): string => `00000000${n.toString(16).padStart(64, "0")}`;
const sponsored = (...ids: number[]): SponsoredEntry[] =>
  ids.map((n) => ({ kind: "claimable_balance", balanceId: idOf(n) }));

function balance(
  n: number,
  asset = "native",
  predicate: ClaimPredicate = ALWAYS,
  claimant = ACCOUNT
): ClaimableBalance {
  return {
    id: idOf(n),
    asset,
    amount: "5.0000000",
    claimants: [{ destination: claimant, predicate }],
    sponsor: ACCOUNT,
  };
}

function usdcLine(authorized = true): Trustline {
  return {
    asset: USDC,
    balance: "0.0000000",
    ...authorizationOf(authorized),
    issuer: ISSUER,
    code: "USDC",
  };
}

const ONE_BY_OTHERS =
  "This account sponsors a claimable balance, which cannot be revoked without a cooperating new " +
  "sponsor. It resolves automatically once a claimant claims the balance - there is no " +
  "self-service action to take here.";
const ONE_UNCLAIMED =
  "This account pays the reserve of a claimable balance that it can claim itself, and it cannot " +
  "be closed while that balance exists. It has to be claimed, not left.";
const ONE_NOT_AUTHORIZED =
  "This account pays the reserve of a claimable balance in an asset whose issuer does not " +
  "authorize its trustline, and it cannot be closed until that balance is claimed. Only the " +
  "issuer can make that possible.";
const ONE_LATER =
  "This account pays the reserve of a claimable balance that it can only claim later, from " +
  "2027-01-11 00:00 UTC, and it cannot be closed until that balance is claimed.";

describe("assessSponsoredBalanceBlockers", () => {
  type Held = Pick<
    AccountState,
    "address" | "trustlines" | "claimableBalances" | "ledgerCloseTime" | "sponsoredEntries"
  >;
  const holding = (over: Partial<Held>): Held => ({
    address: ACCOUNT,
    trustlines: [],
    claimableBalances: [],
    ledgerCloseTime: NOW,
    sponsoredEntries: [],
    ...over,
  });
  const messages = (over: Partial<Held>, claimed: number[] = []): string[] => {
    const blockers = assessSponsoredBalanceBlockers(holding(over), new Set(claimed.map(idOf)));
    expect(blockers.every((b) => b.code === CODE)).toBe(true);
    return blockers.map((b) => b.message);
  };

  test("an account that sponsors no claimable balance has nothing to hear about", () => {
    expect(messages({})).toEqual([]);
    expect(
      messages({ sponsoredEntries: [{ kind: "trustline", owner: OTHER, asset: USDC }] })
    ).toEqual([]);
    // One it can claim and somebody else pays for is the claim's business alone.
    expect(messages({ claimableBalances: [balance(1)] })).toEqual([]);
  });

  test("a sponsored balance the close claims holds nothing", () => {
    const held = { sponsoredEntries: sponsored(1, 2), claimableBalances: [balance(1), balance(2)] };
    expect(messages(held, [1, 2])).toEqual([]);
    expect(messages(held, [1])).toEqual([ONE_UNCLAIMED]);
  });

  test("a sponsored balance only others can claim waits for them", () => {
    expect(messages({ sponsoredEntries: sponsored(1) })).toEqual([ONE_BY_OTHERS]);
    expect(
      messages({
        sponsoredEntries: sponsored(1),
        claimableBalances: [balance(1, "native", ALWAYS, OTHER)],
      })
    ).toEqual([ONE_BY_OTHERS]);
  });

  test("one the account can no longer claim is for others to claim", () => {
    expect(
      messages({
        sponsoredEntries: sponsored(1),
        claimableBalances: [balance(1, "native", before(NOW - DAY))],
      })
    ).toEqual([ONE_BY_OTHERS]);
  });

  test("one the account can claim and leaves has to be claimed", () => {
    expect(messages({ sponsoredEntries: sponsored(1), claimableBalances: [balance(1)] })).toEqual([
      ONE_UNCLAIMED,
    ]);
  });

  test("one that only lacks a trustline has to be claimed too", () => {
    expect(
      messages({ sponsoredEntries: sponsored(1), claimableBalances: [balance(1, USDC)] })
    ).toEqual([ONE_UNCLAIMED]);
  });

  // What is left of a pool share when an issuer withdraws its authorization: a balance of each
  // asset, for the account alone, its reserve paid by the account.
  test("one whose issuer does not authorize the account's trustline waits for the issuer", () => {
    const held = {
      sponsoredEntries: sponsored(1),
      claimableBalances: [balance(1, USDC)],
      trustlines: [usdcLine(false)],
    };
    expect(messages(held)).toEqual([ONE_NOT_AUTHORIZED]);
    expect(messages({ ...held, ledgerCloseTime: undefined })).toEqual([ONE_NOT_AUTHORIZED]);
  });

  test("one under a time lock says from when it can be claimed", () => {
    expect(
      messages({
        sponsoredEntries: sponsored(1),
        claimableBalances: [balance(1, "native", from(NOW + 10 * DAY))],
      })
    ).toEqual([ONE_LATER]);
  });

  test("several under time locks are counted and name the last moment", () => {
    expect(
      messages({
        sponsoredEntries: sponsored(1, 2, 3),
        claimableBalances: [
          balance(1, "native", from(NOW + 2 * DAY)),
          balance(2, USDC, from(NOW + 10 * DAY)),
          balance(3, "native", from(NOW + DAY)),
        ],
      })
    ).toEqual([
      "This account pays the reserve of 3 claimable balances that it can only claim later, the " +
        "last of them from 2027-01-11 00:00 UTC, and it cannot be closed until they are claimed.",
    ]);
  });

  test("a second claimant does not change what the account itself can do", () => {
    const shared = (predicate: ClaimPredicate): Partial<Held> => ({
      sponsoredEntries: sponsored(1),
      claimableBalances: [
        {
          ...balance(1, "native", ALWAYS, OTHER),
          claimants: [
            { destination: OTHER, predicate: ALWAYS },
            { destination: ACCOUNT, predicate },
          ],
        },
      ],
    });
    expect(messages(shared(ALWAYS))).toEqual([ONE_UNCLAIMED]);
    expect(messages(shared(from(NOW + 10 * DAY)))).toEqual([ONE_LATER]);
    expect(messages(shared(before(NOW - DAY)))).toEqual([ONE_BY_OTHERS]);
  });

  test("without the ledger's time no date is promised", () => {
    expect(
      messages({
        ledgerCloseTime: undefined,
        sponsoredEntries: sponsored(1),
        claimableBalances: [balance(1, "native", from(NOW + 10 * DAY))],
      })
    ).toEqual([ONE_UNCLAIMED]);
  });

  test("a mix is one line for each reason, in order, each with its count", () => {
    const held = holding({
      sponsoredEntries: [
        ...sponsored(1, 2, 3, 4, 5, 6, 7, 8, 9),
        { kind: "trustline", owner: OTHER, asset: USDC },
      ],
      claimableBalances: [
        balance(1, "native", from(NOW + DAY)),
        balance(2, "native", from(NOW + 10 * DAY)),
        balance(3),
        balance(4, USDC),
        balance(5),
        balance(8, EURC),
        balance(9, EURC),
      ],
      trustlines: [{ ...usdcLine(false), asset: EURC, code: "EURC" }],
    });
    const blockers = assessSponsoredBalanceBlockers(held, new Set([idOf(5)]));
    const inBoth = blockers.map((b: PlanBlocker) => {
      const message = textsOf(b)!.message!;
      return [render(message, "en"), render(message, "es")];
    });
    expect(inBoth).toEqual([
      [
        "This account sponsors 2 claimable balances, which cannot be revoked without a " +
          "cooperating new sponsor. It resolves automatically once a claimant claims them - " +
          "there is no self-service action to take here.",
        "Esta cuenta patrocina 2 saldos reclamables, que no se pueden revocar sin un nuevo " +
          "patrocinador que colabore. Se resuelve solo cuando un reclamante los reclama: no hay " +
          "nada que puedas hacer desde aquí.",
      ],
      [
        "This account pays the reserve of 2 claimable balances that it can claim itself, and it " +
          "cannot be closed while they exist. They have to be claimed, not left.",
        "Esta cuenta paga la reserva de 2 saldos reclamables que puede reclamar ella misma, y no " +
          "se puede cerrar mientras existan. Hay que reclamarlos, no dejarlos.",
      ],
      [
        "This account pays the reserve of 2 claimable balances in an asset whose issuer does not " +
          "authorize its trustline, and it cannot be closed until they are claimed. Only the " +
          "issuer can make that possible.",
        "Esta cuenta paga la reserva de 2 saldos reclamables en un activo cuyo emisor no " +
          "autoriza su trustline, y no se puede cerrar hasta que se reclamen. Solo el emisor " +
          "puede hacerlo posible.",
      ],
      [
        "This account pays the reserve of 2 claimable balances that it can only claim later, the " +
          "last of them from 2027-01-11 00:00 UTC, and it cannot be closed until they are claimed.",
        "Esta cuenta paga la reserva de 2 saldos reclamables que solo puede reclamar más " +
          "adelante, el último a partir del 2027-01-11 00:00 UTC, y no se puede cerrar hasta que " +
          "se reclamen.",
      ],
    ]);
  });
});

describe("the plan of an account that sponsors balances it can claim", () => {
  const account = (over: Partial<AccountState>): AccountState => ({
    address: ACCOUNT,
    network: "testnet",
    sequence: "100",
    nativeBalanceLumens: "10.0000000",
    dataEntries: [],
    signers: [{ key: ACCOUNT, weight: 1, type: "ed25519_public_key" }],
    thresholds: { low: 0, med: 1, high: 1 },
    numSubEntries: 0,
    numSponsoring: over.sponsoredEntries?.length ?? 0,
    sponsoredBy: null,
    authImmutable: false,
    trustlines: [],
    openOffers: [],
    poolShares: [],
    claimableBalances: [],
    subEntryMismatch: false,
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
    defiPositions: emptyDefiPositionsResult(ACCOUNT),
    defiPositionsWarnings: [],
    ledgerCloseTime: NOW,
    ...over,
  });
  type Answers = Parameters<typeof buildPlan>[4];
  const plan = (over: Partial<AccountState>, answers: Answers = {}): [string[], string[]] => {
    const { steps, blockers } = buildPlan(ALL_ON, account(over), false, false, answers);
    return [
      steps.map((s) => s.type),
      blockers.map((b) => (b.code === CODE ? b.message : String(b.code))),
    ];
  };

  test("the close claims it and then merges, with nothing in the way", () => {
    const held = { sponsoredEntries: sponsored(1), claimableBalances: [balance(1)] };
    expect(plan(held)).toEqual([["CLAIM_BALANCES", "MERGE"], []]);
    expect(plan(held, { [idOf(1)]: "claim" })).toEqual([["CLAIM_BALANCES", "MERGE"], []]);
  });

  test("leaving it behind stops the plan and says to claim it", () => {
    const held = { sponsoredEntries: sponsored(1), claimableBalances: [balance(1)] };
    expect(plan(held, { [idOf(1)]: "forfeit" })[1]).toEqual([ONE_UNCLAIMED]);
  });

  test("one without a trustline goes through once the close adds the line", () => {
    const held = { sponsoredEntries: sponsored(1), claimableBalances: [balance(1, USDC)] };
    expect(plan(held)[1]).toEqual([ONE_UNCLAIMED, "claimable_balance_unclaimable"]);
    expect(plan(held, { [idOf(1)]: "add_trustline_then_claim" })[1]).toEqual([]);
  });

  test("no answer gets past an issuer that does not authorize the trustline", () => {
    const held = {
      sponsoredEntries: sponsored(1, 2),
      claimableBalances: [balance(1), balance(2, USDC)],
      trustlines: [usdcLine(false)],
      numSubEntries: 1,
    };
    for (const answer of [undefined, "add_trustline_then_claim"] as const) {
      expect(plan(held, answer && { [idOf(2)]: answer })[1]).toEqual([
        ONE_NOT_AUTHORIZED,
        "claimable_balance_unclaimable",
      ]);
    }
    expect(plan(held, { [idOf(2)]: "forfeit" })[1]).toEqual([
      ONE_NOT_AUTHORIZED,
      "claimable_balance_forfeited",
    ]);
  });

  test("one in the asset the account issues is claimed without a trustline", () => {
    const held = {
      sponsoredEntries: sponsored(1),
      claimableBalances: [balance(1, `OWN:${ACCOUNT}`)],
    };
    expect(plan(held)).toEqual([["CLAIM_BALANCES", "MERGE"], []]);
  });

  test("a time lock stops the plan whatever the answer, and names its date", () => {
    const held = {
      sponsoredEntries: sponsored(1),
      claimableBalances: [balance(1, "native", from(NOW + 10 * DAY))],
    };
    expect(plan(held)[1]).toEqual([ONE_LATER, "claimable_balance_unclaimable"]);
    expect(plan(held, { [idOf(1)]: "forfeit" })[1]).toEqual([
      ONE_LATER,
      "claimable_balance_forfeited",
    ]);
  });

  test("one somebody else has to claim still stops it, also beside one the close claims", () => {
    expect(plan({ sponsoredEntries: sponsored(1, 2), claimableBalances: [balance(1)] })[1]).toEqual(
      [ONE_BY_OTHERS]
    );
  });

  test("a list that is not whole says nothing about the balances in it", () => {
    expect(
      plan({
        sponsoredEntries: sponsored(1, 2),
        claimableBalances: [balance(1)],
        sponsorshipEnumerationIncomplete: true,
      })[1]
    ).toEqual(["sponsorship_unenumerated"]);
  });
});
