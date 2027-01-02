import { afterEach, expect, mock, spyOn, test, beforeEach } from "bun:test";
import { Keypair, TransactionBuilder, Networks } from "@stellar/stellar-sdk";
import type { AccountState, SponsoredEntry, Trustline } from "@lumenwipe/types";
import { ledgerEntries, ledgerRpcServer, mirrorSnapshot } from "./fixtures/ledger-trustlines";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import * as rpcModule from "@/lib/stellar/rpc";
import { authorizationOf } from "./fixtures/trustline";
import { stubIssuance } from "./fixtures/issuance";
import { stubLedgerConfirmation } from "./fixtures/ledger-confirmation";
import { TX_TIMEOUT_SECONDS } from "@/config/constants";
import { ALL_ON } from "@/config/kill-switches";

beforeEach(() => {
  stubIssuance();
  stubLedgerConfirmation();
  stubLedgerConfirmation();
});

// Regression coverage for the real (money-moving) close builder honoring per-balance
// claimable-balance selections, not just the /close/plan preview (tx-builder/index.ts's
// buildPlan). Before this change, `buildCloseTransactions` claimed every reported claimable
// balance unconditionally, regardless of trustline authorization or user choice.
//
// Drives the real `buildCloseTransactions` with the RPC layer mocked, so no network access.

const SOURCE = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const USDC = `USDC:${ISSUER}`;

function makeState(over: Partial<AccountState> = {}): AccountState {
  return {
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
}

let snapshot: Trustline[] = [];
function accountState(...args: Parameters<typeof makeState>): AccountState {
  const state = makeState(...args);
  snapshot = state.trustlines;
  return state;
}

function balanceId(hexChar: string) {
  return `00000000${hexChar.repeat(64)}`;
}

function claimableBalance(hexChar: string, asset: string, amount = "10.0000000") {
  return {
    id: balanceId(hexChar),
    asset,
    amount,
    claimants: [{ destination: SOURCE, predicate: { type: "unconditional" as const } }],
    sponsor: null,
  };
}

// getLedgerEntries is left unimplemented (rejects) so filterExistingClaimableBalances falls
// back to its documented "keep the full batch" behavior - the "still exists on-chain" filter
// is not what these tests are about.

// The affordability check is patched with spyOn on the real module object, never with
// mock.module: a process-wide module replacement leaks into
// tests/unit/sponsorship-affordability.test.ts depending on file order, since Bun's mock.module
// replaces the module for the whole `bun test` process rather than just this file.
const sponsorshipAffordability = await import("@/lib/stellar/sponsorship-affordability");
afterEach(() => {
  mock.restore();
});

function opsOf(xdr: string) {
  return TransactionBuilder.fromXDR(xdr, Networks.TESTNET).operations;
}

test("buildCloseTransactions › add_trustline_then_claim balance → changeTrust immediately precedes claimClaimableBalance", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(
      SOURCE,
      mirrorSnapshot(SOURCE, () => snapshot)
    )
  );
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");

  const balance = claimableBalance("a", USDC);
  const state = accountState({ claimableBalances: [balance] });

  const result = await buildCloseTransactions(ALL_ON, state, DEST, {}, "testnet", null, {
    [balance.id]: "add_trustline_then_claim",
  });

  expect(result.requiresAnotherCall).toBe(true);
  expect(result.transactions).toHaveLength(1);
  expect(result.transactions[0].covers).toContain("ADD_TRUSTLINE_FOR_CLAIM");
  expect(result.transactions[0].covers).toContain("CLAIM_BALANCES");

  const ops = opsOf(result.transactions[0].xdr);
  expect(ops).toHaveLength(2);
  expect(ops[0].type).toBe("changeTrust");
  expect(ops[1].type).toBe("claimClaimableBalance");
});

