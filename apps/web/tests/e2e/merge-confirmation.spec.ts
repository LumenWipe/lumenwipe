import { expect, test, type Page } from "@playwright/test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  CLOSE_FINISHED_URL,
  enterDestinationAndBegin,
  enterSecretKey,
  enterSourceAndAnalyze,
  expectSigningPanel,
} from "./helpers/flow";
import { askAboutMerges, confirmMerge, mergeDialog } from "./helpers/merge";
import { copy } from "./helpers/copy";

const FRIENDBOT = "https://friendbot.stellar.org";
const HORIZON = "https://horizon-testnet.stellar.org";
/** The registry's testnet stand-in exchange: relay route, id memo. */
const TESTNET_EXCHANGE = "GB4VXLVR2DDIJUPVVY74QVPEIHINBMMXO6WUY67JUEYO42LQSDS5IMKW";

async function fund(address: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT}/?addr=${encodeURIComponent(address)}`);
  if (!res.ok) throw new Error(`friendbot ${res.status}: ${await res.text()}`);
}

async function accountExists(address: string): Promise<boolean> {
  const res = await fetch(`${HORIZON}/accounts/${address}`);
  return res.ok;
}

interface HorizonOperation {
  type: string;
  account?: string;
  into?: string;
  to?: string;
  from?: string;
  amount?: string;
  asset_type?: string;
}

async function operationsOf(hash: string): Promise<HorizonOperation[]> {
  const res = await fetch(`${HORIZON}/transactions/${hash}/operations?limit=20`);
  if (!res.ok) throw new Error(`horizon ${res.status} for ${hash}`);
  const body = (await res.json()) as { _embedded: { records: HorizonOperation[] } };
  return body._embedded.records;
}

/** The transaction the finished screen links to as the one that credited the destination. */
async function creditedHash(page: Page): Promise<string> {
  const link = page.getByTestId("credited").getByRole("link");
  await expect(link).toHaveCount(1);
  const href = (await link.getAttribute("href")) ?? "";
  const hash = /[0-9a-f]{64}/i.exec(href)?.[0];
  expect(hash, `a transaction hash in ${href}`).toBeTruthy();
  return hash!.toLowerCase();
}

/** Signs with the source's key; the merge confirmation is left to the spec. */
async function pressSign(page: Page, source: Keypair, keyFirst: boolean): Promise<void> {
  if (keyFirst) {
    await expectSigningPanel(page);
    await enterSecretKey(page, source.secret());
    await page.getByRole("checkbox").check();
  }
  const sign = page.getByRole("button", { name: copy(/Sign & execute close/i) });
  await expect(sign).toBeEnabled();
  await sign.click();
}

test("wallet variant: cancelling the merge confirmation sends nothing, and the close completes through it", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const source = Keypair.random();
  const destination = Keypair.random();
  await Promise.all([fund(source.publicKey()), fund(destination.publicKey())]);

  await enterSourceAndAnalyze(page, source.publicKey());
  await askAboutMerges(page);
  await enterDestinationAndBegin(page, destination.publicKey());

  await pressSign(page, source, true);
  const dialog = mergeDialog(page);
  await expect(dialog).toBeVisible({ timeout: 90_000 });
  await expect(dialog).toContainText(source.publicKey());
  await expect(dialog).toContainText(destination.publicKey());
  await dialog.getByRole("button", { name: copy("Cancel") }).click();
  await expect(dialog).toBeHidden();
  expect(await accountExists(source.publicKey()), "nothing was sent").toBe(true);

  await pressSign(page, source, false);
  await confirmMerge(page);
  await expect(page).toHaveURL(CLOSE_FINISHED_URL, { timeout: 90_000 });
  expect(await accountExists(source.publicKey())).toBe(false);

  const ops = await operationsOf(await creditedHash(page));
  expect(ops).toContainEqual(
    expect.objectContaining({
      type: "account_merge",
      account: source.publicKey(),
      into: destination.publicKey(),
    })
  );
});

test("exchange variant: the finished screen links to the payment that credited the exchange, for the amount shown", async ({
  page,
  request,
}) => {
  test.setTimeout(240_000);
  // The relay co-signs only where the API has a relay key for testnet; elsewhere this close is
  // refused before anything is built, which other specs cover.
  const check = await request.get(`/api/testnet/mediator/check/${TESTNET_EXCHANGE}`);
  const relay = check.ok() ? ((await check.json()) as { available?: boolean }) : null;
  test.skip(relay?.available !== true, "no relay key configured for testnet in this API");

  const source = Keypair.random();
  await fund(source.publicKey());
  const memo = String(Math.floor(Math.random() * 1_000_000_000) + 1);

  await enterSourceAndAnalyze(page, source.publicKey());
  await askAboutMerges(page);
  await page.getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/)).fill(TESTNET_EXCHANGE);
  await page.getByPlaceholder(copy("Enter numeric ID")).fill(memo);
  await page.getByRole("button", { name: copy(/Review the full plan/i) }).click();
  await expect(page).toHaveURL(/\/testnet\/review/, { timeout: 90_000 });
  await expect(page.getByTestId("review-hero").getByTestId("memo-line")).toContainText(memo);
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: copy(/Continue to signing/i) }).click();
  await expect(page).toHaveURL(/\/testnet\/execute/, { timeout: 90_000 });

  await pressSign(page, source, true);
  await expect(mergeDialog(page)).toContainText(memo, { timeout: 90_000 });
  await confirmMerge(page);
  await expect(page).toHaveURL(CLOSE_FINISHED_URL, { timeout: 90_000 });

  const shown = await page.getByText(copy(/Received [\d.,]+ XLM/)).textContent();
  const amount = /([\d.,]+) XLM/.exec(shown ?? "")?.[1]?.replace(/,/g, "");
  const ops = await operationsOf(await creditedHash(page));
  const payment = ops.find((op) => op.type === "payment" && op.to === TESTNET_EXCHANGE);
  expect(payment, "a payment to the exchange in the linked transaction").toBeTruthy();
  expect(payment!.asset_type).toBe("native");
  expect(Number(payment!.amount)).toBe(Number(amount));
});
