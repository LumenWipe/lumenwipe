import { expect, test } from "@playwright/test";
import { Keypair } from "@stellar/stellar-sdk";
import { confirmDestinationControl } from "../helpers/destination";
import { enterSecretKey, enterSourceAndAnalyze, expectSigningPanel } from "../helpers/flow";
import { askAboutMerges, confirmMerge, mergeDialog } from "../helpers/merge";
import { expectNoAxeViolations } from "./axe";
import { installApiFixtures } from "./fixtures";

// The close screens hold their state in memory only, so they are reached by walking the flow.
// Every call is a fixture: the signed merge is handed to a stand-in submit and never sent.
test("analyze, review, execute, complete and history", async ({ page }) => {
  const api = await installApiFixtures(page);
  const source = Keypair.random();

  await enterSourceAndAnalyze(page, source.publicKey());
  await expect(
    page.getByRole("heading", { level: 1, name: "Decide what happens to each item" })
  ).toBeVisible();
  await expect(page).toHaveTitle("Plan the close | LumenWipe");
  await expectNoAxeViolations(page, "analyze");

  await page
    .getByPlaceholder(/G\.\.\. \(where to send your XLM\)/)
    .fill(Keypair.random().publicKey());
  await confirmDestinationControl(page);
  await page.getByRole("button", { name: /Review the full plan/i }).click();
  await expect(page).toHaveURL(/\/testnet\/review/);
  await expect(page.getByRole("heading", { level: 1, name: "Review the full plan" })).toBeVisible();
  await expect(page).toHaveTitle("Review the plan | LumenWipe");
  await expectNoAxeViolations(page, "review");

  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: /Continue to signing/i }).click();
  await expect(page).toHaveURL(/\/testnet\/execute/);
  await expectSigningPanel(page);
  await expect(page).toHaveTitle("Sign the close | LumenWipe");
  await expectNoAxeViolations(page, "execute, wallet signer");

  await page.getByRole("tab", { name: /Use secret key \(advanced\)/i }).click();
  const field = page.getByPlaceholder("S...");
  const reveal = page.getByRole("button", { name: "Show secret key" });
  await field.pressSequentially("not a key");
  await page.keyboard.press("Tab");
  await expect(reveal).toBeFocused();
  await expect(reveal).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Space");
  await expect(field).toHaveAttribute("type", "text");
  await expect(reveal).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Enter");
  await expect(field).toHaveAttribute("type", "password");
  await expect(reveal).toHaveAttribute("aria-pressed", "false");
  await expectNoAxeViolations(page, "execute, secret key field");

  // A key that is not a signer on the account is named, and signing is held with the reason.
  await enterSecretKey(page, Keypair.random().secret());
  await expect(page.getByTestId("key-standing")).toContainText("Not a signer on this account");
  await page.getByRole("checkbox").check();
  const sign = page.getByRole("button", { name: /Sign & execute close/i });
  await expect(sign).toBeDisabled();
  await expect(sign).toHaveAccessibleDescription(/cannot sign for this account/);
  await expectNoAxeViolations(page, "execute, key that is not a signer");
  await page.getByRole("button", { name: "Forget key" }).click();

  await enterSecretKey(page, source.secret());
  await expect(page.getByText("Secret key loaded for this session")).toBeVisible();
  await expect(page.getByTestId("key-standing")).toContainText("Signer on this account, weight 1");
  await expectNoAxeViolations(page, "execute, key loaded");

  await page.getByRole("checkbox").check();
  await askAboutMerges(page);
  await page.getByRole("button", { name: /Sign & execute close/i }).click();
  const dialog = mergeDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog).toBeFocused();
  await expect(dialog).toContainText(source.publicKey());
  await expectNoAxeViolations(page, "execute, merge confirmation");
  // A stray key confirms nothing; Cancel signs and sends nothing, and Sign asks again.
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/testnet\/execute/);
  await page.getByRole("button", { name: /Sign & execute close/i }).click();
  await confirmMerge(page);
  await expect(page).toHaveURL(/\/testnet\/receipt\/[^/?#]+$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  // Set at runtime from the saved outcome, so no step title is left behind on the receipt.
  await expect(page).toHaveTitle("Account closed | LumenWipe");
  await expectNoAxeViolations(page, "saved receipt");

  await page.getByRole("button", { name: "Close history" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectNoAxeViolations(page, "history, after a close");

  api.expectAllAnswered();
});
