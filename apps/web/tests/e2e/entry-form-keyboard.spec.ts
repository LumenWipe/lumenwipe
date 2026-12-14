import { expect, test } from "@playwright/test";
import { Keypair } from "@stellar/stellar-sdk";
import { enterSourceAddress, openTestnetHome } from "./helpers/flow";
import { copy } from "./helpers/copy";

const ADDRESS = Keypair.random().publicKey();

test("the entry form works with the keyboard alone, the address first", async ({ page }) => {
  await openTestnetHome(page);

  const field = page.getByPlaceholder(copy("Paste your address, it starts with G"));
  const analyze = page.getByRole("button", { name: copy("See what's in my account") });
  const wallet = page.getByRole("button", { name: copy("Connect wallet") });

  await page.locator("body").evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (let presses = 0; presses < 40; presses++) {
    await page.keyboard.press("Tab");
    if (await field.evaluate((el) => el === document.activeElement)) break;
  }
  await expect(field).toBeFocused();
  await page.keyboard.type(ADDRESS);
  await expect(field).toHaveValue(ADDRESS);

  await page.keyboard.press("Tab");
  await expect(analyze).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(wallet).toBeFocused();
});

test("the shared entry helper fills the address field", async ({ page }) => {
  await openTestnetHome(page);
  await enterSourceAddress(page, ADDRESS);
  await expect(page.getByPlaceholder(copy("Paste your address, it starts with G"))).toHaveValue(
    ADDRESS
  );
});
