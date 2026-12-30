import { test, expect, type Page } from "@playwright/test";
import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { confirmDestinationControl } from "./helpers/destination";
import {
  BUSY_RETRY_WAIT,
  enterSourceAddress,
  openTestnetHome,
  TESTNET_ANALYZE_TIMEOUT,
  TESTNET_PLAN_TIMEOUT,
  TESTNET_STEP_TIMEOUT,
} from "./helpers/flow";
import { copy, apiCopy } from "./helpers/copy";
import { HORIZON } from "./helpers/horizon";

// Regression coverage for issue #73: "Review the full plan" must land on the whole-plan review
// gate (/review), not skip straight into /execute, and nothing may be persisted to a
// resumable session until the user explicitly confirms on that page.
//
// Testnet only, per repo rules.

const FRIENDBOT = "https://friendbot.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const BASE_FEE = "1000";

async function fund(pub: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT}/?addr=${encodeURIComponent(pub)}`);
  if (!res.ok) throw new Error(`friendbot ${res.status}: ${await res.text()}`);
}

async function loadSequence(id: string): Promise<string> {
  const res = await fetch(`${HORIZON}/accounts/${id}`);
  if (!res.ok) throw new Error(`load account ${id}: ${res.status}`);
  return ((await res.json()) as { sequence: string }).sequence;
}

async function submitOps(
  kp: Keypair,
  ops: ReturnType<typeof Operation.manageData>[]
): Promise<void> {
  const builder = new TransactionBuilder(
    new Account(kp.publicKey(), await loadSequence(kp.publicKey())),
    { fee: BASE_FEE, networkPassphrase: PASSPHRASE }
  ).setTimeout(120);
  ops.forEach((op) => builder.addOperation(op));
  const tx = builder.build();
  tx.sign(kp);
  const res = await fetch(`${HORIZON}/transactions`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ tx: tx.toEnvelope().toXdr("base64") }),
  });
  const body = (await res.json()) as { successful?: boolean; extras?: { result_codes?: unknown } };
  if (!res.ok || !body.successful) {
    throw new Error(`tx failed: ${JSON.stringify(body.extras?.result_codes ?? body)}`);
  }
}

async function accountExists(id: string): Promise<boolean> {
  const res = await fetch(`${HORIZON}/accounts/${id}`);
  return res.status !== 404;
}

// Same indexing-lag class as waitUntilIndexed below, one level deeper: the account can be
// visible before a manageData op submitted a moment ago is reflected in its data map, so
// asserting on the resulting REMOVE_DATA_ENTRIES group can race the read the app itself makes.
async function waitUntilDataEntryIndexed(
  id: string,
  name: string,
  attempts = 10,
  delayMs = 1_500
): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    const res = await fetch(`${HORIZON}/accounts/${id}`);
    if (res.ok) {
      const account = (await res.json()) as { data?: Record<string, string> };
      if (account.data?.[name] !== undefined) return;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(`data entry ${name} was not indexed in time`);
}

// friendbot's 200 response lands before the account is reliably visible to every read
// path the app hits (RPC, stellar.expert); wait for Horizon to see it before driving
// the UI, or "See what's in my account" can 404 on an account that funded a moment ago.
async function waitUntilIndexed(id: string, attempts = 10, delayMs = 1_500): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (await accountExists(id)) return;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(`account ${id} was not indexed in time`);
}

// Drives home -> analyze -> fills destination -> clicks "Review the full plan", stopping the
// instant navigation happens - never confirms the review page.
async function reachReviewWithoutConfirming(
  page: Page,
  source: Keypair,
  destination: string
): Promise<void> {
  await openTestnetHome(page);

  await enterSourceAddress(page, source.publicKey());
  const analyzeButton = page.getByRole("button", { name: copy("See what's in my account") });
  await expect(analyzeButton).toBeEnabled();
  await analyzeButton.click();
  await expect(page).toHaveURL(/\/testnet\/analyze/, { timeout: 30_000 });

  const beginButton = page.getByRole("button", { name: copy(/Review the full plan/i) });
  // The destination field is on screen from the start; the button unlocks once every item is decided.
  await expect(page.getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/))).toBeVisible({
    timeout: TESTNET_ANALYZE_TIMEOUT,
  });
  await page.getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/)).fill(destination);
  await confirmDestinationControl(page);
  await expect(beginButton).toBeEnabled({ timeout: TESTNET_PLAN_TIMEOUT });
  await beginButton.click();
}

test("begin execution lands on the review gate, not directly on execute", async ({ page }) => {
  test.setTimeout(120_000 + BUSY_RETRY_WAIT);

  const source = Keypair.random();
  const destination = Keypair.random();
  await fund(source.publicKey());
  await fund(destination.publicKey());
  await waitUntilIndexed(source.publicKey());
  await submitOps(source, [Operation.manageData({ name: "lw-e2e-review", value: "1" })]);
  await waitUntilDataEntryIndexed(source.publicKey(), "lw-e2e-review");

  await reachReviewWithoutConfirming(page, source, destination.publicKey());

  await expect(page).toHaveURL(/\/testnet\/review/, { timeout: TESTNET_PLAN_TIMEOUT });
  await expect(page.getByRole("heading", { name: copy(/Review the full plan/i) })).toBeVisible({
    timeout: TESTNET_STEP_TIMEOUT,
  });
  const proceedButton = page.getByRole("button", {
    name: copy(/Continue to signing/i),
  });
  await expect(proceedButton).toBeVisible();

  // Renders the resolved destination (it appears in more than one summary card, so assert
  // presence rather than a single strict-mode match) and the plan as an ordered list of every
  // step, nothing folded away - not a generic "N steps" summary. This account's plan has exactly
  // a REMOVE_DATA_ENTRIES step (from the manageData op above) and then the trailing MERGE step.
  await expect(
    page.getByText(new RegExp(destination.publicKey().slice(0, 8))).first()
  ).toBeVisible();
  const planSteps = page.getByTestId("plan-step");
  await expect(planSteps).toHaveCount(2);
  await expect(planSteps.nth(0)).toContainText(
    apiCopy({ en: "Remove data entries", es: "Quitar las data entries" })
  );
  await expect(planSteps.nth(1)).toContainText(
    apiCopy({ en: "Merge account", es: "Hacer el merge de la cuenta" })
  );

  // Execution must not be reachable before the explicit acknowledgment is checked.
  await expect(proceedButton).toBeDisabled();
  await page.getByRole("checkbox").check();
  await expect(proceedButton).toBeEnabled();

  // The account was never touched - the gate is client-side and read-only.
  expect(await accountExists(source.publicKey())).toBe(true);
});

test("back to analyze preserves the entered destination without discarding it", async ({
  page,
}) => {
  test.setTimeout(120_000 + BUSY_RETRY_WAIT);

  const source = Keypair.random();
  const destination = Keypair.random();
  await fund(source.publicKey());
  await fund(destination.publicKey());
  await waitUntilIndexed(source.publicKey());
  await submitOps(source, [Operation.manageData({ name: "lw-e2e-review-back", value: "1" })]);

  await reachReviewWithoutConfirming(page, source, destination.publicKey());
  await expect(page).toHaveURL(/\/testnet\/review/, { timeout: TESTNET_PLAN_TIMEOUT });

  await page.getByRole("button", { name: copy(/Back to analyze/i) }).click();

  await expect(page).toHaveURL(/\/testnet\/analyze/);
  // /analyze re-runs the account analysis on mount, so give it the same headroom the other
  // specs give the initial visit before asserting the pre-filled destination.
  const destinationInput = page.getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/));
  await expect(destinationInput).toBeVisible({ timeout: TESTNET_ANALYZE_TIMEOUT });
  await expect(destinationInput).toHaveValue(destination.publicKey());
});

test("a reload on the review gate rebuilds the plan through analyze with the choices kept", async ({
  page,
}) => {
  test.setTimeout(150_000 + BUSY_RETRY_WAIT);

  const source = Keypair.random();
  const destination = Keypair.random();
  await fund(source.publicKey());
  await fund(destination.publicKey());
  await waitUntilIndexed(source.publicKey());
  await submitOps(source, [Operation.manageData({ name: "lw-e2e-review-reload", value: "1" })]);
  await waitUntilDataEntryIndexed(source.publicKey(), "lw-e2e-review-reload");

  await reachReviewWithoutConfirming(page, source, destination.publicKey());
  await expect(page).toHaveURL(/\/testnet\/review/, { timeout: TESTNET_PLAN_TIMEOUT });

  await page.reload();

  await expect(page).toHaveURL(new RegExp(`/testnet/analyze\\?source=${source.publicKey()}`), {
    timeout: 30_000,
  });
  await expect(
    page.getByText(copy(/Your choices for this account were kept in this tab/))
  ).toBeVisible({
    timeout: 30_000,
  });
  const destinationInput = page.getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/));
  await expect(destinationInput).toHaveValue(destination.publicKey(), { timeout: 30_000 });

  // The restored acknowledgement is for this very destination, so the plan can be reviewed again
  // without asking for it twice - and only through the review gate.
  const beginButton = page.getByRole("button", { name: copy(/Review the full plan/i) });
  await expect(beginButton).toBeEnabled({ timeout: TESTNET_PLAN_TIMEOUT });
  await beginButton.click();
  await expect(page).toHaveURL(/\/testnet\/review/, { timeout: TESTNET_PLAN_TIMEOUT });
  await expect(page.getByRole("heading", { name: copy(/Review the full plan/i) })).toBeVisible({
    timeout: TESTNET_STEP_TIMEOUT,
  });
  expect(await accountExists(source.publicKey())).toBe(true);
});

test("no resumable session is persisted while sitting on the review gate", async ({ page }) => {
  test.setTimeout(120_000 + BUSY_RETRY_WAIT);

  const source = Keypair.random();
  const destination = Keypair.random();
  await fund(source.publicKey());
  await fund(destination.publicKey());
  await waitUntilIndexed(source.publicKey());
  await submitOps(source, [Operation.manageData({ name: "lw-e2e-review-2", value: "1" })]);

  await reachReviewWithoutConfirming(page, source, destination.publicKey());
  await expect(page).toHaveURL(/\/testnet\/review/, { timeout: TESTNET_PLAN_TIMEOUT });

  // Simulate closing the tab before confirming, then reopening at home - where the
  // resumable-session recovery banner actually renders (not on /analyze).
  await page.goto("/testnet");

  await expect(page.getByText(copy(/A close you started is saved/i))).toHaveCount(0);
});
