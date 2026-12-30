import { expect } from "@playwright/test";

/** The testnet Horizon the specs read and submit through; the nightly names one that answers. */
export const HORIZON = process.env.TESTNET_HORIZON_URL || "https://horizon-testnet.stellar.org";

/** Horizon can show the ledger of a merge a moment after the screen has reported the close. */
export async function expectAccountGone(id: string): Promise<void> {
  await expect
    .poll(async () => (await fetch(`${HORIZON}/accounts/${id}`)).status, { timeout: 30_000 })
    .toBe(404);
}
