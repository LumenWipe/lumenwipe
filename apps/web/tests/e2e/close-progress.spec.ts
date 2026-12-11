import { test, expect, type Locator, type Page } from "@playwright/test";
import {
  Account,
  Asset,
  Claimant,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import {
  enterDestinationAndBegin,
  enterSourceAndAnalyze,
  TESTNET_PLAN_TIMEOUT,
  TESTNET_STEP_TIMEOUT,
  untilDoneWithOneRetry,
} from "./helpers/flow";
import { connectStubWallet, installWalletStub } from "./helpers/wallet-stub";
import { confirmMergeIfShown } from "./helpers/merge";
import { copy, ANY_VALUE, E2E_LOCALE, phrase } from "./helpers/copy";
import { EXECUTE } from "../../lib/i18n/messages/app/execute";
import { DECISIONS } from "../../lib/i18n/messages/app/decisions";

// A close of more than one transaction, signed through the shared wallet stub, watched while it
// runs: the step list and the progress line must follow each transaction, not stay on step 1.
//
// Testnet only, per repo rules. The close really runs: the first transaction confirms, and the
// wallet is then left unanswered on the next one, so the throwaway account stays part closed.

const FRIENDBOT = "https://friendbot.stellar.org";
const HORIZON = "https://horizon-testnet.stellar.org";

async function fund(pub: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT}/?addr=${encodeURIComponent(pub)}`);
  if (!res.ok) throw new Error(`friendbot ${res.status}: ${await res.text()}`);
  for (let i = 0; i < 10; i++) {
    if ((await fetch(`${HORIZON}/accounts/${pub}`)).ok) return;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  throw new Error(`account ${pub} was not indexed in time`);
}

async function submitOps(kp: Keypair, ops: xdr.Operation[]): Promise<void> {
  const account = (await (await fetch(`${HORIZON}/accounts/${kp.publicKey()}`)).json()) as {
    sequence: string;
  };
  const builder = new TransactionBuilder(new Account(kp.publicKey(), account.sequence), {
    fee: "1000",
    networkPassphrase: Networks.TESTNET,
  }).setTimeout(120);
  ops.forEach((op) => builder.addOperation(op));
  const tx = builder.build();
  tx.sign(kp);
  const res = await fetch(`${HORIZON}/transactions`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ tx: tx.toEnvelope().toXdr("base64") }),
  });
  if (!res.ok) throw new Error(`setup transaction failed: ${await res.text()}`);
}

/** The step list on screen: the desktop sidebar at this viewport, the mobile one is hidden. */
function stepList(page: Page): Locator {
  return page.getByRole("list", { name: copy("Plan steps") }).filter({ visible: true });
}

/** Funds an account holding a claimable balance of a throwaway asset, which forces a claim
 *  round before the merge round, and opens /execute for it with the stub wallet connected. */
async function multiTransactionClose(page: Page, owner: Keypair): Promise<void> {
  const issuer = Keypair.random();
  const receiver = Keypair.random();
  await Promise.all([
    fund(owner.publicKey()),
    fund(issuer.publicKey()),
    fund(receiver.publicKey()),
  ]);
  await submitOps(issuer, [
    Operation.createClaimableBalance({
      asset: new Asset("STEP", issuer.publicKey()),
      amount: "5",
      claimants: [new Claimant(owner.publicKey())],
    }),
  ]);

  await enterSourceAndAnalyze(page, owner.publicKey());
  await page
    .getByRole("radio", { name: phrase(DECISIONS, (d) => d.claim.addTrustline, "STEP") })
    .check();
  await page
    .getByRole("radio", {
      name: phrase(DECISIONS, (d) => d.asset.issuer, {
        code: "STEP",
        balance: ANY_VALUE,
        fromExit: false,
      }),
    })
    .check({ timeout: TESTNET_STEP_TIMEOUT });
  await enterDestinationAndBegin(page, receiver.publicKey());
  await connectStubWallet(page);
  await page.getByRole("checkbox").check();
}

/** "Transaction 2 of N: approve in your wallet", with or without "at least" before N. */
function secondApproval(): RegExp {
  const wallet = EXECUTE[E2E_LOCALE].progress.actions.wallet;
  const total = ANY_VALUE as unknown as number;
  const [exact, atLeast] = [false, true].map(
    (open) => phrase(EXECUTE, (e) => e.progress.transaction, 2, total, open, wallet).source
  );
  return new RegExp(`^(?:${exact}|${atLeast})`);
}

test("the step list, progress line and confirmed hash follow each transaction of a multi-transaction close", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const owner = Keypair.random();
  const wallet = await installWalletStub(page, {
    address: owner.publicKey(),
    sign: { kind: "approve", keypair: owner },
  });
  await multiTransactionClose(page, owner);

  await page.getByRole("button", { name: copy(/Sign & execute close/i) }).click();
  await wallet.waitForSignRequest(TESTNET_PLAN_TIMEOUT);
  // The first request was answered when it arrived; the next one is left open.
  wallet.set({ sign: { kind: "never" } });

  const list = stepList(page);
  await expect(list.locator("li").first()).toContainText(copy("Confirmed"), { timeout: 60_000 });
  // The second round is built only now, through the API. A build the service refuses for the
  // moment (a 503 while its data provider is throttled) stops the close saying the service is
  // busy, with a Retry, which re-reads the account and builds the round again.
  const refusal = page.getByRole("alert").filter({ hasText: copy(/busy or not answering/) });
  await untilDoneWithOneRetry({
    step: "second transaction's sign request",
    // The second transaction is the merge: its confirmation comes before the wallet is asked.
    done: async () => {
      await confirmMergeIfShown(page);
      return wallet.signRequests.length === 2;
    },
    refusal,
    retry: page.getByRole("button", { name: copy("Retry"), exact: true }),
    timeout: TESTNET_PLAN_TIMEOUT,
  });

  await expect(page.locator('[role="status"]').filter({ hasText: secondApproval() })).toHaveCount(
    1
  );
  const current = list.locator("li[aria-current='step']");
  await expect(current).toHaveCount(1);
  await expect(current).toContainText(copy("Signing"));
  // The active step moved off the first one, which is confirmed.
  await expect(list.locator("li").first()).not.toHaveAttribute("aria-current", "step");

  // Before the close completes, the confirmed transaction can be checked on the explorer.
  const link = list
    .locator("li")
    .first()
    .getByRole("link", { name: copy(/^View transaction/) });
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  const href = await link.getAttribute("href");
  const hash = /^https:\/\/stellar\.expert\/explorer\/testnet\/tx\/([0-9a-f]{64})$/.exec(
    href ?? ""
  )?.[1];
  expect(hash).toBeDefined();
  await expect(link).toHaveAccessibleName(
    EXECUTE[E2E_LOCALE].sidebar.viewTransaction(`${hash!.slice(0, 6)}…${hash!.slice(-6)}`)
  );
  const onChain = (await (await fetch(`${HORIZON}/transactions/${hash}`)).json()) as {
    successful?: boolean;
    source_account?: string;
  };
  expect(onChain.successful).toBe(true);
  expect(onChain.source_account).toBe(owner.publicKey());
  await expect(page).toHaveURL(/\/testnet\/execute/);
});