test("buildCloseTransactions › forfeited unclaimable balance → excluded from the claim round entirely", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(
      SOURCE,
      mirrorSnapshot(SOURCE, () => snapshot)
    )
  );
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");

  const balance = claimableBalance("b", USDC);
  const state = accountState({ claimableBalances: [balance] });

  const result = await buildCloseTransactions(ALL_ON, state, DEST, {}, "testnet", null, {
    [balance.id]: "forfeit",
  });

  // No claim round is needed - the close proceeds straight to the normal close, which has
  // no other subentries here, so it builds the single-transaction merge.
  expect(result.transactions).toHaveLength(1);
  const ops = opsOf(result.transactions[0].xdr);
  expect(ops.some((o) => o.type === "claimClaimableBalance")).toBe(false);
  expect(ops.some((o) => o.type === "changeTrust")).toBe(false);
});

test("buildCloseTransactions › unresolved unclaimable balance → refused rather than stranded by the merge", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(
      SOURCE,
      mirrorSnapshot(SOURCE, () => snapshot)
    )
  );
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");

  const balance = claimableBalance("c", USDC);
  const state = accountState({ claimableBalances: [balance] });

  await expect(buildCloseTransactions(ALL_ON, state, DEST, {}, "testnet")).rejects.toMatchObject({
    code: "claimable_balance_not_claimable_now",
  });
});

test("buildCloseTransactions › currently-claimable balance defaults to claim when unresolved (opt-out)", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(
      SOURCE,
      mirrorSnapshot(SOURCE, () => snapshot)
    )
  );
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");

  const balance = claimableBalance("d", "native");
  const state = accountState({ claimableBalances: [balance] });

  const result = await buildCloseTransactions(ALL_ON, state, DEST, {}, "testnet");

  expect(result.requiresAnotherCall).toBe(true);
  const ops = opsOf(result.transactions[0].xdr);
  expect(ops.some((o) => o.type === "claimClaimableBalance")).toBe(true);
});

test("buildCloseTransactions › currently-claimable balance explicitly forfeited is excluded", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(
      SOURCE,
      mirrorSnapshot(SOURCE, () => snapshot)
    )
  );
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");

  const balance = claimableBalance("e", "native");
  const state = accountState({ claimableBalances: [balance] });

  const result = await buildCloseTransactions(ALL_ON, state, DEST, {}, "testnet", null, {
    [balance.id]: "forfeit",
  });

  expect(result.transactions).toHaveLength(1);
  const ops = opsOf(result.transactions[0].xdr);
  expect(ops.some((o) => o.type === "claimClaimableBalance")).toBe(false);
});

// Regression coverage for the "live re-read before build" invariant: buildCloseTransactions
// must call assessSponsorshipAffordability itself, immediately before building, rather than
// trusting whatever /close/plan decided minutes earlier - the sponsored owner's on-chain
// reserve state can change in between.
const SPONSORED_ENTRY: SponsoredEntry = {
  kind: "signer",
  owner: ISSUER,
  signerKey: Keypair.random().publicKey(),
};

test("buildCloseTransactions › sponsored entry the live re-read marks revocable → REVOKE_SPONSORSHIP is included", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(
      SOURCE,
      mirrorSnapshot(SOURCE, () => snapshot)
    )
  );
  spyOn(sponsorshipAffordability, "assessSponsorshipAffordability").mockResolvedValue({
    revocable: [SPONSORED_ENTRY],
    unverifiedOwners: [],
    unaffordableOwners: new Map(),
  });
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");

  const state = accountState({ sponsoredEntries: [SPONSORED_ENTRY], numSponsoring: 1 });
  const result = await buildCloseTransactions(ALL_ON, state, DEST, {}, "testnet");

  expect(result.transactions).toHaveLength(1);
  expect(result.transactions[0].covers).toContain("REVOKE_SPONSORSHIP");
  const ops = opsOf(result.transactions[0].xdr);
  expect(ops.some((o) => o.type === "revokeSignerSponsorship")).toBe(true);
});

test("buildCloseTransactions › sponsored entry the live re-read marks unaffordable → refused, nothing built", async () => {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(
      SOURCE,
      mirrorSnapshot(SOURCE, () => snapshot)
    )
  );
  spyOn(sponsorshipAffordability, "assessSponsorshipAffordability").mockResolvedValue({
    revocable: [],
    unverifiedOwners: [],
    unaffordableOwners: new Map([
      [ISSUER, { entries: [SPONSORED_ENTRY], shortfallXlm: "0.5000000" }],
    ]),
  });
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");

  const state = accountState({ sponsoredEntries: [SPONSORED_ENTRY], numSponsoring: 1 });
  await expect(buildCloseTransactions(ALL_ON, state, DEST, {}, "testnet")).rejects.toMatchObject({
    code: "sponsorship_unaffordable",
    status: 422,
  });
});

