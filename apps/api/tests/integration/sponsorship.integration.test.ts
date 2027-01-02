// Must stay the first import, exactly as in src/main.ts: config/networks.ts reads
// process.env in top-level const initializers at import time. Bun does not auto-load
// .env.local when NODE_ENV=test (which `bun test` sets), so without this the
// Horizon-compatible base URL is "" and enumeration reports incomplete for every
// account regardless of what is really on chain.
import "@/env";
import { test, expect } from "bun:test";
import {
  Keypair,
  TransactionBuilder,
  Networks,
  Operation,
  Asset,
  BASE_FEE,
  Claimant,
  LiquidityPoolAsset,
  LiquidityPoolFeeV18,
  getLiquidityPoolId,
  type xdr,
} from "@stellar/stellar-sdk";
import { ALL_ON } from "@/config/kill-switches";
import { buildCloseTransactions } from "@/lib/close-api/build-transactions";
import { getAccountState } from "@/lib/stellar/account-state";
import { buildPlan } from "@/lib/stellar/tx-builder";
import { assessSponsorshipAffordability } from "@/lib/stellar/sponsorship-affordability";
import { revokeSponsorshipOps } from "@/lib/stellar/tx-builder/sponsorship";
import type { AccountState } from "@lumenwipe/types";
import { testnetHorizon } from "./fixtures/testnet-horizon";

const FRIENDBOT = "https://friendbot.stellar.org";

// The public Soroban RPC testnet endpoint is load-balanced across nodes that lag
// each other and lag Horizon (see the ACCOUNT_VISIBILITY_* comment in
// src/config/constants.ts for the same phenomenon on a different call path). A
// transaction Horizon has already confirmed as successful may briefly read back
// from getAccountState as not-yet-sponsoring (numSponsoring: 0), or even throw
// AccountNotFoundError for an account Horizon already shows as funded, until RPC
// catches up. ~20s of total patience observed sufficient during manual testnet runs.
const ACCOUNT_STATE_POLL_MAX_ATTEMPTS = 8;
const ACCOUNT_STATE_POLL_DELAY_MS = 2500;

// This test funds real testnet accounts and submits a real transaction. The package's
// `test` script scopes itself to tests/unit + tests/e2e, but a bare `bun test` (an easy
// mistake in this repo - CLAUDE.md warns about it) globs **/*.test.ts and would pick
// this up. Only `bun run test:integration` sets the opt-in flag.
// Funds real testnet accounts through friendbot and waits on their transactions, so it takes
// ~30s and depends on a faucet: too slow and too external to gate every pull request on. It runs
// under a second flag, for the nightly job and for running it by hand, while the read-only
// integration tests gate PRs.
const RUN_INTEGRATION =
  !!process.env.LUMENWIPE_RUN_INTEGRATION && !!process.env.LUMENWIPE_INTEGRATION_FUNDED;

