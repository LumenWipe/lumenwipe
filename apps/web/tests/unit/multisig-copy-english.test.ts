import { describe, expect, test } from "bun:test";
import {
  Account,
  Asset,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  type xdr,
} from "@stellar/stellar-sdk";
import { cosignStatement, type CosignRequirement } from "@/lib/stellar/cosign-requirement";
import { signerStandingText } from "@/lib/stellar/signer-standing";
import { describeClaimPredicate } from "@/lib/stellar/claim-predicates";
import {
  describeOperation,
  operationLabel,
  summarizeTransaction,
  validityText,
} from "@/lib/stellar/intent/describe";
import type { IntentOperation } from "@/types/close-api";

// What the multisig statements, the signer standing, the claim conditions and the pre-authorized
// transaction's operations read in English, recorded before their copy moved to the locale
// dictionary. Any change to an English sentence fails here.

const MASTER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const SOURCE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const OTHER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 3));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 7));

function requirement(fields: Partial<CosignRequirement>): CosignRequirement {
  return {
    needed: 2,
    keys: 3,
    transactions: 1,
    master: "not-required",
    crossDevice: "removal",
    masterKey: MASTER,
    hashX: 0,
    preAuth: 0,
    signedPayload: 0,
    ...fields,
  };
}

describe("the multisig statement in English", () => {
  test("every combination of who signs, on how many transactions and where", () => {
    const statements: Record<string, string> = {};
    for (const needed of [null, 2, 3])
      for (const transactions of [null, 1, 2])
        for (const crossDevice of ["removal", "none", "unknown"] as const)
          for (const master of ["required", "unknown", "not-required"] as const) {
            const r = requirement({ needed, transactions, crossDevice, master });
            statements[`${needed}/${transactions}/${crossDevice}/${master}`] = cosignStatement(
              r,
              "en"
            ).join(" ");
          }
    expect(statements).toMatchInlineSnapshot(`
      {
        "2/1/none/not-required": "This account needs signatures from at least 2 of its 3 keys, on 1 transaction of this close. These 2 must sign here, in this browser, during this close. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "2/1/none/required": "This account needs signatures from at least 2 of its 3 keys, on 1 transaction of this close. These 2 must sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 2. After it, the master key alone completes the close. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "2/1/none/unknown": "This account needs signatures from at least 2 of its 3 keys, on 1 transaction of this close. These 2 must sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "2/1/removal/not-required": "This account needs signatures from at least 2 of its 3 keys, on 1 transaction of this close. These 2 sign during this close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
        "2/1/removal/required": "This account needs signatures from at least 2 of its 3 keys, on 1 transaction of this close. These 2 sign during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 2. After it, the master key alone completes the close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
        "2/1/removal/unknown": "This account needs signatures from at least 2 of its 3 keys, on 1 transaction of this close. These 2 sign during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
        "2/1/unknown/not-required": "This account needs signatures from at least 2 of its 3 keys, on 1 transaction of this close. These 2 sign during this close. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "2/1/unknown/required": "This account needs signatures from at least 2 of its 3 keys, on 1 transaction of this close. These 2 sign during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 2. After it, the master key alone completes the close. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "2/1/unknown/unknown": "This account needs signatures from at least 2 of its 3 keys, on 1 transaction of this close. These 2 sign during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "2/2/none/not-required": "This account needs signatures from at least 2 of its 3 keys, on 2 transactions of this close. These 2 must sign here, in this browser, during this close. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "2/2/none/required": "This account needs signatures from at least 2 of its 3 keys, on 2 transactions of this close. These 2 must sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 2. After it, the master key alone completes the close. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "2/2/none/unknown": "This account needs signatures from at least 2 of its 3 keys, on 2 transactions of this close. These 2 must sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "2/2/removal/not-required": "This account needs signatures from at least 2 of its 3 keys, on 2 transactions of this close. These 2 sign during this close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device". Its other transactions that need several keys are signed here, in this browser.",
        "2/2/removal/required": "This account needs signatures from at least 2 of its 3 keys, on 2 transactions of this close. These 2 sign during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 2. After it, the master key alone completes the close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device". Its other transactions that need several keys are signed here, in this browser.",
        "2/2/removal/unknown": "This account needs signatures from at least 2 of its 3 keys, on 2 transactions of this close. These 2 sign during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device". Its other transactions that need several keys are signed here, in this browser.",
        "2/2/unknown/not-required": "This account needs signatures from at least 2 of its 3 keys, on 2 transactions of this close. These 2 sign during this close. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "2/2/unknown/required": "This account needs signatures from at least 2 of its 3 keys, on 2 transactions of this close. These 2 sign during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 2. After it, the master key alone completes the close. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "2/2/unknown/unknown": "This account needs signatures from at least 2 of its 3 keys, on 2 transactions of this close. These 2 sign during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "2/null/none/not-required": "This account needs signatures from at least 2 of its 3 keys for this close. These 2 must sign here, in this browser, during this close. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "2/null/none/required": "This account needs signatures from at least 2 of its 3 keys for this close. These 2 must sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 2. After it, the master key alone completes the close. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "2/null/none/unknown": "This account needs signatures from at least 2 of its 3 keys for this close. These 2 must sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "2/null/removal/not-required": "This account needs signatures from at least 2 of its 3 keys for this close. These 2 sign during this close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
        "2/null/removal/required": "This account needs signatures from at least 2 of its 3 keys for this close. These 2 sign during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 2. After it, the master key alone completes the close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
        "2/null/removal/unknown": "This account needs signatures from at least 2 of its 3 keys for this close. These 2 sign during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
        "2/null/unknown/not-required": "This account needs signatures from at least 2 of its 3 keys for this close. These 2 sign during this close. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "2/null/unknown/required": "This account needs signatures from at least 2 of its 3 keys for this close. These 2 sign during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 2. After it, the master key alone completes the close. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "2/null/unknown/unknown": "This account needs signatures from at least 2 of its 3 keys for this close. These 2 sign during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "3/1/none/not-required": "This account needs signatures from all 3 of its keys, on 1 transaction of this close. These 3 must sign here, in this browser, during this close. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "3/1/none/required": "This account needs signatures from all 3 of its keys, on 1 transaction of this close. These 3 must sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 3. After it, the master key alone completes the close. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "3/1/none/unknown": "This account needs signatures from all 3 of its keys, on 1 transaction of this close. These 3 must sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "3/1/removal/not-required": "This account needs signatures from all 3 of its keys, on 1 transaction of this close. These 3 sign during this close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
        "3/1/removal/required": "This account needs signatures from all 3 of its keys, on 1 transaction of this close. These 3 sign during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 3. After it, the master key alone completes the close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
        "3/1/removal/unknown": "This account needs signatures from all 3 of its keys, on 1 transaction of this close. These 3 sign during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
        "3/1/unknown/not-required": "This account needs signatures from all 3 of its keys, on 1 transaction of this close. These 3 sign during this close. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "3/1/unknown/required": "This account needs signatures from all 3 of its keys, on 1 transaction of this close. These 3 sign during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 3. After it, the master key alone completes the close. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "3/1/unknown/unknown": "This account needs signatures from all 3 of its keys, on 1 transaction of this close. These 3 sign during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "3/2/none/not-required": "This account needs signatures from all 3 of its keys, on 2 transactions of this close. These 3 must sign here, in this browser, during this close. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "3/2/none/required": "This account needs signatures from all 3 of its keys, on 2 transactions of this close. These 3 must sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 3. After it, the master key alone completes the close. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "3/2/none/unknown": "This account needs signatures from all 3 of its keys, on 2 transactions of this close. These 3 must sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "3/2/removal/not-required": "This account needs signatures from all 3 of its keys, on 2 transactions of this close. These 3 sign during this close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device". Its other transactions that need several keys are signed here, in this browser.",
        "3/2/removal/required": "This account needs signatures from all 3 of its keys, on 2 transactions of this close. These 3 sign during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 3. After it, the master key alone completes the close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device". Its other transactions that need several keys are signed here, in this browser.",
        "3/2/removal/unknown": "This account needs signatures from all 3 of its keys, on 2 transactions of this close. These 3 sign during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device". Its other transactions that need several keys are signed here, in this browser.",
        "3/2/unknown/not-required": "This account needs signatures from all 3 of its keys, on 2 transactions of this close. These 3 sign during this close. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "3/2/unknown/required": "This account needs signatures from all 3 of its keys, on 2 transactions of this close. These 3 sign during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 3. After it, the master key alone completes the close. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "3/2/unknown/unknown": "This account needs signatures from all 3 of its keys, on 2 transactions of this close. These 3 sign during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "3/null/none/not-required": "This account needs signatures from all 3 of its keys for this close. These 3 must sign here, in this browser, during this close. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "3/null/none/required": "This account needs signatures from all 3 of its keys for this close. These 3 must sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 3. After it, the master key alone completes the close. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "3/null/none/unknown": "This account needs signatures from all 3 of its keys for this close. These 3 must sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device can sign only a transaction that just removes the other signers, and this close has none.",
        "3/null/removal/not-required": "This account needs signatures from all 3 of its keys for this close. These 3 sign during this close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
        "3/null/removal/required": "This account needs signatures from all 3 of its keys for this close. These 3 sign during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 3. After it, the master key alone completes the close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
        "3/null/removal/unknown": "This account needs signatures from all 3 of its keys for this close. These 3 sign during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
        "3/null/unknown/not-required": "This account needs signatures from all 3 of its keys for this close. These 3 sign during this close. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "3/null/unknown/required": "This account needs signatures from all 3 of its keys for this close. These 3 sign during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must be one of these 3. After it, the master key alone completes the close. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "3/null/unknown/unknown": "This account needs signatures from all 3 of its keys for this close. These 3 sign during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. If a transaction of this close only removes the other signers, the other keys can sign it on another device after the master key signs it here; every other transaction is signed here, in this browser.",
        "null/1/none/not-required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/1/none/required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must sign it. After it, the master key alone completes the close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/1/none/unknown": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/1/removal/not-required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/1/removal/required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must sign it. After it, the master key alone completes the close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/1/removal/unknown": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/1/unknown/not-required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/1/unknown/required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must sign it. After it, the master key alone completes the close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/1/unknown/unknown": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/2/none/not-required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/2/none/required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must sign it. After it, the master key alone completes the close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/2/none/unknown": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/2/removal/not-required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/2/removal/required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must sign it. After it, the master key alone completes the close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/2/removal/unknown": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/2/unknown/not-required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/2/unknown/required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must sign it. After it, the master key alone completes the close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/2/unknown/unknown": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/null/none/not-required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/null/none/required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must sign it. After it, the master key alone completes the close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/null/none/unknown": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/null/removal/not-required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/null/removal/required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must sign it. After it, the master key alone completes the close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/null/removal/unknown": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/null/unknown/not-required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/null/unknown/required": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. One transaction removes the other signers without closing the account, so the master key, GAAQCAIB…AEAQDZ7H, must sign it. After it, the master key alone completes the close. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
        "null/null/unknown/unknown": "This account's keys alone cannot reach the signing weight this close needs. It also needs its hash(x) or pre-authorized transaction signers, used in this browser. Its keys must also sign here, in this browser, during this close. If a transaction removes the other signers before the final transaction, the master key, GAAQCAIB…AEAQDZ7H, must sign it as well. Another device cannot add the missing weight: it signs only with keys, and this account's keys alone do not reach it.",
      }
    `);
  });

  test("one key, and the other signer types, one and several", () => {
    const shown = [1, 2].map((n) =>
      cosignStatement(
        requirement({ needed: 2, keys: 2, hashX: n, preAuth: n, signedPayload: n }),
        "en"
      ).join(" ")
    );
    shown.push(cosignStatement(requirement({ needed: 1, keys: 1 }), "en").join(" "));
    expect(shown).toMatchInlineSnapshot(`
      [
        "This account needs signatures from all 2 of its keys, on 1 transaction of this close. These 2 sign during this close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device". It also has 1 hash(x) signer. A preimage is entered in this browser, and only on the step that removes its own signer. It also has 1 pre-authorized transaction signer. It is used by submitting that exact transaction in this browser, not by signing. It also has 1 signed-payload signer, which cannot sign in LumenWipe.",
        "This account needs signatures from all 2 of its keys, on 1 transaction of this close. These 2 sign during this close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device". It also has 2 hash(x) signers. A preimage is entered in this browser, and only on the step that removes its own signer. It also has 2 pre-authorized transaction signers. Each is used by submitting that exact transaction in this browser, not by signing. It also has 2 signed-payload signers, which cannot sign in LumenWipe.",
        "This account needs signatures from all 1 of its keys, on 1 transaction of this close. These 1 sign during this close. On that transaction the master key signs here first, and the other keys can sign here or on another device, under "Sign on another device".",
      ]
    `);
  });
});

