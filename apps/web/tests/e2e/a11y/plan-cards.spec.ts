import { expect, test, type Locator } from "@playwright/test";
import { enterSourceAndAnalyze } from "../helpers/flow";
import { expectNoAxeViolations } from "./axe";
import { installApiFixtures, OUTCOMES_ACCOUNT } from "./fixtures";

/** Where the element sits once the page has stopped moving it: late content above it (a status
 *  line, a notice) settles first, so only the press itself is measured. */
async function settledY(locator: Locator): Promise<number> {
  let last = Number.NaN;
  for (let i = 0; i < 20; i++) {
    const y = (await locator.boundingBox())!.y;
    if (y === last) return y;
    last = y;
    await locator.page().waitForTimeout(150);
  }
  return last;
}

// Opening a group lower in the plan closes the one above it. The page keeps the header that was
// pressed where it was, so the person does not lose their place in the list.
test("opening a group lower in a long plan leaves its header where it was", async ({ page }) => {
  const api = await installApiFixtures(page);
  await enterSourceAndAnalyze(page, OUTCOMES_ACCOUNT);
  const headers = page.locator("button[aria-expanded]");
  await expect(headers.first()).toBeVisible();
  await expect(page.locator('button[aria-expanded="true"]')).toHaveCount(1);
  const lower = headers.last();
  await lower.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  const before = await settledY(lower);
  await lower.click();
  await expect(lower).toHaveAttribute("aria-expanded", "true");
  const after = await settledY(lower);
  expect(Math.abs(after - before)).toBeLessThanOrEqual(1);

  await lower.click();
  await expect(lower).toHaveAttribute("aria-expanded", "false");

  await page.getByRole("button", { name: /^Handle assets/ }).click();
  await expect(page.getByTestId("asset-card-outcome").first()).toBeVisible();
  await expectNoAxeViolations(page, "analyze, asset cards");
  api.expectAllAnswered();
});
