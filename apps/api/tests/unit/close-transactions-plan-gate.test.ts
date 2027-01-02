import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Account, Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import type { AccountState, AquariusLpPosition, PlanBlocker, Trustline } from "@lumenwipe/types";
import type { OwnedEntry } from "@/lib/stellar/sponsorship";
import { mirrorSnapshot } from "./fixtures/ledger-trustlines";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { stubIssuance } from "./fixtures/issuance";
import { readsNoToken, stubLedgerConfirmation } from "./fixtures/ledger-confirmation";
import * as rpcModule from "@/lib/stellar/rpc";
import { ALL_ON } from "@/config/kill-switches";
import { buildCloseTransactions, planRefusal } from "@/lib/close-api/build-transactions";
import { AccountStateChangedError } from "@/lib/utils/errors";
import { fakeRpcServer } from "../support/rpc-server";
import { latestLedger } from "../support/rpc-fixtures";

// `close/transactions` rebuilds the plan and refuses every blocker except the few it is built
// past on purpose, before any round. Without that, a caller that never read /close/plan got a
// close whose merge fails on chain, after its earlier rounds had already landed.
//
// The affordability read is patched with spyOn on the real module object, never mock.module,
// which would replace the module for the whole `bun test` process and leak into other files.

const SOURCE = Keypair.random().publicKey();
const OWNER = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const USDC = `USDC:${ISSUER}`;
const SPONSORED: OwnedEntry = { kind: "trustline", owner: OWNER, asset: USDC };

const sponsorshipAffordability = await import("@/lib/stellar/sponsorship-affordability");

beforeEach(() => {
  stubIssuance();
  stubLedgerConfirmation();
});

afterEach(() => {
  mock.restore();
});

let snapshot: Trustline[] = [];
function state(over: Partial<AccountState> = {}): AccountState {
  const s: AccountState = {
    address: SOURCE,
    network: "testnet",
    sequence: "100",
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
  snapshot = s.trustlines;
  return s;
}

function stubRpc(): void {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    fakeRpcServer({
      getAccount: () => Promise.resolve(new Account(SOURCE, "100")),
      getLatestLedger: () => Promise.resolve(latestLedger(1000)),
      getLedgerEntries: mirrorSnapshot(SOURCE, () => snapshot),
    })
  );
}

function unaffordable() {
  return spyOn(sponsorshipAffordability, "assessSponsorshipAffordability").mockResolvedValue({
    revocable: [],
    unverifiedOwners: [],
    unaffordableOwners: new Map([[OWNER, { entries: [SPONSORED], shortfallXlm: "1.0000000" }]]),
  });
}

function usdcBalance(hexChar: string) {
  return {
    id: `00000000${hexChar.repeat(64)}`,
    asset: USDC,
    amount: "10.0000000",
    claimants: [{ destination: SOURCE, predicate: { type: "unconditional" as const } }],
    sponsor: null,
  };
}