test("the signer standing in English", () => {
  expect([
    signerStandingText({ kind: "signer", weight: 2 }, 2, "en"),
    signerStandingText({ kind: "signer", weight: 1 }, 2, "en"),
    signerStandingText({ kind: "signer", weight: 1 }, null, "en"),
    signerStandingText({ kind: "zero-weight" }, 2, "en"),
    signerStandingText({ kind: "not-signer" }, 2, "en"),
  ]).toMatchInlineSnapshot(`
    [
      "Can sign this close on its own",
      "Signs together with other keys: weight 1 of 2",
      "Can sign for this account",
      "Not a signer on this account: its weight is 0",
      "Not a signer on this account",
    ]
  `);
});

test("the claim conditions in English", () => {
  const at = 1_800_000_000;
  const date = new Date(at * 1000).toLocaleDateString();
  const later = new Date((at + 86_400 * 40) * 1000).toLocaleDateString();
  const read = (text: string | null): string | null =>
    text === null ? null : text.split(date).join("<date>").split(later).join("<later>");
  const until = { type: "before_absolute_time", absBeforeEpoch: String(at) } as const;
  const relative = {
    type: "before_relative_time",
    relBeforeSeconds: "60",
    deadlineEpoch: String(at + 86_400 * 40),
  } as const;
  expect(
    [
      describeClaimPredicate({ type: "unconditional" }, "en"),
      describeClaimPredicate(until, "en"),
      describeClaimPredicate(relative, "en"),
      describeClaimPredicate({ type: "and", predicates: [until, relative] }, "en"),
      describeClaimPredicate({ type: "or", predicates: [until, relative] }, "en"),
      describeClaimPredicate({ type: "or", predicates: [{ type: "unconditional" }] }, "en"),
      describeClaimPredicate({ type: "not", predicate: until }, "en"),
    ].map(read)
  ).toMatchInlineSnapshot(`
    [
      null,
      "Claimable until <date>.",
      "Claimable until <later>.",
      "Claimable until <date>. and Claimable until <later>.",
      "Claimable until <date>. or Claimable until <later>.",
      null,
      "This balance has a claim condition beyond a simple deadline; verify it before proceeding.",
    ]
  `);
});