const TRANSFER_TO = Keypair.random().publicKey();
const XLM = 10_000_000n;

function heldUsdc(balance: string): Trustline {
  return {
    asset: USDC,
    balance,
    ...authorizationOf(true),
    issuer: ISSUER,
    code: "USDC",
    limit: "1000",
  };
}

function useTransferLedger(destinationLimit: bigint): void {
  spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
    ledgerRpcServer(
      SOURCE,
      ledgerEntries({
        [`${SOURCE}|${USDC}`]: { balance: 50n * XLM },
        [`${TRANSFER_TO}|${USDC}`]: { balance: 0n, limit: destinationLimit },
      })
    )
  );
}

async function buildTransferWithClaim(selection: "forfeit" | undefined) {
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");
  const balance = claimableBalance("d", USDC, "60.0000000");
  return buildCloseTransactions(
    ALL_ON,
    accountState({ trustlines: [heldUsdc("50")], claimableBalances: [balance] }),
    DEST,
    { [USDC]: "transfer" },
    "testnet",
    null,
    selection ? { [balance.id]: selection } : {},
    { [USDC]: TRANSFER_TO }
  );
}

test("buildCloseTransactions › a claim that pushes the transfer past the destination limit is refused before the claim round", async () => {
  useTransferLedger(100n * XLM);
  await expect(buildTransferWithClaim(undefined)).rejects.toMatchObject({
    code: "transfer_destination_unusable",
    status: 422,
  });
});

test("buildCloseTransactions › a claim that still fits under the destination limit proceeds to the claim round", async () => {
  useTransferLedger(110n * XLM);
  const result = await buildTransferWithClaim(undefined);
  expect(result.requiresAnotherCall).toBe(true);
  expect(result.transactions[0]!.covers).toContain("CLAIM_BALANCES");
});

test("buildCloseTransactions › a forfeited claim does not count toward the transfer amount", async () => {
  useTransferLedger(60n * XLM);
  const result = await buildTransferWithClaim("forfeit");
  const ops = opsOf(result.transactions[0]!.xdr);
  expect(ops.some((o) => o.type === "claimClaimableBalance")).toBe(false);
  const payment = ops.find((o) => o.type === "payment") as { amount: string };
  expect(payment.amount).toBe("50.0000000");
});

test("buildCloseTransactions › the newest ledger says what can be claimed by now, and when the round expires", async () => {
  useTransferLedger(110n * XLM);
  const { buildCloseTransactions } = await import("@/lib/close-api/build-transactions");
  const opensAt = 1_800_000_000;
  const balance = {
    ...claimableBalance("d", "native"),
    claimants: [
      {
        destination: SOURCE,
        predicate: {
          type: "not" as const,
          predicate: { type: "before_absolute_time" as const, absBeforeEpoch: String(opensAt) },
        },
      },
    ],
  };
  // The account was read before the balance opened, several ledgers ago.
  const state = accountState({
    claimableBalances: [balance],
    ledgerCloseTime: opensAt - 60,
    snapshotLedger: 4_988,
  });
  const latest = { sequence: 5_000, closeTime: String(opensAt + 3_600) };
  const round = {
    look: async () => ({
      sequence: state.sequence,
      ledger: 5_000,
      latest,
      askedAt: Date.now(),
    }),
    issuance: async () => null,
  };
  const { transactions } = await buildCloseTransactions(
    ...([ALL_ON, state, DEST, {}, "testnet", null, {}, {}, {}, {}, {}, false, {}, null] as const),
    round
  );
  expect(transactions[0]!.covers).toContain("CLAIM_BALANCES");
  expect(transactions[0]!.validUntilLedger).toBe(5_000 + TX_TIMEOUT_SECONDS / 5);
});
