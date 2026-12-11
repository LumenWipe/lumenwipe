import {
  test,
  expect,
  type Browser,
  type BrowserContext,
  type Page,
  type Route,
} from "@playwright/test";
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
import { noticeText } from "../../lib/i18n/notice";
import { CLOSE_CHOICES_RESTORED } from "../../lib/utils/user-error";
import {
  CLOSE_FINISHED_URL,
  TESTNET_ANALYZE_TIMEOUT,
  TESTNET_PLAN_TIMEOUT,
  enterDestinationAndBegin,
  enterSecretKey,
  enterSourceAndAnalyze,
  expectSigningPanel,
  openTestnetHome,
} from "./helpers/flow";
import { ANY_VALUE, copy, E2E_LOCALE, phrase } from "./helpers/copy";
import { confirmMergeIfShown } from "./helpers/merge";
import { ANALYZE } from "../../lib/i18n/messages/app/analyze";
import { DECISIONS } from "../../lib/i18n/messages/app/decisions";
import { ENTRY } from "../../lib/i18n/messages/app/entry";

// A close interrupted partway, then picked up again with the tab gone.
//
// The first case: an account that holds only a claimable balance of an asset this spec issues, so
// the close takes two rounds (the claim, then the return to the issuer, the trustline removal and
// the merge). The first round is confirmed, the second's build is held, and the context is closed;
// a new context opens the site with what the first one saved.
//
// The second case: an account with more data entries than one transaction removes. The first
// transaction lands, the second is held, and a new context with its storage blocked analyzes it.
//
// Testnet only. Every account is a throwaway made here and its keys live only in memory; the one
// asset is issued by an account of this spec.

const HORIZON = "https://horizon-testnet.stellar.org";
const FRIENDBOT = "https://friendbot.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const CODE = "LWRESUME";
const AMOUNT = "5";

/** The answer that gives the claimed asset back to its issuer. */
const RETURN_TO_ISSUER = phrase(DECISIONS, (d) => d.asset.issuer, {
  code: CODE,
  balance: ANY_VALUE,
  fromExit: false,
});