function op(body: Record<string, unknown>): IntentOperation {
  return { source: SOURCE, ...body } as IntentOperation;
}

const SET_OPTIONS = {
  type: "set_options",
  signer: null,
  masterWeight: null,
  lowThreshold: null,
  medThreshold: null,
  highThreshold: null,
  homeDomain: null,
  setFlags: null,
  clearFlags: null,
  inflationDest: null,
};

test("every operation of a pre-authorized transaction in English", () => {
  const usdc = `USDC:${OTHER}`;
  const operations = [
    op({
      type: "path_payment_strict_send",
      sendAsset: usdc,
      sendAmount: "5",
      destination: SOURCE,
      destAsset: "native",
      destMin: "1.5",
      path: [],
    }),
    op({ type: "payment", destination: OTHER, asset: "native", amount: "2" }),
    op({ type: "change_trust", asset: usdc, limit: "0" }),
    op({ type: "change_trust", asset: usdc, limit: "100" }),
    op({
      type: "change_trust",
      asset: "pool",
      limit: "0",
      pool: { assetA: "native", assetB: usdc, fee: 30 },
    }),
    op({
      type: "liquidity_pool_withdraw",
      poolId: "ab".repeat(32),
      amount: "10",
      minAmountA: "1",
      minAmountB: "2",
    }),
    op({ type: "account_merge", destination: OTHER }),
    op({ type: "manage_sell_offer", offerId: "5", amount: "0" }),
    op({ type: "manage_sell_offer", offerId: "5", amount: "3" }),
    op({ type: "manage_data", name: "note", value: null }),
    op({ type: "manage_data", name: "note", value: "x" }),
    op(SET_OPTIONS),
    op({ ...SET_OPTIONS, signer: { key: OTHER, weight: 0, type: "ed25519_public_key" } }),
    op({
      ...SET_OPTIONS,
      signer: { key: OTHER, weight: 2, type: "ed25519_public_key" },
      masterWeight: 1,
      lowThreshold: 0,
      medThreshold: 1,
      highThreshold: 2,
      homeDomain: "example.com",
      setFlags: 1,
      clearFlags: 2,
      inflationDest: OTHER,
    }),
    op({ ...SET_OPTIONS, highThreshold: 3 }),
    op({ type: "claim_claimable_balance", balanceId: "00".repeat(36) }),
    op({ type: "revoke_sponsorship", entryKind: "data_entry", owner: OTHER }),
    op({ type: "revoke_sponsorship", entryKind: "trustline", owner: OTHER, poolId: "cd" }),
    op({ type: "unknown" }),
  ];
  expect(operations.map((o) => describeOperation(o, undefined, "en"))).toMatchInlineSnapshot(`
    [
      "Convert 5 USDC:GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC into at least 1.5 XLM, sent to GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA",
      "Pay 2 XLM to GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC",
      "Remove the USDC:GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC trustline",
      "Set the USDC:GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC trustline limit to 100",
      "Remove the XLM/USDC:GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC pool share trustline",
      "Withdraw 10 shares from liquidity pool abababababababababababababababababababababababababababababababab, receiving at least 1 of its first asset and 2 of its second",
      "Merge account GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA into GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC",
      "Cancel offer 5",
      "Change offer 5 to sell 3",
      "Delete data entry "note"",
      "Set data entry "note"",
      "Set options, changing nothing",
      "Set options: remove signer GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC",
      "Set options: set signer GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC to weight 2; set the master key weight to 1; set thresholds low 0, medium 1, high 2; set the home domain to "example.com"; set flags 1; clear flags 2; set the inflation destination to GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC",
      "Set options: set thresholds high 3",
      "Claim balance 000000000000000000000000000000000000000000000000000000000000000000000000",
      "Revoke the sponsorship of a data entry of GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC",
      "Revoke the sponsorship of the share trustline for liquidity pool cd of GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC",
      "Unrecognized operation ()",
    ]
  `);
});