describe("close/transactions refuses a plan blocker the merge cannot get past", () => {
  const cases: Array<[string, () => AccountState]> = [
    ["account_auth_immutable", () => state({ authImmutable: true })],
    [
      "sponsorship_unenumerated",
      () => state({ numSponsoring: 2, sponsorshipEnumerationIncomplete: true }),
    ],
    [
      "sponsorship_claimable_balance_unrevocable",
      () =>
        state({
          numSponsoring: 1,
          sponsoredEntries: [{ kind: "claimable_balance", balanceId: "00".repeat(36) }],
        }),
    ],
    [
      "liquidity_pool_shares_held",
      () =>
        state({
          numSubEntries: 2,
          poolShares: [{ poolId: "a".repeat(64), balance: "1.0000000", pool: null }],
        }),
    ],
    ["subentries_unenumerated", () => state({ numSubEntries: 3, subEntryMismatch: true })],
    // The claim round refuses both of these too; the gate refuses them before any round.
    [
      "claimable_balance_reserve_short",
      () => state({ nativeBalanceLumens: "1.0000000", claimableBalances: [usdcBalance("a")] }),
    ],
    ["claimable_balances_too_many", () => state({ claimableBalancesMore: true })],
  ];

  for (const [code, make] of cases) {
    test(`${code} is refused with its own code`, async () => {
      stubRpc();
      const s = make();
      const selections = Object.fromEntries(
        s.claimableBalances.map((b) => [b.id, "add_trustline_then_claim" as const])
      );
      await expect(
        buildCloseTransactions(ALL_ON, s, DEST, {}, "testnet", null, selections)
      ).rejects.toMatchObject({ code, status: 422 });
    });
  }

  test("sponsorship_unaffordable is refused with its own code", async () => {
    stubRpc();
    const read = unaffordable();
    await expect(
      buildCloseTransactions(
        ALL_ON,
        state({ numSponsoring: 1, sponsoredEntries: [SPONSORED] }),
        DEST,
        {},
        "testnet"
      )
    ).rejects.toMatchObject({ code: "sponsorship_unaffordable", status: 422 });
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("an unaffordable sponsorship refuses the signer normalization round ahead of the close", async () => {
    stubRpc();
    unaffordable();
    const cosigner = Keypair.random().publicKey();
    const s = state({
      numSponsoring: 1,
      numSubEntries: 1,
      sponsoredEntries: [SPONSORED],
      signers: [
        { key: SOURCE, weight: 1, type: "ed25519_public_key" },
        { key: cosigner, weight: 1, type: "ed25519_public_key" },
      ],
      thresholds: { low: 2, med: 2, high: 2 },
    });
    await expect(buildCloseTransactions(ALL_ON, s, DEST, {}, "testnet")).rejects.toMatchObject({
      code: "sponsorship_unaffordable",
    });
  });

  test("an unaffordable sponsorship refuses the claim round ahead of the close", async () => {
    stubRpc();
    unaffordable();
    const balance = usdcBalance("b");
    const s = state({
      numSponsoring: 1,
      sponsoredEntries: [SPONSORED],
      claimableBalances: [balance],
    });
    await expect(
      buildCloseTransactions(ALL_ON, s, DEST, {}, "testnet", null, {
        [balance.id]: "add_trustline_then_claim",
      })
    ).rejects.toMatchObject({ code: "sponsorship_unaffordable" });
  });
});

describe("close/transactions and a position with no exit", () => {
  const pool = (contractAddress: string, poolType: "stable" | "concentrated") =>
    ({
      protocol: "aquarius",
      positionType: "lp",
      contractAddress,
      shareAmount: "7",
      usdValue: null,
      poolType,
    }) satisfies AquariusLpPosition;
  // Sorted first, so its exit would be the round built ahead of the refusal.
  const SHARES = pool("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4", "stable");
  const RANGES = pool("CAIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRDB3V", "concentrated");
  const cosigner = { key: OWNER, weight: 1, type: "ed25519_public_key" as const };
  const holding = (positions: AquariusLpPosition[], over: Partial<AccountState> = {}) =>
    state({ defiPositions: { ...emptyDefiPositionsResult(SOURCE), positions }, ...over });

  function build(account: AccountState, leaveBehind = new Set<string>()) {
    stubRpc();
    const runExitAdapter = mock(() => Promise.reject(new Error("an exit was asked for")));
    const deps = { runExitAdapter, leaveBehind };
    const result = buildCloseTransactions(
      ALL_ON,
      account,
      DEST,
      {},
      "testnet",
      null,
      {},
      {},
      deps,
      { readAgain: readsNoToken }
    );
    return { result, runExitAdapter };
  }

  test("nothing is built ahead of it: no signer round, and no exit of another position", async () => {
    const multisig = holding([RANGES], {
      numSubEntries: 1,
      signers: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }, cosigner],
      thresholds: { low: 2, med: 2, high: 2 },
    });
    for (const account of [multisig, holding([SHARES, RANGES])]) {
      const { result, runExitAdapter } = build(account);
      await expect(result).rejects.toMatchObject({ code: "defi_exit_unsupported", status: 422 });
      expect(runExitAdapter).not.toHaveBeenCalled();
    }
  });

  test("once the user leaves it behind, the close goes on to the merge", async () => {
    const { result } = build(holding([RANGES]), new Set([RANGES.contractAddress]));
    const types = (await result).transactions.flatMap((t) =>
      TransactionBuilder.fromXDR(t.xdr, Networks.TESTNET).operations.map((op) => op.type)
    );
    expect(types).toEqual(["accountMerge"]);
  });
});

