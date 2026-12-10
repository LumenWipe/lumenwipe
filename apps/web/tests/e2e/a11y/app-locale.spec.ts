import { expect, test, type Page } from "@playwright/test";
import { Keypair } from "@stellar/stellar-sdk";
import { APP_LOCALE_HEADER, APP_LOCALE_STORAGE_KEY } from "../../../lib/i18n/locale";
import { ENTRY } from "../../../lib/i18n/messages/app/entry";
import { ANALYZE } from "../../../lib/i18n/messages/app/analyze";
import { dismissRiskModal } from "../helpers/flow";
import { expectNoAxeViolations } from "./axe";
import { installApiFixtures } from "./fixtures";

const heading = (page: Page) => page.getByRole("heading", { level: 1 });

test.describe("a browser that asks for Spanish", () => {
  test.use({ locale: "es-419" });

  test("is answered in Spanish from the first byte, with no cookie", async ({ page }) => {
    await installApiFixtures(page);
    const response = await page.goto("/testnet");
    expect(response?.status()).toBe(200);
    const html = (await response?.text()) ?? "";
    expect(html).toContain('lang="es-419"');
    expect(html).toContain(ENTRY.es.home.title);
    expect(response?.headers()["set-cookie"]).toBeUndefined();
    await dismissRiskModal(page);
    await expect(heading(page)).toHaveText(ENTRY.es.home.title);
    await expectNoAxeViolations(page, "home, in Spanish");
    expect(await page.context().cookies()).toEqual([]);
  });
});

test.describe("a language chosen in the app", () => {
  test("is kept in this browser, and shown on the next visit before anything paints", async ({
    page,
  }) => {
    await installApiFixtures(page);
    await page.addInitScript(
      ([key]) => window.localStorage.setItem(key!, "es"),
      [APP_LOCALE_STORAGE_KEY]
    );
    const response = await page.goto("/testnet");
    // The server answered in the browser's language; the stored one takes over before display.
    expect((await response?.text()) ?? "").toContain('lang="en"');
    await dismissRiskModal(page);
    await expect(heading(page)).toHaveText(ENTRY.es.home.title);
    await expect(page.locator("html")).toHaveAttribute("lang", "es-419");
    await expect(page.locator("html")).not.toHaveAttribute("data-locale-pending", /.*/);
    expect(await page.context().cookies()).toEqual([]);
  });

  test("switches in place, sets no cookie and asks the API in it", async ({ page }) => {
    await installApiFixtures(page);
    const sent: (string | undefined)[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/testnet/account/")) {
        sent.push(request.headers()[APP_LOCALE_HEADER]);
      }
    });
    await page.goto("/testnet");
    await dismissRiskModal(page);
    await expect(heading(page)).toHaveText(ENTRY.en.home.title);
    // A full reload would lose this marker; a switch in place keeps it.
    await page.evaluate(() => Object.assign(window, { stayed: true }));

    const switcher = page.getByRole("group", { name: "Language" });
    await switcher.getByRole("button", { name: "Español" }).click();
    await expect(heading(page)).toHaveText(ENTRY.es.home.title);
    await expect(
      page.getByRole("group", { name: "Idioma" }).getByRole("button", { name: "Español" })
    ).toHaveAttribute("aria-pressed", "true");
    expect(await page.evaluate(() => (window as { stayed?: boolean }).stayed)).toBe(true);
    expect(
      await page.evaluate((key) => window.localStorage.getItem(key), APP_LOCALE_STORAGE_KEY)
    ).toBe("es");
    expect(await page.context().cookies()).toEqual([]);
    await expectNoAxeViolations(page, "home, switched to Spanish");

    await page.getByRole("tab", { name: ENTRY.es.form.modes.address }).click();
    await page.getByPlaceholder(ENTRY.es.form.placeholder).fill(Keypair.random().publicKey());
    await page.getByRole("button", { name: ENTRY.es.form.analyze }).click();
    await expect(page).toHaveURL(/\/testnet\/analyze/);
    await expect(heading(page)).toHaveText(ANALYZE.es.page.heading);
    await expect(page).toHaveTitle("Planifica el cierre | LumenWipe");
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((locale) => locale === "es")).toBe(true);
  });
});
