import { test, expect } from "@playwright/test";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { confirmDestinationControl } from "./helpers/destination";
import {
  CLOSE_FINISHED_URL,
  enterSecretKey,
  enterSourceAndAnalyze,
  expectSigningPanel,
  TESTNET_ANALYZE_TIMEOUT,
  TESTNET_PLAN_TIMEOUT,
} from "./helpers/flow";
import { ANY_VALUE, copy, phrase } from "./helpers/copy";
import { DECISIONS } from "../../lib/i18n/messages/app/decisions";
import { expectAccountGone, HORIZON } from "./helpers/horizon";

const FRIENDBOT = "https://friendbot.stellar.org";

async function fund(address: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT}/?addr=${encodeURIComponent(address)}`);
  if (!res.ok) throw new Error(`friendbot ${res.status}: ${await res.text()}`);
}

async function submit(signer: Keypair, ops: xdr.Operation[]): Promise<void> {
  const res = await fetch(`${HORIZON}/accounts/${signer.publicKey()}`);
  const { sequence } = (await res.json()) as { sequence: string };
  const builder = new TransactionBuilder(new Account(signer.publicKey(), sequence), {
    fee: "1000",
    networkPassphrase: Networks.TESTNET,
  }).setTimeout(120);
  for (const op of ops) builder.addOperation(op);
  const tx = builder.build();
  tx.sign(signer);
  const sent = await fetch(`${HORIZON}/transactions`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ tx: tx.toEnvelope().toXdr("base64") }),
  });
  if (!sent.ok) throw new Error(`setup transaction failed: ${await sent.text()}`);
}

async function balanceOf(address: string, asset: Asset): Promise<string | null> {
  const res = await fetch(`${HORIZON}/accounts/${address}`);
  const body = (await res.json()) as {
    balances: Array<{ asset_code?: string; asset_issuer?: string; balance: string }>;
  };
  const line = body.balances.find(
    (b) => b.asset_code === asset.getCode() && b.asset_issuer === asset.getIssuer()
  );
  return line?.balance ?? null;
}

// Two assets nobody trades, so neither has a swap route. The destination trusts only the first:
// entering the destination alone sends the first there by default, and the second's default is
// taken back with the reason until it is answered by hand.
test("wallet variant: entering only the destination resolves every no-route asset it trusts", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const issuer = Keypair.random();
  const source = Keypair.random();
  const destination = Keypair.random();
  await Promise.all([issuer, source, destination].map((k) => fund(k.publicKey())));
  const kept = new Asset("KEPTX", issuer.publicKey());
  const orphan = new Asset("ORPHX", issuer.publicKey());
  await submit(source, [
    Operation.changeTrust({ asset: kept }),
    Operation.changeTrust({ asset: orphan }),
  ]);
  await submit(destination, [Operation.changeTrust({ asset: kept })]);
  await submit(issuer, [
    Operation.payment({ destination: source.publicKey(), asset: kept, amount: "7" }),
    Operation.payment({ destination: source.publicKey(), asset: orphan, amount: "3" }),
  ]);

  await enterSourceAndAnalyze(page, source.publicKey());
  const field = page.getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/));
  await expect(field).toBeVisible({ timeout: TESTNET_ANALYZE_TIMEOUT });
  await field.fill(destination.publicKey());
  await confirmDestinationControl(page);

  const refused = page.getByTestId("default-refused");
  await expect(refused).toBeVisible({ timeout: TESTNET_PLAN_TIMEOUT });
  await expect(refused).toContainText("ORPHX");
  // Shown once the check that the destination can receive KEPTX comes back from testnet.
  await expect(
    page.getByText(phrase(DECISIONS, (d) => d.asset.outcome.transferMerge, "KEPTX"))
  ).toBeVisible({ timeout: TESTNET_PLAN_TIMEOUT });

  await page
    .getByLabel(
      phrase(DECISIONS, (d) => d.asset.issuer, {
        code: "ORPHX",
        balance: ANY_VALUE,
        fromExit: false,
      })
    )
    .check();
  const begin = page.getByRole("button", { name: copy(/Review the full plan/i) });
  await expect(begin).toBeEnabled({ timeout: TESTNET_PLAN_TIMEOUT });
  await begin.click();
  await expect(page).toHaveURL(/\/testnet\/review/, { timeout: TESTNET_PLAN_TIMEOUT });
  await expect(page.getByTestId("nothing-run")).toBeVisible();
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: copy(/Continue to signing/i) }).click();
  await expect(page).toHaveURL(/\/testnet\/execute/, { timeout: TESTNET_PLAN_TIMEOUT });

  await expectSigningPanel(page);
  await enterSecretKey(page, source.secret());
  await page.getByRole("button", { name: copy(/Sign & execute close/i) }).click();
  await expect(page).toHaveURL(CLOSE_FINISHED_URL, { timeout: 120_000 });

  await expectAccountGone(source.publicKey());
  expect(Number(await balanceOf(destination.publicKey(), kept))).toBe(7);
});
