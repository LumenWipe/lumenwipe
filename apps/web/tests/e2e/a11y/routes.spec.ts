import { expect, test } from "@playwright/test";
import { Keypair } from "@stellar/stellar-sdk";
import { dismissRiskModal, enterSourceAddress, openTestnetHome } from "../helpers/flow";
import { closedReceipt, openSeededReceipt } from "../helpers/receipt";
import { RECORD_VERSION } from "../../../types/session";
import { expectNoAxeViolations } from "./axe";
import { FLAGGED_TOKEN_ACCOUNT, installApiFixtures, UNRENDERABLE_ACCOUNT } from "./fixtures";

let api: Awaited<ReturnType<typeof installApiFixtures>>;

test.beforeEach(async ({ page }) => {
  api = await installApiFixtures(page);
});

test.afterEach(() => api.expectAllAnswered());

test("home", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Stellar account address" })).toBeVisible();
  await expectNoAxeViolations(page, "home");
});

test("entry", async ({ page }) => {
  await openTestnetHome(page);
  await expect(page.getByRole("button", { name: "Connect wallet" })).toBeVisible();
  await expectNoAxeViolations(page, "entry, empty");

  await enterSourceAddress(page, Keypair.random().publicKey());
  await expect(page.getByRole("button", { name: "See what's in my account" })).toBeEnabled();
  await expectNoAxeViolations(page, "entry, address filled");
});

test("entry with a saved close to resume", async ({ page }) => {
  await openTestnetHome(page);
  const now = new Date().toISOString();
  // Put the way the app keeps one, once the first visit has let the app create its database.
  await page.evaluate(
    (record) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("lumenwipe");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("sessions", "readwrite");
          tx.objectStore("sessions").put(record);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    {
      version: RECORD_VERSION,
      id: "a11y-saved-close",
      network: "testnet",
      sourceAddress: Keypair.random().publicKey(),
      destinationAddress: Keypair.random().publicKey(),
      memo: null,
      memoType: null,
      mediatorRequired: false,
      completedSteps: [],
      currentStepIndex: 1,
      stepCount: 3,
      stepBase: 0,
      status: "in_progress",
      createdAt: now,
      updatedAt: now,
    }
  );
  await page.reload();
  await dismissRiskModal(page);
  const resume = page.getByRole("button", { name: "Resume this close: 1 of 3 steps confirmed" });
  await expect(resume).toBeFocused();
  await expectNoAxeViolations(page, "entry, saved close to resume");
});

test("allowances", async ({ page }) => {
  // The title comes from server metadata, so it is already in the HTML the server sends.
  const html = await (await page.request.get("/testnet/allowances")).text();
  expect(html).toMatch(/<title[^>]*>Token allowances \| LumenWipe<\/title>/);

  await page.goto("/testnet/allowances");
  await expect(page).toHaveTitle("Token allowances | LumenWipe");
  await dismissRiskModal(page);
  await page.getByPlaceholder(/G\.\.\./).fill(Keypair.random().publicKey());
  await page.getByRole("button", { name: /Inspect/ }).click();
  await expect(page.getByRole("status").filter({ hasText: /allowance/i })).toBeVisible();
  // The status shows before the page's `router.replace` to `?address=` lands, and that navigation
  // drops the title until its streamed metadata arrives. Scan only once it has landed.
  await page.waitForURL(/[?&]address=/);
  await expect(page).toHaveTitle("Token allowances | LumenWipe");
  await expectNoAxeViolations(page, "allowances");
});

test("close steps carry their own server title", async ({ page }) => {
  // Read from the HTML the server sends, without navigating: review and execute replace the URL
  // when no close is open, and that navigation would race a title read off the live page.
  for (const [step, title] of [
    ["analyze", "Plan the close"],
    ["review", "Review the plan"],
    ["execute", "Sign the close"],
    ["complete", "Close result"],
  ]) {
    const html = await (await page.request.get(`/testnet/${step}`)).text();
    expect(html, step).toMatch(new RegExp(`<title[^>]*>${title} \\| LumenWipe</title>`));
  }
});

test("complete with no close open", async ({ page }) => {
  await page.goto("/testnet/complete");
  await dismissRiskModal(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("No close to show here");
  await expect(page).toHaveTitle("Close result | LumenWipe");
  await expectNoAxeViolations(page, "complete, no close open");
});

test("history", async ({ page }) => {
  await openTestnetHome(page);
  await page.getByRole("button", { name: "Close history" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectNoAxeViolations(page, "history");
});

test("receipt not in this browser", async ({ page }) => {
  await page.goto("/testnet/receipt/not-saved-here");
  await dismissRiskModal(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Receipt not found in this browser"
  );
  await expectNoAxeViolations(page, "receipt not in this browser");
});

test("receipt saved in this browser", async ({ page }) => {
  await openSeededReceipt(page, closedReceipt());
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Account closed");
  await expectNoAxeViolations(page, "receipt, groups collapsed");

  await page.getByRole("button", { name: /Offers cancelled/ }).click();
  await page.getByRole("button", { name: "Show full hash of Merge" }).click();
  await expectNoAxeViolations(page, "receipt, a group and a hash open");
});

test("not found", async ({ page }) => {
  await page.goto("/no-such-page");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("This page has");
  await expectNoAxeViolations(page, "not found");
});

test("error", async ({ page }) => {
  // Relies on UNRENDERABLE_ACCOUNT: its `trustlines` is not a list, so the analyze page throws
  // while rendering it. If the page ever renders that account, this heading assertion fails and
  // the error page needs another way in; it must not be dropped from the scan.
  await page.goto(`/testnet/analyze?source=${UNRENDERABLE_ACCOUNT}`);
  await dismissRiskModal(page);
  await expect(page.getByRole("heading", { name: "Something went wrong" })).toBeVisible();
  await expectNoAxeViolations(page, "error");
});

test("analyze, a token conversion that needs a confirmation", async ({ page }) => {
  await page.goto(`/testnet/analyze?source=${FLAGGED_TOKEN_ACCOUNT}`);
  await dismissRiskModal(page);
  await page.getByRole("radio", { name: /Exchange my 250 XTAR for XLM/ }).check();
  await expect(
    page.getByRole("checkbox", { name: /still want to exchange my 250 XTAR/ })
  ).toBeVisible();
  await expectNoAxeViolations(page, "analyze, flagged token conversion");
});