describe("close/transactions and a sponsored account that could not be read", () => {
  const sponsoring = () => state({ numSponsoring: 1, sponsoredEntries: [SPONSORED] });

  test("the failed read refuses the build with sponsorship_unverified", async () => {
    stubRpc();
    spyOn(sponsorshipAffordability, "assessSponsorshipAffordability").mockResolvedValue({
      revocable: [],
      unaffordableOwners: new Map(),
      unverifiedOwners: [OWNER],
    });
    await expect(
      buildCloseTransactions(ALL_ON, sponsoring(), DEST, {}, "testnet")
    ).rejects.toMatchObject({ code: "sponsorship_unverified", status: 422 });
  });

  test("a successful read of the same state builds the revoke and the merge", async () => {
    stubRpc();
    spyOn(sponsorshipAffordability, "assessSponsorshipAffordability").mockResolvedValue({
      revocable: [SPONSORED],
      unaffordableOwners: new Map(),
      unverifiedOwners: [],
    });
    const result = await buildCloseTransactions(ALL_ON, sponsoring(), DEST, {}, "testnet");
    const types = result.transactions.flatMap((t) =>
      TransactionBuilder.fromXDR(t.xdr, Networks.TESTNET).operations.map((op) => op.type)
    );
    expect(types).toContain("revokeTrustlineSponsorship");
    expect(types).toContain("accountMerge");
  });
});

// The lists and the account are read one after the other, and the ledger moves in between.
describe("close/transactions and a sponsorship no list showed", () => {
  const revokes = (...revocable: OwnedEntry[]) =>
    spyOn(sponsorshipAffordability, "assessSponsorshipAffordability").mockResolvedValue({
      revocable,
      unaffordableOwners: new Map(),
      unverifiedOwners: [],
    });
  const cases: Array<[string, number, Parameters<typeof revokes>]> = [
    ["nothing to revoke, and the account still sponsors one", 1, []],
    ["one to revoke, and the account sponsors two", 2, [SPONSORED]],
    ["one to revoke, and the account sponsors none any more", 0, [SPONSORED]],
  ];
  for (const [name, numSponsoring, revocable] of cases) {
    test(`no merge is built: ${name}`, async () => {
      stubRpc();
      revokes(...revocable);
      const held = state({ numSponsoring, sponsoredEntries: [SPONSORED] });
      await expect(
        buildCloseTransactions(ALL_ON, held, DEST, {}, "testnet")
      ).rejects.toBeInstanceOf(AccountStateChangedError);
    });
  }

  test("a pool share line counts for the two reserves it costs", async () => {
    stubRpc();
    const poolLine = {
      kind: "pool_share_trustline",
      owner: OWNER,
      poolId: "ab".repeat(32),
    } as const;
    revokes(SPONSORED, poolLine);
    const held = state({ numSponsoring: 3, sponsoredEntries: [SPONSORED, poolLine] });
    const result = await buildCloseTransactions(ALL_ON, held, DEST, {}, "testnet");
    expect(result.transactions.flatMap((t) => t.intent.operations.map((o) => o.type))).toEqual([
      "revoke_sponsorship",
      "revoke_sponsorship",
      "account_merge",
    ]);
  });
});