function build(ops: xdr.Operation[], timebounds?: { minTime: number; maxTime: number }): string {
  const builder = new TransactionBuilder(new Account(SOURCE, "7"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
    ...(timebounds ? { timebounds } : {}),
  });
  if (!timebounds) builder.setTimeout(0);
  ops.forEach((o) => builder.addOperation(o));
  return builder.build().toXdr();
}

const call = (fn: string, args: xdr.ScVal[]): xdr.Operation =>
  Operation.invokeContractFunction({ contract: TOKEN, function: fn, args });
const address = (a: string): xdr.ScVal => nativeToScVal(a, { type: "address" });

test("contract calls and validity windows of a pre-authorized transaction in English", () => {
  const read = (xdrText: string) => {
    const summary = summarizeTransaction(xdrText, Networks.TESTNET);
    return [
      ...summary.operations.map((o) => operationLabel(o, "en")),
      validityText(summary.validity, "en"),
    ];
  };
  expect([
    read(
      build([
        call("transfer", [
          address(SOURCE),
          address(OTHER),
          nativeToScVal(BigInt(12_345_670), { type: "i128" }),
        ]),
        call("approve", [
          address(SOURCE),
          address(OTHER),
          nativeToScVal(BigInt(0), { type: "i128" }),
          nativeToScVal(500, { type: "u32" }),
        ]),
        call("withdraw", [address(SOURCE), nativeToScVal(5, { type: "u32" })]),
        call("refresh", []),
        Operation.bumpSequence({ bumpTo: "100" }),
        Operation.payment({ destination: OTHER, asset: Asset.native(), amount: "1" }),
      ])
    ),
    read(build([Operation.manageData({ name: "a", value: null })], { minTime: 0, maxTime: 0 })),
    read(
      build([Operation.manageData({ name: "a", value: null })], {
        minTime: 1_800_000_000,
        maxTime: 1_800_000_600,
      })
    ),
    read(
      build([Operation.manageData({ name: "a", value: null })], {
        minTime: 1_800_000_000,
        maxTime: 0,
      })
    ),
    read(
      build([Operation.manageData({ name: "a", value: null })], {
        minTime: 0,
        maxTime: 1_800_000_600,
      })
    ),
  ]).toMatchInlineSnapshot(`
    [
      [
        "Call transfer on contract CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR: from GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA to GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC, amount 12,345,670 in the token's smallest unit",
        "Call approve on contract CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR: from GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA for spender GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC, amount 0 in the token's smallest unit, until ledger 500",
        "Call withdraw on contract CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR: arguments address GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA; u32 5",
        "Call refresh on contract CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR, with no arguments",
        "Unrecognized operation (bumpSequence)",
        "Pay 1.0000000 XLM to GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC",
        "no time limit",
      ],
      [
        "Delete data entry "a"",
        "no time limit",
      ],
      [
        "Delete data entry "a"",
        "from 2027-01-15 08:00:00 UTC until 2027-01-15 08:10:00 UTC",
      ],
      [
        "Delete data entry "a"",
        "from 2027-01-15 08:00:00 UTC, with no end",
      ],
      [
        "Delete data entry "a"",
        "until 2027-01-15 08:10:00 UTC",
      ],
    ]
  `);
});
