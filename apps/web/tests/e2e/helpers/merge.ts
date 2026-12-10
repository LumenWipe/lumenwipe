import { expect, type Page } from "@playwright/test";
import { copy } from "./copy";

/** The confirmation asked before the transaction that merges the account is signed. */
export function mergeDialog(page: Page) {
  return page.getByRole("dialog", { name: copy("Close this account for good?") });
}

/** Confirms the merge once its dialog is up, after a press of Sign that reaches the merge. */
export async function confirmMerge(page: Page): Promise<void> {
  const dialog = mergeDialog(page);
  await expect(dialog).toBeVisible({ timeout: 90_000 });
  await dialog.getByRole("button", { name: copy("Close the account and sign") }).click();
  await expect(dialog).toBeHidden();
}

/**
 * Confirms every merge dialog the page shows, whenever it appears, for specs about what happens
 * around the signature. Playwright runs the handler before an action or an auto-waiting assertion
 * that the dialog would otherwise block.
 */
const handled = new WeakSet<Page>();

export async function confirmMergesWhenAsked(page: Page): Promise<void> {
  if (handled.has(page)) return;
  handled.add(page);
  await page.addLocatorHandler(mergeDialog(page), async (dialog) => {
    await dialog.getByRole("button", { name: copy("Close the account and sign") }).click();
  });
}

/** Stops confirming merges on its own, for a spec about the confirmation itself. */
export async function askAboutMerges(page: Page): Promise<void> {
  handled.delete(page);
  await page.removeLocatorHandler(mergeDialog(page));
}
