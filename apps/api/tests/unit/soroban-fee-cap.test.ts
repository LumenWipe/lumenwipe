import { describe, expect, test } from "bun:test";
import { Networks } from "@stellar/stellar-sdk";
import { MAX_SOROBAN_EXIT_FEE_STROOPS, maxSorobanExitFeeStroops } from "@/config/constants";

const fits = (passphrase: string, fee: bigint) => fee <= maxSorobanExitFeeStroops(passphrase);

describe("the Soroban fee cap follows the network the transaction is built for", () => {
  test("mainnet keeps 1 XLM: 10,000,000 stroops fits and one more is refused", () => {
    expect(MAX_SOROBAN_EXIT_FEE_STROOPS.mainnet).toBe(10_000_000);
    expect(fits(Networks.PUBLIC, 10_000_000n)).toBe(true);
    expect(fits(Networks.PUBLIC, 10_000_001n)).toBe(false);
  });

  test("testnet allows 5 XLM: 50,000,000 stroops fits and one more is refused", () => {
    expect(MAX_SOROBAN_EXIT_FEE_STROOPS.testnet).toBe(50_000_000);
    expect(fits(Networks.TESTNET, 50_000_000n)).toBe(true);
    expect(fits(Networks.TESTNET, 50_000_001n)).toBe(false);
  });

  test("a passphrase that is neither network gets the stricter mainnet cap", () => {
    expect(maxSorobanExitFeeStroops("Standalone Network ; February 2017")).toBe(10_000_000n);
    expect(maxSorobanExitFeeStroops("")).toBe(10_000_000n);
  });
});
