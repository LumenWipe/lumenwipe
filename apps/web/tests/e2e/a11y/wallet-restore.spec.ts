import { expect, test, type Page } from "@playwright/test";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { LocalStorageKeys } from "@creit-tech/stellar-wallets-kit/types";
import { confirmDestinationControl } from "../helpers/destination";
import { enterSourceAndAnalyze, expectSigningPanel, openTestnetHome } from "../helpers/flow";
import { connectStubWallet, installWalletStub, walletConnected } from "../helpers/wallet-stub";
import { installApiFixtures, watchKit } from "./fixtures";

function savedAddress(page: Page): Promise<string | null> {
  return page.evaluate((key) => localStorage.getItem(key), LocalStorageKeys.activeAddress);
}

const NO_KIT = { kitScripts: [], walletConnect: [] };

/** Switches to the secret key and back to the wallet. Only a hydrated page switches, and React
 *  runs its pending mount effects, the saved-session check among them, before it handles a click. */
async function switchToKeyAndBack(page: Page): Promise<void> {
  const key = page.getByPlaceholder("S...");
  for (const [name, keyShown] of [
    ["Use secret key (advanced)", true],
    ["Use a wallet instead", false],
  ] as const) {
    const button = page.getByRole("button", { name, exact: true });
    await expect(async () => {
      await button.click();
      await expect(key).toHaveCount(keyShown ? 1 : 0, { timeout: 1_000 });
    }).toPass();
  }
}

/** Waits for a hydrated form: only one turns a typed address into an enabled analyze button, and
 *  React runs its pending mount effects, the saved-session check among them, before that. */
async function waitForHydratedForm(page: Page): Promise<void> {
  const field = page.getByRole("textbox", { name: "Which account do you want to close?" });
  const analyze = page.getByRole("button", { name: "See what's in my account" });
  await expect(async () => {
    await field.fill(Keypair.random().publicKey());
    await expect(analyze).toBeEnabled({ timeout: 1_000 });
  }).toPass();
  await field.fill("");
}

test("a visitor with no saved wallet loads no wallet kit until choosing to connect", async ({
  page,
}) => {
  const api = await installApiFixtures(page);
  const seen = watchKit(page);
  await openTestnetHome(page);
  await waitForHydratedForm(page);
  seen.mark();
  expect(await seen.beforeMark()).toEqual(NO_KIT);

  await page
    .getByRole("button", { name: /Connect wallet/i })
    .last()
    .click();
  await expect(page.getByText("Varial", { exact: true })).toBeVisible();
  expect(seen.kitScripts.length).toBeGreaterThan(0);
  api.expectAllAnswered();
});

test("a saved wallet session is restored on reload, and forgetting it loads no kit", async ({
  page,
}) => {
  const account = Keypair.random();
  await installWalletStub(page, { address: account.publicKey() });
  const api = await installApiFixtures(page);
  await openTestnetHome(page);
  await connectStubWallet(page);
  expect(await savedAddress(page)).toBe(account.publicKey());

  await page.reload();
  await expect(walletConnected(page)).toBeVisible({ timeout: 30_000 });

  await page.evaluate((key) => localStorage.removeItem(key), LocalStorageKeys.activeAddress);
  // The restored page's kit keeps working after the assertion above, and WalletConnect calls it
  // makes late would land in a watch started on it. Once about:blank has loaded, it is gone.
  await page.goto("about:blank");
  const seen = watchKit(page);
  await page.goto("/testnet");
  await waitForHydratedForm(page);
  seen.mark();
  expect(await seen.beforeMark()).toEqual(NO_KIT);
  await expect(walletConnected(page)).toHaveCount(0);

  await page
    .getByRole("button", { name: /Connect wallet/i })
    .last()
    .click();
  await expect(page.getByText("Varial", { exact: true })).toBeVisible();
  expect(seen.kitScripts.length).toBeGreaterThan(0);
  api.expectAllAnswered();
});

test("the signing page loads no wallet kit until a wallet connects, then signs with it", async ({
  page,
}) => {
  const source = Keypair.random();
  const wallet = await installWalletStub(page, {
    address: source.publicKey(),
    sign: { kind: "approve", keypair: source },
  });
  const api = await installApiFixtures(page);
  const seen = watchKit(page);

  await enterSourceAndAnalyze(page, source.publicKey());
  await page
    .getByPlaceholder(/G\.\.\. \(where to send your XLM\)/)
    .fill(Keypair.random().publicKey());
  await confirmDestinationControl(page);
  await page.getByRole("button", { name: /Review the full plan/i }).click();
  await expect(page).toHaveURL(/\/testnet\/review/);
  await expect(page.getByRole("heading", { level: 1, name: "Review the full plan" })).toBeVisible();
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: /Continue to signing/i }).click();
  await expect(page).toHaveURL(/\/testnet\/execute/);
  await expectSigningPanel(page);
  await switchToKeyAndBack(page);
  seen.mark();
  expect(await seen.beforeMark()).toEqual(NO_KIT);

  await connectStubWallet(page);
  expect(seen.kitScripts.length).toBeGreaterThan(0);
  await page.getByRole("button", { name: /Sign & execute close/i }).click();
  await expect(page).toHaveURL(/\/testnet\/receipt\/[^/?#]+$/);
  expect(wallet.signRequests.map((r) => r.networkPassphrase)).toEqual([Networks.TESTNET]);
  api.expectAllAnswered();
});
