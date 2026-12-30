/** The vector file's own contract: its shape, its coverage, that it holds no secret, and that
 *  it is exactly what the generator builds. */
import { describe, expect, test } from "bun:test";
import { StrKey, TransactionBuilder, Networks } from "@stellar/stellar-sdk";
import { VERIFICATION_ERROR_CODES } from "../../../apps/web/lib/stellar/verification-error";
import { VECTOR_FILE, VECTOR_FILE_TEXT } from "./vectors";

const { vectors } = VECTOR_FILE;
const accepts = vectors.filter((v) => v.verdict === "accept");
const rejects = vectors.filter((v) => v.verdict === "reject");
const byName = new Map(vectors.map((v) => [v.name, v]));

describe("close-v1.json", () => {
  test("is schema 1 with unique names", () => {
    expect(VECTOR_FILE.schema).toBe(1);
    expect(VECTOR_FILE.name).toBe("close-v1");
    expect(byName.size).toBe(vectors.length);
  });

  test("covers the shapes the issue names", () => {
    for (const name of [
      "minimal-direct-merge",
      "exchange-close-through-intermediary",
      "testnet-stand-in-close-through-intermediary",
      "testnet-stand-in-is-a-wallet-on-mainnet",
      "claimable-balance-claim",
      "multisig-close",
    ]) {
      expect(byName.get(name)?.verdict).toBe("accept");
    }
    for (const name of [
      "unknown-operation",
      "wrong-merge-destination",
      "signer-added",
      "threshold-raised",
      "memo-value-changed",
      "memo-type-changed",
      "testnet-stand-in-through-intermediary-on-mainnet",
    ]) {
      expect(byName.get(name)?.verdict).toBe("reject");
    }
    // A served registry snapshot: an exchange it adds, a relaxation and a removal it cannot
    // make, the intermediary it cannot enable, the memo type it cannot change, and the validity
    // it can only move later.
    for (const name of [
      "exchange-close-under-relaxing-snapshot",
      "exchange-close-under-emptied-snapshot",
      "close-to-exchange-listed-by-snapshot",
      "exchange-close-under-snapshot-with-earlier-expiry",
      "exchange-close-past-bundled-expiry-extended-by-snapshot",
      "exchange-close-with-numeric-text-memo",
    ]) {
      expect(byName.get(name)?.verdict).toBe("accept");
    }
    for (const name of [
      "snapshot-lists-destination-as-needing-intermediary",
      "snapshot-enables-intermediary-for-destination",
      "snapshot-signed-by-unpinned-key-enables-intermediary",
      "snapshot-with-forged-signature-enables-intermediary",
      "snapshot-with-truncated-signature-lists-destination-as-needing-intermediary",
      "snapshot-requires-memo-for-destination",
      "snapshot-lists-transfer-destination-as-deposit-address",
      "snapshot-extends-expiry-past-cap",
      "snapshot-not-a-registry",
      "snapshot-changes-exchange-memo-type",
      "snapshot-disputes-exchange-memo-type",
      "snapshot-memo-type-other-than-confirmed",
    ]) {
      expect(byName.get(name)?.verdict).toBe("reject");
    }
    expect(rejects.length).toBeGreaterThanOrEqual(10);
    expect(vectors.filter((v) => v.verdict === "accept" && v.provenance).length).toBe(2);
  });

  test("makes every rejection one named mutation of an accepted vector", () => {
    for (const vector of rejects) {
      if (vector.verdict !== "reject") continue;
      const base = byName.get(vector.base);
      expect(base?.verdict).toBe("accept");
      expect(vector.mutation.length).toBeGreaterThan(0);
      expect(vector.error.message.length).toBeGreaterThan(0);
      // The transaction, the served snapshot, or both are mutated: the expectation and the clock
      // stay the base's.
      const sameTransaction = vector.input.unsignedXdr === base!.input.unsignedXdr;
      const sameSnapshot =
        JSON.stringify(vector.input.servedRegistry) === JSON.stringify(base!.input.servedRegistry);
      expect(sameTransaction && sameSnapshot).toBe(false);
      expect(vector.input.expected).toEqual(base!.input.expected);
      expect(vector.nowSeconds).toBe(base!.nowSeconds);
    }
  });

  test("gives every rejection a registered code", () => {
    const registered = new Set<string>(VERIFICATION_ERROR_CODES);
    for (const vector of rejects) {
      if (vector.verdict !== "reject") continue;
      expect(registered.has(vector.error.code)).toBe(true);
    }
  });

  test("decodes every transaction on its own network, testnet unless it is a mainnet vector", () => {
    const passphrase = { testnet: Networks.TESTNET, mainnet: Networks.PUBLIC } as const;
    for (const vector of vectors) {
      expect(() =>
        TransactionBuilder.fromXdr(vector.input.unsignedXdr, passphrase[vector.input.network])
      ).not.toThrow();
    }
    const mainnet = vectors.filter((v) => v.input.network === "mainnet").map((v) => v.name);
    expect(mainnet).toEqual([
      "testnet-stand-in-is-a-wallet-on-mainnet",
      "token-conversion-aggregator-zero-fee-partner",
      "token-conversion-xoxno",
      "testnet-stand-in-through-intermediary-on-mainnet",
      "token-conversion-aggregator-partner-1-bps",
      "token-conversion-aggregator-partner-25-bps",
      "token-conversion-aggregator-partner-100-bps",
      "token-conversion-aggregator-partner-third-key",
      "token-conversion-xoxno-below-floor",
      "token-conversion-xoxno-buys-another-token",
      "token-conversion-xoxno-sells-another-token",
      "token-conversion-xoxno-referral",
      "token-conversion-xoxno-pays-another-account",
      "token-conversion-xoxno-transfer-to-another-contract",
      "token-conversion-xoxno-transfer-too-large",
    ]);
    expect(accepts.length).toBeGreaterThanOrEqual(9);
  });

  test("holds no secret key", () => {
    const candidates = VECTOR_FILE_TEXT.match(/S[A-Z2-7]{55}/g) ?? [];
    expect(candidates.filter((c) => StrKey.isValidEd25519SecretSeed(c))).toEqual([]);
  });

  test("is exactly what the generator builds (--check)", () => {
    const run = Bun.spawnSync(["bun", "scripts/generate-vectors.ts", "--check"], {
      cwd: new URL("..", import.meta.url).pathname,
    });
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
  });
});