async function fund(pub: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT}/?addr=${encodeURIComponent(pub)}`);
  if (!res.ok) throw new Error(`friendbot ${res.status}: ${await res.text()}`);
}

async function submitOps(kp: Keypair, ops: xdr.Operation[]): Promise<void> {
  const res = await fetch(`${HORIZON}/accounts/${kp.publicKey()}`);
  if (!res.ok) throw new Error(`load account: ${res.status}`);
  const { sequence } = (await res.json()) as { sequence: string };
  const builder = new TransactionBuilder(new Account(kp.publicKey(), sequence), {
    fee: "1000",
    networkPassphrase: PASSPHRASE,
  }).setTimeout(120);
  ops.forEach((op) => builder.addOperation(op));
  const tx = builder.build();
  tx.sign(kp);
  const sent = await fetch(`${HORIZON}/transactions`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ tx: tx.toEnvelope().toXdr("base64") }),
  });
  const body = (await sent.json()) as { successful?: boolean; extras?: unknown };
  if (!sent.ok || !body.successful) throw new Error(`tx failed: ${JSON.stringify(body.extras)}`);
}

async function trustlineBalance(id: string): Promise<string | null> {
  const res = await fetch(`${HORIZON}/accounts/${id}`);
  if (!res.ok) return null;
  const body = (await res.json()) as { balances: Array<{ asset_code?: string; balance: string }> };
  return body.balances.find((b) => b.asset_code === CODE)?.balance ?? null;
}

async function accountExists(id: string): Promise<boolean> {
  return (await fetch(`${HORIZON}/accounts/${id}`)).status !== 404;
}

/** The confirmed transactions the saved close of this browser records. */
async function recordedConfirmations(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const open = indexedDB.open("lumenwipe");
        open.onerror = () => resolve(-1);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains("sessions")) return resolve(0);
          const all = db.transaction("sessions").objectStore("sessions").getAll();
          all.onsuccess = () => {
            const rows = all.result as Array<{ completedSteps?: unknown[] }>;
            resolve(Math.max(0, ...rows.map((r) => r.completedSteps?.length ?? 0)));
          };
          all.onerror = () => resolve(-1);
        };
      })
  );
}

interface Interrupted {
  source: Keypair;
  destination: Keypair;
  /** What the first context kept, IndexedDB included. */
  saved: Awaited<ReturnType<BrowserContext["storageState"]>>;
}

/** Starts the close in a context of its own, confirms its first round, holds the second and
 *  closes the context. */
async function startAndInterrupt(browser: Browser): Promise<Interrupted> {
  const source = Keypair.random();
  const issuer = Keypair.random();
  const destination = Keypair.random();
  await Promise.all([source, issuer, destination].map((kp) => fund(kp.publicKey())));
  const asset = new Asset(CODE, issuer.publicKey());
  // Only a claimable balance brings the asset: the close must add a trustline and claim it first.
  await submitOps(issuer, [
    Operation.createClaimableBalance({
      asset,
      amount: AMOUNT,
      claimants: [new Claimant(source.publicKey())],
    }),
  ]);

  const context = await browser.newContext();
  const page = await context.newPage();
  await enterSourceAndAnalyze(page, source.publicKey());
  await page
    .getByRole("radio", { name: phrase(DECISIONS, (d) => d.claim.addTrustline, CODE) })
    .check();
  // The claimed asset has no market here: it goes back to its issuer.
  await page
    .getByRole("radio", { name: RETURN_TO_ISSUER })
    .check({ timeout: TESTNET_ANALYZE_TIMEOUT });

  // The first round's build goes through; the second's is held, so its round is never sent.
  let builds = 0;
  const held: Route[] = [];
  await page.route("**/api/v1/testnet/close/transactions", (route) => {
    builds += 1;
    if (builds === 1) return route.continue();
    held.push(route);
  });

  await enterDestinationAndBegin(page, destination.publicKey());
  await expectSigningPanel(page);
  await enterSecretKey(page, source.secret());
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: copy(/Sign & execute close/i) }).click();

  await expect
    .poll(() => trustlineBalance(source.publicKey()), { timeout: 120_000 })
    .not.toBeNull();
  await expect.poll(() => recordedConfirmations(page), { timeout: 60_000 }).toBeGreaterThan(0);
  await expect.poll(() => held.length, { timeout: 60_000 }).toBeGreaterThan(0);

  const saved = await context.storageState({ indexedDB: true });
  await context.close();
  return { source, destination, saved };
}

test("a close interrupted after its first round is resumed with its answers", async ({
  browser,
}) => {
  test.setTimeout(420_000);
  const { source, destination, saved } = await startAndInterrupt(browser);
  expect(await trustlineBalance(source.publicKey())).toBe("5.0000000");

  const context = await browser.newContext({ storageState: saved });
  const page = await context.newPage();
  await openTestnetHome(page);

  // The resume action is the first call to action, focused, and says how far the close got.
  // The first round confirmed some of the close's steps and not all of them.
  const resume = page.getByRole("button", {
    name: phrase(ENTRY, (e) => e.resume.resume, ANY_VALUE),
  });
  await expect(resume).toBeVisible();
  const [confirmed, total] = ((await resume.textContent()) ?? "").match(/\d+/g)!.map(Number);
  expect(confirmed).toBeGreaterThan(0);
  expect(confirmed).toBeLessThan(total!);
  await expect(resume).toBeFocused();
  await expect(page.getByRole("main").getByRole("button").first()).toHaveText(
    (await resume.textContent()) ?? ""
  );
  await expect(page.getByText(copy("Start a different close"))).toBeVisible();

  await resume.click();
  await expect(page).toHaveURL(/\/testnet\/analyze/);
  await expect(page.getByText(copy("Analyzing account..."))).toHaveCount(0, {
    timeout: TESTNET_ANALYZE_TIMEOUT,
  });
  // The page can still be reading the account when the analyzing line was first looked for.
  await expect(page.getByText(copy(/Continuing a close you started on/))).toBeVisible({
    timeout: TESTNET_ANALYZE_TIMEOUT,
  });
  await expect(page.getByText(noticeText(CLOSE_CHOICES_RESTORED, E2E_LOCALE))).toBeVisible();

  // The answer given before the interruption is back; the claim already applied is not asked.
  await expect(page.getByRole("radio", { name: RETURN_TO_ISSUER })).toBeChecked({
    timeout: TESTNET_ANALYZE_TIMEOUT,
  });
  await expect(page.getByRole("radio", { name: copy(/trustline and claim it/) })).toHaveCount(0);
  await expect(page.getByPlaceholder(copy(/G\.\.\. \(where to send your XLM\)/))).toHaveValue(
    destination.publicKey()
  );

  // The rest of the close goes through review again, consent asked again, and finishes.
  await enterDestinationAndBegin(page, destination.publicKey());
  await expectSigningPanel(page);
  await enterSecretKey(page, source.secret());
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: copy(/Sign & execute close/i) }).click();
  await expect(page).toHaveURL(CLOSE_FINISHED_URL, { timeout: 150_000 });
  expect(await accountExists(source.publicKey())).toBe(false);
  await context.close();
});

/** Data entries enough that the close's cleanup takes two transactions (100 operations each). */
const DATA_ENTRIES = 105;

async function dataEntryCount(id: string): Promise<number> {
  const res = await fetch(`${HORIZON}/accounts/${id}`);
  if (!res.ok) return -1;
  return Object.keys(((await res.json()) as { data?: object }).data ?? {}).length;
}

/** Starts a close of an account with more data entries than one transaction removes, lets the
 *  first transaction (100 data entries removed) land, holds the second and closes the context. */
async function removeSomeAndInterrupt(browser: Browser): Promise<Keypair> {
  const source = Keypair.random();
  const destination = Keypair.random();
  await Promise.all([source, destination].map((kp) => fund(kp.publicKey())));
  const names = Array.from({ length: DATA_ENTRIES }, (_, i) => `lw-resume-${i}`);
  for (let at = 0; at < names.length; at += 100) {
    await submitOps(
      source,
      names.slice(at, at + 100).map((name) => Operation.manageData({ name, value: "1" }))
    );
  }

  const context = await browser.newContext();
  const page = await context.newPage();
  await enterSourceAndAnalyze(page, source.publicKey());

  // The first transaction is sent; the second is held, so the close stops between them.
  let sent = 0;
  const held: Route[] = [];
  await page.route("**/api/v1/testnet/submit", (route) => {
    sent += 1;
    if (sent === 1) return route.continue();
    held.push(route);
  });

  await enterDestinationAndBegin(page, destination.publicKey());
  await expectSigningPanel(page);
  await enterSecretKey(page, source.secret());
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: copy(/Sign & execute close/i) }).click();

  await expect
    .poll(() => dataEntryCount(source.publicKey()), { timeout: 120_000 })
    .toBe(DATA_ENTRIES - 100);
  // The second transaction is the merge: its confirmation comes before it is sent, and a poll of
  // the held route is not a page action that would run the confirming handler.
  await expect
    .poll(
      async () => {
        await confirmMergeIfShown(page);
        return held.length;
      },
      { timeout: TESTNET_PLAN_TIMEOUT }
    )
    .toBeGreaterThan(0);
  await context.close();
  return source;
}

test("with storage blocked, analysis says a close was started and plans from the chain", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const source = await removeSomeAndInterrupt(browser);

  // A browser that refuses IndexedDB (a strict privacy setting): nothing saved can be read.
  const context = await browser.newContext();
  await context.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", {
      configurable: true,
      get() {
        throw new DOMException(
          "The user denied permission to access the database.",
          "SecurityError"
        );
      },
    });
  });
  const page = await context.newPage();
  await openTestnetHome(page);
  await expect(page.getByText(copy(/could not read its saved closes/))).toBeVisible();

  await enterSourceAndAnalyze(page, source.publicKey());
  const notice = page.getByTestId("recent-close-activity");
  // The notice comes with the account read, which can still be running on a slow testnet.
  await expect(notice).toContainText(copy("This account may be partly closed"), {
    timeout: TESTNET_ANALYZE_TIMEOUT,
  });
  await expect(notice).toContainText(
    phrase(ANALYZE, (a) => a.resumed.recentActivity, 1, ANY_VALUE)
  );
  // The plan is the account as the first transaction left it: only the last entries remain.
  expect(await dataEntryCount(source.publicKey())).toBe(DATA_ENTRIES - 100);
  await context.close();
});
