import { expect, test } from "@playwright/test";
import { enterSourceAndAnalyze } from "../helpers/flow";
import { expectNoAxeViolations } from "./axe";
import { installApiFixtures, OUTCOMES_ACCOUNT } from "./fixtures";

// Opening a group lower in the plan closes the one above it. The page keeps the header that was
// pressed where it was, so the person does not lose their place in the list.
test("opening a group lower in a long plan leaves its header where it was", async ({ page }) => {
  const api = await installApiFixtures(page);
  await enterSourceAndAnalyze(page, OUTCOMES_ACCOUNT);
  // Chromium keeps an element in place on its own (scroll anchoring); Safari does not, so the
  // page has to. Turned off here so the page's own handling is what is measured.
  await page.addStyleTag({ content: "* { overflow-anchor: none !important; }" });
  const headers = page.locator("button[aria-expanded]");
  await expect(headers.first()).toBeVisible();
  await expect(page.locator('button[aria-expanded="true"]')).toHaveCount(1);
  const lower = headers.last();
  await lower.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  const before = (await lower.boundingBox())!.y;
  await lower.click();
  await expect(lower).toHaveAttribute("aria-expanded", "true");
  const after = (await lower.boundingBox())!.y;
  expect(Math.abs(after - before)).toBeLessThanOrEqual(1);

  await lower.click();
  await expect(lower).toHaveAttribute("aria-expanded", "false");

  await page.getByRole("button", { name: /^Handle assets/ }).click();
  await expect(page.getByTestId("asset-card-outcome").first()).toBeVisible();
  await expectNoAxeViolations(page, "analyze, asset cards");
  api.expectAllAnswered();
});