describe("close/transactions and a claimable balance the account sponsors itself", () => {
  const LINE: Trustline = {
    asset: USDC,
    balance: "0.0000000",
    authorized: true,
    authorization: "authorized",
    clawbackEnabled: false,
    issuer: ISSUER,
    code: "USDC",
  };
  const own = { ...usdcBalance("e"), sponsor: SOURCE };
  const sponsoring = (...ids: string[]) =>
    state({
      numSubEntries: 1,
      numSponsoring: ids.length,
      trustlines: [LINE],
      claimableBalances: [own],
      sponsoredEntries: ids.map((balanceId) => ({ kind: "claimable_balance", balanceId })),
    });

  test("the first round claims it, which is what ends the sponsorship", async () => {
    stubRpc();
    const result = await buildCloseTransactions(ALL_ON, sponsoring(own.id), DEST, {}, "testnet");
    const types = result.transactions.flatMap((t) =>
      TransactionBuilder.fromXDR(t.xdr, Networks.TESTNET).operations.map((op) => op.type)
    );
    expect(types).toEqual(["claimClaimableBalance"]);
    expect(result.requiresAnotherCall).toBe(true);
  });

  test("leaving it behind is refused before any round", async () => {
    stubRpc();
    await expect(
      buildCloseTransactions(ALL_ON, sponsoring(own.id), DEST, {}, "testnet", null, {
        [own.id]: "forfeit",
      })
    ).rejects.toMatchObject({ code: "sponsorship_claimable_balance_unrevocable", status: 422 });
  });

  test("nothing is claimed while the account sponsors one that somebody else has to claim", async () => {
    stubRpc();
    await expect(
      buildCloseTransactions(ALL_ON, sponsoring(own.id, usdcBalance("f").id), DEST, {}, "testnet")
    ).rejects.toMatchObject({ code: "sponsorship_claimable_balance_unrevocable", status: 422 });
  });
});

describe("close/transactions builds past the blockers it allows", () => {
  test("a forfeited claimable balance still closes the account", async () => {
    stubRpc();
    const balance = usdcBalance("c");
    const result = await buildCloseTransactions(
      ALL_ON,
      state({ claimableBalances: [balance] }),
      DEST,
      {},
      "testnet",
      null,
      { [balance.id]: "forfeit" }
    );
    const ops = TransactionBuilder.fromXDR(
      result.transactions[0]!.xdr,
      Networks.TESTNET
    ).operations;
    expect(ops.some((op) => op.type === "accountMerge")).toBe(true);
  });
});

describe("planRefusal", () => {
  const refusalOf = (blockers: PlanBlocker[]) => {
    const refusal = planRefusal(blockers);
    return refusal && { code: refusal.code, status: refusal.status, message: refusal.message };
  };

  test("passes the blockers the close is built past", () => {
    expect(
      refusalOf([
        { code: "claimable_balance_forfeited", message: "forfeit" },
        { code: "defi_position_left_behind", message: "left" },
        { code: "close_fee_balance_short", message: "fees" },
        { code: "defi_positions_unconfirmed_no_trustlines", message: "a" },
        { code: "defi_positions_unconfirmed_but_detected", message: "b" },
        { code: "defi_positions_unconfirmed_user_verified", message: "c" },
      ])
    ).toBeNull();
  });

  test("refuses a registered code under that code", () => {
    expect(refusalOf([{ code: "sponsorship_unaffordable", message: "short" }])).toEqual({
      code: "sponsorship_unaffordable",
      status: 422,
      message: "short",
    });
  });

  test("refuses an unclaimable balance under the claim round's code", () => {
    expect(refusalOf([{ code: "claimable_balance_unclaimable", message: "m" }])?.code).toBe(
      "claimable_balance_not_claimable_now"
    );
  });

  test("fails closed on a blocker without a code", () => {
    expect(refusalOf([{ message: "new blocker" }])).toEqual({
      code: "unprocessable_entity",
      status: 422,
      message: "new blocker",
    });
  });

  test("fails closed on a code the registry does not know", () => {
    expect(refusalOf([{ code: "some_future_blocker", message: "new" }])).toEqual({
      code: "unprocessable_entity",
      status: 422,
      message: "new",
    });
  });

  test("refuses the first blocker it cannot pass, after any it can", () => {
    expect(
      refusalOf([
        { code: "claimable_balance_forfeited", message: "forfeit" },
        { code: "account_auth_immutable", message: "immutable" },
      ])?.code
    ).toBe("account_auth_immutable");
  });
});
