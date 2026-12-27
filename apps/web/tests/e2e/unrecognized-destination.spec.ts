import { test, expect, type Page } from "@playwright/test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  enterSourceAndAnalyze,
  TESTNET_ANALYZE_TIMEOUT,
  TESTNET_STEP_TIMEOUT,
} from "./helpers/flow";
import { copy } from "./helpers/copy";

// Regression coverage for issue #115: the exchange registry used to fail open. An address it
// did not recognize was treated as a personal wallet, so the close built a direct
// ACCOUNT_MERGE into it. Merging into an exchange deposit address is unrecoverable - exchanges
// credit payments carrying a memo and cannot credit a merge - and it fails silently: the
// transaction succeeds, and the source account no longer exists to investigate from.
//
// The registry holds a curated set of deposit addresses, so absence proves nothing. These tests
// pin the resulting rule: an unrecognized wallet cannot reach execution until the user confirms
// they control it, an exchange we do not recognize cannot reach it at all, and a recognized one
// is never asked.
//
// Testnet only, per repo rules.

const HORIZON = "https://horizon-testnet.stellar.org";
const FRIENDBOT = "https://friendbot.stellar.org";

// A registry entry, so the confirmation must not appear for it. It also requires a memo, which
// is what the destination panel asks for instead.
const REGISTRY_EXCHANGE = "GB5CLRWUCBQ6DFK2LR5ZMWJ7QCVEB3XKMPTQUYCDIYB4DRZJBEW6M26D";

async function fund(pub: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT}/?addr=${encodeURIComponent(pub)}`);
  if (!res.ok) throw new Error(`friendbot ${res.status}: ${await res.text()}`);
}

// friendbot's 200 lands before the account is reliably visible to every read path the app
// hits, so wait for Horizon to see it before driving the UI.
async function waitUntilIndexed(id: string, attempts = 10, delayMs = 1_500): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    // Only a genuine 200 means indexed. Treating any non-404 as success reads a Horizon
    // 429 or 500 as "ready" and pushes the resulting failure onto whatever the spec asserts next.
    const res = await fetch(`${HORIZON}/accounts/${id}`);
    if (res.ok) return;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(`account ${id} was not indexed in time`);
}

// Drives home -> analyze and stops at the destination panel, without entering a destination.
async function reachDestinationStep(page: Page, source: Keypair): Promise<void> {
  await enterSourceAndAnalyze(page, source.publicKey());
  await expect(page.getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/))).toBeVisible({
    timeout: TESTNET_ANALYZE_TIMEOUT,
  });
}

const confirmationCheckbox = (page: Page) =>
  page.getByRole("checkbox", {
    name: copy(/this address is mine and not an exchange/i),
  });

const choose = (page: Page, choice: RegExp) =>
  page.getByRole("radio", { name: copy(choice) }).check();

test("an unrecognized destination blocks execution until control is confirmed", async ({
  page,
}) => {
  test.setTimeout(120_000);

  const source = Keypair.random();
  const destination = Keypair.random();
  await fund(source.publicKey());
  await waitUntilIndexed(source.publicKey());

  await reachDestinationStep(page, source);

  const beginButton = page.getByRole("button", { name: copy(/Review the full plan/i) });
  await choose(page, /My wallet/);
  await page
    .getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/))
    .fill(destination.publicKey());

  // This is the regression: before the fix the flow proceeded with no confirmation at all.
  await expect(confirmationCheckbox(page)).toBeVisible();
  await expect(beginButton).toBeDisabled();

  await confirmationCheckbox(page).check();
  await expect(beginButton).toBeEnabled({ timeout: TESTNET_STEP_TIMEOUT });
});

test("an exchange we do not recognize is never closed into, and the way out is a wallet", async ({
  page,
}) => {
  test.setTimeout(120_000);

  const source = Keypair.random();
  await fund(source.publicKey());
  await waitUntilIndexed(source.publicKey());

  await reachDestinationStep(page, source);

  const beginButton = page.getByRole("button", { name: copy(/Review the full plan/i) });
  const destinationInput = page.getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/));
  await choose(page, /An exchange/);
  await destinationInput.fill(Keypair.random().publicKey());

  await expect(page.getByText(copy(/We don't know this exchange/))).toBeVisible();
  await expect(confirmationCheckbox(page)).toHaveCount(0);
  await expect(beginButton).toBeDisabled();

  await page.getByRole("button", { name: copy("Send to my wallet") }).click();
  await expect(page.getByRole("radio", { name: copy(/My wallet/) })).toBeChecked();
  await expect(destinationInput).toHaveValue("");
});

// The confirmation is recorded against the address it was given for, not as a boolean, so it
// cannot be inherited by a destination the user never vouched for. A boolean would silently
// carry consent from one address to the next - a quieter version of the bug being fixed.
test("editing the destination revokes a confirmation given for the previous address", async ({
  page,
}) => {
  test.setTimeout(120_000);

  const source = Keypair.random();
  const first = Keypair.random();
  const second = Keypair.random();
  await fund(source.publicKey());
  await waitUntilIndexed(source.publicKey());

  await reachDestinationStep(page, source);

  const beginButton = page.getByRole("button", { name: copy(/Review the full plan/i) });
  const destinationInput = page.getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/));

  await choose(page, /My wallet/);
  await destinationInput.fill(first.publicKey());
  await confirmationCheckbox(page).check();
  await expect(beginButton).toBeEnabled({ timeout: TESTNET_STEP_TIMEOUT });

  await destinationInput.fill(second.publicKey());

  await expect(confirmationCheckbox(page)).not.toBeChecked();
  await expect(beginButton).toBeDisabled();
});

test("a registry exchange destination is never asked to confirm control", async ({ page }) => {
  test.setTimeout(120_000);

  const source = Keypair.random();
  await fund(source.publicKey());
  await waitUntilIndexed(source.publicKey());

  await reachDestinationStep(page, source);

  await page.getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/)).fill(REGISTRY_EXCHANGE);

  await expect(page.getByRole("radio", { name: copy(/An exchange/) })).toBeChecked();
  await expect(confirmationCheckbox(page)).toHaveCount(0);
  await expect(page.getByText(copy(/We recognize this address/))).toBeVisible();
  // It asks for the deposit memo instead, which is the registry knowing what this address is.
  await expect(page.getByText(copy(/requires a text memo/i))).toBeVisible();
});