async function fund(publicKey: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT}?addr=${publicKey}`);
  if (!res.ok) throw new Error(`friendbot funding failed for ${publicKey}: ${res.status}`);
}

// Retries getAccountState until numSponsoring reflects the just-submitted sponsorship
// (or the attempt cap is hit), absorbing Soroban RPC's ingestion lag. Also retries
// through a transient AccountNotFoundError, which real testnet runs of this test have
// shown RPC can throw for an account Horizon already confirms exists.
async function readAccountStateUntilSponsoring(publicKey: string): Promise<AccountState> {
  let lastState: AccountState | null = null;
  let lastError: unknown;
  for (let attempt = 0; attempt < ACCOUNT_STATE_POLL_MAX_ATTEMPTS; attempt++) {
    try {
      lastState = await getAccountState(publicKey, "testnet");
      if (lastState.numSponsoring >= 1) return lastState;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, ACCOUNT_STATE_POLL_DELAY_MS));
  }
  // Out of attempts: return the last successful read (if any) so the assertions
  // below report the real mismatch, rather than masking it behind a retry error.
  if (lastState) return lastState;
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

// Mirror of readAccountStateUntilSponsoring but for the opposite direction: after a real
// REVOKE_SPONSORSHIP submission, RPC's ingestion lag can still report the trustline as
// sponsored for a few seconds even though Horizon already confirmed the revoke. Polls
// for the specific entry to disappear rather than a flat sleep, same rationale as above.
async function readAccountStateUntilTrustlineNotSponsored(
  publicKey: string,
  owner: string,
  asset: string
): Promise<AccountState> {
  let lastState: AccountState | null = null;
  for (let attempt = 0; attempt < ACCOUNT_STATE_POLL_MAX_ATTEMPTS; attempt++) {
    lastState = await getAccountState(publicKey, "testnet");
    const stillSponsored = lastState.sponsoredEntries.some(
      (entry) => entry.kind === "trustline" && entry.owner === owner && entry.asset === asset
    );
    if (!stillSponsored) return lastState;
    await new Promise((resolve) => setTimeout(resolve, ACCOUNT_STATE_POLL_DELAY_MS));
  }
  // Out of attempts: return the last read so the assertion below reports the real
  // mismatch (e.g. genuinely stuck) rather than masking it behind a retry error.
  return lastState!;
}

test.skipIf(!RUN_INTEGRATION)(
  "getAccountState › reports a real sponsored trustline created on testnet",
  async () => {
    const server = await testnetHorizon();
    const sponsor = Keypair.random();
    const sponsored = Keypair.random();
    const issuer = Keypair.random();

    await Promise.all([
      fund(sponsor.publicKey()),
      fund(sponsored.publicKey()),
      fund(issuer.publicKey()),
    ]);
    const asset = new Asset("LWTEST", issuer.publicKey());

    const sponsorAccount = await server.loadAccount(sponsor.publicKey());
    const tx = new TransactionBuilder(sponsorAccount, {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.beginSponsoringFutureReserves({
          sponsoredId: sponsored.publicKey(),
          source: sponsor.publicKey(),
        })
      )
      .addOperation(Operation.changeTrust({ asset, source: sponsored.publicKey() }))
      .addOperation(Operation.endSponsoringFutureReserves({ source: sponsored.publicKey() }))
      .setTimeout(60)
      .build();
    tx.sign(sponsor);
    tx.sign(sponsored);
    await server.submitTransaction(tx);

    // Soroban RPC indexing lag for the account this test's assertions read through -
    // poll rather than a flat sleep, since observed lag varies run to run.
    const state = await readAccountStateUntilSponsoring(sponsor.publicKey());

    expect(state.numSponsoring).toBe(1);
    expect(state.sponsorshipEnumerationIncomplete).toBe(false);
    expect(state.sponsoredEntries).toContainEqual({
      kind: "trustline",
      owner: sponsored.publicKey(),
      asset: `LWTEST:${issuer.publicKey()}`,
    });
  },
  60000
);

test.skipIf(!RUN_INTEGRATION)(
  "assessSponsorshipAffordability + revokeSponsorshipOps › revoking a real sponsored trustline on testnet clears the sponsorship",
  async () => {
    const server = await testnetHorizon();
    const sponsor = Keypair.random();
    const sponsored = Keypair.random();
    const issuer = Keypair.random();

    await Promise.all([
      fund(sponsor.publicKey()),
      fund(sponsored.publicKey()),
      fund(issuer.publicKey()),
    ]);
    const asset = new Asset("LWTEST2", issuer.publicKey());
    const assetString = `LWTEST2:${issuer.publicKey()}`;

    const sponsorAccount = await server.loadAccount(sponsor.publicKey());
    const setupTx = new TransactionBuilder(sponsorAccount, {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.beginSponsoringFutureReserves({
          sponsoredId: sponsored.publicKey(),
          source: sponsor.publicKey(),
        })
      )
      .addOperation(Operation.changeTrust({ asset, source: sponsored.publicKey() }))
      .addOperation(Operation.endSponsoringFutureReserves({ source: sponsored.publicKey() }))
      .setTimeout(60)
      .build();
    setupTx.sign(sponsor);
    setupTx.sign(sponsored);
    await server.submitTransaction(setupTx);

    const state = await readAccountStateUntilSponsoring(sponsor.publicKey());
    expect(state.sponsoredEntries).toContainEqual({
      kind: "trustline",
      owner: sponsored.publicKey(),
      asset: assetString,
    });

    // This is the function under test (Task 3): re-reads live on-chain reserve state for
    // the sponsored owner and decides whether shifting the reserve back is affordable.
    const affordability = await assessSponsorshipAffordability(
      sponsor.publicKey(),
      state.sponsoredEntries,
      "testnet"
    );
    expect(affordability.revocable).toHaveLength(1);
    expect(affordability.unaffordableOwners.size).toBe(0);

    // This is the function under test (Task 4): builds the real REVOKE_SPONSORSHIP op(s).
    const ops = revokeSponsorshipOps(affordability.revocable);
    expect(ops).toHaveLength(1);

    // Re-load rather than reuse sponsorAccount: its sequence number is stale after
    // submitting setupTx above.
    const freshSponsorAccount = await server.loadAccount(sponsor.publicKey());
    const revokeTx = new TransactionBuilder(freshSponsorAccount, {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(ops[0])
      .setTimeout(60)
      .build();
    revokeTx.sign(sponsor);
    const result = await server.submitTransaction(revokeTx);
    expect(result.successful).toBe(true);

    // Fresh read (not the pre-revoke `state` above, and not readAccountStateUntilSponsoring,
    // which polls FOR numSponsoring >= 1 - the opposite of what should be true now): confirm
    // the sponsored account has absorbed its own reserve and the trustline no longer shows up
    // as sponsored by `sponsor`.
    const after = await readAccountStateUntilTrustlineNotSponsored(
      sponsor.publicKey(),
      sponsored.publicKey(),
      assetString
    );
    expect(after.sponsoredEntries).not.toContainEqual({
      kind: "trustline",
      owner: sponsored.publicKey(),
      asset: assetString,
    });
  },
  120000
);

/** Reads the account until `done` holds, absorbing RPC lagging Horizon in either direction. */
async function readAccountStateUntil(
  publicKey: string,
  done: (state: AccountState) => boolean
): Promise<AccountState> {
  let lastState: AccountState | null = null;
  let lastError: unknown;
  for (let attempt = 0; attempt < ACCOUNT_STATE_POLL_MAX_ATTEMPTS; attempt++) {
    try {
      lastState = await getAccountState(publicKey, "testnet");
      if (done(lastState)) return lastState;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, ACCOUNT_STATE_POLL_DELAY_MS));
  }
  if (lastState) return lastState;
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

test.skipIf(!RUN_INTEGRATION)(
  "every kind of entry sponsored on testnet is listed, and all that can be revoked is revoked at once",
  async () => {
    const server = await testnetHorizon();
    const sponsor = Keypair.random();
    const sponsored = Keypair.random();
    const issuer = Keypair.random();
    const fresh = Keypair.random();
    const signer = Keypair.random();
    const owner = sponsored.publicKey();

    await Promise.all([fund(sponsor.publicKey()), fund(owner), fund(issuer.publicKey())]);
    const asset = new Asset("LWKIND", issuer.publicKey());
    const line = new LiquidityPoolAsset(Asset.native(), asset, LiquidityPoolFeeV18);
    const poolId = Buffer.from(
      getLiquidityPoolId("constant_product", line.getLiquidityPoolParameters())
    ).toString("hex");

    // Horizon names no sponsor for a pool share line or a data entry, so finding those two proves
    // the read of the ledger entries.
    const setupTx = new TransactionBuilder(await server.loadAccount(sponsor.publicKey()), {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.beginSponsoringFutureReserves({ sponsoredId: owner }))
      .addOperation(Operation.changeTrust({ asset, source: owner }))
      .addOperation(Operation.changeTrust({ asset: line, source: owner }))
      .addOperation(Operation.manageData({ name: "odd/name #1?", value: "x", source: owner }))
      .addOperation(
        Operation.setOptions({
          signer: { ed25519PublicKey: signer.publicKey(), weight: 1 },
          source: owner,
        })
      )
      .addOperation(
        Operation.manageSellOffer({
          selling: Asset.native(),
          buying: asset,
          amount: "5",
          price: "1",
          offerId: "0",
          source: owner,
        })
      )
      .addOperation(
        Operation.createClaimableBalance({
          asset: Asset.native(),
          amount: "1",
          claimants: [new Claimant(owner), new Claimant(issuer.publicKey())],
          source: owner,
        })
      )
      .addOperation(Operation.endSponsoringFutureReserves({ source: owner }))
      .addOperation(Operation.beginSponsoringFutureReserves({ sponsoredId: fresh.publicKey() }))
      .addOperation(
        Operation.createAccount({ destination: fresh.publicKey(), startingBalance: "0" })
      )
      .addOperation(Operation.endSponsoringFutureReserves({ source: fresh.publicKey() }))
      .addOperation(Operation.manageData({ name: "own", value: "y", source: owner }))
      .setTimeout(60)
      .build();
    setupTx.sign(sponsor, sponsored, fresh);
    await server.submitTransaction(setupTx);

    const state = await readAccountStateUntil(sponsor.publicKey(), (s) => s.numSponsoring >= 10);
    expect(state.numSponsoring).toBe(10);
    expect(state.sponsorshipEnumerationIncomplete).toBe(false);
    const offer = state.sponsoredEntries.find((entry) => entry.kind === "offer");
    const revocable = [
      { kind: "trustline", owner, asset: `LWKIND:${issuer.publicKey()}` },
      { kind: "signer", owner, signerKey: signer.publicKey() },
      { kind: "offer", owner, offerId: offer?.offerId ?? "not listed" },
      { kind: "pool_share_trustline", owner, poolId },
      { kind: "data_entry", owner, name: "odd/name #1?" },
    ] as const;
    const account = { kind: "account", owner: fresh.publicKey() } as const;
    const balance = { kind: "claimable_balance", balanceId: expect.any(String) };
    expect(state.sponsoredEntries).toHaveLength(7);
    expect(state.sponsoredEntries).toEqual(
      expect.arrayContaining([...revocable, account, balance])
    );

    const affordability = await assessSponsorshipAffordability(
      sponsor.publicKey(),
      state.sponsoredEntries,
      "testnet"
    );
    expect(affordability.unverifiedOwners).toEqual([]);
    expect(affordability.revocable).toHaveLength(5);
    expect(affordability.revocable).toEqual(expect.arrayContaining([...revocable]));
    // It was created with nothing, and its own two base reserves are 1 XLM.
    expect([...affordability.unaffordableOwners]).toEqual([
      [fresh.publicKey(), { entries: [account], shortfallXlm: "1.0000000" }],
    ]);

    const revokeTx = new TransactionBuilder(await server.loadAccount(sponsor.publicKey()), {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    });
    for (const op of revokeSponsorshipOps(affordability.revocable)) revokeTx.addOperation(op);
    const signed = revokeTx.setTimeout(60).build();
    signed.sign(sponsor);
    expect((await server.submitTransaction(signed)).successful).toBe(true);

    const after = await readAccountStateUntil(sponsor.publicKey(), (s) => s.numSponsoring <= 4);
    expect(after.numSponsoring).toBe(4);
    expect(after.sponsorshipEnumerationIncomplete).toBe(false);
    expect(after.sponsoredEntries).toHaveLength(2);
    expect(after.sponsoredEntries).toEqual(expect.arrayContaining([account, balance]));
  },
  120000
);

test.skipIf(!RUN_INTEGRATION)(
  "an account that sponsors claimable balances it can claim closes end to end",
  async () => {
    const server = await testnetHorizon();
    const holder = Keypair.random();
    const destination = Keypair.random();
    const address = holder.publicKey();
    await Promise.all([fund(address), fund(destination.publicKey())]);

    const submit = async (...operations: xdr.Operation[]): Promise<void> => {
      const builder = new TransactionBuilder(await server.loadAccount(address), {
        fee: BASE_FEE,
        networkPassphrase: Networks.TESTNET,
      });
      for (const op of operations) builder.addOperation(op);
      const tx = builder.setTimeout(60).build();
      tx.sign(holder);
      expect((await server.submitTransaction(tx)).successful).toBe(true);
    };
    const signAndSubmit = async (unsigned: string): Promise<void> => {
      const tx = TransactionBuilder.fromXDR(unsigned, Networks.TESTNET);
      tx.sign(holder);
      expect((await server.submitTransaction(tx)).successful).toBe(true);
    };

    // Whoever creates a claimable balance pays its reserve, one for each claimant.
    await submit(
      Operation.createClaimableBalance({
        asset: Asset.native(),
        amount: "3",
        claimants: [new Claimant(address)],
      }),
      Operation.createClaimableBalance({
        asset: Asset.native(),
        amount: "4",
        claimants: [new Claimant(address), new Claimant(destination.publicKey())],
      })
    );
    const before = await readAccountStateUntil(address, (s) => s.numSponsoring >= 3);
    expect(before.numSponsoring).toBe(3);
    expect(before.sponsoredEntries.map((entry) => entry.kind)).toEqual([
      "claimable_balance",
      "claimable_balance",
    ]);

    // The network refuses the merge while they exist.
    const merge = Operation.accountMerge({ destination: destination.publicKey() });
    const refusal = await submit(merge).then(
      () => null,
      (error: { response?: { data?: { extras?: { result_codes?: unknown } } } }) =>
        error.response?.data?.extras?.result_codes
    );
    expect(refusal).toEqual({ transaction: "tx_failed", operations: ["op_is_sponsor"] });

    const ready = await readAccountStateUntil(
      address,
      (s) => s.sequence !== before.sequence && s.claimableBalances.length === 2
    );
    const plan = buildPlan(ALL_ON, ready, false);
    expect(plan.blockers).toEqual([]);
    expect(plan.steps.map((step) => step.type)).toEqual(["CLAIM_BALANCES", "MERGE"]);

    const claims = await buildCloseTransactions(
      ALL_ON,
      ready,
      destination.publicKey(),
      {},
      "testnet"
    );
    expect(claims.requiresAnotherCall).toBe(true);
    expect(claims.transactions.map((t) => t.covers)).toEqual([["CLAIM_BALANCES"]]);
    await signAndSubmit(claims.transactions[0]!.xdr);

    const claimed = await readAccountStateUntil(
      address,
      (s) => s.numSponsoring === 0 && s.claimableBalances.length === 0
    );
    expect(claimed.numSponsoring).toBe(0);
    expect(claimed.sponsoredEntries).toEqual([]);
    const close = await buildCloseTransactions(
      ALL_ON,
      claimed,
      destination.publicKey(),
      {},
      "testnet"
    );
    expect(close.requiresAnotherCall).toBe(false);
    expect(close.transactions).toHaveLength(1);
    await signAndSubmit(close.transactions[0]!.xdr);
    await expect(server.loadAccount(address)).rejects.toBeDefined();
  },
  240000
);
