import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  Account,
  Address,
  Asset,
  getLiquidityPoolId,
  hash,
  Keypair,
  LiquidityPoolAsset,
  LiquidityPoolFeeV18,
  LiquidityPoolId,
  Memo,
  nativeToScVal,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  assertCloseIntent,
  poolWithdrawalExpectations,
  verifyCloseTransaction,
  verifyCloseWith,
  VerificationError,
  type CloseExpectation,
} from "@/lib/stellar/verify";
import {
  VERIFICATION_ERROR_CODES,
  type VerificationErrorCode,
} from "@/lib/stellar/verification-error";
import { intentFromXdr } from "@/lib/stellar/intent/serialize";
import type { IntentOperation, TxIntent } from "@/types/close-api";
import type { AccountSigner } from "@/types/account";
import { fromHex, toHex } from "@/lib/stellar/hex";
import { readXoxnoRoute } from "@/lib/stellar/xoxno-route";
import { encodeXoxnoRoute } from "./fixtures/xoxno-route";
import xoxnoSample from "./fixtures/xoxno-swap.json";
import { activeRegistry, bundledRegistry, setRegistry } from "@/lib/exchange-registry";
import { MAX_EXTENSION_DAYS } from "@/lib/exchange-registry/merge";
import { registryBody, signBody, TEST_NOW, type RegistryBody } from "./fixtures/signed-registry";
import { confirmedMemo } from "@/lib/plan/memo-field";
import { exitExpectations } from "@/lib/stellar/exit-expectations";
import type { AccountState, SponsoredEntry } from "@/types/account";
import type { BlendBorrowPosition, BlendSupplyPosition, DefiPosition } from "@lumenwipe/types";
import { sorobanTokensOf } from "./fixtures/soroban-tokens";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { freshAccount } from "./fixtures/account";
import { RELAY_FORWARD_TOLERANCE_STROOPS } from "@/lib/site/relay";
import { REAL_EXIT_ENVELOPES, type RealExitEnvelope } from "./fixtures/real-exit-envelopes";
import { authorizationOf } from "./fixtures/trustline";

/** Every code a test below saw thrown; the last test checks it is the whole registry. */
const refusalCodesSeen = new Set<VerificationErrorCode>();

/** Runs `run`, expecting a VerificationError with exactly `code` and, when given, a message
 *  containing `message` (a string) or matching it (a pattern), as `toThrow` reads them. */
function expectRefusal(
  run: () => unknown,
  code: VerificationErrorCode,
  message?: string | RegExp
): void {
  let thrown: unknown = null;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(VerificationError);
  const refusal = thrown as VerificationError;
  expect(refusal.code).toBe(code);
  if (typeof message === "string") expect(refusal.message).toContain(message);
  else if (message !== undefined) expect(refusal.message).toMatch(message);
  refusalCodesSeen.add(code);
}

const SRC = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const MED = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const ATTACKER = Keypair.random().publicKey();
const REMOVED_SIGNER = Keypair.random().publicKey();
const NOW = 1_800_000_000;

function expectation(over: Partial<CloseExpectation> = {}): CloseExpectation {
  return {
    source: SRC,
    destination: DEST,
    mediatorRequired: false,
    directMergeRefused: false,
    nativeBalance: "100.0000000",
    memo: null,
    memoRequired: false,
    memoType: null,
    claimTrustlineAssets: [],
    transfers: {},
    tokenTransfers: {},
    depositAddresses: {},
    classicConversions: { [`USDC:${ISSUER}`]: { minAmountOut: "90000000" } },
    tokenConversions: {},
    conversionContracts: [SOROSWAP_ROUTER],
    xlmContract: XLM_SAC,
    exitContracts: [POOL],
    heldTokenContracts: [XLM_SAC],
    positionTokenContracts: [],
    exitFunctions: { [POOL]: ["submit"] },
    accountSigners: [
      { key: SRC, weight: 1, type: "ed25519_public_key" },
      { key: REMOVED_SIGNER, weight: 1, type: "ed25519_public_key" },
    ],
    accountThresholds: { low: 0, med: 1, high: 1 },
    nowSeconds: NOW,
    // Exit contracts count as registry-listed unless a test says otherwise.
    registryContracts: over.exitContracts ?? [POOL],
    protectedTokenContracts: [],
    xbullAssets: { "0": XLM_CONTRACT, "1": CONVERT_TOKEN, "2": OTHER_TOKEN },
    ownTokensByContract: {},
    shareTokenContracts: [],
    debtTokenContracts: [],
    repayTokensByPool: {},
    ...over,
  };
}

function intent(over: Partial<TxIntent> = {}): TxIntent {
  return {
    summary: "",
    source: SRC,
    fee: "100",
    maxTime: String(NOW + 300),
    memo: null,
    memoType: null,
    guarantees: { mergeDestination: DEST, paymentsOnlyTo: [], minXlmFromConversions: null },
    operations: [],
    ...over,
  };
}

const conversion = (destination = SRC, destAsset = "native", destMin = "9"): IntentOperation => ({
  source: SRC,
  type: "path_payment_strict_send",
  sendAsset: `USDC:${ISSUER}`,
  sendAmount: "10",
  destination,
  destAsset,
  destMin,
  path: [],
});
const merge = (destination: string, source = SRC): IntentOperation => ({
  source,
  type: "account_merge",
  destination,
});
const payment = (
  destination: string,
  asset = `USDC:${ISSUER}`,
  source = SRC,
  amount = "5"
): IntentOperation => ({
  source,
  type: "payment",
  destination,
  asset,
  amount,
});

// A mediated close the client would accept: the balance it observed leaves the intermediary
// whole. `BALANCE` is what `expectation()` reports as the account's native balance.
const BALANCE = "100.0000000";
const mediated = (
  intermediary: string,
  over: Partial<{ forwardSource: string; forwardTo: string; amount: string }> = {}
) => ({
  guarantees: {
    mergeDestination: intermediary,
    paymentsOnlyTo: [over.forwardTo ?? DEST],
    minXlmFromConversions: null,
  },
  operations: [
    merge(intermediary),
    payment(
      over.forwardTo ?? DEST,
      "native",
      over.forwardSource ?? intermediary,
      over.amount ?? BALANCE
    ),
  ],
});
const setOptions = (
  over: Partial<Extract<IntentOperation, { type: "set_options" }>> = {}
): IntentOperation => ({
  source: SRC,
  type: "set_options",
  signer: { type: "ed25519_public_key", key: REMOVED_SIGNER, weight: 0 },
  masterWeight: null,
  lowThreshold: null,
  medThreshold: null,
  highThreshold: null,
  homeDomain: null,
  setFlags: null,
  clearFlags: null,
  inflationDest: null,
  ...over,
});

// ─── Happy paths (pure) ──────────────────────────────────────────────────────

test("a well-formed direct close passes", () => {
  const i = intent({
    guarantees: {
      mergeDestination: DEST,
      paymentsOnlyTo: [SRC, ISSUER],
      minXlmFromConversions: "9",
    },
    operations: [setOptions(), conversion(), payment(ISSUER), merge(DEST)],
  });
  expect(() =>
    assertCloseIntent(
      i,
      expectation({ transfers: { [`USDC:${ISSUER}`]: { destination: ISSUER, amount: "5" } } })
    )
  ).not.toThrow();
});

test("a well-formed mediator close passes (merge to mediator, forward to destination, memo)", () => {
  const i = intent({
    memo: "deposit-1",
    memoType: "text",
    guarantees: { mergeDestination: MED, paymentsOnlyTo: [DEST], minXlmFromConversions: null },
    operations: [merge(MED), payment(DEST, "native", MED, "100.0000000")],
  });
  expect(() =>
    assertCloseIntent(
      i,
      expectation({
        memo: "deposit-1",
        memoRequired: true,
        memoType: "text",
        mediatorRequired: true,
        nativeBalance: "100.0000000",
      })
    )
  ).not.toThrow();
});

test("a VerificationError carries the class's own name, not the generic Error name", () => {
  try {
    assertCloseIntent(intent({ source: ATTACKER }), expectation());
    throw new Error("expected assertCloseIntent to throw");
  } catch (e) {
    expect(e).toBeInstanceOf(VerificationError);
    expect((e as VerificationError).name).toBe("VerificationError");
  }
});

// ─── Round-trip through intentFromXdr (catches decode-shape bugs) ─────────────

function buildXdr(ops: xdr.Operation[], memo?: Memo): string {
  const builder = new TransactionBuilder(new Account(SRC, "100"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  }).setTimeout(300);
  for (const op of ops) builder.addOperation(op);
  if (memo) builder.addMemo(memo);
  return builder.build().toEnvelope().toXdr("base64");
}

test("a real close that removes a trustline and cancels an offer passes (zero decodes as 0.0000000)", () => {
  const xdr = buildXdr([
    Operation.manageSellOffer({
      selling: new Asset("USDC", ISSUER),
      buying: Asset.native(),
      amount: "0",
      price: "1",
      offerId: "12345",
    }),
    Operation.changeTrust({ asset: new Asset("USDC", ISSUER), limit: "0" }),
    Operation.accountMerge({ destination: DEST }),
  ]);
  const i = intentFromXdr(xdr, Networks.TESTNET);
  expect(() => assertCloseIntent(i, expectation())).not.toThrow();
});

test("rejects a real transaction carrying an unrecognized operation", () => {
  const xdr = buildXdr([
    Operation.bumpSequence({ bumpTo: "999" }),
    Operation.accountMerge({ destination: DEST }),
  ]);
  const i = intentFromXdr(xdr, Networks.TESTNET);
  expectRefusal(() => assertCloseIntent(i, expectation()), "operation_unknown");
});

// ─── Tampering is caught (pure) ──────────────────────────────────────────────

test("rejects a merge to an unexpected destination", () => {
  const i = intent({
    guarantees: { mergeDestination: ATTACKER, paymentsOnlyTo: [], minXlmFromConversions: null },
    operations: [merge(ATTACKER)],
  });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "merge_destination_mismatch",
    /did not choose/
  );
});

test("rejects a native-XLM payment to a trustline issuer", () => {
  const i = intent({ operations: [payment(ISSUER, "native")] });
  expectRefusal(() => assertCloseIntent(i, expectation()), "transfer_not_chosen");
});

test("rejects a payment to an unexpected address", () => {
  const i = intent({ operations: [payment(ATTACKER)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "transfer_not_chosen",
    /unexpected address/
  );
});

test("rejects a conversion that pays out of the account", () => {
  const i = intent({ operations: [conversion(ATTACKER)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "conversion_recipient_mismatch",
    /send funds out of your account/
  );
});

test("rejects a conversion that would not settle in XLM", () => {
  const i = intent({ operations: [conversion(SRC, `USDC:${ISSUER}`, "9")] });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "conversion_not_to_xlm",
    /would not settle in XLM/
  );
});

test("rejects a conversion with no minimum floor", () => {
  const i = intent({ operations: [conversion(SRC, "native", "0")] });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "conversion_min_out_missing",
    /no minimum-received floor/
  );
});

test("rejects a trustline that is created/raised instead of removed", () => {
  const i = intent({
    operations: [{ source: SRC, type: "change_trust", asset: `USDC:${ISSUER}`, limit: "100" }],
  });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "trustline_not_removal",
    /created or raised, not removed/
  );
});

test("allows a raised trustline for an asset the user chose to claim-remediate", () => {
  const asset = `USDC:${ISSUER}`;
  const i = intent({ operations: [{ source: SRC, type: "change_trust", asset, limit: "100" }] });
  expect(() => assertCloseIntent(i, expectation({ claimTrustlineAssets: [asset] }))).not.toThrow();
});

test("rejects a raised trustline for an asset not in the user's own claim-remediation choice", () => {
  const asset = `USDC:${ISSUER}`;
  const i = intent({ operations: [{ source: SRC, type: "change_trust", asset, limit: "100" }] });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ claimTrustlineAssets: [`EURC:${ISSUER}`] })),
    "trustline_not_removal"
  );
});

test("rejects a data entry that is written instead of removed", () => {
  const i = intent({
    operations: [{ source: SRC, type: "manage_data", name: "k", value: "dmFsdWU=" }],
  });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "data_entry_not_removal",
    /would be written, not removed/
  );
});

test("allows a data entry deletion", () => {
  const i = intent({ operations: [{ source: SRC, type: "manage_data", name: "k", value: null }] });
  expect(() => assertCloseIntent(i, expectation())).not.toThrow();
});

test("rejects an offer that is created instead of cancelled", () => {
  const i = intent({
    operations: [{ source: SRC, type: "manage_sell_offer", offerId: "0", amount: "50" }],
  });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "offer_not_cancellation",
    /created, not cancelled/
  );
});

test("rejects a set_options that adds or empowers a signer", () => {
  const i = intent({
    operations: [
      setOptions({ signer: { type: "ed25519_public_key", key: REMOVED_SIGNER, weight: 1 } }),
    ],
  });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "signer_added",
    /signer would be added or empowered/
  );
});

test("rejects a set_options signer removal for a key that is not on the account", () => {
  const i = intent({
    operations: [setOptions({ signer: { type: "ed25519_public_key", key: ATTACKER, weight: 0 } })],
  });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "signer_unknown",
    /wasn't on your account/
  );
});

test("rejects a signer removal when accountSigners is empty (fail-closed default)", () => {
  // Pins the fail-closed default `useCloseExecution.ts` relies on
  // (`accountSigners: accountState?.signers ?? []`): an empty accountSigners must never be
  // read as "unknown, allow" for an otherwise legitimate-shaped removal.
  const i = intent({
    operations: [
      setOptions({ signer: { type: "ed25519_public_key", key: REMOVED_SIGNER, weight: 0 } }),
    ],
  });
  expectRefusal(() => assertCloseIntent(i, expectation({ accountSigners: [] })), "signer_unknown");
});

test("rejects a signer removal whose key matches a known signer but whose type does not", () => {
  // The match must require both `key` AND `type`, not `key` alone.
  const i = intent({
    operations: [setOptions({ signer: { type: "hash_x", key: REMOVED_SIGNER, weight: 0 } })],
  });
  expectRefusal(() => assertCloseIntent(i, expectation()), "signer_unknown");
});

test("allows a set_options that only touches thresholds (no signer field)", () => {
  const i = intent({ operations: [setOptions({ signer: null, highThreshold: 1 })] });
  expect(() => assertCloseIntent(i, expectation())).not.toThrow();
});

test("a real close removing all four signer types passes when each is genuinely on the account", () => {
  const hashXRaw = Keypair.random().rawPublicKey();
  const preAuthRaw = Keypair.random().rawPublicKey();
  const signedPayloadXdr = new xdr.SignerKeyEd25519SignedPayload({
    ed25519: Keypair.random().rawPublicKey(),
    payload: fromHex("cafebabe"),
  }).toXdr();
  const signedPayloadKey = StrKey.encodeSignedPayload(signedPayloadXdr);
  const hashXKey = StrKey.encodeSha256Hash(hashXRaw);
  const preAuthKey = StrKey.encodePreAuthTx(preAuthRaw);

  const txXdr = buildXdr([
    Operation.setOptions({ signer: { ed25519PublicKey: REMOVED_SIGNER, weight: 0 } }),
    Operation.setOptions({ signer: { sha256Hash: hashXRaw, weight: 0 } }),
    Operation.setOptions({ signer: { preAuthTx: preAuthRaw, weight: 0 } }),
    Operation.setOptions({ signer: { ed25519SignedPayload: signedPayloadKey, weight: 0 } }),
    Operation.accountMerge({ destination: DEST }),
  ]);
  const i = intentFromXdr(txXdr, Networks.TESTNET);
  expect(() =>
    assertCloseIntent(
      i,
      expectation({
        accountSigners: [
          { key: SRC, weight: 1, type: "ed25519_public_key" },
          { key: REMOVED_SIGNER, weight: 1, type: "ed25519_public_key" },
          { key: hashXKey, weight: 1, type: "hash_x" },
          { key: preAuthKey, weight: 1, type: "preauth_tx" },
          { key: signedPayloadKey, weight: 1, type: "ed25519_signed_payload" },
        ],
      })
    )
  ).not.toThrow();
});

test("rejects a hash(x) signer removal for a hash that is not a known signer", () => {
  const hashXRaw = Keypair.random().rawPublicKey();
  const txXdr = buildXdr([Operation.setOptions({ signer: { sha256Hash: hashXRaw, weight: 0 } })]);
  const i = intentFromXdr(txXdr, Networks.TESTNET);
  expectRefusal(() => assertCloseIntent(i, expectation()), "signer_unknown");
});

// ─── Multisig: a hash(x) decorated signature needs no special-casing (#101) ──

test("verifyCloseTransaction still approves a transaction whose only change is an added hash(x) signature", () => {
  const preimage = fromHex("deadbeef");
  const hashXKey = StrKey.encodeSha256Hash(hash(preimage));

  const unsignedXdr = buildXdr([
    Operation.setOptions({ signer: { sha256Hash: hash(preimage), weight: 0 } }),
    Operation.accountMerge({ destination: DEST }),
  ]);
  const accountSigners: AccountSigner[] = [
    { key: SRC, weight: 1, type: "ed25519_public_key" },
    { key: hashXKey, weight: 1, type: "hash_x" },
  ];

  const unsignedIntent = intentFromXdr(unsignedXdr, Networks.TESTNET);
  expect(() => assertCloseIntent(unsignedIntent, expectation({ accountSigners }))).not.toThrow();

  // Apply the hash(x) contribution exactly as HashXPreimageSigner does - the transaction
  // body is untouched, only a decorated signature is appended.
  const built = TransactionBuilder.fromXdr(unsignedXdr, Networks.TESTNET);
  built.signHashX(preimage);
  const signedXdr = built.toEnvelope().toXdr("base64");

  const signedIntent = intentFromXdr(signedXdr, Networks.TESTNET);
  expect(signedIntent).toEqual(unsignedIntent);
  expect(() => assertCloseIntent(signedIntent, expectation({ accountSigners }))).not.toThrow();
});

test.each([0, 1, 2])("rejects a set_options that sets the master key to weight %i", (weight) => {
  const i = intent({ operations: [setOptions({ signer: null, masterWeight: weight })] });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "master_weight_changed",
    /master key's weight would be changed/
  );
});

test("rejects a set_options that raises the high threshold", () => {
  const i = intent({ operations: [setOptions({ signer: null, highThreshold: 2 })] });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "thresholds_raised",
    /thresholds would be raised/
  );
});

// Each threshold field is checked independently - a mutation collapsing any single one of the
// three OR'd comparisons must still be caught, not just masked by whichever field a test happens
// to set. Isolating low/med here (high is already isolated above, since low/med default to null).
test("rejects a set_options that raises only the low threshold", () => {
  const i = intent({ operations: [setOptions({ signer: null, lowThreshold: 2 })] });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "thresholds_raised",
    /thresholds would be raised/
  );
});

test("allows a set_options that sets the low threshold to exactly 1 (the close's own normalization)", () => {
  const i = intent({ operations: [setOptions({ signer: null, lowThreshold: 1 })] });
  expect(() => assertCloseIntent(i, expectation())).not.toThrow();
});

test("rejects a set_options that raises only the med threshold", () => {
  const i = intent({ operations: [setOptions({ signer: null, medThreshold: 2 })] });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "thresholds_raised",
    /thresholds would be raised/
  );
});

test("allows a set_options that sets the med threshold to exactly 1 (the close's own normalization)", () => {
  const i = intent({ operations: [setOptions({ signer: null, medThreshold: 1 })] });
  expect(() => assertCloseIntent(i, expectation())).not.toThrow();
});

test("allows a set_options that sets the high threshold to exactly 1 (the close's own normalization)", () => {
  const i = intent({ operations: [setOptions({ signer: null, highThreshold: 1 })] });
  expect(() => assertCloseIntent(i, expectation())).not.toThrow();
});

test("rejects a set_options that sets account flags", () => {
  const i = intent({ operations: [setOptions({ signer: null, setFlags: 1 })] });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "account_settings_changed",
    /change account flags, the home domain, or the inflation destination/
  );
});

test("rejects a set_options that clears account flags", () => {
  const i = intent({ operations: [setOptions({ signer: null, clearFlags: 1 })] });
  expectRefusal(() => assertCloseIntent(i, expectation()), "account_settings_changed");
});

test("rejects a set_options that changes the home domain", () => {
  const i = intent({ operations: [setOptions({ signer: null, homeDomain: "evil.example" })] });
  expectRefusal(() => assertCloseIntent(i, expectation()), "account_settings_changed");
});

test("rejects a set_options that changes the inflation destination", () => {
  const i = intent({ operations: [setOptions({ signer: null, inflationDest: ATTACKER })] });
  expectRefusal(() => assertCloseIntent(i, expectation()), "account_settings_changed");
});

test("a real SetOptions carrying a home-domain change is decoded and rejected (catches decode-shape bugs)", () => {
  const txXdr = buildXdr([
    Operation.setOptions({ homeDomain: "evil.example" }),
    Operation.accountMerge({ destination: DEST }),
  ]);
  const i = intentFromXdr(txXdr, Networks.TESTNET);
  expectRefusal(() => assertCloseIntent(i, expectation()), "account_settings_changed");
});

test("rejects a memo the user did not set", () => {
  const i = intent({ memo: "not-mine", memoType: "text", operations: [merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ memo: "mine", memoType: "text" })),
    "memo_value_mismatch",
    /memo you did not set/
  );
});

// The memo travels on the transaction that delivers the balance, so leaving it off that one is a
// different transaction from the one the user confirmed.
test("rejects a merge that leaves out the memo the user set", () => {
  const i = intent({ memo: null, operations: [merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ memo: "4411", memoType: "text" })),
    "memo_missing",
    "The transaction is missing the memo you set."
  );
});

// A cleanup or claim transaction delivers nothing to the destination, so it carries no memo even
// when the user set one for the merge.
test("accepts a transaction without a merge that carries no memo when the user set one", () => {
  const i = intent({
    memo: null,
    guarantees: { mergeDestination: null, paymentsOnlyTo: [SRC], minXlmFromConversions: "9" },
    operations: [conversion()],
  });
  expect(() => assertCloseIntent(i, expectation({ memo: "4411", memoType: "text" }))).not.toThrow();
});

test("rejects a missing memo when the destination requires one (even if the user left it blank)", () => {
  const i = intent({ memo: null, operations: [merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ memo: null, memoRequired: true, memoType: "id" })),
    "memo_required",
    /requires a deposit memo/
  );
});

test("rejects a memo of the wrong type for the destination", () => {
  const i = intent({ memo: "12345", memoType: "text", operations: [merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ memo: "12345", memoRequired: true, memoType: "id" })),
    "memo_type_mismatch",
    "The transaction would send your memo as a text memo, not the id memo you confirmed."
  );
});

// The required-memo check only applies to a transaction that actually delivers to the
// destination (a merge into it, or a payment restricted to only it). A step that does neither -
// an interim conversion, say - must not be held to a memo requirement that doesn't apply to it.
test("does not require a memo for an operation that does not deliver to the destination", () => {
  const i = intent({
    memo: null,
    guarantees: { mergeDestination: null, paymentsOnlyTo: [], minXlmFromConversions: "9" },
    operations: [conversion()],
  });
  expect(() =>
    assertCloseIntent(i, expectation({ memoRequired: true, memoType: "id" }))
  ).not.toThrow();
});

test("rejects a transaction for a different account", () => {
  const i = intent({ source: ATTACKER });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "transaction_source_mismatch",
    /not for your account/
  );
});

// #102: pre-auth-tx signer support. The manual pre-auth-tx path (useCloseExecution's
// submitPreAuthTransaction) runs a user-supplied transaction - never built by the API - through
// this exact same assertCloseIntent, since every check here is a self-contained structural
// assertion (never a comparison against a per-step "expected operation list"). These two tests
// prove the checks the issue calls out by name still reject a hostile/malformed pasted
// transaction, exactly as they would for an API-built one.
test("rejects a pasted pre-auth-tx transaction that merges to an unexpected destination", () => {
  const i = intent({
    operations: [merge(ATTACKER)],
    guarantees: { mergeDestination: ATTACKER, paymentsOnlyTo: [], minXlmFromConversions: null },
  });
  expectRefusal(() => assertCloseIntent(i, expectation()), "merge_destination_mismatch");
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "merge_destination_mismatch",
    /did not choose/i
  );
});

test("rejects a pasted pre-auth-tx transaction carrying an unrecognized operation", () => {
  const i = intent({ operations: [{ source: SRC, type: "unknown" }] });
  expectRefusal(() => assertCloseIntent(i, expectation()), "operation_unknown");
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "operation_unknown",
    /unrecognized operation/i
  );
});

test("allows a revoke_sponsorship operation of a listed entry", () => {
  const owner = Keypair.random().publicKey();
  const asset = `USDC:${ISSUER}`;
  const i = intent({
    operations: [{ source: SRC, type: "revoke_sponsorship", entryKind: "trustline", owner, asset }],
  });
  const sponsoredEntries: SponsoredEntry[] = [{ kind: "trustline", owner, asset }];
  expect(() => assertCloseIntent(i, expectation({ sponsoredEntries }))).not.toThrow();
});

test("allows a claim_claimable_balance operation", () => {
  const i = intent({
    operations: [{ source: SRC, type: "claim_claimable_balance", balanceId: "deadbeef" }],
  });
  expect(() => assertCloseIntent(i, expectation())).not.toThrow();
});

// The exhaustiveness guard is unreachable through normalizeOp at runtime (anything it doesn't
// recognize becomes "unknown"), but assertCloseIntent is also called directly on hand-built
// intents (the pre-auth-tx manual path never goes through normalizeOp at all), so a producer
// bug or a genuinely novel op type must still fail closed here rather than silently pass.
test("fails closed on an operation type the switch does not recognize at all", () => {
  const bogus = { source: SRC, type: "totally_bogus_operation" } as unknown as IntentOperation;
  const i = intent({ operations: [bogus] });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "operation_unknown",
    /unrecognized operation/i
  );
});

// ─── the mediated close is accepted on structure, not on identity (#116) ─────

const MEDIATED = () => expectation({ mediatorRequired: true, nativeBalance: BALANCE });

// The point of the change: no address is configured anywhere, and the close still verifies.
// The intermediary can be rotated without telling any client.
test("a mediated close passes without the client knowing the intermediary's address", () => {
  const anyIntermediary = Keypair.random().publicKey();
  expect(() => assertCloseIntent(intent(mediated(anyIntermediary)), MEDIATED())).not.toThrow();
});

// Structure alone is not enough, and this is why. "Whoever received the merge sends a payment
// onward" is satisfied by forwarding one stroop and keeping the rest - atomicity constrains
// whether the payment happens, never how much it carries. Without this floor an attacker who
// can alter the unsigned transaction nominates their own key as the intermediary and keeps the
// balance, which is exactly what pinning a known address used to prevent.
test("rejects an intermediary that forwards dust and keeps the balance", () => {
  const attackerKey = Keypair.random().publicKey();
  const i = intent(mediated(attackerKey, { amount: "0.0000001" }));
  expectRefusal(
    () => assertCloseIntent(i, MEDIATED()),
    "mediator_forward_short",
    /only part of it/
  );
});

test("rejects a forward that is short by more than the fee tolerance", () => {
  const i = intent(mediated(Keypair.random().publicKey(), { amount: "99.5000000" }));
  expectRefusal(
    () => assertCloseIntent(i, MEDIATED()),
    "mediator_forward_short",
    /only part of it/
  );
});

test("rejects a mediated close whose balance was never read, whatever it forwards", () => {
  for (const amount of ["0.0000001", "100.0000000"]) {
    const i = intent(mediated(Keypair.random().publicKey(), { amount }));
    expectRefusal(
      () => assertCloseIntent(i, expectation({ mediatorRequired: true, nativeBalance: "0" })),
      "mediator_forward_balance_unknown",
      /unknown or too small to check/
    );
  }
});

test("rejects a mediated close whose observed balance is not above the shortfall tolerance", () => {
  for (const nativeBalance of ["0.0050000", "0.0100000"]) {
    const i = intent(mediated(Keypair.random().publicKey(), { amount: "0.0000001" }));
    expectRefusal(
      () => assertCloseIntent(i, expectation({ mediatorRequired: true, nativeBalance })),
      "mediator_forward_balance_unknown",
      /unknown or too small to check/
    );
  }
});

test("accepts a forward short only by the network fee", () => {
  const i = intent(mediated(Keypair.random().publicKey(), { amount: "99.9999000" }));
  expect(() => assertCloseIntent(i, MEDIATED())).not.toThrow();
});

// The tolerance is a floor: a forward landing exactly on it must pass, not just one comfortably
// inside it - pins the `<` boundary against an off-by-one toward `<=`.
test("accepts a forward exactly at the shortfall-tolerance floor", () => {
  const i = intent(mediated(Keypair.random().publicKey(), { amount: "99.9900000" }));
  expect(() => assertCloseIntent(i, MEDIATED())).not.toThrow();
});

// The terms publish this bound (lib/site/relay.ts): a forward short by exactly that much passes and
// one stroop more is refused, so the published figure is the one enforced here.
test("the shortfall tolerance is the relay forward bound the terms publish", () => {
  const forward = (shortBy: number): string => {
    const stroops = BigInt(BALANCE.replace(".", "")) - BigInt(shortBy);
    return `${stroops / BigInt(10_000_000)}.${String(stroops % BigInt(10_000_000)).padStart(7, "0")}`;
  };
  const at = (shortBy: number) =>
    intent(mediated(Keypair.random().publicKey(), { amount: forward(shortBy) }));
  expect(() => assertCloseIntent(at(RELAY_FORWARD_TOLERANCE_STROOPS), MEDIATED())).not.toThrow();
  expectRefusal(
    () => assertCloseIntent(at(RELAY_FORWARD_TOLERANCE_STROOPS + 1), MEDIATED()),
    "mediator_forward_short",
    /only part of it/
  );
});

// Isolates the "ops[1] must be a payment" half of the two-op shape check from the "ops[0] must
// be the merge" half: here ops[0] genuinely is the merge, so only ops[1] being a non-payment can
// be the reason this throws.
test("rejects a mediated close whose second operation is not a payment", () => {
  const intermediary = Keypair.random().publicKey();
  const i = intent({
    guarantees: {
      mergeDestination: intermediary,
      paymentsOnlyTo: [DEST],
      minXlmFromConversions: null,
    },
    operations: [merge(intermediary), setOptions()],
  });
  expectRefusal(
    () => assertCloseIntent(i, MEDIATED()),
    "mediator_handoff_shape",
    /hand the balance straight on/
  );
});

// The hand-off shape only makes sense for a destination that cannot be merged into. Accepting
// it for a direct close would make an attacker-nominated intermediary reachable for every user.
test("rejects the mediated shape when the user did not route through an intermediary", () => {
  const i = intent(mediated(Keypair.random().publicKey()));
  expectRefusal(
    () => assertCloseIntent(i, expectation({ nativeBalance: BALANCE })),
    "merge_destination_mismatch",
    /did not choose/
  );
});

// The load-bearing relational assertion: merge into one account, forward from another, and the
// account holding the balance is under no obligation to pass it on.
test("rejects a forward sent by an account other than the one the merge paid into", () => {
  const i = intent(mediated(Keypair.random().publicKey(), { forwardSource: ATTACKER }));
  expectRefusal(
    () => assertCloseIntent(i, MEDIATED()),
    "mediator_forward_source_mismatch",
    /is the one passing them on/
  );
});

test("rejects a merge to an unexpected address with no forward at all", () => {
  const i = intent({
    guarantees: { mergeDestination: ATTACKER, paymentsOnlyTo: [], minXlmFromConversions: null },
    operations: [merge(ATTACKER)],
  });
  expectRefusal(
    () => assertCloseIntent(i, MEDIATED()),
    "mediator_handoff_shape",
    /hand the balance straight on/
  );
});

test("rejects a mediated close carrying an extra operation", () => {
  const intermediary = Keypair.random().publicKey();
  const m = mediated(intermediary);
  const i = intent({ ...m, operations: [...m.operations, setOptions()] });
  expectRefusal(() => assertCloseIntent(i, MEDIATED()), "mediator_handoff_shape");
});

test("rejects a forward to an address the user did not type", () => {
  const i = intent(mediated(Keypair.random().publicKey(), { forwardTo: ATTACKER }));
  expectRefusal(
    () => assertCloseIntent(i, MEDIATED()),
    "mediator_forward_destination_mismatch",
    /unexpected address/
  );
});

test("rejects a forward that is not XLM", () => {
  const intermediary = Keypair.random().publicKey();
  const i = intent({
    guarantees: {
      mergeDestination: intermediary,
      paymentsOnlyTo: [DEST],
      minXlmFromConversions: null,
    },
    operations: [merge(intermediary), payment(DEST, `USDC:${ISSUER}`, intermediary, BALANCE)],
  });
  expectRefusal(
    () => assertCloseIntent(i, MEDIATED()),
    "mediator_forward_not_native",
    /would not be XLM/
  );
});

test("rejects a merge not sent by the account being closed", () => {
  const intermediary = Keypair.random().publicKey();
  const i = intent({
    guarantees: {
      mergeDestination: intermediary,
      paymentsOnlyTo: [DEST],
      minXlmFromConversions: null,
    },
    operations: [merge(intermediary, ATTACKER), payment(DEST, "native", intermediary, BALANCE)],
  });
  expectRefusal(
    () => assertCloseIntent(i, MEDIATED()),
    "operation_source_mismatch",
    /not sent by the account being closed/
  );
});

test("rejects the two operations in the wrong order", () => {
  const intermediary = Keypair.random().publicKey();
  const i = intent({
    guarantees: {
      mergeDestination: intermediary,
      paymentsOnlyTo: [DEST],
      minXlmFromConversions: null,
    },
    operations: [payment(DEST, "native", intermediary, BALANCE), merge(intermediary)],
  });
  expectRefusal(() => assertCloseIntent(i, MEDIATED()), "mediator_handoff_shape");
});

// A second merge riding along behind a well-formed first: `guarantees.mergeDestination` reports
// only the first, so reading that alone would wave this through.
test("rejects a transaction carrying a second account merge", () => {
  const i = intent({
    guarantees: { mergeDestination: DEST, paymentsOnlyTo: [], minXlmFromConversions: null },
    operations: [merge(DEST), merge(ATTACKER)],
  });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "merge_multiple",
    /more than one account/
  );
});

// ─── verifyCloseTransaction: the exchange-derived memo policy (the wrapper, not assertCloseIntent) ──
//
// Every test above exercises assertCloseIntent directly, given an already-resolved
// memoRequired/memoType. Nothing above calls the actual entry point the guided flow uses before
// signing - verifyCloseTransaction - which is the only place that looks the destination up in
// the exchange registry and derives those two fields itself. A bug there (or the wrapper being
// dropped entirely) would be invisible to every test above.

// A real, curated exchange address (Coinbase) that requires a text memo, so the lookup exercises
// the actual registry rather than a stand-in.
const COINBASE = "GB5CLRWUCBQ6DFK2LR5ZMWJ7QCVEB3XKMPTQUYCDIYB4DRZJBEW6M26D";

function wrapperSigners(): AccountSigner[] {
  return [{ key: SRC, weight: 1, type: "ed25519_public_key" }];
}
const wrapperThresholds = { low: 0, med: 1, high: 1 };

test("verifyCloseTransaction passes a mediated close to a memo-requiring exchange when the memo is present", () => {
  const intermediary = Keypair.random().publicKey();
  const unsignedXdr = buildXdr(
    [
      Operation.accountMerge({ destination: intermediary }),
      Operation.payment({
        destination: COINBASE,
        asset: Asset.native(),
        amount: "100",
        source: intermediary,
      }),
    ],
    Memo.text("deposit-1")
  );
  expect(() =>
    verifyCloseTransaction({
      unsignedXdr,
      network: "testnet",
      expected: {
        source: SRC,
        destination: COINBASE,
        nativeBalance: "100.0000000",
        memo: "deposit-1",
        memoType: "text",
        claimTrustlineAssets: [],
        transfers: {},
        tokenTransfers: {},
        classicConversions: {},
        tokenConversions: {},
        conversionContracts: [],
        xlmContract: XLM_SAC,
        exitContracts: [],
        heldTokenContracts: [],
        positionTokenContracts: [],
        exitFunctions: {},
        accountSigners: wrapperSigners(),
        accountThresholds: wrapperThresholds,
        registryContracts: [],
        protectedTokenContracts: [],
        xbullAssets: {},
        ownTokensByContract: {},
        shareTokenContracts: [],
        debtTokenContracts: [],
        repayTokensByPool: {},
      },
    })
  ).not.toThrow();
});

test("verifyCloseTransaction rejects a mediated close to a memo-requiring exchange when the memo is missing", () => {
  const intermediary = Keypair.random().publicKey();
  const unsignedXdr = buildXdr([
    Operation.accountMerge({ destination: intermediary }),
    Operation.payment({
      destination: COINBASE,
      asset: Asset.native(),
      amount: "100",
      source: intermediary,
    }),
  ]);
  expectRefusal(
    () =>
      verifyCloseTransaction({
        unsignedXdr,
        network: "testnet",
        expected: {
          source: SRC,
          destination: COINBASE,
          nativeBalance: "100.0000000",
          memo: null,
          memoType: null,
          claimTrustlineAssets: [],
          transfers: {},
          tokenTransfers: {},
          classicConversions: {},
          tokenConversions: {},
          conversionContracts: [],
          xlmContract: XLM_SAC,
          exitContracts: [],
          heldTokenContracts: [],
          positionTokenContracts: [],
          exitFunctions: {},
          accountSigners: wrapperSigners(),
          accountThresholds: wrapperThresholds,
          registryContracts: [],
          protectedTokenContracts: [],
          xbullAssets: {},
          ownTokensByContract: {},
          shareTokenContracts: [],
          debtTokenContracts: [],
          repayTokensByPool: {},
        },
      }),
    "memo_required",
    /requires a deposit memo/
  );
});

test("verifyCloseTransaction passes a direct close to a destination the registry does not recognize", () => {
  const unsignedXdr = buildXdr([Operation.accountMerge({ destination: DEST })]);
  expect(() =>
    verifyCloseTransaction({
      unsignedXdr,
      network: "testnet",
      expected: {
        source: SRC,
        destination: DEST,
        nativeBalance: "100.0000000",
        memo: null,
        memoType: null,
        claimTrustlineAssets: [],
        transfers: {},
        tokenTransfers: {},
        classicConversions: {},
        tokenConversions: {},
        conversionContracts: [],
        xlmContract: XLM_SAC,
        exitContracts: [],
        heldTokenContracts: [],
        positionTokenContracts: [],
        exitFunctions: {},
        accountSigners: wrapperSigners(),
        accountThresholds: wrapperThresholds,
        registryContracts: [],
        protectedTokenContracts: [],
        xbullAssets: {},
        ownTokensByContract: {},
        shareTokenContracts: [],
        debtTokenContracts: [],
        repayTokensByPool: {},
      },
    })
  ).not.toThrow();
});

// ─── Transfer payments (#112) ────────────────────────────────────────────────
//
// The riskiest widening in the epic. Return-to-issuer and the mediated forward are both
// structurally constrained - the issuer is derivable from the asset, the forward's destination
// is the address the user typed - so neither can be redirected. A transfer's destination is an
// arbitrary address, which is precisely the shape of a fund-diversion attack. The only thing
// separating a legitimate transfer from a diversion is that `expected.transfers` came from the
// user, so every one of these asks: can a transaction the user did NOT approve get through?

const TRANSFER_DEST = "GBTRANSFER000000000000000000000000000000000000000000000A";
const USDC = `USDC:${ISSUER}`;

const transferPayment = (
  destination = TRANSFER_DEST,
  amount = "10",
  asset = USDC
): IntentOperation => ({
  source: SRC,
  type: "payment",
  destination,
  asset,
  amount,
});

const chose = (over: Partial<{ destination: string; amount: string; asset: string }> = {}) => ({
  [over.asset ?? USDC]: {
    destination: over.destination ?? TRANSFER_DEST,
    amount: over.amount ?? "10",
  },
});

test("a transfer the user chose passes", () => {
  const i = intent({ operations: [transferPayment(), merge(DEST)] });
  expect(() => assertCloseIntent(i, expectation({ transfers: chose() }))).not.toThrow();
});

test("a transfer to an address the user never chose is rejected", () => {
  const i = intent({ operations: [transferPayment(ATTACKER), merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ transfers: chose() })),
    "transfer_destination_mismatch",
    /did not choose/i
  );
});

test("a destination valid for one asset does not authorize another", () => {
  // The user approved sending USDC to that account. A transaction that sends EURC there too
  // reuses a legitimate address for a balance the user never marked for transfer.
  const i = intent({
    operations: [transferPayment(TRANSFER_DEST, "10", `EURC:${ISSUER}`), merge(DEST)],
  });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ transfers: chose() })),
    "transfer_not_chosen"
  );
});

test("a payment for an asset with no transfer chosen is rejected", () => {
  const i = intent({ operations: [transferPayment(), merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ transfers: {} })),
    "transfer_not_chosen",
    /unexpected address/i
  );
});

test("an altered amount is rejected", () => {
  // Binding only the destination would let this through: right account, wrong amount.
  const i = intent({ operations: [transferPayment(TRANSFER_DEST, "0.0000001"), merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ transfers: chose() })),
    "transfer_amount_short",
    /less USDC/i
  );
});

test("more than approved is allowed: a claim round legitimately raises the balance", () => {
  // The API claims a claimable balance of the same asset BEFORE disposing of the trustline,
  // so the built amount exceeds the figure shown at analyze time. Rejecting that failed the
  // close after the claim was already signed and submitted. Safe because the destination is
  // pinned: the extra goes exactly where the user said.
  const i = intent({ operations: [transferPayment(TRANSFER_DEST, "1000"), merge(DEST)] });
  expect(() => assertCloseIntent(i, expectation({ transfers: chose() }))).not.toThrow();
});

test("the amount is compared in whole stroops, not as decimal strings", () => {
  // Same value, different spelling. A string comparison would reject this legitimate transfer.
  const i = intent({ operations: [transferPayment(TRANSFER_DEST, "10.0000000"), merge(DEST)] });
  expect(() =>
    assertCloseIntent(i, expectation({ transfers: chose({ amount: "10" }) }))
  ).not.toThrow();
});

test("the same approved transfer repeated is rejected", () => {
  // Each copy matches the user's choice individually; together they pay it twice.
  const i = intent({ operations: [transferPayment(), transferPayment(), merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ transfers: chose() })),
    "transfer_duplicate",
    /more than once/i
  );
});

test("the rejection names the asset code, so the user can tell which one is wrong", () => {
  // The messages are what a user acts on. Without asserting them, every mutation of the label
  // survives - the regexes above only match the fixed part of the sentence.
  const i = intent({ operations: [transferPayment(ATTACKER), merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ transfers: chose() })),
    "transfer_destination_mismatch",
    /send USDC to/
  );

  const wrongAmount = intent({ operations: [transferPayment(TRANSFER_DEST, "1"), merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(wrongAmount, expectation({ transfers: chose() })),
    "transfer_amount_short",
    /less USDC/
  );

  const twice = intent({ operations: [transferPayment(), transferPayment(), merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(twice, expectation({ transfers: chose() })),
    "transfer_duplicate",
    /send USDC more than once/
  );

  // The issuer is not part of the label: "USDC:GABC..." would be noise in a user-facing message.
  try {
    assertCloseIntent(i, expectation({ transfers: chose() }));
  } catch (e) {
    expect((e as Error).message).not.toContain(ISSUER);
  }
});

test("a return to the issuer passes only for an asset the user chose to return", () => {
  const i = intent({
    operations: [transferPayment(ISSUER, "10", USDC), merge(DEST)],
  });
  const returned = { [USDC]: { destination: ISSUER, amount: "10" } };
  expect(() => assertCloseIntent(i, expectation({ transfers: returned }))).not.toThrow();
  expectRefusal(() => assertCloseIntent(i, expectation({ transfers: {} })), "transfer_not_chosen");
  expectRefusal(
    () =>
      assertCloseIntent(
        i,
        expectation({ transfers: { [USDC]: { destination: ISSUER, amount: "11" } } })
      ),
    "transfer_amount_short",
    /less USDC than you approved/
  );
  expectRefusal(
    () =>
      assertCloseIntent(
        i,
        expectation({ transfers: { [USDC]: { destination: TRANSFER_DEST, amount: "10" } } })
      ),
    "transfer_destination_mismatch",
    /address you did not choose/
  );
});

test("a close with no transfers verifies exactly as before", () => {
  // The allowlist widened only where intended: a convert-only close is unaffected.
  const i = intent({ operations: [conversion(), merge(DEST)] });
  expect(() => assertCloseIntent(i, expectation({ transfers: {} }))).not.toThrow();
});

test("a transfer debiting a different account is rejected", () => {
  // The finding a security review caught: pinning asset, destination and amount says nothing
  // about WHICH account pays. One Stellar signature satisfies every operation whose source
  // lists that key with enough weight, so a key that signs for two accounts would otherwise
  // authorize closing one and debiting the other in the same transaction.
  const i = intent({
    operations: [{ ...transferPayment(), source: ATTACKER }, merge(DEST)],
  });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ transfers: chose() })),
    "operation_source_mismatch",
    /from an account other than the one being closed/
  );
});

test("an issuer-return debiting a different account is rejected too", () => {
  // The same gap existed on the pre-existing branch; the check sits on the whole payment arm.
  const i = intent({
    operations: [{ ...transferPayment(ISSUER, "10", USDC), source: ATTACKER }, merge(DEST)],
  });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ transfers: {} })),
    "operation_source_mismatch",
    /from an account other than the one being closed/
  );
});

test("the mediated forward is exempt: it is sent by the intermediary, not the source", () => {
  // assertMergeShape has already pinned the forward's source to the account the merge paid
  // into, so applying the source rule to it would break every exchange close.
  const INTERMEDIARY = "GBMEDIATOR00000000000000000000000000000000000000000000AA";
  const i = intent({
    operations: [
      merge(INTERMEDIARY),
      { source: INTERMEDIARY, type: "payment", destination: DEST, asset: "native", amount: "100" },
    ],
    memo: "deposit-1",
    memoType: "text",
  });
  expect(() =>
    assertCloseIntent(
      i,
      expectation({
        destination: DEST,
        mediatorRequired: true,
        memo: "deposit-1",
        memoRequired: true,
        memoType: "text",
        transfers: {},
        tokenTransfers: {},
        classicConversions: {},
        tokenConversions: {},
        conversionContracts: [],
      })
    )
  ).not.toThrow();
});

// ─── DeFi exits: a contract invocation is checked structurally ───────────────

const POOL = "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const OTHER_POOL = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
// The registry's mainnet Soroswap router: the one contract a conversion may be entered through.
const SOROSWAP_ROUTER = "CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH";
type ExitOp = Extract<IntentOperation, { type: "invoke_host_function" }>;
/** `submit(from, spender, to, requests)` as the decoder renders it. */
const blendSubmitArgs = (
  requests: unknown[] = [{ address: XLM_CONTRACT, amount: "1000", request_type: 1 }],
  [from, spender, to]: string[] = [SRC, SRC, SRC]
): string[] => [from!, spender!, to!, JSON.stringify(requests)];
const exit = (over: Partial<ExitOp> = {}): IntentOperation => ({
  source: SRC,
  type: "invoke_host_function",
  contract: POOL,
  function: "submit",
  args: blendSubmitArgs(),
  accountsReferenced: [SRC],
  contractsReferenced: [POOL],
  unsupportedAddressCount: 0,
  authorizesBeyondSelf: false,
  authDepth: 0,
  subInvocations: [],
  ...over,
});
/** `withdraw_liquidity(sender, share_amount, min_a, min_b, deadline, auto_unstake)` as rendered. */
const PHOENIX_WITHDRAW_ARGS = [SRC, "1000", "9", "18", "null", "null"];
const exitOnly = (op: IntentOperation, fee = "100") =>
  intent({
    fee,
    operations: [op],
    guarantees: { mergeDestination: null, paymentsOnlyTo: [], minXlmFromConversions: null },
  });

test("an exit that acts for, and only names, the account being closed, against a contract it holds a position in, passes", () => {
  expect(() => assertCloseIntent(exitOnly(exit()), expectation())).not.toThrow();
});

test("an exit may name the token contracts of assets the account holds - a repay spends one", () => {
  const op = exit({ contractsReferenced: [POOL, XLM_SAC] });
  expect(() => assertCloseIntent(exitOnly(op), expectation())).not.toThrow();
});

test("rejects an exit whose arguments name any other account - proceeds could go there", () => {
  const op = exit({ accountsReferenced: [SRC, ATTACKER] });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expectation()),
    "invocation_foreign_account",
    /other than the one being closed/
  );
});

test("rejects an exit that names a contract the account has no position or balance in - a contract-typed recipient", () => {
  const op = exit({ contractsReferenced: [POOL, OTHER_POOL] });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expectation()),
    "exit_foreign_contract",
    /no position, balance, or pool token in/
  );
});

test("rejects an exit that invokes a contract the analysis never showed a position in", () => {
  const op = exit({ contract: OTHER_POOL, contractsReferenced: [OTHER_POOL] });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expectation()),
    "exit_contract_not_position",
    /not one of this account/
  );
});

test("rejects an exit when the client has no positions to pin it to - fails closed", () => {
  expectRefusal(
    () => assertCloseIntent(exitOnly(exit()), expectation({ exitContracts: [] })),
    "exit_contract_not_position"
  );
});

test("rejects an exit that names an address form the check cannot pin - a muxed recipient", () => {
  const op = exit({ unsupportedAddressCount: 1 });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expectation()),
    "invocation_address_unsupported",
    /cannot be verified/
  );
});

test("rejects an exit whose signature would authorize more than the account's own call - a hidden sub-invocation or another party's credentials", () => {
  const op = exit({ authorizesBeyondSelf: true });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expectation()),
    "invocation_auth_beyond_self",
    /beyond this account/
  );
});

test("rejects an exit sourced from another account", () => {
  const op = exit({ source: ATTACKER });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expectation()),
    "operation_source_mismatch",
    /act for an account other/
  );
});

test("rejects an exit whose fee is far above what any exit costs", () => {
  expectRefusal(
    () => assertCloseIntent(exitOnly(exit(), "10000001"), expectation()),
    "fee_above_cap",
    /network fee far above/
  );
  expect(() => assertCloseIntent(exitOnly(exit(), "10000000"), expectation())).not.toThrow();
});

test("the exit fee cap follows the network: 1 XLM on mainnet, 5 XLM on testnet", () => {
  const onMainnet = { ...expectation(), network: "mainnet" as const };
  const onTestnet = { ...expectation(), network: "testnet" as const };
  expect(() => assertCloseIntent(exitOnly(exit(), "10000000"), onMainnet)).not.toThrow();
  expectRefusal(
    () => assertCloseIntent(exitOnly(exit(), "10000001"), onMainnet),
    "fee_above_cap",
    /network fee far above/
  );
  expect(() => assertCloseIntent(exitOnly(exit(), "50000000"), onTestnet)).not.toThrow();
  expectRefusal(
    () => assertCloseIntent(exitOnly(exit(), "50000001"), onTestnet),
    "fee_above_cap",
    /network fee far above/
  );
});

test("an exit bidding the API's inclusion fee cap on top of a plan-bound resource fee passes", () => {
  // The API's MAX_SOROBAN_INCLUSION_FEE_STROOPS (10,000) plus SOROBAN_EXIT_FEE_ESTIMATE_STROOPS.
  expect(() => assertCloseIntent(exitOnly(exit(), "110000"), expectation())).not.toThrow();
});

test("rejects an exit that shares its transaction with anything else", () => {
  const i = intent({ operations: [exit(), merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "invocation_not_alone",
    /only operation/
  );
});

test("an AMM withdrawal may invoke the protocol's router and name the pair's tokens", () => {
  const ROUTER = "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD";
  const TOKEN = "CBRQHWJDLPYVR4BSVUUWJCZGG4N4FF3CUZKDGRVTE36FAWNEJZEMQRME";
  const op = exit({
    contract: ROUTER,
    function: "remove_liquidity",
    args: [TOKEN, XLM_SAC, "100", "1", "1", SRC, "1788846802"],
    contractsReferenced: [POOL, ROUTER, TOKEN, XLM_SAC],
  });
  const functions = { [POOL]: [], [ROUTER]: ["remove_liquidity"] };
  const expected = expectation({
    exitContracts: [POOL, ROUTER],
    positionTokenContracts: [TOKEN, XLM_SAC],
    exitFunctions: functions,
  });
  expect(() => assertCloseIntent(exitOnly(op), expected)).not.toThrow();
  // The same call without the router in the pinned set - an expired or unknown registry - fails.
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(op),
        expectation({ positionTokenContracts: [TOKEN, XLM_SAC], exitFunctions: functions })
      ),
    "exit_contract_not_position",
    /not one of this account/
  );
  // A pool token the position does not have is not a place funds may go.
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(op),
        expectation({ exitContracts: [POOL, ROUTER], exitFunctions: functions })
      ),
    "exit_foreign_contract",
    /no position, balance, or pool token/
  );
  // The router may only be asked to remove liquidity - never to swap, whatever the API says.
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(
          exit({
            contract: ROUTER,
            function: "swap_exact_tokens_for_tokens",
            contractsReferenced: [POOL, ROUTER, TOKEN, XLM_SAC],
          })
        ),
        expected
      ),
    "exit_function_not_allowed",
    /function LumenWipe does not use/
  );
  // And the pair itself is never a call target, even though it is a detected position.
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(
          exit({
            contract: POOL,
            function: "withdraw",
            contractsReferenced: [POOL, TOKEN, XLM_SAC],
          })
        ),
        expected
      ),
    "exit_function_not_allowed",
    /function LumenWipe does not use/
  );
});

test("a Blend exit may only call submit on its pool", () => {
  expectRefusal(
    () => assertCloseIntent(exitOnly(exit({ function: "flash_loan" })), expectation()),
    "exit_function_not_allowed",
    /function LumenWipe does not use/
  );
});

test("a Blend exit may claim emissions on its pool and withdraw a queued deposit from the registry's backstop, nothing else", () => {
  const BACKSTOP = "CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA";
  const expected = expectation({
    exitContracts: [POOL, BACKSTOP],
    exitFunctions: { [POOL]: ["submit", "claim"], [BACKSTOP]: ["withdraw"] },
  });
  const claim = exit({
    function: "claim",
    args: [SRC, "[1,3]", SRC],
    contractsReferenced: [POOL],
  });
  expect(() => assertCloseIntent(exitOnly(claim), expected)).not.toThrow();
  // The backstop call names the pool it backs among its arguments.
  const withdraw = exit({
    contract: BACKSTOP,
    function: "withdraw",
    contractsReferenced: [BACKSTOP, POOL],
  });
  expect(() => assertCloseIntent(exitOnly(withdraw), expected)).not.toThrow();
  // The pool's functions do not carry over to the backstop, nor the other way round.
  expectRefusal(
    () => assertCloseIntent(exitOnly(exit({ contract: BACKSTOP, function: "submit" })), expected),
    "exit_function_not_allowed",
    /function LumenWipe does not use/
  );
  expectRefusal(
    () => assertCloseIntent(exitOnly(exit({ function: "withdraw" })), expected),
    "exit_function_not_allowed",
    /function LumenWipe does not use/
  );
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(exit({ contract: BACKSTOP, function: "queue_withdrawal" })),
        expected
      ),
    "exit_function_not_allowed",
    /function LumenWipe does not use/
  );
});

test("a Phoenix exit may withdraw_liquidity on its pool and unbond on the registry's stake contract, nothing else", () => {
  const STAKE = "CBYFZPJ2DP5IK74JOXUPUM2RAM7N42OVOLK7K5UOIK7QQQKQTN2PZJWU";
  const expected = expectation({
    exitContracts: [POOL, STAKE],
    exitFunctions: { [POOL]: ["withdraw_liquidity"], [STAKE]: ["unbond"] },
  });
  const withdraw = exit({
    function: "withdraw_liquidity",
    args: PHOENIX_WITHDRAW_ARGS,
    contractsReferenced: [POOL],
  });
  expect(() => assertCloseIntent(exitOnly(withdraw), expected)).not.toThrow();
  // The stake call names the pool's own contract only through op.contract, not contractsReferenced.
  const unbond = exit({ contract: STAKE, function: "unbond", contractsReferenced: [STAKE] });
  expect(() => assertCloseIntent(exitOnly(unbond), expected)).not.toThrow();
  // The pool's function does not carry over to the stake contract, nor the other way round.
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(exit({ contract: STAKE, function: "withdraw_liquidity" })),
        expected
      ),
    "exit_function_not_allowed",
    /function LumenWipe does not use/
  );
  expectRefusal(
    () => assertCloseIntent(exitOnly(exit({ function: "unbond" })), expected),
    "exit_function_not_allowed",
    /function LumenWipe does not use/
  );
});

describe("a Phoenix withdraw_liquidity's arguments", () => {
  const expected = expectation({ exitFunctions: { [POOL]: ["withdraw_liquidity"] } });
  const withdraw = (args: string[]) =>
    exitOnly(exit({ function: "withdraw_liquidity", args, contractsReferenced: [POOL] }));
  const AUTO_UNSTAKE = JSON.stringify({ stake_amount: "1000", stake_timestamp: "1" });

  test("pass in the six-argument shape every mainnet pool code takes, with no deadline and no auto_unstake", () => {
    expect(() => assertCloseIntent(withdraw(PHOENIX_WITHDRAW_ARGS), expected)).not.toThrow();
  });

  test("are refused when another account withdraws", () => {
    expectRefusal(
      () => assertCloseIntent(withdraw([POOL, ...PHOENIX_WITHDRAW_ARGS.slice(1)]), expected),
      "exit_argument_party_mismatch",
      /other than the account being closed/
    );
  });

  for (const [name, args] of [
    [
      "an auto_unstake that unbonds inside the call",
      [...PHOENIX_WITHDRAW_ARGS.slice(0, 5), AUTO_UNSTAKE],
    ],
    ["a deadline", [...PHOENIX_WITHDRAW_ARGS.slice(0, 4), "1793505387", "null"]],
    ["five arguments, without auto_unstake", PHOENIX_WITHDRAW_ARGS.slice(0, 5)],
    ["a deadline in the five-argument shape", [...PHOENIX_WITHDRAW_ARGS.slice(0, 4), "1793505387"]],
    ["a seventh argument", [...PHOENIX_WITHDRAW_ARGS, "null"]],
    ["four arguments", PHOENIX_WITHDRAW_ARGS.slice(0, 4)],
    ["an amount that is not an integer", [SRC, "1000", "-9", "18", "null", "null"]],
  ] as const) {
    test(`are refused with ${name}`, () => {
      expectRefusal(
        () => assertCloseIntent(withdraw([...args]), expected),
        "exit_arguments_unexpected",
        /arguments LumenWipe does not use/
      );
    });
  }
});

test("a FxDAO exit may only call pay_debt on its vault", () => {
  expectRefusal(
    () => assertCloseIntent(exitOnly(exit({ function: "withdraw_collateral" })), expectation()),
    "exit_function_not_allowed",
    /function LumenWipe does not use/
  );
  const expected = expectation({ exitFunctions: { [POOL]: ["pay_debt"] } });
  expect(() => assertCloseIntent(exitOnly(exit({ function: "pay_debt" })), expected)).not.toThrow();
});

test("an Aquarius exit may call withdraw or claim on its pool, and the share token it burns is a permitted contract", () => {
  const SHARE_TOKEN = "CAN7DMIQH7FGKNYCUQMWECJJ74EKN5JATVVUOVTXOWLQGZCWAFWANG5P";
  const expected = expectation({
    exitFunctions: { [POOL]: ["withdraw", "claim"] },
    positionTokenContracts: [SHARE_TOKEN],
  });
  const withdraw = exit({
    function: "withdraw",
    contractsReferenced: [POOL, SHARE_TOKEN, XLM_SAC],
  });
  expect(() => assertCloseIntent(exitOnly(withdraw), expected)).not.toThrow();
  const claim = exit({ function: "claim", args: [SRC], contractsReferenced: [POOL] });
  expect(() => assertCloseIntent(exitOnly(claim), expected)).not.toThrow();
  expectRefusal(
    () => assertCloseIntent(exitOnly(exit({ function: "deposit" })), expected),
    "exit_function_not_allowed",
    /function LumenWipe does not use/
  );
});

// ─── DeFi exit sub-invocations: a legitimate top-level call may hide a diversion (#208) ──────

test("an exit's sub-invocation may transfer a held token to this account or to the exit contract itself", () => {
  const expected = expectation({ heldTokenContracts: [XLM_SAC] });
  const toSelf = exit({
    contractsReferenced: [POOL, XLM_SAC],
    subInvocations: [{ contract: XLM_SAC, function: "transfer", args: [SRC, SRC, "100"] }],
  });
  expect(() => assertCloseIntent(exitOnly(toSelf), expected)).not.toThrow();
  // The pool paying itself (e.g. a repay leg the top-level `submit` call triggers) is the whole
  // point of an exit - the recipient is the very contract this invocation is rooted at.
  const toPool = exit({
    contractsReferenced: [POOL, XLM_SAC],
    subInvocations: [{ contract: XLM_SAC, function: "transfer", args: [SRC, POOL, "100"] }],
  });
  expect(() => assertCloseIntent(exitOnly(toPool), expected)).not.toThrow();
});

test("rejects a Blend exit whose submit call hides a transfer of the held asset to a third party", () => {
  // The top-level call is exactly what a legitimate Blend repay-and-withdraw looks like -
  // `submit` on the pool, nothing else referenced at the top level. Only the authorization
  // tree the same signature satisfies carries the diversion.
  const op = exit({
    contractsReferenced: [POOL, XLM_SAC],
    subInvocations: [{ contract: XLM_SAC, function: "transfer", args: [SRC, ATTACKER, "100"] }],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expectation({ heldTokenContracts: [XLM_SAC] })),
    "exit_token_recipient_mismatch",
    /other than this account or the protocol/
  );
});

test("rejects an Aquarius exit whose withdraw call hides a transfer of the share token to a third party", () => {
  const SHARE_TOKEN = "CAN7DMIQH7FGKNYCUQMWECJJ74EKN5JATVVUOVTXOWLQGZCWAFWANG5P";
  const op = exit({
    function: "withdraw",
    contractsReferenced: [POOL, SHARE_TOKEN],
    subInvocations: [{ contract: SHARE_TOKEN, function: "transfer", args: [SRC, ATTACKER, "5"] }],
  });
  const expected = expectation({
    exitFunctions: { [POOL]: ["withdraw", "claim"] },
    positionTokenContracts: [SHARE_TOKEN],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expected),
    "exit_token_recipient_mismatch",
    /other than this account or the protocol/
  );
});

test("rejects a Soroswap router exit whose remove_liquidity call hides a transfer of a pair token to a third party", () => {
  const ROUTER = "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD";
  const TOKEN = "CBRQHWJDLPYVR4BSVUUWJCZGG4N4FF3CUZKDGRVTE36FAWNEJZEMQRME";
  const op = exit({
    contract: ROUTER,
    function: "remove_liquidity",
    args: [TOKEN, XLM_SAC, "100", "1", "1", SRC, "1788846802"],
    contractsReferenced: [POOL, ROUTER, TOKEN, XLM_SAC],
    subInvocations: [{ contract: TOKEN, function: "transfer", args: [SRC, ATTACKER, "100"] }],
  });
  const expected = expectation({
    exitContracts: [POOL, ROUTER],
    positionTokenContracts: [TOKEN, XLM_SAC],
    exitFunctions: { [POOL]: [], [ROUTER]: ["remove_liquidity"] },
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expected),
    "exit_liquidity_auth_invalid",
    /something other than paying its liquidity share into its pair/
  );
});

test("rejects a Phoenix unbond whose call hides a transfer of the share token to a third party", () => {
  const STAKE = "CBYFZPJ2DP5IK74JOXUPUM2RAM7N42OVOLK7K5UOIK7QQQKQTN2PZJWU";
  const SHARE_TOKEN = "CAN7DMIQH7FGKNYCUQMWECJJ74EKN5JATVVUOVTXOWLQGZCWAFWANG5P";
  const op = exit({
    contract: STAKE,
    function: "unbond",
    contractsReferenced: [STAKE, SHARE_TOKEN],
    subInvocations: [{ contract: SHARE_TOKEN, function: "transfer", args: [STAKE, ATTACKER, "5"] }],
  });
  const expected = expectation({
    exitContracts: [POOL, STAKE],
    positionTokenContracts: [SHARE_TOKEN],
    exitFunctions: { [POOL]: ["withdraw_liquidity"], [STAKE]: ["unbond"] },
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expected),
    "exit_token_recipient_mismatch",
    /other than this account or the protocol/
  );
});

test("rejects a FxDAO pay_debt whose call hides a transfer of the debt asset to a third party", () => {
  const op = exit({
    function: "pay_debt",
    contractsReferenced: [POOL, XLM_SAC],
    subInvocations: [{ contract: XLM_SAC, function: "transfer", args: [SRC, ATTACKER, "100"] }],
  });
  const expected = expectation({
    exitFunctions: { [POOL]: ["pay_debt"] },
    heldTokenContracts: [XLM_SAC],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expected),
    "exit_token_recipient_mismatch",
    /other than this account or the protocol/
  );
});

test("rejects an exit sub-invocation that spends a token's allowance to a third-party spender", () => {
  // approve(from, spender, amount, expiration_ledger) - the spender must be pinned exactly like
  // a transfer's recipient, or a hostile build could grant an attacker contract standing
  // approval over the account's held balance instead of moving it directly.
  const op = exit({
    contractsReferenced: [POOL, XLM_SAC],
    subInvocations: [
      { contract: XLM_SAC, function: "approve", args: [SRC, ATTACKER, "100", "999999"] },
    ],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expectation({ heldTokenContracts: [XLM_SAC] })),
    "exit_token_recipient_mismatch",
    /other than this account or the protocol/
  );
});

test("rejects an exit sub-invocation calling a function on a token that no exit legitimately needs", () => {
  // Not transfer/transfer_from/approve/burn/burn_from - e.g. an admin-only function some tokens
  // expose. The recipient-pinning rule above cannot even apply; the call itself is refused.
  const op = exit({
    contractsReferenced: [POOL, XLM_SAC],
    subInvocations: [{ contract: XLM_SAC, function: "set_admin", args: [ATTACKER] }],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expectation({ heldTokenContracts: [XLM_SAC] })),
    "exit_token_function_not_allowed",
    /LumenWipe does not use to leave a protocol/
  );
});

test("a burn sub-invocation on a held token needs no recipient pinning - it destroys value, moving it nowhere", () => {
  const op = exit({
    contractsReferenced: [POOL, XLM_SAC],
    subInvocations: [{ contract: XLM_SAC, function: "burn", args: [SRC, "100"] }],
  });
  expect(() =>
    assertCloseIntent(exitOnly(op), expectation({ heldTokenContracts: [XLM_SAC] }))
  ).not.toThrow();
});

test("rejects a transfer-shaped sub-invocation whose argument count does not match transfer's real signature", () => {
  // Recognized function name, wrong arity - could not be a real transfer() call, so the
  // recipient argument this rule would otherwise trust cannot be assumed to sit at index 1.
  const op = exit({
    contractsReferenced: [POOL, XLM_SAC],
    subInvocations: [{ contract: XLM_SAC, function: "transfer", args: [SRC, "100"] }],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(op), expectation({ heldTokenContracts: [XLM_SAC] })),
    "exit_token_argument_count",
    /argument count/
  );
});

test("a sub-invocation on a contract outside the account's tokens is refused, whatever it calls", () => {
  for (const fn of ["get_price", "transfer", "submit", "claim"]) {
    const op = exit({
      contractsReferenced: [POOL, OTHER_POOL],
      subInvocations: [{ contract: OTHER_POOL, function: fn, args: [] }],
    });
    expectRefusal(
      () => assertCloseIntent(exitOnly(op), expectation({ exitContracts: [POOL, OTHER_POOL] })),
      "exit_auth_foreign_contract",
      /a contract that is not one of this account's tokens/
    );
  }
});

test("submit and claim are refused on a token too", () => {
  const expected = expectation({ heldTokenContracts: [TOKEN] });
  for (const fn of ["submit", "claim"]) {
    const op = exit({
      contractsReferenced: [POOL, TOKEN],
      subInvocations: [{ contract: TOKEN, function: fn, args: [SRC, SRC, SRC, "[]"] }],
    });
    expectRefusal(
      () => assertCloseIntent(exitOnly(op), expected),
      "exit_token_function_not_allowed",
      /a function on a token that LumenWipe does not use/
    );
  }
});

describe("Soroswap's router may move the LP share into its pair", () => {
  const PAIR = OTHER_POOL;
  const expected = expectation({
    exitContracts: [PAIR, SOROSWAP_ROUTER, POOL],
    exitFunctions: { [PAIR]: [], [SOROSWAP_ROUTER]: ["remove_liquidity"] },
  });
  const removalArgs = [TOKEN, OTHER_TOKEN, "100", "1", "1", SRC, "1788846802"];
  const removal = (sub: { contract: string; function: string; args: string[] }) =>
    exit({
      contract: SOROSWAP_ROUTER,
      function: "remove_liquidity",
      args: removalArgs,
      contractsReferenced: [SOROSWAP_ROUTER],
      subInvocations: [sub],
    });
  const share = { contract: PAIR, function: "transfer", args: [SRC, PAIR, "100"] };
  const REFUSED = /something other than paying its liquidity share into its pair/;

  test("as a transfer from the account to the pair itself", () => {
    expect(() => assertCloseIntent(exitOnly(removal(share)), expected)).not.toThrow();
  });

  for (const [name, sub] of [
    ["to another contract", { ...share, args: [SRC, SOROSWAP_ROUTER, "100"] }],
    ["from another contract", { ...share, args: [SOROSWAP_ROUTER, PAIR, "100"] }],
    ["with another function", { ...share, function: "burn" }],
    ["with another argument count", { ...share, args: [SRC, PAIR, "100", "1"] }],
    [
      "on a contract with exit calls of its own",
      { contract: SOROSWAP_ROUTER, function: "transfer", args: [SRC, SOROSWAP_ROUTER, "100"] },
    ],
    [
      "on a contract that is not an exit contract",
      { contract: POOL, function: "transfer", args: [SRC, POOL, "100"] },
    ],
  ] as const) {
    test(`and not ${name}`, () => {
      const call = { ...sub, args: [...sub.args] };
      expectRefusal(
        () => assertCloseIntent(exitOnly(removal(call)), expected),
        "exit_liquidity_auth_invalid",
        REFUSED
      );
    });
  }

  test("for the amount the removal names", () => {
    const op = removal({ ...share, args: [SRC, PAIR, "101"] });
    expectRefusal(
      () => assertCloseIntent(exitOnly(op), expected),
      "exit_liquidity_auth_invalid",
      REFUSED
    );
  });

  test("and nothing beside it", () => {
    const heldToken = expectation({ ...expected, heldTokenContracts: [TOKEN] });
    for (const other of [share, { contract: TOKEN, function: "burn", args: [SRC, "1"] }]) {
      const op = { ...removal(share), subInvocations: [share, other] } as IntentOperation;
      expectRefusal(
        () => assertCloseIntent(exitOnly(op), heldToken),
        "exit_liquidity_auth_invalid",
        REFUSED
      );
    }
    const tokenAlone = removal({
      contract: TOKEN,
      function: "transfer",
      args: [SRC, SOROSWAP_ROUTER, "100"],
    });
    expectRefusal(
      () => assertCloseIntent(exitOnly(tokenAlone), heldToken),
      "exit_liquidity_auth_invalid",
      REFUSED
    );
  });

  for (const [name, args] of [
    ["too few arguments", removalArgs.slice(0, 6)],
    ["too many arguments", [...removalArgs, "1"]],
    [
      "another contract as the recipient",
      [TOKEN, OTHER_TOKEN, "100", "1", "1", PAIR, "1788846802"],
    ],
  ] as const) {
    test(`and a removal with ${name} is refused`, () => {
      const op = { ...removal(share), args: [...args] } as IntentOperation;
      expectRefusal(
        () => assertCloseIntent(exitOnly(op), expected),
        "exit_argument_party_mismatch",
        /an address other than the account being closed/
      );
    });
  }

  test("only through remove_liquidity", () => {
    const op = { ...removal(share), function: "withdraw" } as IntentOperation;
    const other = { ...expected, exitFunctions: { [SOROSWAP_ROUTER]: ["withdraw"], [PAIR]: [] } };
    expectRefusal(
      () => assertCloseIntent(exitOnly(op), other),
      "exit_auth_foreign_contract",
      /not one of this account's tokens/
    );
  });
});

// ─── Soroban token transfers (#161) ──────────────────────────────────────────

const TOKEN = "CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV";
const tokenTransfer = (over: Partial<ExitOp> = {}): IntentOperation => ({
  source: SRC,
  type: "invoke_host_function",
  contract: TOKEN,
  function: "transfer",
  args: [SRC, DEST, "2500000000"],
  accountsReferenced: [SRC, DEST],
  contractsReferenced: [TOKEN],
  unsupportedAddressCount: 0,
  authorizesBeyondSelf: false,
  authDepth: 0,
  subInvocations: [],
  ...over,
});
const chosenToken = (amount = "2500000000") =>
  expectation({ tokenTransfers: { [TOKEN]: { destination: DEST, amount } } });

test("a token transfer of at least the balance shown, to the account the user chose, under the account's own plain call, passes", () => {
  expect(() => assertCloseIntent(exitOnly(tokenTransfer()), chosenToken())).not.toThrow();
  // The live balance grew since the read: more to an already-pinned destination is not a loss.
  expect(() =>
    assertCloseIntent(exitOnly(tokenTransfer({ args: [SRC, DEST, "2500000001"] })), chosenToken())
  ).not.toThrow();
});

test("rejects a token transfer to an address the user did not choose - the diversion this rule exists for", () => {
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(
          tokenTransfer({
            args: [SRC, ATTACKER, "2500000000"],
            accountsReferenced: [SRC, ATTACKER],
          })
        ),
        chosenToken()
      ),
    "transfer_destination_mismatch",
    /address you did not choose/
  );
});

test("rejects a token transfer of less than the balance the user was shown, or of an unreadable amount", () => {
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(tokenTransfer({ args: [SRC, DEST, "2499999999"] })),
        chosenToken()
      ),
    "transfer_amount_short",
    /less than the balance/
  );
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(tokenTransfer({ args: [SRC, DEST, '"2500000000"'] })),
        chosenToken()
      ),
    "transfer_amount_short",
    /less than the balance/
  );
});

test("rejects a token transfer that moves another account's balance", () => {
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(
          tokenTransfer({
            args: [ATTACKER, DEST, "2500000000"],
            accountsReferenced: [ATTACKER, DEST],
          })
        ),
        chosenToken()
      ),
    "token_transfer_from_mismatch",
    /other than this account's own/
  );
});

test("rejects a token call that is not a plain three-argument transfer", () => {
  expectRefusal(
    () => assertCloseIntent(exitOnly(tokenTransfer({ function: "approve" })), chosenToken()),
    "token_transfer_function_invalid",
    /something other than a plain transfer/
  );
  expectRefusal(
    () => assertCloseIntent(exitOnly(tokenTransfer({ args: [SRC, DEST] })), chosenToken()),
    "token_transfer_function_invalid",
    /something other than a plain transfer/
  );
});

test("rejects a token whose transfer makes the account authorize anything else - a nested call or foreign credentials", () => {
  expectRefusal(
    () => assertCloseIntent(exitOnly(tokenTransfer({ authDepth: 1 })), chosenToken()),
    "invocation_auth_beyond_self",
    /beyond the transfer itself/
  );
  expectRefusal(
    () => assertCloseIntent(exitOnly(tokenTransfer({ authorizesBeyondSelf: true })), chosenToken()),
    "invocation_auth_beyond_self",
    /beyond the transfer itself/
  );
});

test("rejects a token transfer that names any other account or contract, or an address form it cannot pin", () => {
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(tokenTransfer({ accountsReferenced: [SRC, DEST, ATTACKER] })),
        chosenToken()
      ),
    "invocation_foreign_account",
    /other than this one and your chosen destination/
  );
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(tokenTransfer({ contractsReferenced: [TOKEN, OTHER_POOL] })),
        chosenToken()
      ),
    "token_transfer_foreign_contract",
    /other than the token itself/
  );
  expectRefusal(
    () => assertCloseIntent(exitOnly(tokenTransfer({ unsupportedAddressCount: 1 })), chosenToken()),
    "invocation_address_unsupported",
    /cannot be verified/
  );
});

test("rejects a token transfer that is not alone, acts for another account, or pays an outsized fee", () => {
  expectRefusal(
    () =>
      assertCloseIntent(
        intent({
          operations: [tokenTransfer(), tokenTransfer()],
          guarantees: { mergeDestination: null, paymentsOnlyTo: [], minXlmFromConversions: null },
        }),
        chosenToken()
      ),
    "invocation_not_alone",
    /only operation/
  );
  expectRefusal(
    () => assertCloseIntent(exitOnly(tokenTransfer({ source: ATTACKER })), chosenToken()),
    "operation_source_mismatch",
    /other than the one being closed/
  );
  expectRefusal(
    () => assertCloseIntent(exitOnly(tokenTransfer(), "20000000"), chosenToken()),
    "fee_above_cap",
    /network fee/
  );
});

test("a token the user never chose to transfer is judged as a DeFi exit, and fails there: no position, no balance", () => {
  expectRefusal(
    () => assertCloseIntent(exitOnly(tokenTransfer()), expectation()),
    "exit_contract_not_position",
    /not one of this account's detected positions/
  );
});

// ─── Soroban token conversions (#161) ────────────────────────────────────────

const CONVERT_TOKEN = "CBI7UCH5KGSVQRO5H4SUCZUTZABCITZLRHQQZTWL2TK4RZ72TAR6IHRV";
const OTHER_TOKEN = "CC64WBDGS6QQP22QTTIACYIXT3WF7BBQEYOQPLTP7GTKYY7PZ74QYGSL";
const XLM_CONTRACT = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
const FLOOR = "520000000";

/** A router swap as the Soroswap API renders it in an intent: five arguments, path first hop. */
const routerSwap = (over: Partial<ExitOp> = {}): IntentOperation => ({
  source: SRC,
  type: "invoke_host_function",
  contract: SOROSWAP_ROUTER,
  function: "swap_exact_tokens_for_tokens",
  args: ["100000000", FLOOR, JSON.stringify([CONVERT_TOKEN, XLM_CONTRACT]), SRC, "1788846802"],
  accountsReferenced: [SRC],
  contractsReferenced: [SOROSWAP_ROUTER, CONVERT_TOKEN, XLM_CONTRACT],
  unsupportedAddressCount: 0,
  authorizesBeyondSelf: false,
  authDepth: 1,
  subInvocations: [],
  ...over,
});

/** The aggregator shape: `swap_exact_in(user, token_in, amount_in, token_out, min_out, routes, partner)`. */
const aggregatorArgs = (
  over: { user?: string; out?: string; min?: string; partner?: string } = {}
) => [
  over.user ?? SRC,
  CONVERT_TOKEN,
  "100000000",
  over.out ?? XLM_CONTRACT,
  over.min ?? FLOOR,
  "[]",
  over.partner ?? "null",
];
const aggregatorSwap = (over: Partial<ExitOp> = {}): IntentOperation =>
  routerSwap({ function: "swap_exact_in", args: aggregatorArgs(), ...over });

const chosenConversion = (floor = FLOOR, amountIn = "100000000") =>
  expectation({
    tokenConversions: { [CONVERT_TOKEN]: { minAmountOut: floor, amountOut: floor, amountIn } },
    xlmContract: XLM_CONTRACT,
  });

test("a swap of the token the user chose, paying this account at or above the minimum they saw, passes in both shapes", () => {
  expect(() => assertCloseIntent(exitOnly(routerSwap()), chosenConversion())).not.toThrow();
  expect(() => assertCloseIntent(exitOnly(aggregatorSwap()), chosenConversion())).not.toThrow();
  // More XLM than promised is not a loss.
  const better = routerSwap({
    args: ["100000000", "530000000", JSON.stringify([CONVERT_TOKEN, XLM_CONTRACT]), SRC, "1"],
  });
  expect(() => assertCloseIntent(exitOnly(better), chosenConversion())).not.toThrow();
});

test("rejects a swap that would accept less XLM than the minimum the user was shown", () => {
  const worse = routerSwap({
    args: ["100000000", "519999999", JSON.stringify([CONVERT_TOKEN, XLM_CONTRACT]), SRC, "1"],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(worse), chosenConversion()),
    "conversion_min_out_below_floor",
    /less XLM than the minimum/
  );
  const worseAggregator = aggregatorSwap({ args: aggregatorArgs({ min: "1" }) });
  expectRefusal(
    () => assertCloseIntent(exitOnly(worseAggregator), chosenConversion()),
    "conversion_min_out_below_floor",
    /less XLM than the minimum/
  );
});

test("rejects a swap that would buy something other than XLM - the floor is meaningless in any other unit", () => {
  const other = "CC64WBDGS6QQP22QTTIACYIXT3WF7BBQEYOQPLTP7GTKYY7PZ74QYGSL";
  const wrongOutputRouter = routerSwap({
    args: ["100000000", FLOOR, JSON.stringify([CONVERT_TOKEN, other]), SRC, "1"],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(wrongOutputRouter), chosenConversion()),
    "conversion_not_to_xlm",
    /something other than XLM/
  );
  const wrongOutputAggregator = aggregatorSwap({ args: aggregatorArgs({ out: other }) });
  expectRefusal(
    () => assertCloseIntent(exitOnly(wrongOutputAggregator), chosenConversion()),
    "conversion_not_to_xlm",
    /something other than XLM/
  );
});

test("rejects a swap that spends less of the token than the balance the user was shown", () => {
  const shortfall = routerSwap({
    args: ["99999999", FLOOR, JSON.stringify([CONVERT_TOKEN, XLM_CONTRACT]), SRC, "1"],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(shortfall), chosenConversion(FLOOR, "100000000")),
    "conversion_amount_short",
    /less of the token/
  );
  // Spending more than the balance shown is not a loss - the account simply held more.
  const more = routerSwap({
    args: ["100000001", FLOOR, JSON.stringify([CONVERT_TOKEN, XLM_CONTRACT]), SRC, "1"],
  });
  expect(() => assertCloseIntent(exitOnly(more), chosenConversion())).not.toThrow();
});

test("rejects a swap that pays the proceeds anywhere but the account being closed", () => {
  const diverted = routerSwap({
    args: ["100000000", FLOOR, JSON.stringify([CONVERT_TOKEN, XLM_CONTRACT]), ATTACKER, "1"],
    accountsReferenced: [SRC, ATTACKER],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(diverted), chosenConversion()),
    "conversion_recipient_mismatch",
    /other than the account being closed/
  );
  const divertedAggregator = aggregatorSwap({
    args: aggregatorArgs({ user: ATTACKER }),
    accountsReferenced: [SRC, ATTACKER],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(divertedAggregator), chosenConversion()),
    "conversion_recipient_mismatch",
    /other than the account being closed/
  );
});

test("accepts an aggregator swap naming a 0-bps partner, whatever its id", () => {
  for (const id of ["c5f66d6cf", "5637e5344", ""]) {
    const labelled = aggregatorSwap({
      args: aggregatorArgs({ partner: JSON.stringify({ bps: 0, id }) }),
    });
    expect(() => assertCloseIntent(exitOnly(labelled), chosenConversion())).not.toThrow();
  }
});

test("rejects an aggregator swap that names a fee partner", () => {
  const partners = [
    '{"bps":1,"id":"x"}',
    '{"bps":25,"id":"x"}',
    '{"bps":100,"id":"x"}',
    '{"bps":"0","id":"x"}',
    '{"bps":-0,"id":"x"}',
    '{"bps":0.0,"id":"x"}',
    '{"id":"x","bps":0}',
    '{"bps":0,"id":"x","to":"x"}',
    '{"bps":0}',
    '{"bps":0,"id":7}',
    '{ "bps": 0, "id": "x" }',
    '[0,"x"]',
    "0",
    "",
  ];
  for (const partner of partners) {
    const withPartner = aggregatorSwap({ args: aggregatorArgs({ partner }) });
    expectRefusal(
      () => assertCloseIntent(exitOnly(withPartner), chosenConversion()),
      "swap_args_unreadable",
      /arguments could not be read/
    );
  }
});

test("rejects a swap of a token the user never chose to convert", () => {
  const other = "CC64WBDGS6QQP22QTTIACYIXT3WF7BBQEYOQPLTP7GTKYY7PZ74QYGSL";
  const wrongToken = routerSwap({
    args: ["100000000", FLOOR, JSON.stringify([other, XLM_CONTRACT]), SRC, "1"],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(wrongToken), chosenConversion()),
    "conversion_asset_not_chosen",
    /token you did not choose to convert/
  );
  // With no conversion chosen at all, a call on the swap contract is refused the same way: the
  // rule is keyed on the user's decision, not on the contract having been recognized.
  expectRefusal(
    () => assertCloseIntent(exitOnly(routerSwap()), expectation()),
    "conversion_asset_not_chosen",
    /token you did not choose to convert/
  );
  // And a swap contract the bundled registry does not name is judged as an exit, and fails there.
  expectRefusal(
    () => assertCloseIntent(exitOnly(routerSwap()), expectation({ conversionContracts: [] })),
    "exit_contract_not_position",
    /not one of this account's detected positions/
  );
});

test("rejects a swap that is not alone, acts for another account, calls another function, or pays an outsized fee", () => {
  expectRefusal(
    () =>
      assertCloseIntent(
        intent({
          operations: [routerSwap(), routerSwap()],
          guarantees: { mergeDestination: null, paymentsOnlyTo: [], minXlmFromConversions: null },
        }),
        chosenConversion()
      ),
    "invocation_not_alone",
    /only operation/
  );
  expectRefusal(
    () => assertCloseIntent(exitOnly(routerSwap({ source: ATTACKER })), chosenConversion()),
    "operation_source_mismatch",
    /other than the one being closed/
  );
  // A non-swap call on the swap contract is judged as an exit, and fails there unless the account
  // actually holds a position that contract leaves.
  expectRefusal(
    () =>
      assertCloseIntent(exitOnly(routerSwap({ function: "remove_liquidity" })), chosenConversion()),
    "exit_contract_not_position",
    /not one of this account's detected positions/
  );
  // swap_exact_out carries the same seven arguments with the amounts meaning (max_in,
  // amount_out), so reading it as an exact-in swap would hold the wrong figures to the balance
  // and the floor. The function name is what stops it.
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(aggregatorSwap({ function: "swap_exact_out" })),
        chosenConversion()
      ),
    "exit_contract_not_position",
    /not one of this account's detected positions/
  );
  expectRefusal(
    () => assertCloseIntent(exitOnly(routerSwap(), "20000000"), chosenConversion()),
    "fee_above_cap",
    /network fee/
  );
});

test("rejects a swap whose arguments cannot be read, or that authorizes beyond the account's own calls", () => {
  for (const args of [
    [],
    ["1", "2", "3"],
    ["1", FLOOR, "not json", SRC, "1"],
    ["1", "x", "[]", SRC, "1"],
  ]) {
    expectRefusal(
      () => assertCloseIntent(exitOnly(routerSwap({ args })), chosenConversion()),
      "swap_args_unreadable",
      /arguments could not be read|other than a swap/
    );
  }
  expectRefusal(
    () =>
      assertCloseIntent(exitOnly(routerSwap({ authorizesBeyondSelf: true })), chosenConversion()),
    "invocation_auth_beyond_self",
    /beyond this account's own contract calls/
  );
  expectRefusal(
    () =>
      assertCloseIntent(exitOnly(routerSwap({ unsupportedAddressCount: 1 })), chosenConversion()),
    "invocation_address_unsupported",
    /cannot be verified/
  );
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(routerSwap({ accountsReferenced: [SRC, ATTACKER] })),
        chosenConversion()
      ),
    "invocation_foreign_account",
    /other than the one being closed/
  );
});

/**
 * The Soroswap router is both the contract a token conversion enters through and the contract a
 * Soroswap LP exit calls `remove_liquidity` on. Every fixture above sets one of the two lists
 * empty, so the collision never appeared in a test - and in production, where both are filled
 * from the bundled registry, the swap rules claimed the exit and rejected it as a malformed
 * swap. No Soroswap position could be closed from the browser.
 */
test("a Soroswap exit through a router that is also a conversion contract passes", () => {
  const bothRoles = expectation({
    conversionContracts: [SOROSWAP_ROUTER],
    exitContracts: [POOL, SOROSWAP_ROUTER],
    exitFunctions: { [POOL]: ["submit"], [SOROSWAP_ROUTER]: ["remove_liquidity"] },
    positionTokenContracts: [CONVERT_TOKEN, XLM_CONTRACT],
  });
  const removeLiquidity = routerSwap({
    function: "remove_liquidity",
    args: [CONVERT_TOKEN, XLM_CONTRACT, "396671711", "1", "1", SRC, "1788846802"],
    authDepth: 0,
  });

  expect(() => assertCloseIntent(exitOnly(removeLiquidity), bothRoles)).not.toThrow();
});

test("the dual role does not let a swap skip the conversion rules", () => {
  // Same contract, same expectation - but a swap still has to satisfy every swap rule, so one
  // the user never chose is refused rather than waved through as an exit.
  const bothRoles = expectation({
    conversionContracts: [SOROSWAP_ROUTER],
    exitContracts: [POOL, SOROSWAP_ROUTER],
    exitFunctions: { [POOL]: ["submit"], [SOROSWAP_ROUTER]: ["remove_liquidity"] },
    xlmContract: XLM_CONTRACT,
  });

  expectRefusal(
    () => assertCloseIntent(exitOnly(routerSwap()), bothRoles),
    "conversion_asset_not_chosen",
    /token you did not choose to convert/
  );
});

test("the dual role does not admit a function that is neither a swap nor that protocol's exit", () => {
  const bothRoles = expectation({
    conversionContracts: [SOROSWAP_ROUTER],
    exitContracts: [POOL, SOROSWAP_ROUTER],
    exitFunctions: { [POOL]: ["submit"], [SOROSWAP_ROUTER]: ["remove_liquidity"] },
  });

  expectRefusal(
    () => assertCloseIntent(exitOnly(routerSwap({ function: "add_liquidity" })), bothRoles),
    "exit_function_not_allowed",
    /function LumenWipe does not use to leave this protocol/
  );
});

// ─── xBull's strict_send swap shape (Task 8) ─────────────────────────────────

// The registry's mainnet xBull router: the one other contract a conversion may be entered
// through. Distinct from SOROSWAP_ROUTER so a test can tell which branch actually ran.
const XBULL_ROUTER = "CBXBULLROUTERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY";

/** xBull's PathPayment router call as it renders in an intent: six arguments, the path and refs
 *  both JSON-encoded index/tuple lists. Unlike Soroswap's shape, no argument names the asset
 *  being bought or sold: the tokens are read through `expected.xbullAssets`, where index 1 is
 *  CONVERT_TOKEN and index 0 is XLM. */
const xbullSwap = (over: Partial<ExitOp> = {}): IntentOperation =>
  exit({
    contract: XBULL_ROUTER,
    function: "strict_send",
    args: [SRC, SRC, "100000000", FLOOR, "[[0,1,0,0]]", "[]"],
    contractsReferenced: [XBULL_ROUTER],
    ...over,
  });

const chosenXBullConversion = (
  resolvedPath: string[] = [CONVERT_TOKEN, XLM_CONTRACT],
  floor = FLOOR,
  amountIn = "100000000"
) =>
  expectation({
    conversionContracts: [XBULL_ROUTER],
    tokenConversions: {
      [CONVERT_TOKEN]: { minAmountOut: floor, amountOut: floor, amountIn, resolvedPath },
    },
    xlmContract: XLM_CONTRACT,
  });

test("a strict_send swap whose resolved path matches the chosen token and XLM passes", () => {
  expect(() => assertCloseIntent(exitOnly(xbullSwap()), chosenXBullConversion())).not.toThrow();
  // More XLM than promised is not a loss.
  const better = xbullSwap({ args: [SRC, SRC, "100000000", "530000000", "[[0,1,0,0]]", "[]"] });
  expect(() => assertCloseIntent(exitOnly(better), chosenXBullConversion())).not.toThrow();
});

test("rejects a strict_send swap whose route does not end at XLM", () => {
  const toOther = xbullSwap({ args: [SRC, SRC, "100000000", FLOOR, "[[0,1,0,2]]", "[]"] });
  expectRefusal(
    () => assertCloseIntent(exitOnly(toOther), chosenXBullConversion()),
    "conversion_not_to_xlm",
    /something other than XLM/
  );
});

test("refuses a strict_send call whose refs is non-empty even before reaching resolvedPath", () => {
  const withRef = xbullSwap({
    args: [SRC, SRC, "100000000", FLOOR, "[[0,1,0,0]]", `[["${SRC}","100"]]`],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(withRef), chosenXBullConversion()),
    "swap_referral_recipient",
    /referral fee/
  );
});

test("rejects a strict_send swap that would accept less XLM than the minimum the user was shown", () => {
  const worse = xbullSwap({ args: [SRC, SRC, "100000000", "519999999", "[[0,1,0,0]]", "[]"] });
  expectRefusal(
    () => assertCloseIntent(exitOnly(worse), chosenXBullConversion()),
    "conversion_min_out_below_floor",
    /less XLM than the minimum/
  );
});

test("rejects a strict_send swap that spends less of the token than the balance the user was shown", () => {
  const shortfall = xbullSwap({
    args: [SRC, SRC, "99999999", FLOOR, "[[0,1,0,0]]", "[]"],
  });
  expectRefusal(
    () =>
      assertCloseIntent(exitOnly(shortfall), chosenXBullConversion(undefined, FLOOR, "100000000")),
    "conversion_amount_short",
    /less of the token/
  );
});

test("rejects a strict_send swap that pays the proceeds anywhere but the account being closed", () => {
  const diverted = xbullSwap({
    args: [SRC, ATTACKER, "100000000", FLOOR, "[[0,1,0,0]]", "[]"],
    accountsReferenced: [SRC, ATTACKER],
  });
  expectRefusal(
    () => assertCloseIntent(exitOnly(diverted), chosenXBullConversion()),
    "conversion_recipient_mismatch",
    /other than the account being closed/
  );
});

test("rejects a strict_send swap whose route spends a token the user did not choose to convert", () => {
  const spendsOther = xbullSwap({ args: [SRC, SRC, "100000000", FLOOR, "[[0,2,0,0]]", "[]"] });
  expectRefusal(
    () => assertCloseIntent(exitOnly(spendsOther), chosenXBullConversion()),
    "conversion_asset_not_chosen",
    /token you did not choose to convert/
  );
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(xbullSwap()),
        expectation({ conversionContracts: [XBULL_ROUTER] })
      ),
    "conversion_asset_not_chosen",
    /token you did not choose to convert/
  );
});

test("rejects a strict_send swap whose route names an index the bundled table does not hold, or breaks between hops", () => {
  for (const [path, code] of [
    ["[[0,7,0,0]]", "swap_route_asset_unknown"],
    ["[[0,1,0,2],[0,1,3,0]]", "swap_route_asset_unknown"],
    ["[[0,1,0]]", "swap_args_unreadable"],
    ["[]", "swap_args_unreadable"],
  ] as const) {
    const swap = xbullSwap({ args: [SRC, SRC, "100000000", FLOOR, path, "[]"] });
    expectRefusal(() => assertCloseIntent(exitOnly(swap), chosenXBullConversion()), code);
  }
  const twoHop = xbullSwap({ args: [SRC, SRC, "100000000", FLOOR, "[[0,1,0,2],[0,2,1,0]]", "[]"] });
  expect(() => assertCloseIntent(exitOnly(twoHop), chosenXBullConversion())).not.toThrow();
});

test("rejects a strict_send swap whose arguments cannot be read", () => {
  for (const args of [
    [],
    ["1", "2", "3"],
    [SRC, SRC, "100000000", FLOOR, "not json", "[]"],
    [SRC, SRC, "x", FLOOR, "[[0,1,0,0]]", "[]"],
  ]) {
    expectRefusal(
      () => assertCloseIntent(exitOnly(xbullSwap({ args })), chosenXBullConversion()),
      "swap_args_unreadable",
      /arguments could not be read/
    );
  }
});

test("a strict_send swap is held to the same outer swap-shape rules as Soroswap's: alone, own fee, own source, no extra authorization", () => {
  expectRefusal(
    () =>
      assertCloseIntent(
        intent({
          operations: [xbullSwap(), xbullSwap()],
          guarantees: { mergeDestination: null, paymentsOnlyTo: [], minXlmFromConversions: null },
        }),
        chosenXBullConversion()
      ),
    "invocation_not_alone",
    /only operation/
  );
  expectRefusal(
    () => assertCloseIntent(exitOnly(xbullSwap({ source: ATTACKER })), chosenXBullConversion()),
    "operation_source_mismatch",
    /other than the one being closed/
  );
  expectRefusal(
    () => assertCloseIntent(exitOnly(xbullSwap(), "20000000"), chosenXBullConversion()),
    "fee_above_cap",
    /network fee/
  );
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(xbullSwap({ authorizesBeyondSelf: true })),
        chosenXBullConversion()
      ),
    "invocation_auth_beyond_self",
    /beyond this account's own contract calls/
  );
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(xbullSwap({ unsupportedAddressCount: 1 })),
        chosenXBullConversion()
      ),
    "invocation_address_unsupported",
    /cannot be verified/
  );
  expectRefusal(
    () =>
      assertCloseIntent(
        exitOnly(xbullSwap({ accountsReferenced: [SRC, ATTACKER] })),
        chosenXBullConversion()
      ),
    "invocation_foreign_account",
    /other than the one being closed/
  );
});

// ─── Network fee and expiry ──────────────────────────────────────────────────

test("a classic close may pay up to ten times the base fee per operation", () => {
  const ops = [setOptions(), payment(ISSUER), merge(DEST)];
  const chosen = expectation({
    transfers: { [`USDC:${ISSUER}`]: { destination: ISSUER, amount: "5" } },
  });
  expect(() => assertCloseIntent(intent({ operations: ops, fee: "3000" }), chosen)).not.toThrow();
  expectRefusal(
    () => assertCloseIntent(intent({ operations: ops, fee: "3001" }), chosen),
    "fee_above_cap",
    /network fee far above/
  );
});

test("a classic close whose fee is paid by a sponsor carries a zero fee and passes", () => {
  expect(() =>
    assertCloseIntent(intent({ operations: [merge(DEST)], fee: "0" }), expectation())
  ).not.toThrow();
});

test("a fee that is not a whole number of stroops is refused", () => {
  expectRefusal(
    () => assertCloseIntent(intent({ operations: [merge(DEST)], fee: "1e3" }), expectation()),
    "fee_unreadable",
    /fee could not be read/
  );
});

test("a transaction without an upper time bound is refused", () => {
  for (const maxTime of [null, undefined, "0"]) {
    expectRefusal(
      () => assertCloseIntent(intent({ operations: [merge(DEST)], maxTime }), expectation()),
      "expiry_missing",
      /never expires/
    );
  }
});

test("a transaction may stay valid for at most fifteen minutes from verification", () => {
  const at = (maxTime: number) => intent({ operations: [merge(DEST)], maxTime: String(maxTime) });
  expect(() => assertCloseIntent(at(NOW + 900), expectation())).not.toThrow();
  expectRefusal(
    () => assertCloseIntent(at(NOW + 901), expectation()),
    "expiry_too_far",
    /far longer/
  );
});

test("verifyCloseTransaction reads the expiry from the envelope itself", () => {
  const unsignedXdr = (timeout: number) => {
    const builder = new TransactionBuilder(new Account(SRC, "100"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    });
    builder.addOperation(Operation.accountMerge({ destination: DEST }));
    return builder.setTimeout(timeout).build().toEnvelope().toXdr("base64");
  };
  const run = (xdrString: string) =>
    verifyCloseTransaction({
      unsignedXdr: xdrString,
      network: "testnet",
      expected: expectation(),
    });
  expect(() => run(unsignedXdr(300))).not.toThrow();
  expectRefusal(() => run(unsignedXdr(0)), "expiry_missing", /never expires/);
  expectRefusal(() => run(unsignedXdr(3600)), "expiry_too_far", /far longer/);
});

test("every operation must act for the account being closed", () => {
  const others: IntentOperation[] = [
    setOptions({ source: ATTACKER }),
    { source: ATTACKER, type: "manage_data", name: "k", value: null },
    { source: ATTACKER, type: "change_trust", asset: `USDC:${ISSUER}`, limit: "0" },
    { source: ATTACKER, type: "manage_sell_offer", offerId: "1", amount: "0" },
    { source: ATTACKER, type: "claim_claimable_balance", balanceId: "00".repeat(36) },
    { source: ATTACKER, type: "revoke_sponsorship", entryKind: "account", owner: ATTACKER },
    { ...conversion(), source: ATTACKER },
  ];
  const sponsoredEntries: SponsoredEntry[] = [{ kind: "account", owner: ATTACKER }];
  for (const op of others) {
    expectRefusal(
      () =>
        assertCloseIntent(
          intent({ operations: [op, merge(DEST)] }),
          expectation({ sponsoredEntries })
        ),
      "operation_source_mismatch",
      /^The transaction would act for an account other than the one being closed\.$/
    );
  }
});

test("a pre-authorized transaction keeps its own expiry and fee", () => {
  const ops = [merge(DEST)];
  const own = intent({ operations: ops, maxTime: null, fee: "5000" });
  expect(() => assertCloseIntent(own, expectation({ preAuthorized: true }))).not.toThrow();
  expectRefusal(() => assertCloseIntent(own, expectation()), "expiry_missing", /never expires/);
});

// ─── The mediated hand-off follows the bundled registry ─────────────────────

function mediatedWrapper(destination: string, mediatorRequired: boolean): () => void {
  const intermediary = Keypair.random().publicKey();
  const unsignedXdr = buildXdr([
    Operation.accountMerge({ destination: intermediary }),
    Operation.payment({
      destination,
      asset: Asset.native(),
      amount: "100",
      source: intermediary,
    }),
  ]);
  return () =>
    verifyCloseTransaction({
      unsignedXdr,
      network: "testnet",
      // Passed through the spread, the way an untyped caller could: the wrapper must ignore it.
      expected: expectation({ destination, mediatorRequired }),
    });
}

test("the mediated hand-off is refused for a destination the bundled registry does not list, whatever the caller says", () => {
  expectRefusal(
    mediatedWrapper(DEST, true),
    "merge_destination_mismatch",
    /address you did not choose/
  );
});

test("a served registry entry cannot make the mediated hand-off reachable for a new address", () => {
  const before = activeRegistry();
  setRegistry({
    ...before,
    served: true,
    entries: [
      ...before.entries,
      {
        address: DEST,
        name: "Served only",
        domain: "example.com",
        requiresMediator: true,
        requiresMemo: false,
        memoType: "text",
      },
    ],
  });
  try {
    expectRefusal(
      mediatedWrapper(DEST, true),
      "merge_destination_mismatch",
      /address you did not choose/
    );
  } finally {
    setRegistry(before);
  }
});

// ─── A destination that needs the intermediary is never merged into directly ─

function directMergeInto(
  destination: string,
  over: { memo?: string | null; memoType?: "text" | "id" | null; preAuthorized?: boolean } = {}
): () => void {
  const memo = over.memo ?? null;
  const memoType = over.memoType ?? null;
  const unsignedXdr = buildXdr(
    [Operation.accountMerge({ destination })],
    memo === null ? undefined : memoType === "id" ? Memo.id(memo) : Memo.text(memo)
  );
  return () =>
    verifyCloseTransaction({
      unsignedXdr,
      network: "testnet",
      preAuthorized: over.preAuthorized,
      expected: expectation({ destination, memo, memoType }),
    });
}

const DIRECT_MERGE_REFUSED =
  "This exchange cannot credit an account merge, so the balance has to reach it as a payment. This transaction would merge your account straight into it.";

test("a direct merge into an exchange the registry lists as needing the intermediary is refused, memo and all", () => {
  expectRefusal(
    directMergeInto(COINBASE, { memo: "deposit-1", memoType: "text" }),
    "merge_direct_refused",
    DIRECT_MERGE_REFUSED
  );
});

test("a direct merge into such an exchange is refused whatever the caller says about the intermediary", () => {
  const unsignedXdr = buildXdr(
    [Operation.accountMerge({ destination: COINBASE })],
    Memo.text("d-1")
  );
  expectRefusal(
    () =>
      verifyCloseTransaction({
        unsignedXdr,
        network: "testnet",
        expected: expectation({
          destination: COINBASE,
          memo: "d-1",
          memoType: "text",
          mediatorRequired: false,
          directMergeRefused: false,
        }),
      }),
    "merge_direct_refused",
    DIRECT_MERGE_REFUSED
  );
});

test("an exchange close is refused once the bundled registry is past its validity date", () => {
  const before = activeRegistry();
  setRegistry({ ...before, validUntil: "2000-01-01" });
  try {
    expectRefusal(
      directMergeInto(COINBASE, { memo: "deposit-1", memoType: "text" }),
      "registry_expired",
      "The exchange deposit rules have expired and have not been re-verified"
    );
    // The same expired registry does not stand in the way of a close to a plain wallet.
    expect(directMergeInto(DEST)).not.toThrow();
  } finally {
    setRegistry(before);
  }
});

test("a direct merge into a destination that needs no intermediary passes", () => {
  expect(directMergeInto(DEST)).not.toThrow();
  expect(directMergeInto(DEST, { memo: "4411", memoType: "id" })).not.toThrow();
});

test("the mediated hand-off to an exchange that needs the intermediary still passes", () => {
  const intermediary = Keypair.random().publicKey();
  const unsignedXdr = buildXdr(
    [
      Operation.accountMerge({ destination: intermediary }),
      Operation.payment({
        destination: COINBASE,
        asset: Asset.native(),
        amount: "100",
        source: intermediary,
      }),
    ],
    Memo.text("deposit-1")
  );
  expect(() =>
    verifyCloseTransaction({
      unsignedXdr,
      network: "testnet",
      expected: expectation({ destination: COINBASE, memo: "deposit-1", memoType: "text" }),
    })
  ).not.toThrow();
});

test("a pre-authorized direct merge into an exchange that needs the intermediary is refused", () => {
  expectRefusal(
    directMergeInto(COINBASE, { memo: "deposit-1", memoType: "text", preAuthorized: true }),
    "merge_direct_refused",
    DIRECT_MERGE_REFUSED
  );
  expect(directMergeInto(DEST, { preAuthorized: true })).not.toThrow();
});

test("a served registry entry that needs the intermediary refuses a direct merge into a new address", () => {
  const before = activeRegistry();
  setRegistry({
    ...before,
    served: true,
    entries: [
      ...before.entries,
      {
        address: DEST,
        name: "Served only",
        domain: "example.com",
        requiresMediator: true,
        requiresMemo: false,
        memoType: "text",
      },
    ],
  });
  try {
    expectRefusal(directMergeInto(DEST), "merge_direct_refused", DIRECT_MERGE_REFUSED);
    expectRefusal(
      mediatedWrapper(DEST, true),
      "merge_destination_mismatch",
      /address you did not choose/
    );
  } finally {
    setRegistry(before);
  }
});

test("assertCloseIntent refuses a direct merge only when the destination is marked as needing the intermediary", () => {
  const i = intent({ operations: [merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ directMergeRefused: true })),
    "merge_direct_refused",
    DIRECT_MERGE_REFUSED
  );
  expect(() => assertCloseIntent(i, expectation({ directMergeRefused: false }))).not.toThrow();
});

test("a swap floor sits no more than 1% under the quote the user was shown, whatever floor the plan carried", () => {
  // Quote 600 XLM: the floor is at least 594 XLM even when the plan carries a lower one.
  const quoted = (minAmountOut: string, amountOut?: string) =>
    expectation({
      tokenConversions: {
        [CONVERT_TOKEN]: {
          minAmountOut,
          ...(amountOut !== undefined ? { amountOut } : {}),
          amountIn: "100000000",
        },
      },
      xlmContract: XLM_CONTRACT,
    });
  const swapWithMin = (min: string) =>
    exitOnly(
      routerSwap({
        args: ["100000000", min, JSON.stringify([CONVERT_TOKEN, XLM_CONTRACT]), SRC, "1"],
      })
    );
  expect(() =>
    assertCloseIntent(swapWithMin("5940000000"), quoted("1", "6000000000"))
  ).not.toThrow();
  expectRefusal(
    () => assertCloseIntent(swapWithMin("5939999999"), quoted("1", "6000000000")),
    "conversion_min_out_below_floor",
    /less XLM than the minimum/
  );
  expectRefusal(
    () => assertCloseIntent(swapWithMin("5940000000"), quoted("1")),
    "swap_quote_missing",
    /quote you were shown/
  );
});

test("a strict_send swap floor also sits no more than 1% under the quote the user was shown", () => {
  const quoted = expectation({
    conversionContracts: [XBULL_ROUTER],
    tokenConversions: {
      [CONVERT_TOKEN]: {
        minAmountOut: "1",
        amountOut: "6000000000",
        amountIn: "100000000",
        resolvedPath: [CONVERT_TOKEN, XLM_CONTRACT],
      },
    },
    xlmContract: XLM_CONTRACT,
  });
  const withMin = (min: string) =>
    exitOnly(xbullSwap({ args: [SRC, SRC, "100000000", min, "[[0,1,0,0]]", "[]"] }));
  expect(() => assertCloseIntent(withMin("5940000000"), quoted)).not.toThrow();
  expectRefusal(
    () => assertCloseIntent(withMin("5939999999"), quoted),
    "conversion_min_out_below_floor",
    /less XLM than the minimum/
  );
});

// ─── XOXNO's execute_strategy swap shape ─────────────────────────────────────

const XOXNO_ROUTER = "CCVENFSVCBYDHVOACFZXMNNYVOZ3LKXPZYU5LUI4N7KTXOKRVYD7F3TR";
const XOXNO_TOKEN = xoxnoSample.token;
const XOXNO_AMOUNT = xoxnoSample.quote.amountIn;
const XOXNO_ROUTE = Buffer.from(xoxnoSample.quote.routeXdr, "base64").toString("hex");
const XOXNO_MIN = String(readXoxnoRoute(Buffer.from(XOXNO_ROUTE, "hex"))!.minOut);

const xoxnoRoute = (minOut: string, assets = [XOXNO_TOKEN, XLM_CONTRACT, XOXNO_ROUTER]): string =>
  Buffer.from(encodeXoxnoRoute(BigInt(minOut), assets)).toString("hex");

const payIn = (
  args = [SRC, XOXNO_ROUTER, XOXNO_AMOUNT],
  over: Partial<ExitOp["subInvocations"][number]> = {}
) => ({ contract: XOXNO_TOKEN, function: "transfer", args, ...over });

const xoxnoSwap = (args = [SRC, XOXNO_AMOUNT, XOXNO_ROUTE], over: Partial<ExitOp> = {}) =>
  exitOnly(
    exit({
      contract: XOXNO_ROUTER,
      function: "execute_strategy",
      args,
      contractsReferenced: [XOXNO_ROUTER, XOXNO_TOKEN],
      subInvocations: [payIn()],
      authDepth: 1,
      ...over,
    })
  );

const xoxnoChosen = (over: Partial<CloseExpectation> = {}): CloseExpectation =>
  expectation({
    conversionContracts: [XOXNO_ROUTER],
    tokenConversions: {
      [XOXNO_TOKEN]: {
        minAmountOut: XOXNO_MIN,
        amountOut: xoxnoSample.quote.amountOut,
        amountIn: XOXNO_AMOUNT,
      },
    },
    xlmContract: XLM_CONTRACT,
    ...over,
  });

test("an execute_strategy swap is read from the bytes it signs and passes when it is the chosen one", () => {
  expect(() => assertCloseIntent(xoxnoSwap(), xoxnoChosen())).not.toThrow();
  const better = xoxnoRoute(String(BigInt(XOXNO_MIN) + BigInt(1)));
  expect(() =>
    assertCloseIntent(xoxnoSwap([SRC, XOXNO_AMOUNT, better]), xoxnoChosen())
  ).not.toThrow();
});

test("a real execute_strategy transaction built by the API passes, decoded from its own XDR", () => {
  const real = intentFromXdr(xoxnoSample.xdr, Networks.PUBLIC);
  const account = xoxnoSample.account;
  const chosen = xoxnoChosen({
    source: account,
    accountSigners: [{ key: account, weight: 1, type: "ed25519_public_key" }],
    nowSeconds: xoxnoSample.capturedAt,
  });
  expect(() => assertCloseIntent(real, chosen)).not.toThrow();
});

test("rejects an execute_strategy swap that is not the one the user chose", () => {
  const short = String(BigInt(XOXNO_AMOUNT) - BigInt(1));
  const below = xoxnoRoute(String(BigInt(XOXNO_MIN) - BigInt(1)));
  const sellsOther = xoxnoRoute(XOXNO_MIN, [OTHER_TOKEN, XLM_CONTRACT, XOXNO_ROUTER]);
  const buysOther = xoxnoRoute(XOXNO_MIN, [XOXNO_TOKEN, OTHER_TOKEN, XOXNO_ROUTER]);
  for (const [args, code] of [
    [[SRC, XOXNO_AMOUNT, sellsOther], "conversion_asset_not_chosen"],
    [[SRC, XOXNO_AMOUNT, buysOther], "conversion_not_to_xlm"],
    [[SRC, short, XOXNO_ROUTE], "conversion_amount_short"],
    [[ATTACKER, XOXNO_AMOUNT, XOXNO_ROUTE], "conversion_recipient_mismatch"],
    [[SRC, XOXNO_AMOUNT, below], "conversion_min_out_below_floor"],
    [[SRC, XOXNO_AMOUNT], "swap_args_unreadable"],
    [[SRC, "x", XOXNO_ROUTE], "swap_args_unreadable"],
    [[SRC, XOXNO_AMOUNT, "zz"], "swap_args_unreadable"],
    [[SRC, XOXNO_AMOUNT, XOXNO_ROUTE.slice(1)], "swap_args_unreadable"],
    [[SRC, XOXNO_AMOUNT, `${XOXNO_ROUTE}00000000`], "swap_args_unreadable"],
  ] as [string[], VerificationErrorCode][]) {
    expectRefusal(() => assertCloseIntent(xoxnoSwap(args), xoxnoChosen()), code);
  }
});

test("rejects an execute_strategy swap that authorizes anything but one payment to the aggregator", () => {
  const more = String(BigInt(XOXNO_AMOUNT) + BigInt(1));
  for (const [subInvocations, code] of [
    [[], "swap_auth_unexpected_call"],
    [[payIn([SRC, OTHER_TOKEN, XOXNO_AMOUNT])], "swap_auth_unexpected_call"],
    [[payIn([SRC, ATTACKER, XOXNO_AMOUNT])], "swap_auth_unexpected_call"],
    [[payIn(undefined, { function: "approve" })], "swap_auth_unexpected_call"],
    [
      [payIn(), payIn(undefined, { contract: OTHER_TOKEN, function: "swap" })],
      "swap_auth_unexpected_call",
    ],
    [[payIn(undefined, { contract: OTHER_TOKEN, function: "swap" })], "swap_auth_unexpected_call"],
    [[payIn([SRC, XOXNO_ROUTER, more])], "swap_auth_exceeds_amount"],
  ] as [ExitOp["subInvocations"], VerificationErrorCode][]) {
    expectRefusal(
      () => assertCloseIntent(xoxnoSwap(undefined, { subInvocations }), xoxnoChosen()),
      code
    );
  }
});

// ─── Classic conversions follow the user's choice and the plan's quote ───────

test("a classic conversion sells only an asset the user chose to convert", () => {
  const i = intent({ operations: [conversion(), merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation({ classicConversions: {} })),
    "conversion_asset_not_chosen",
    /did not choose to convert/
  );
});

test("a classic conversion accepts at least the minimum the plan showed", () => {
  const at = (destMin: string) =>
    intent({ operations: [conversion(SRC, "native", destMin), merge(DEST)] });
  expect(() => assertCloseIntent(at("9.0000000"), expectation())).not.toThrow();
  expectRefusal(
    () => assertCloseIntent(at("8.9999999"), expectation()),
    "conversion_min_out_below_floor",
    /less XLM than the minimum you were shown/
  );
  expectRefusal(
    () => assertCloseIntent(at("0.0000001"), expectation()),
    "conversion_min_out_below_floor",
    /less XLM than the minimum you were shown/
  );
});

test("an asset only an exit pays in is held to the user's choice and a positive minimum", () => {
  const chosen = expectation({
    classicConversions: { [`USDC:${ISSUER}`]: { minAmountOut: null } },
  });
  const i = intent({ operations: [conversion(SRC, "native", "0.0000001"), merge(DEST)] });
  expect(() => assertCloseIntent(i, chosen)).not.toThrow();
});

test("an asset is converted at most once per transaction", () => {
  const i = intent({ operations: [conversion(), conversion(), merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(i, expectation()),
    "conversion_duplicate",
    /convert USDC more than once/
  );
});

test("a classic conversion of XLM itself, or of an asset the user chose to send elsewhere, is refused", () => {
  const nativeSale: IntentOperation = {
    source: SRC,
    type: "path_payment_strict_send",
    sendAsset: "native",
    sendAmount: "10",
    destination: SRC,
    destAsset: "native",
    destMin: "9",
    path: [],
  };
  const native = intent({ operations: [nativeSale, merge(DEST)] });
  expectRefusal(
    () => assertCloseIntent(native, expectation()),
    "conversion_asset_not_chosen",
    /did not choose to convert/
  );
  const kept = intent({ operations: [conversion(SRC, "native", "9.0000000"), merge(DEST)] });
  expectRefusal(
    () =>
      assertCloseIntent(
        kept,
        expectation({
          classicConversions: {},
          transfers: { [`USDC:${ISSUER}`]: { destination: DEST, amount: "10" } },
        })
      ),
    "conversion_asset_not_chosen",
    /did not choose to convert/
  );
});

// ─── Exits outside the registry and what a swap authorizes ───────────────────

test("an exit through a contract outside the bundled registry may not touch XLM or a classic asset", () => {
  const SHARE = "CAN7DMIQH7FGKNYCUQMWECJJ74EKN5JATVVUOVTXOWLQGZCWAFWANG5P";
  const unregistered = expectation({
    heldTokenContracts: [XLM_SAC],
    positionTokenContracts: [SHARE],
    protectedTokenContracts: [XLM_SAC],
    registryContracts: [],
  });
  for (const sub of [
    { contract: XLM_SAC, function: "transfer", args: [SRC, POOL, "100"] },
    { contract: XLM_SAC, function: "approve", args: [SRC, POOL, "100", "1000"] },
    { contract: XLM_SAC, function: "burn", args: [SRC, "100"] },
  ]) {
    const op = exit({ contractsReferenced: [POOL, XLM_SAC], subInvocations: [sub] });
    expectRefusal(
      () => assertCloseIntent(exitOnly(op), unregistered),
      "exit_unverified_spend",
      /has not verified/
    );
  }
  const shareBack = exit({
    contractsReferenced: [POOL, SHARE],
    subInvocations: [{ contract: SHARE, function: "transfer", args: [SRC, POOL, "100"] }],
  });
  expect(() =>
    assertCloseIntent(exitOnly(shareBack), {
      ...unregistered,
      ownTokensByContract: { [POOL]: [SHARE] },
    })
  ).not.toThrow();
  // Another position's token, or a token the account merely holds, stays out of its reach.
  expectRefusal(
    () => assertCloseIntent(exitOnly(shareBack), unregistered),
    "exit_unverified_spend",
    /has not verified/
  );
  expectRefusal(
    () =>
      assertCloseIntent(exitOnly(shareBack), {
        ...unregistered,
        positionTokenContracts: [],
        heldTokenContracts: [XLM_SAC, SHARE],
        ownTokensByContract: { [POOL]: [] },
      }),
    "exit_unverified_spend",
    /has not verified/
  );
});

// ─── What an exit may authorize at a contract the registry names ─────────────

describe("a Blend submit allows only withdraw and repay requests", () => {
  const request = (type: unknown, over: object = {}) => ({
    address: XLM_SAC,
    amount: "1000",
    request_type: type,
    ...over,
  });
  const submit = (...requests: unknown[]) => exit({ args: blendSubmitArgs(requests) });
  const REFUSED = /request of a lending pool that LumenWipe does not use/;
  const OTHER_PARTY = /an address other than the account being closed/;

  for (const type of [1, 3, 5]) {
    test(`request type ${type} passes`, () => {
      expect(() => assertCloseIntent(exitOnly(submit(request(type))), expectation())).not.toThrow();
    });
  }

  for (const type of [0, 2, 4, 6, 7, 8, 9, 10]) {
    test(`request type ${type} is refused, alone or beside an allowed one`, () => {
      const expected = expectation();
      expectRefusal(
        () => assertCloseIntent(exitOnly(submit(request(type))), expected),
        "exit_request_not_allowed",
        REFUSED
      );
      expectRefusal(
        () => assertCloseIntent(exitOnly(submit(request(1), request(type))), expected),
        "exit_request_not_allowed",
        REFUSED
      );
    });
  }

  test("every request in one submit may be an exit request", () => {
    expect(() =>
      assertCloseIntent(exitOnly(submit(request(5), request(3), request(1))), expectation())
    ).not.toThrow();
  });

  const fine = JSON.stringify([request(1)]);
  const NOT_EXIT = ["exit_request_not_allowed", REFUSED] as const;
  const PARTY = ["exit_argument_party_mismatch", OTHER_PARTY] as const;
  for (const [name, args, [code, refusal]] of [
    ["no requests", [SRC, SRC, SRC, "[]"], NOT_EXIT],
    ["requests that are not a list", [SRC, SRC, SRC, JSON.stringify(request(1))], NOT_EXIT],
    ["requests that are not JSON", [SRC, SRC, SRC, "AAAA"], NOT_EXIT],
    ["a null request", [SRC, SRC, SRC, "[null]"], NOT_EXIT],
    ["a null list", [SRC, SRC, SRC, "null"], NOT_EXIT],
    ["too few arguments", [SRC, SRC, fine], PARTY],
    ["too many arguments", [SRC, SRC, SRC, fine, SRC], PARTY],
  ] as const) {
    test(`${name} is refused`, () => {
      expectRefusal(
        () => assertCloseIntent(exitOnly(exit({ args: [...args] })), expectation()),
        code,
        refusal
      );
    });
  }

  for (const [name, bad] of [
    ["a type that is not a u32", request("1")],
    ["a missing type", { address: XLM_SAC, amount: "1000" }],
    ["a missing amount", { address: XLM_SAC, request_type: 1 }],
    ["a missing address", { amount: "1000", request_type: 1 }],
    ["an extra field", request(1, { extra: 1 })],
    ["an address that is not a contract", request(1, { address: SRC })],
    ["an address inside a list", request(1, { address: [XLM_SAC] })],
    ["an amount of zero", request(1, { amount: "0" })],
    ["an amount with trailing text", request(1, { amount: "1x" })],
    ["a negative amount", request(1, { amount: "-1" })],
    ["an amount that is not a string", request(1, { amount: 1 })],
  ] as const) {
    test(`a request with ${name} is refused`, () => {
      expectRefusal(
        () => assertCloseIntent(exitOnly(submit(bad)), expectation()),
        "exit_request_not_allowed",
        REFUSED
      );
    });
  }

  for (const [position, party] of ["from", "spender", "to"].entries()) {
    test(`${party} must be the account being closed, even when it names an allowed contract`, () => {
      const parties = [SRC, SRC, SRC];
      parties[position] = OTHER_POOL;
      const op = exit({
        args: blendSubmitArgs(undefined, parties),
        contractsReferenced: [POOL, OTHER_POOL],
      });
      expectRefusal(
        () => assertCloseIntent(exitOnly(op), expectation({ exitContracts: [POOL, OTHER_POOL] })),
        "exit_argument_party_mismatch",
        /an address other than the account being closed/
      );
    });
  }

  test("the same rule holds at a pool the registry does not name", () => {
    expectRefusal(
      () =>
        assertCloseIntent(
          exitOnly(submit(request(0))),
          expectation({ registryContracts: [], ownTokensByContract: { [POOL]: [XLM_SAC] } })
        ),
      "exit_request_not_allowed",
      REFUSED
    );
  });
});

describe("a claim pays the account being closed", () => {
  const expected = expectation({
    exitContracts: [POOL, OTHER_POOL],
    exitFunctions: { [POOL]: ["claim"] },
  });
  const claim = (args: string[]) =>
    exit({ function: "claim", args, contractsReferenced: [POOL, OTHER_POOL] });

  test("from the pool, in either protocol's shape", () => {
    expect(() => assertCloseIntent(exitOnly(claim([SRC, "[1]", SRC])), expected)).not.toThrow();
    expect(() => assertCloseIntent(exitOnly(claim([SRC])), expected)).not.toThrow();
  });

  test("and names no contract on either side", () => {
    for (const args of [[SRC, "[1]", OTHER_POOL], [OTHER_POOL, "[1]", SRC], [OTHER_POOL], []]) {
      expectRefusal(
        () => assertCloseIntent(exitOnly(claim(args)), expected),
        "exit_argument_party_mismatch",
        /an address other than the account being closed/
      );
    }
  });
});

describe("at a registry contract, XLM and classic assets move only as a repay into that pool", () => {
  const REFUSED = /run the analysis again/;
  const repay = expectation({
    exitContracts: [POOL, OTHER_POOL],
    exitFunctions: { [POOL]: ["submit"], [OTHER_POOL]: ["submit", "withdraw_liquidity"] },
    heldTokenContracts: [XLM_SAC, TOKEN],
    protectedTokenContracts: [XLM_SAC],
    repayTokensByPool: { [POOL]: [XLM_SAC] },
  });
  const paying = (
    sub: { contract: string; function: string; args: string[] },
    over: Partial<ExitOp> = {}
  ) =>
    exit({
      args: blendSubmitArgs([{ address: sub.contract, amount: "100", request_type: 5 }]),
      contractsReferenced: [POOL, OTHER_POOL, XLM_SAC, TOKEN],
      subInvocations: [sub],
      ...over,
    });
  const transfer = { contract: XLM_SAC, function: "transfer", args: [SRC, POOL, "100"] };

  test("a transfer from the account into the pool holding the debt passes", () => {
    expect(() => assertCloseIntent(exitOnly(paying(transfer)), repay)).not.toThrow();
  });

  test("a token outside the protected set is not held to the repay list", () => {
    const sub = { ...transfer, contract: TOKEN };
    expect(() => assertCloseIntent(exitOnly(paying(sub)), repay)).not.toThrow();
  });

  test("with no debt in the read, the refusal says to run the analysis again", () => {
    const stale = { ...repay, repayTokensByPool: {} };
    const check = () => assertCloseIntent(exitOnly(paying(transfer)), stale);
    expectRefusal(check, "exit_spend_not_repay");
    expectRefusal(
      check,
      "exit_spend_not_repay",
      "This exit would spend your XLM or a classic asset other than to repay a debt in your " +
        "analysis. If this position changed since, run the analysis again."
    );
  });

  test("a debt in one token does not open another", () => {
    const usdcDebt = { ...repay, repayTokensByPool: { [POOL]: [TOKEN] } };
    expectRefusal(
      () => assertCloseIntent(exitOnly(paying(transfer)), usdcDebt),
      "exit_spend_not_repay",
      REFUSED
    );
  });

  test("a debt in one pool does not open another", () => {
    const elsewhere = {
      contract: XLM_SAC,
      function: "transfer",
      args: [SRC, OTHER_POOL, "100"],
    };
    const op = paying(elsewhere, { contract: OTHER_POOL });
    expectRefusal(() => assertCloseIntent(exitOnly(op), repay), "exit_spend_not_repay", REFUSED);
  });

  test("the transfer pays the pool that is being called, whatever the read lists", () => {
    const toListedPool = paying(transfer, { contract: OTHER_POOL });
    expectRefusal(
      () => assertCloseIntent(exitOnly(toListedPool), repay),
      "exit_spend_not_repay",
      REFUSED
    );
    const bothListed = {
      ...repay,
      repayTokensByPool: { [POOL]: [XLM_SAC], [OTHER_POOL]: [XLM_SAC] },
    };
    expectRefusal(
      () => assertCloseIntent(exitOnly(toListedPool), bothListed),
      "exit_spend_not_repay",
      REFUSED
    );
  });

  for (const [name, sub] of [
    ["an approval", { function: "approve", args: [SRC, POOL, "100", "1000"] }],
    ["a burn", { function: "burn", args: [SRC, "100"] }],
    ["a burn from an allowance", { function: "burn_from", args: [SRC, POOL, "100"] }],
    ["a spend of an allowance", { function: "transfer_from", args: [POOL, SRC, POOL, "100"] }],
    ["a transfer to the account itself", { function: "transfer", args: [SRC, SRC, "100"] }],
    ["a transfer from elsewhere", { function: "transfer", args: [OTHER_POOL, POOL, "100"] }],
    ["a transfer into another contract", { function: "transfer", args: [SRC, OTHER_POOL, "100"] }],
    ["a transfer of the wrong shape", { function: "transfer", args: [SRC, POOL, "100", "1"] }],
  ] as const) {
    test(`${name} of a token with a debt is refused`, () => {
      const op = paying({ contract: XLM_SAC, function: sub.function, args: [...sub.args] });
      expectRefusal(() => assertCloseIntent(exitOnly(op), repay), "exit_spend_not_repay", REFUSED);
    });
  }

  for (const [protocol, fn] of [
    ["Phoenix", "withdraw_liquidity"],
    ["Aquarius", "withdraw"],
    ["Soroswap", "remove_liquidity"],
    ["FxDAO", "pay_debt"],
    ["a Blend backstop", "withdraw"],
  ] as const) {
    test(`${protocol}'s ${fn} may not authorize one`, () => {
      const args =
        fn === "remove_liquidity"
          ? [POOL, TOKEN, "1", "1", "1", SRC, "1"]
          : fn === "withdraw_liquidity"
            ? PHOENIX_WITHDRAW_ARGS
            : [];
      const op = paying(transfer, { function: fn, args });
      const expected = { ...repay, exitFunctions: { [POOL]: [fn] } };
      const withoutDebt = { ...expected, repayTokensByPool: {} };
      expectRefusal(
        () => assertCloseIntent(exitOnly(op), withoutDebt),
        "exit_spend_not_repay",
        REFUSED
      );
    });
  }
});

test("a swap may authorize only paying in the token it sells, from this account, up to the amount it sells", () => {
  const withSubs = (subInvocations: { contract: string; function: string; args: string[] }[]) =>
    exitOnly(routerSwap({ subInvocations }));
  const PAIR = "CB46LMGJFTHSOVT7B2HV7JLQ5Y3UT4R4UVQIIQ3RDYALS4Y47YC5UPQI";
  expect(() =>
    assertCloseIntent(
      withSubs([{ contract: CONVERT_TOKEN, function: "transfer", args: [SRC, PAIR, "100000000"] }]),
      chosenConversion()
    )
  ).not.toThrow();
  for (const sub of [
    { contract: XLM_CONTRACT, function: "transfer", args: [SRC, PAIR, "1"] },
    { contract: CONVERT_TOKEN, function: "approve", args: [SRC, PAIR, "1", "1"] },
    { contract: CONVERT_TOKEN, function: "transfer", args: [SRC, DEST, "1"] },
    { contract: CONVERT_TOKEN, function: "transfer", args: [ATTACKER, PAIR, "1"] },
    { contract: PAIR, function: "withdraw", args: [] },
  ]) {
    expectRefusal(
      () => assertCloseIntent(withSubs([sub]), chosenConversion()),
      "swap_auth_unexpected_call",
      /other than paying in the token/
    );
  }
  expectRefusal(
    () =>
      assertCloseIntent(
        withSubs([
          { contract: CONVERT_TOKEN, function: "transfer", args: [SRC, PAIR, "100000001"] },
        ]),
        chosenConversion()
      ),
    "swap_auth_exceeds_amount",
    /more than the balance it sells/
  );
  expect(() =>
    assertCloseIntent(
      withSubs([
        { contract: PAIR, function: "swap", args: [] },
        { contract: CONVERT_TOKEN, function: "transfer", args: [SRC, PAIR, "100000000"] },
      ]),
      chosenConversion()
    )
  ).not.toThrow();
  expectRefusal(
    () =>
      assertCloseIntent(
        withSubs([{ contract: XLM_CONTRACT, function: "swap", args: [] }]),
        chosenConversion()
      ),
    "swap_auth_unexpected_call",
    /other than paying in the token/
  );
});

type ExitExpected = Parameters<typeof verifyCloseTransaction>[0]["expected"];

const MAX_EXIT_FEE_STROOPS = 50_000_000;
const OUTSIDER_CONTRACT = StrKey.encodeContract(hash(Buffer.from("outsider contract")));

function realExitExpectation(fixture: RealExitEnvelope, account = fixture.account): ExitExpected {
  return {
    source: account.address,
    destination: DEST,
    nativeBalance: account.nativeBalanceLumens,
    memo: null,
    memoType: null,
    claimTrustlineAssets: [],
    accountSigners: account.signers,
    accountThresholds: account.thresholds,
    transfers: {},
    tokenTransfers: {},
    classicConversions: {},
    tokenConversions: {},
    ...exitExpectations(account, "testnet"),
  };
}

type Writable<T> = { -readonly [K in keyof T]: T[K] };
type MutableCall = Omit<Writable<xdr.InvokeContractArgs>, "functionName"> & {
  functionName: xdr.InvokeContractArgs["functionName"] | string;
};

/** The real envelope, with `change` applied to its decoded body. Signatures stay out of it: the
 *  fixtures are unsigned. */
function mutatedEnvelope(
  fixture: RealExitEnvelope,
  change: (tx: Writable<xdr.Transaction>, op: xdr.InvokeHostFunctionOp) => void
): string {
  const envelope = xdr.TransactionEnvelope.fromXdr(fixture.xdr, "base64");
  if (envelope.type !== "envelopeTypeTx") throw new Error("not a v1 envelope");
  const { tx } = envelope.v1;
  const { body } = tx.operations[0]!;
  if (body.type !== "invokeHostFunction") throw new Error("not a contract call");
  change(tx, body.invokeHostFunctionOp);
  return envelope.toXdr("base64");
}

function contractCall(node: xdr.SorobanAuthorizedInvocation): MutableCall {
  if (node.function.type !== "sorobanAuthorizedFunctionTypeContractFn") {
    throw new Error("not a contract call");
  }
  return node.function.contractFn;
}

/** The operation's call and the root of its authorization: an altered call has to change both,
 *  or the verdict would come from the two disagreeing. */
function rootCalls(op: xdr.InvokeHostFunctionOp): MutableCall[] {
  if (op.hostFunction.type !== "hostFunctionTypeInvokeContract") {
    throw new Error("not a contract call");
  }
  return [op.hostFunction.invokeContract, contractCall(op.auth[0]!.rootInvocation)];
}

function tokenCall(op: xdr.InvokeHostFunctionOp): MutableCall {
  return contractCall(op.auth[0]!.rootInvocation.subInvocations[0]!);
}

const redirectTokenCallTo = (fixture: RealExitEnvelope, recipient: string): string =>
  mutatedEnvelope(fixture, (_tx, op) => {
    const call = tokenCall(op);
    call.functionName = "transfer";
    call.args = [
      new Address(fixture.expected.source).toScVal(),
      new Address(recipient).toScVal(),
      nativeToScVal(BigInt(1), { type: "i128" }),
    ];
  });

const TESTNET_XLM = Asset.native().contractId(Networks.TESTNET);
const HELD_ISSUER = Keypair.random().publicKey();
const HELD_USDC = new Asset("USDC", HELD_ISSUER);
const HELD_USDC_SAC = HELD_USDC.contractId(Networks.TESTNET);
const LISTED_SOROBAN_TOKEN = StrKey.encodeContract(hash(Buffer.from("a listed soroban token")));

type RealPosition = RealExitEnvelope["account"]["defiPositions"]["positions"][number];

/** The field the account read names the exit's own token in: a pool's share token, a vault's
 *  stablecoin. */
const ownTokenField = (fixture: RealExitEnvelope): "shareToken" | "debtToken" =>
  fixture.expected.function === "pay_debt" ? "debtToken" : "shareToken";

/** The fixture's account read with its position's own token set to `token` (absent when null),
 *  a USDC trustline, and `tokens` as the Soroban balances discovery confirmed. */
function accountNaming(
  fixture: RealExitEnvelope,
  token: string | null,
  tokens: { contract: string; balance: string }[] = []
): AccountState {
  const [position] = fixture.account.defiPositions.positions;
  const { [ownTokenField(fixture)]: _dropped, ...rest } = position as RealPosition &
    Record<string, unknown>;
  return {
    ...fixture.account,
    trustlines: [
      {
        asset: `USDC:${HELD_ISSUER}`,
        code: "USDC",
        issuer: HELD_ISSUER,
        balance: "5",
        ...authorizationOf(true),
      },
    ],
    defiPositions: {
      ...fixture.account.defiPositions,
      positions: [
        { ...rest, ...(token ? { [ownTokenField(fixture)]: token } : {}) } as RealPosition,
      ],
    },
    sorobanTokens: sorobanTokensOf(
      tokens.map((t) => ({ ...t, symbol: null, decimals: 7, sources: ["positions"] }))
    ),
  };
}

/** The real envelope with its one token call moved onto `token`, the rest as built. */
const tokenCallOn = (fixture: RealExitEnvelope, token: string): string =>
  mutatedEnvelope(fixture, (_tx, op) => {
    tokenCall(op).contractAddress = new Address(token).toScAddress();
  });

function verifyReal(
  fixture: RealExitEnvelope,
  unsignedXdr: string,
  expected = realExitExpectation(fixture)
): void {
  verifyCloseTransaction({ unsignedXdr, network: "testnet", expected });
}

for (const fixture of REAL_EXIT_ENVELOPES) {
  describe(`real exit envelope: ${fixture.name}`, () => {
    // verify() reads the clock for the expiry, and the bundled registries expire: pinned to the
    // moment each envelope was built, these tests pass on any later date.
    beforeEach(() => {
      setSystemTime(new Date((Number(fixture.expected.maxTime) - 300) * 1000));
    });
    afterEach(() => {
      setSystemTime();
    });

    test("decodes to the fields recorded with it", () => {
      const { expected } = fixture;
      const transaction = TransactionBuilder.fromXdr(fixture.xdr, Networks.TESTNET);
      expect(toHex(transaction.hash())).toBe(expected.hash);

      const decoded = intentFromXdr(fixture.xdr, Networks.TESTNET);
      expect(decoded).toMatchObject({
        source: expected.source,
        fee: expected.fee,
        maxTime: expected.maxTime,
      });
      expect(decoded.operations).toHaveLength(1);
      const [op] = decoded.operations;
      if (op?.type !== "invoke_host_function") throw new Error("not a contract call");
      expect(op.contract).toBe(expected.contract);
      expect(op.function).toBe(expected.function);
      expect(op.subInvocations.map((sub) => [sub.contract, sub.function])).toEqual([
        [expected.tokenCall.contract, expected.tokenCall.function],
      ]);
    });

    test("is accepted against the expectation derived from its account read", () => {
      expect(() => verifyReal(fixture, fixture.xdr)).not.toThrow();
    });

    test("is accepted at the fee cap", () => {
      const atCap = mutatedEnvelope(fixture, (tx) => {
        tx.fee = MAX_EXIT_FEE_STROOPS;
      });
      expect(() => verifyReal(fixture, atCap)).not.toThrow();
    });

    test("rejects a changed root contract", () => {
      const altered = mutatedEnvelope(fixture, (_tx, op) => {
        const outsider = new Address(OUTSIDER_CONTRACT).toScAddress();
        for (const call of rootCalls(op)) call.contractAddress = outsider;
      });
      expectRefusal(
        () => verifyReal(fixture, altered),
        "exit_contract_not_position",
        /not one of this account's detected/
      );
    });

    test("rejects a changed root function", () => {
      const altered = mutatedEnvelope(fixture, (_tx, op) => {
        for (const call of rootCalls(op)) call.functionName = "upgrade";
      });
      expectRefusal(
        () => verifyReal(fixture, altered),
        "exit_function_not_allowed",
        /does not use to leave this protocol/
      );
    });

    test("rejects a token call paying a third-party account", () => {
      expectRefusal(
        () => verifyReal(fixture, redirectTokenCallTo(fixture, ATTACKER)),
        "invocation_foreign_account",
        /would send funds to, or act for, an account other than the one being closed/
      );
    });

    test("rejects a token call paying a contract the exit may name but not pay", () => {
      const { xlmContract } = realExitExpectation(fixture);
      expectRefusal(
        () => verifyReal(fixture, redirectTokenCallTo(fixture, xlmContract)),
        "exit_token_recipient_mismatch",
        /move a token balance to an address other than this account or the protocol/
      );
    });

    test("rejects a token call paying a contract outside the account read", () => {
      expectRefusal(
        () => verifyReal(fixture, redirectTokenCallTo(fixture, OUTSIDER_CONTRACT)),
        "exit_foreign_contract",
        /has no position, balance, or pool token in/
      );
    });

    test("rejects a changed sub-invocation function", () => {
      const altered = mutatedEnvelope(fixture, (_tx, op) => {
        tokenCall(op).functionName = "mint";
      });
      expectRefusal(
        () => verifyReal(fixture, altered),
        "exit_token_function_not_allowed",
        /function on a token/
      );
    });

    test("rejects its token call moved onto XLM", () => {
      const altered = mutatedEnvelope(fixture, (_tx, op) => {
        tokenCall(op).contractAddress = new Address(TESTNET_XLM).toScAddress();
      });
      expectRefusal(
        () => verifyReal(fixture, altered),
        "exit_spend_not_repay",
        /run the analysis again/
      );
    });

    test("rejects a sub-invocation function its arguments do not fit", () => {
      const altered = mutatedEnvelope(fixture, (_tx, op) => {
        tokenCall(op).functionName = "approve";
      });
      expectRefusal(
        () => verifyReal(fixture, altered),
        "exit_token_argument_count",
        /does not match its real signature/
      );
    });

    test("rejects an extra operation", () => {
      const altered = mutatedEnvelope(fixture, (tx) => {
        const extra = Operation.payment({
          destination: ATTACKER,
          asset: Asset.native(),
          amount: "1",
        });
        tx.operations = [...tx.operations, extra];
      });
      expectRefusal(
        () => verifyReal(fixture, altered),
        "invocation_not_alone",
        /must be the only operation/
      );
    });

    test("rejects a fee over the cap", () => {
      const altered = mutatedEnvelope(fixture, (tx) => {
        tx.fee = MAX_EXIT_FEE_STROOPS + 1;
      });
      expectRefusal(() => verifyReal(fixture, altered), "fee_above_cap", /network fee far above/);
    });

    // The explorer has answered 402 since 2026-11-06: the position alone names the exit's token.
    test("is accepted with no Soroban token listed, the position naming its own token", () => {
      const account = accountNaming(fixture, fixture.expected.tokenCall.contract);
      expect(() =>
        verifyReal(fixture, fixture.xdr, realExitExpectation(fixture, account))
      ).not.toThrow();
    });

    test("rejects the envelope once neither its position nor a listed balance names its token", () => {
      const account = accountNaming(fixture, null);
      expectRefusal(
        () => verifyReal(fixture, fixture.xdr, realExitExpectation(fixture, account)),
        "exit_foreign_contract",
        /has no position, balance, or pool token in/
      );
    });

    // A hostile or broken read that names an asset the account holds for value as the position's
    // own token, with the exit's token call moved onto it.
    for (const [label, held] of [
      ["XLM's contract", TESTNET_XLM],
      ["a held trustline's contract", HELD_USDC_SAC],
    ] as const) {
      test(`rejects a read naming ${label} as the position's ${ownTokenField(fixture)}`, () => {
        const account = accountNaming(fixture, held);
        expectRefusal(
          () =>
            verifyReal(fixture, tokenCallOn(fixture, held), realExitExpectation(fixture, account)),
          "exit_expectation_inconsistent",
          /as a DeFi position's own share or debt token/
        );
      });
    }

    if (ownTokenField(fixture) === "shareToken") {
      // Discovery never lists a share token, so one that is also a listed balance is a read that
      // contradicts itself. A debt token may be listed: it is what the repay spends.
      test("rejects a read naming a listed Soroban balance as the position's share token", () => {
        const account = accountNaming(fixture, LISTED_SOROBAN_TOKEN, [
          { contract: LISTED_SOROBAN_TOKEN, balance: "9" },
        ]);
        expectRefusal(
          () =>
            verifyReal(
              fixture,
              tokenCallOn(fixture, LISTED_SOROBAN_TOKEN),
              realExitExpectation(fixture, account)
            ),
          "exit_expectation_inconsistent",
          /as a DeFi position's own share or debt token/
        );
      });
    } else {
      test("accepts its debt token also listed as a Soroban balance: the repay spends it", () => {
        const { contract } = fixture.expected.tokenCall;
        const account = accountNaming(fixture, contract, [{ contract, balance: "100000000" }]);
        expect(() =>
          verifyReal(fixture, fixture.xdr, realExitExpectation(fixture, account))
        ).not.toThrow();
      });
    }

    // Characterizes a limit, it does not endorse it: the client does not know a protocol's ABI,
    // so verify() checks structure and an exit's amount is the residual in architecture.md
    // section 13. A failure here means that section needs updating.
    test("accepts a changed amount: the residual documented in architecture.md section 13", () => {
      const { rootAmountArg, tokenCall: token } = fixture.expected;
      const changed = nativeToScVal(BigInt(1), { type: "i128" });
      const altered = mutatedEnvelope(fixture, (_tx, op) => {
        for (const call of rootCalls(op)) call.args[rootAmountArg] = changed;
        tokenCall(op).args[token.amountArg] = changed;
      });
      expect(altered).not.toBe(fixture.xdr);
      expect(() => verifyReal(fixture, altered)).not.toThrow();
    });
  });
}

/**
 * A Blend exit in the bytes the API builds, read by the decoder production uses: `submit` and
 * `claim` as the SDK encodes them, with the authorization tree mainnet pools record for a repay.
 */
describe("a Blend exit as the decoder reads it", () => {
  const ACCOUNT = Keypair.random().publicKey();
  const USDC_ISSUER = Keypair.random().publicKey();
  const USDC_SAC = new Asset("USDC", USDC_ISSUER).contractId(Networks.TESTNET);
  const PARTY = new Address(ACCOUNT).toScVal();
  const accountRead = (positions: DefiPosition[]): AccountState =>
    freshAccount(ACCOUNT, {
      nativeBalanceLumens: "100.0000000",
      signers: [{ key: ACCOUNT, weight: 1, type: "ed25519_public_key" }],
      thresholds: { low: 0, med: 0, high: 0 },
      trustlines: [
        {
          asset: `USDC:${USDC_ISSUER}`,
          code: "USDC",
          issuer: USDC_ISSUER,
          balance: "5",
          ...authorizationOf(true),
        },
      ],
      defiPositions: { ...emptyDefiPositionsResult(ACCOUNT), positions },
    });
  const supply: BlendSupplyPosition = {
    protocol: "blend",
    contractAddress: POOL,
    positionType: "supply",
    assetAddress: TESTNET_XLM,
    bTokenAmount: "1",
    usdValue: null,
  };
  const borrow = (asset: string): BlendBorrowPosition => ({
    protocol: "blend",
    contractAddress: POOL,
    positionType: "borrow",
    assetAddress: asset,
    dTokenAmount: "1",
    usdValue: null,
  });

  const field = (key: string, val: xdr.ScVal): xdr.ScMapEntry =>
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
  const requestEntries = (asset: string, type: number): xdr.ScMapEntry[] => [
    field("address", new Address(asset).toScVal()),
    field("amount", nativeToScVal(BigInt(1000), { type: "i128" })),
    field("request_type", nativeToScVal(type, { type: "u32" })),
  ];
  const requests = (...entries: xdr.ScMapEntry[][]): xdr.ScVal =>
    xdr.ScVal.scvVec(entries.map((entry) => xdr.ScVal.scvMap(entry)));

  const authorized = (
    contract: string,
    name: string,
    args: xdr.ScVal[],
    subInvocations: xdr.SorobanAuthorizedInvocation[] = []
  ): xdr.SorobanAuthorizedInvocation =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(contract).toScAddress(),
          functionName: name,
          args,
        })
      ),
      subInvocations,
    });
  const transferCall = (token: string, to: string): xdr.SorobanAuthorizedInvocation =>
    authorized(token, "transfer", [
      PARTY,
      new Address(to).toScVal(),
      nativeToScVal(BigInt(1000), { type: "i128" }),
    ]);

  function envelopeOf(
    contract: string,
    fn: string,
    args: xdr.ScVal[],
    roots: xdr.SorobanAuthorizedInvocation[]
  ): string {
    const op = Operation.invokeContractFunction({
      contract,
      function: fn,
      args,
      auth: roots.map(
        (rootInvocation) =>
          new xdr.SorobanAuthorizationEntry({
            credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
            rootInvocation,
          })
      ),
    });
    return new TransactionBuilder(new Account(ACCOUNT, "1"), {
      fee: "1000",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(op)
      .setTimeout(300)
      .build()
      .toXDR();
  }

  const envelope = (
    fn: string,
    args: xdr.ScVal[],
    transfers: { token: string; to?: string }[] = []
  ): string =>
    envelopeOf(POOL, fn, args, [
      authorized(
        POOL,
        fn,
        args,
        transfers.map(({ token, to = POOL }) => transferCall(token, to))
      ),
    ]);

  const submit = (...entries: xdr.ScMapEntry[][]): xdr.ScVal[] => [
    PARTY,
    PARTY,
    PARTY,
    requests(...entries),
  ];
  const verify = (unsignedXdr: string, read: AccountState): void =>
    verifyCloseTransaction({
      unsignedXdr,
      network: "testnet",
      expected: {
        source: ACCOUNT,
        destination: DEST,
        nativeBalance: read.nativeBalanceLumens,
        memo: null,
        memoType: null,
        claimTrustlineAssets: [],
        accountSigners: read.signers,
        accountThresholds: read.thresholds,
        transfers: {},
        tokenTransfers: {},
        classicConversions: {},
        tokenConversions: {},
        ...exitExpectations(read, "testnet"),
      },
    });

  test("a withdrawal of supply or collateral passes", () => {
    const read = accountRead([supply]);
    for (const type of [1, 3]) {
      const xdrString = envelope("submit", submit(requestEntries(TESTNET_XLM, type)));
      expect(() => verify(xdrString, read)).not.toThrow();
    }
  });

  test("a repay of XLM or a classic asset the read shows a debt in passes", () => {
    for (const token of [TESTNET_XLM, USDC_SAC]) {
      const repay = envelope("submit", submit(requestEntries(token, 5)), [{ token }]);
      expect(() => verify(repay, accountRead([supply, borrow(token)]))).not.toThrow();
    }
  });

  test("a repay and a withdrawal may share one submit", () => {
    const both = envelope(
      "submit",
      submit(requestEntries(USDC_SAC, 5), requestEntries(TESTNET_XLM, 3)),
      [{ token: USDC_SAC }]
    );
    expect(() => verify(both, accountRead([supply, borrow(USDC_SAC)]))).not.toThrow();
  });

  test("a repay the read shows no debt for asks for a fresh analysis, before anything is signed", () => {
    const repay = envelope("submit", submit(requestEntries(TESTNET_XLM, 5)), [
      { token: TESTNET_XLM },
    ]);
    expectRefusal(() => verify(repay, accountRead([supply])), "exit_spend_not_repay");
    expectRefusal(
      () => verify(repay, accountRead([supply])),
      "exit_spend_not_repay",
      /run the analysis again/
    );
  });

  test("a request type outside the exit set is refused", () => {
    for (const type of [0, 2]) {
      const xdrString = envelope("submit", submit(requestEntries(TESTNET_XLM, type)), [
        { token: TESTNET_XLM },
      ]);
      expectRefusal(
        () => verify(xdrString, accountRead([supply, borrow(TESTNET_XLM)])),
        "exit_request_not_allowed",
        /request of a lending pool/
      );
    }
  });

  test("a request type of another integer width is refused", () => {
    const [address, amount] = requestEntries(TESTNET_XLM, 1);
    const wide = field("request_type", nativeToScVal(BigInt(1), { type: "u64" }));
    const xdrString = envelope("submit", submit([address!, amount!, wide]));
    expectRefusal(
      () => verify(xdrString, accountRead([supply])),
      "exit_request_not_allowed",
      /request of a lending pool/
    );
  });

  test("a contract in the to position is refused", () => {
    const [from, spender, , list] = submit(requestEntries(TESTNET_XLM, 1));
    const xdrString = envelope("submit", [from!, spender!, new Address(POOL).toScVal(), list!]);
    expectRefusal(
      () => verify(xdrString, accountRead([supply])),
      "exit_argument_party_mismatch",
      /an address other than the account being closed/
    );
  });

  describe("below the root, only token calls", () => {
    const OUTSIDE = StrKey.encodeContract(Buffer.alloc(32, 21));
    const OUTSIDE_SHARE = StrKey.encodeContract(Buffer.alloc(32, 22));
    const withOutside = accountRead([supply]);
    withOutside.defiPositions.positions.push({
      protocol: "aquarius",
      positionType: "lp",
      contractAddress: OUTSIDE,
      shareAmount: "1",
      shareToken: OUTSIDE_SHARE,
      usdValue: null,
    } as AccountState["defiPositions"]["positions"][number]);
    const root = [PARTY, nativeToScVal(BigInt(1), { type: "u128" }), xdr.ScVal.scvVec([])];
    const poolCall = (fn: string, args: xdr.ScVal[]) => authorized(POOL, fn, args);
    const toOutside = new Address(OUTSIDE).toScVal();
    const ids = xdr.ScVal.scvVec([nativeToScVal(1, { type: "u32" })]);
    const REFUSED = /a contract that is not one of this account's tokens/;

    for (const [name, inner] of [
      [
        "a pool's submit paying elsewhere",
        poolCall("submit", [PARTY, PARTY, toOutside, requests(requestEntries(TESTNET_XLM, 1))]),
      ],
      ["a pool's submit taking a debt", poolCall("submit", submit(requestEntries(TESTNET_XLM, 4)))],
      ["a pool's claim paying elsewhere", poolCall("claim", [PARTY, ids, toOutside])],
      ["a pool's own exit, in order", poolCall("submit", submit(requestEntries(TESTNET_XLM, 1)))],
    ] as const) {
      test(`${name} is refused one level down`, () => {
        const xdrString = envelopeOf(OUTSIDE, "withdraw", root, [
          authorized(OUTSIDE, "withdraw", root, [inner]),
        ]);
        expectRefusal(() => verify(xdrString, withOutside), "exit_auth_foreign_contract", REFUSED);
      });

      test(`${name} is refused two levels down`, () => {
        const xdrString = envelopeOf(OUTSIDE, "withdraw", root, [
          authorized(OUTSIDE, "withdraw", root, [
            authorized(
              OUTSIDE_SHARE,
              "burn",
              [PARTY, nativeToScVal(BigInt(1), { type: "i128" })],
              [inner]
            ),
          ]),
        ]);
        expectRefusal(() => verify(xdrString, withOutside), "exit_auth_foreign_contract", REFUSED);
      });

      test(`${name} is refused as a second authorization`, () => {
        const xdrString = envelopeOf(OUTSIDE, "withdraw", root, [
          authorized(OUTSIDE, "withdraw", root),
          inner,
        ]);
        expectRefusal(() => verify(xdrString, withOutside), "exit_auth_foreign_contract", REFUSED);
      });
    }

    test("a second authorization of the root call with other arguments is refused", () => {
      const args = submit(requestEntries(TESTNET_XLM, 1));
      const other = [PARTY, PARTY, toOutside, requests(requestEntries(TESTNET_XLM, 1))];
      const xdrString = envelopeOf(POOL, "submit", args, [
        authorized(POOL, "submit", args),
        authorized(POOL, "submit", other),
      ]);
      expectRefusal(() => verify(xdrString, withOutside), "exit_auth_foreign_contract", REFUSED);
    });

    test("only the root call itself stands apart from what it authorizes", () => {
      const args = submit(requestEntries(TESTNET_XLM, 1));
      for (const roots of [
        [authorized(POOL, "submit", args, [authorized(POOL, "submit", args)])],
        [authorized(POOL, "submit", args), authorized(OUTSIDE, "submit", args)],
        [authorized(POOL, "submit", args), authorized(POOL, "claim", args)],
        [authorized(POOL, "submit", args), authorized(POOL, "submit", args.slice(0, 3))],
      ]) {
        const xdrString = envelopeOf(POOL, "submit", args, roots);
        expectRefusal(() => verify(xdrString, withOutside), "exit_auth_foreign_contract", REFUSED);
      }
    });

    test("a second authorization repeating the root call is not a new call", () => {
      const args = submit(requestEntries(TESTNET_XLM, 1));
      const xdrString = envelopeOf(POOL, "submit", args, [
        authorized(POOL, "submit", args),
        authorized(POOL, "submit", args),
      ]);
      expect(() => verify(xdrString, withOutside)).not.toThrow();
    });
  });

  describe("a Soroswap removal", () => {
    const ROUTER = "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD";
    const PAIR = "CDH4NEG6TAII2AXGJY52WSMMOGCPMFIQBBH245ATW2TIZ7MBYM23YOAR";
    const OUTSIDE = StrKey.encodeContract(Buffer.alloc(32, 23));
    const read = accountRead([]);
    read.defiPositions.positions.push(
      {
        protocol: "soroswap",
        positionType: "lp",
        contractAddress: PAIR,
        shareAmount: "1",
        tokens: [TESTNET_XLM, USDC_SAC],
        usdValue: null,
      },
      {
        protocol: "soroswap",
        positionType: "lp",
        contractAddress: OUTSIDE,
        shareAmount: "1",
        usdValue: null,
      }
    );
    const i128 = (value: number): xdr.ScVal => nativeToScVal(BigInt(value), { type: "i128" });
    const argsFor = (to: xdr.ScVal, liquidity = 1000): xdr.ScVal[] => [
      new Address(TESTNET_XLM).toScVal(),
      new Address(USDC_SAC).toScVal(),
      i128(liquidity),
      i128(1),
      i128(1),
      to,
      nativeToScVal(BigInt(NOW), { type: "u64" }),
    ];
    const OTHER = /something other than paying its liquidity share into its pair/;

    function removal(
      args: xdr.ScVal[],
      subs: xdr.SorobanAuthorizedInvocation[],
      free: xdr.SorobanAuthorizedInvocation[] = []
    ): string {
      return envelopeOf(ROUTER, "remove_liquidity", args, [
        authorized(ROUTER, "remove_liquidity", args, subs),
        ...free,
      ]);
    }

    test("passes with the share paid into the pair", () => {
      const xdrString = removal(argsFor(PARTY), [transferCall(PAIR, PAIR)]);
      expect(() => verify(xdrString, read)).not.toThrow();
    });

    test("refuses the share paid anywhere else", () => {
      const xdrString = removal(argsFor(PARTY), [transferCall(PAIR, ROUTER)]);
      expectRefusal(() => verify(xdrString, read), "exit_liquidity_auth_invalid", OTHER);
    });

    test("refuses another recipient of the tokens", () => {
      const xdrString = removal(argsFor(new Address(OUTSIDE).toScVal()), [
        transferCall(PAIR, PAIR),
      ]);
      expectRefusal(
        () => verify(xdrString, read),
        "exit_argument_party_mismatch",
        /an address other than the account/
      );
    });

    test("refuses a second transfer", () => {
      const xdrString = removal(argsFor(PARTY), [
        transferCall(PAIR, PAIR),
        transferCall(PAIR, PAIR),
      ]);
      expectRefusal(() => verify(xdrString, read), "exit_liquidity_auth_invalid", OTHER);
    });

    test("refuses a transfer for another amount", () => {
      const xdrString = removal(argsFor(PARTY, 1), [transferCall(PAIR, PAIR)]);
      expectRefusal(() => verify(xdrString, read), "exit_liquidity_auth_invalid", OTHER);
    });

    test("refuses a separate authorization for another amount", () => {
      const xdrString = removal(argsFor(PARTY, 1), [], [transferCall(PAIR, PAIR)]);
      expectRefusal(() => verify(xdrString, read), "exit_liquidity_auth_invalid", OTHER);
    });

    test("refuses a separate authorization beside the transfer", () => {
      const xdrString = removal(
        argsFor(PARTY),
        [transferCall(PAIR, PAIR)],
        [transferCall(PAIR, PAIR)]
      );
      expectRefusal(() => verify(xdrString, read), "exit_liquidity_auth_invalid", OTHER);
    });
  });

  test("a claim pays the account, and a contract in the to position is refused", () => {
    const ids = xdr.ScVal.scvVec([nativeToScVal(1, { type: "u32" })]);
    const claim = (to: xdr.ScVal) => envelope("claim", [PARTY, ids, to]);
    expect(() => verify(claim(PARTY), accountRead([supply]))).not.toThrow();
    expectRefusal(
      () => verify(claim(new Address(POOL).toScVal()), accountRead([supply])),
      "exit_argument_party_mismatch",
      /an address other than the account being closed/
    );
  });
});

// Why the plan page and the API refuse a leading zero in an id memo instead of sending it: the
// network keeps the number, so the memo that comes back is not the one the user confirmed, and
// verification refuses the transaction only at signing.
test("an id memo given as 007 comes back as 7 and fails the memo check", () => {
  const unsignedXdr = buildXdr([Operation.accountMerge({ destination: DEST })], Memo.id("007"));
  const decoded = intentFromXdr(unsignedXdr, Networks.TESTNET);
  expect(decoded.memo).toBe("7");
  expectRefusal(
    () => assertCloseIntent(decoded, expectation({ memo: "007", memoType: "id" })),
    "memo_value_mismatch",
    "The transaction carries a memo you did not set."
  );
  expect(() =>
    assertCloseIntent(decoded, expectation({ memo: "7", memoType: "id" }))
  ).not.toThrow();
});

// ─── The memo is bound by value and type to the transaction that delivers the balance ────────

describe("memo value and type", () => {
  const MEMO = "4411";
  const directClose = (memo?: Memo) =>
    intentFromXdr(
      buildXdr([Operation.accountMerge({ destination: DEST })], memo),
      Networks.TESTNET
    );
  const cleanup = (memo?: Memo) =>
    intentFromXdr(
      buildXdr([Operation.changeTrust({ asset: new Asset("USDC", ISSUER), limit: "0" })], memo),
      Networks.TESTNET
    );
  const mediatedClose = (destination: string, memo?: Memo) =>
    buildXdr(
      [
        Operation.accountMerge({ destination: MED }),
        Operation.payment({ destination, asset: Asset.native(), amount: "100", source: MED }),
      ],
      memo
    );
  const verifyMemo = (
    unsignedXdr: string,
    destination: string,
    memo: string | null,
    memoType: "text" | "id" | null
  ) =>
    verifyCloseTransaction({
      unsignedXdr,
      network: "testnet",
      expected: { ...expectation({ destination }), memo, memoType },
    });
  const withServedEntry = (
    entry: { requiresMemo: boolean; memoType: "text" | "id" },
    run: () => void
  ) => {
    const before = activeRegistry();
    setRegistry({
      ...before,
      served: true,
      entries: [
        ...before.entries,
        { address: DEST, name: "Listed", domain: "example.com", requiresMediator: false, ...entry },
      ],
    });
    try {
      run();
    } finally {
      setRegistry(before);
    }
  };

  test("an unlisted destination accepts the memo in the type the user chose", () => {
    expect(() =>
      assertCloseIntent(directClose(Memo.id(MEMO)), expectation({ memo: MEMO, memoType: "id" }))
    ).not.toThrow();
    expect(() =>
      assertCloseIntent(directClose(Memo.text(MEMO)), expectation({ memo: MEMO, memoType: "text" }))
    ).not.toThrow();
  });

  test("an unlisted destination refuses an id memo when the user chose text", () => {
    expectRefusal(
      () =>
        assertCloseIntent(
          directClose(Memo.id(MEMO)),
          expectation({ memo: MEMO, memoType: "text" })
        ),
      "memo_type_mismatch",
      "The transaction would send your memo as an id memo, not the text memo you confirmed."
    );
  });

  test("an unlisted destination refuses a text memo when the user chose id", () => {
    expectRefusal(
      () =>
        assertCloseIntent(
          directClose(Memo.text(MEMO)),
          expectation({ memo: MEMO, memoType: "id" })
        ),
      "memo_type_mismatch",
      "The transaction would send your memo as a text memo, not the id memo you confirmed."
    );
  });

  test("a memo whose type cannot be read, or is a hash, is refused on the merge", () => {
    const unreadable = intent({ memo: MEMO, memoType: null, operations: [merge(DEST)] });
    expectRefusal(
      () => assertCloseIntent(unreadable, expectation({ memo: MEMO, memoType: "text" })),
      "memo_type_mismatch",
      "The transaction would send your memo as an unreadable memo, not the text memo you confirmed."
    );
    const hashed = intent({ memo: MEMO, memoType: "hash", operations: [merge(DEST)] });
    expectRefusal(
      () => assertCloseIntent(hashed, expectation({ memo: MEMO, memoType: "text" })),
      "memo_type_mismatch",
      "The transaction would send your memo as a hash memo, not the text memo you confirmed."
    );
  });

  test("a memo type with no value still counts as a memo", () => {
    const typedOnly = intent({ memo: null, memoType: "text", operations: [merge(DEST)] });
    expectRefusal(
      () => assertCloseIntent(typedOnly, expectation()),
      "memo_unexpected",
      "The transaction carries a memo you did not set."
    );
  });

  test("a merge without the memo the user set is refused", () => {
    expectRefusal(
      () => assertCloseIntent(directClose(), expectation({ memo: MEMO, memoType: "id" })),
      "memo_missing",
      "The transaction is missing the memo you set."
    );
  });

  test("a merge carrying a memo when the user set none is refused, in either type", () => {
    for (const memo of [Memo.text(MEMO), Memo.id(MEMO)]) {
      expectRefusal(
        () => assertCloseIntent(directClose(memo), expectation()),
        "memo_unexpected",
        "The transaction carries a memo you did not set."
      );
    }
  });

  test("a merge carrying a return memo or an empty text memo when the user set none is refused", () => {
    for (const memo of [Memo.return("aa".repeat(32)), Memo.text("")]) {
      expectRefusal(
        () => assertCloseIntent(directClose(memo), expectation()),
        "memo_unexpected",
        "The transaction carries a memo you did not set."
      );
    }
  });

  test("a transaction without a merge carries no memo, even the one the user set", () => {
    for (const memo of [Memo.text(MEMO), Memo.id(MEMO)]) {
      expectRefusal(
        () => assertCloseIntent(cleanup(memo), expectation({ memo: MEMO, memoType: "text" })),
        "memo_unexpected",
        "The transaction carries a memo you did not set."
      );
    }
    expect(() =>
      assertCloseIntent(cleanup(), expectation({ memo: MEMO, memoType: "text" }))
    ).not.toThrow();
  });

  test("a memo with no confirmed type fails closed", () => {
    expectRefusal(
      () =>
        assertCloseIntent(
          directClose(Memo.text(MEMO)),
          expectation({ memo: MEMO, memoType: null })
        ),
      "memo_type_unreadable",
      "The memo type you confirmed could not be read, so this close cannot be checked."
    );
    expectRefusal(
      () =>
        verifyMemo(
          buildXdr([Operation.accountMerge({ destination: DEST })], Memo.text(MEMO)),
          DEST,
          MEMO,
          null
        ),
      "memo_type_unreadable",
      "The memo type you confirmed could not be read, so this close cannot be checked."
    );
  });

  test("a transfer to an unlisted destination outside the merge carries no memo", () => {
    const i = intent({
      guarantees: { mergeDestination: null, paymentsOnlyTo: [DEST], minXlmFromConversions: null },
      operations: [payment(DEST)],
    });
    const transfers = { [`USDC:${ISSUER}`]: { destination: DEST, amount: "5" } };
    expect(() =>
      assertCloseIntent(i, expectation({ memo: MEMO, memoType: "id", transfers }))
    ).not.toThrow();
    expectRefusal(
      () =>
        assertCloseIntent(
          i,
          expectation({ memo: MEMO, memoType: "id", memoRequired: true, transfers })
        ),
      "memo_required",
      "This destination requires a deposit memo."
    );
  });

  test("verifyCloseTransaction holds an unlisted destination to the type the user chose", () => {
    const xdrOf = (memo: Memo) => buildXdr([Operation.accountMerge({ destination: DEST })], memo);
    expect(() => verifyMemo(xdrOf(Memo.id(MEMO)), DEST, MEMO, "id")).not.toThrow();
    expectRefusal(
      () => verifyMemo(xdrOf(Memo.text(MEMO)), DEST, MEMO, "id"),
      "memo_type_mismatch",
      "The transaction would send your memo as a text memo, not the id memo you confirmed."
    );
    expectRefusal(
      () => verifyMemo(xdrOf(Memo.id(MEMO)), DEST, MEMO, "text"),
      "memo_type_mismatch",
      "The transaction would send your memo as an id memo, not the text memo you confirmed."
    );
  });

  test("a listed exchange that does not require a memo holds an optional memo to the registry type", () => {
    const xdrOf = (memo?: Memo) => buildXdr([Operation.accountMerge({ destination: DEST })], memo);
    withServedEntry({ requiresMemo: false, memoType: "id" }, () => {
      expect(() => verifyMemo(xdrOf(Memo.id(MEMO)), DEST, MEMO, "id")).not.toThrow();
      // A type only the served copy lists never replaces the one the caller confirmed.
      expectRefusal(
        () => verifyMemo(xdrOf(Memo.id(MEMO)), DEST, MEMO, "text"),
        "registry_memo_type_unconfirmed",
        "not the text memo you confirmed"
      );
      expectRefusal(
        () => verifyMemo(xdrOf(Memo.text(MEMO)), DEST, MEMO, "id"),
        "memo_type_mismatch",
        "The transaction would send your memo as a text memo, not the id memo you confirmed."
      );
      expectRefusal(
        () => verifyMemo(xdrOf(), DEST, MEMO, "id"),
        "memo_missing",
        "The transaction is missing the memo you set."
      );
      expectRefusal(
        () => verifyMemo(xdrOf(Memo.id(MEMO)), DEST, null, null),
        "memo_unexpected",
        "The transaction carries a memo you did not set."
      );
      expect(() => verifyMemo(xdrOf(), DEST, null, null)).not.toThrow();
    });
  });

  test("a listed exchange that requires an id memo refuses the memo as text", () => {
    const xdrOf = (memo?: Memo) => buildXdr([Operation.accountMerge({ destination: DEST })], memo);
    withServedEntry({ requiresMemo: true, memoType: "id" }, () => {
      expect(() => verifyMemo(xdrOf(Memo.id(MEMO)), DEST, MEMO, "id")).not.toThrow();
      expectRefusal(
        () => verifyMemo(xdrOf(Memo.text(MEMO)), DEST, MEMO, "id"),
        "memo_type_mismatch",
        "The transaction would send your memo as a text memo, not the id memo you confirmed."
      );
      expectRefusal(
        () => verifyMemo(xdrOf(), DEST, null, null),
        "memo_required",
        "This destination requires a deposit memo."
      );
    });
  });

  test("a type the user chose for an exchange only the served registry lists is held to the served one", () => {
    const address = Keypair.random().publicKey();
    const before = activeRegistry();
    const bundled = bundledRegistry();
    setRegistry({
      ...bundled,
      served: true,
      entries: [
        ...bundled.entries,
        {
          address,
          name: "Newly Listed",
          domain: "example.com",
          requiresMediator: false,
          requiresMemo: true,
          memoType: "id",
        },
      ],
    });
    try {
      const sent = (type: "text" | "id") => {
        const memo = confirmedMemo(address, "mainnet", MEMO, type);
        if (memo === null || memo.memoType === "hash") throw new Error("no memo to send");
        return { memo: memo.memo, memoType: memo.memoType };
      };
      const xdrOf = (memo: Memo) =>
        buildXdr([Operation.accountMerge({ destination: address })], memo);
      const chosen = sent("text");
      expect(chosen).toEqual({ memo: MEMO, memoType: "text" });
      expectRefusal(
        () => verifyMemo(xdrOf(Memo.text(MEMO)), address, chosen.memo, chosen.memoType),
        "registry_memo_type_unconfirmed",
        "lists Newly Listed with an id memo, not the text memo you confirmed"
      );
      const matching = sent("id");
      expect(() =>
        verifyMemo(xdrOf(Memo.id(MEMO)), address, matching.memo, matching.memoType)
      ).not.toThrow();
    } finally {
      setRegistry(before);
    }
  });

  test("the mediated merge and forward carries the memo in the registry type", () => {
    expect(() =>
      verifyMemo(mediatedClose(COINBASE, Memo.text(MEMO)), COINBASE, MEMO, "text")
    ).not.toThrow();
    expectRefusal(
      () => verifyMemo(mediatedClose(COINBASE, Memo.id(MEMO)), COINBASE, MEMO, "text"),
      "memo_type_mismatch",
      "The transaction would send your memo as an id memo, not the text memo you confirmed."
    );
    // The caller cannot move a listed exchange off its registry type.
    expectRefusal(
      () => verifyMemo(mediatedClose(COINBASE, Memo.id(MEMO)), COINBASE, MEMO, "id"),
      "memo_type_mismatch",
      "The transaction would send your memo as an id memo, not the text memo you confirmed."
    );
    expectRefusal(
      () => verifyMemo(mediatedClose(COINBASE), COINBASE, MEMO, "text"),
      "memo_missing",
      "The transaction is missing the memo you set."
    );
    expectRefusal(
      () => verifyMemo(mediatedClose(COINBASE, Memo.text(MEMO)), COINBASE, null, null),
      "memo_unexpected",
      "The transaction carries a memo you did not set."
    );
  });

  test("the mediated merge and forward refuses a swapped type for an id memo", () => {
    const i = intentFromXdr(mediatedClose(DEST, Memo.text(MEMO)), Networks.TESTNET);
    const mediatedExpectation = expectation({ mediatorRequired: true, memo: MEMO, memoType: "id" });
    expectRefusal(
      () => assertCloseIntent(i, mediatedExpectation),
      "memo_type_mismatch",
      "The transaction would send your memo as a text memo, not the id memo you confirmed."
    );
    expect(() =>
      assertCloseIntent(
        intentFromXdr(mediatedClose(DEST, Memo.id(MEMO)), Networks.TESTNET),
        mediatedExpectation
      )
    ).not.toThrow();
  });
});

// ─── A text memo is decoded byte for byte before it is compared ─────────────

describe("text memo decoding", () => {
  const mergeWithTextMemo = (bytes: Buffer) =>
    buildXdr([Operation.accountMerge({ destination: DEST })], Memo.text(bytes));

  test("a byte order mark before the memo is kept, so it does not match the memo the user set", () => {
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("4411")]);
    const decoded = intentFromXdr(mergeWithTextMemo(bom), Networks.TESTNET);
    expect(decoded.memo).toBe("﻿4411");
    expectRefusal(
      () => assertCloseIntent(decoded, expectation({ memo: "4411", memoType: "text" })),
      "memo_value_mismatch",
      "The transaction carries a memo you did not set."
    );
  });

  test("a text memo that is not valid UTF-8 is refused", () => {
    const xdrWithInvalidText = mergeWithTextMemo(Buffer.from([0x34, 0xff, 0x31]));
    expectRefusal(() => intentFromXdr(xdrWithInvalidText, Networks.TESTNET), "memo_invalid_text");
    expectRefusal(
      () =>
        verifyCloseTransaction({
          unsignedXdr: xdrWithInvalidText,
          network: "testnet",
          expected: { ...expectation(), memo: "4�1", memoType: "text" },
        }),
      "memo_invalid_text",
      "The transaction carries a memo that is not valid text."
    );
  });

  test("an ASCII memo and a multibyte UTF-8 memo still match", () => {
    for (const memo of ["4411", "café ✓ 預金"]) {
      const decoded = intentFromXdr(mergeWithTextMemo(Buffer.from(memo)), Networks.TESTNET);
      expect(decoded.memo).toBe(memo);
      expect(() =>
        assertCloseIntent(decoded, expectation({ memo, memoType: "text" }))
      ).not.toThrow();
    }
  });
});

describe("a transfer is never sent to an exchange deposit address", () => {
  const USDC = `USDC:${ISSUER}`;
  const WALLET = Keypair.random().publicKey();

  const classicPayment = (destination: string): string =>
    buildXdr([Operation.payment({ destination, asset: new Asset("USDC", ISSUER), amount: "5" })]);

  function tokenPayment(destination: string): string {
    const args = [
      Address.fromString(SRC).toScVal(),
      Address.fromString(destination).toScVal(),
      nativeToScVal(BigInt(2500000000), { type: "i128" }),
    ];
    const rootInvocation = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(TOKEN).toScAddress(),
          functionName: "transfer",
          args,
        })
      ),
      subInvocations: [],
    });
    const op = Operation.invokeContractFunction({
      contract: TOKEN,
      function: "transfer",
      args,
      auth: [
        new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation,
        }),
      ],
    });
    return buildXdr([op]);
  }

  const verifying =
    (unsignedXdr: string, over: Partial<Pick<CloseExpectation, "transfers" | "tokenTransfers">>) =>
    () =>
      verifyCloseTransaction({
        unsignedXdr,
        network: "testnet",
        expected: expectation({ ...over, depositAddresses: {} }),
      });

  test("a classic transfer to a listed exchange is refused, even one other than the close destination", () => {
    expect(COINBASE).not.toBe(DEST);
    const toExchange = { [USDC]: { destination: COINBASE, amount: "5.0000000" } };
    expectRefusal(
      verifying(classicPayment(COINBASE), { transfers: toExchange }),
      "transfer_to_deposit_address",
      "The transaction would send USDC to a Coinbase deposit address. A transfer in a close carries no deposit memo, so Coinbase could not credit it. Go back to the plan and choose a wallet you control."
    );
    const toWallet = { [USDC]: { destination: WALLET, amount: "5.0000000" } };
    expect(verifying(classicPayment(WALLET), { transfers: toWallet })).not.toThrow();
  });

  test("a token transfer to a listed exchange is refused", () => {
    const amount = "2500000000";
    expectRefusal(
      verifying(tokenPayment(COINBASE), {
        tokenTransfers: { [TOKEN]: { destination: COINBASE, amount } },
      }),
      "transfer_to_deposit_address",
      "A token transfer would send the balance to a Coinbase deposit address. A token transfer carries no deposit memo, so Coinbase could not credit it. Go back to the plan and choose a wallet you control."
    );
    expect(
      verifying(tokenPayment(WALLET), {
        tokenTransfers: { [TOKEN]: { destination: WALLET, amount } },
      })
    ).not.toThrow();
  });

  describe("with a served entry", () => {
    let before: ReturnType<typeof activeRegistry>;
    beforeEach(() => {
      before = activeRegistry();
      setRegistry({
        ...before,
        served: true,
        entries: [
          ...before.entries,
          ...[WALLET, ISSUER].map((address) => ({
            address,
            name: "Served only",
            domain: "example.com",
            requiresMediator: false,
            requiresMemo: false,
            memoType: "text" as const,
          })),
        ],
      });
    });
    afterEach(() => setRegistry(before));

    test("an address listed after the plan refuses the transfer, even with no memo rule", () => {
      const toWallet = { [USDC]: { destination: WALLET, amount: "5.0000000" } };
      expectRefusal(
        verifying(classicPayment(WALLET), { transfers: toWallet }),
        "transfer_to_deposit_address",
        /Served only deposit address/
      );
    });

    test("a return to an issuer the registry lists still passes", () => {
      const toIssuer = { [USDC]: { destination: ISSUER, amount: "0" } };
      expect(verifying(classicPayment(ISSUER), { transfers: toIssuer })).not.toThrow();
    });
  });

  test("the pure check refuses only what the derived list names", () => {
    const op: IntentOperation = {
      source: SRC,
      type: "payment",
      destination: WALLET,
      asset: USDC,
      amount: "5.0000000",
    };
    const transfers = { [USDC]: { destination: WALLET, amount: "5.0000000" } };
    expect(() =>
      assertCloseIntent(intent({ operations: [op] }), expectation({ transfers }))
    ).not.toThrow();
    expectRefusal(
      () =>
        assertCloseIntent(
          intent({ operations: [op] }),
          expectation({ transfers, depositAddresses: { [WALLET]: "Example" } })
        ),
      "transfer_to_deposit_address",
      /Example deposit address/
    );
  });
});

// --- A served registry snapshot passed per call ----------------------------------------------
// The integrator's path: the snapshot is an argument, merged over the bundled copy only, and it
// can only tighten. Never over module state, and never a way to enable the mediated hand-off.

const NEW_EXCHANGE = Keypair.random().publicKey();
const DEST_OTHER = Keypair.random().publicKey();
const BUNDLED_UNTIL = bundledRegistry().validUntil;
const daysAfterBundled = (days: number): string =>
  new Date(Date.parse(`${BUNDLED_UNTIL}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const PAST_BUNDLED_EXPIRY = new Date(`${daysAfterBundled(1)}T00:00:00Z`);

function servedEntry(address: string, over: Record<string, unknown> = {}) {
  return {
    address,
    name: "Newly Listed",
    domain: "newly-listed.example",
    requiresMediator: false,
    requiresMemo: false,
    memoType: "text" as const,
    ...over,
  };
}

function snapshot(entries: unknown[], validUntil = BUNDLED_UNTIL) {
  return { entries, lastVerified: "2026-11-01", validUntil } as unknown as NonNullable<
    Parameters<typeof verifyCloseTransaction>[0]["servedRegistry"]
  >;
}

function closeTo(
  destination: string,
  shape: "direct" | "mediated",
  over: {
    memo?: string | null;
    memoType?: "text" | "id" | null;
    sentMemo?: Memo;
    served?: unknown;
    trust?: { keys: readonly string[]; bundledSequence: number };
    transfers?: Record<string, { destination: string; amount: string }>;
    extraOps?: xdr.Operation[];
  } = {}
): () => void {
  const memo = over.memo ?? null;
  const memoType = over.memoType ?? null;
  const intermediary = Keypair.random().publicKey();
  const ops =
    shape === "direct"
      ? [Operation.accountMerge({ destination })]
      : [
          Operation.accountMerge({ destination: intermediary }),
          Operation.payment({
            destination,
            asset: Asset.native(),
            amount: "100",
            source: intermediary,
          }),
        ];
  const sent =
    over.sentMemo ??
    (memo === null ? undefined : memoType === "id" ? Memo.id(memo) : Memo.text(memo));
  const unsignedXdr = buildXdr([...(over.extraOps ?? []), ...ops], sent);
  const input = {
    unsignedXdr,
    network: "testnet" as const,
    expected: {
      ...expectation({ destination, memo, memoType }),
      transfers: over.transfers ?? {},
    },
  };
  const withSnapshot =
    "served" in over
      ? { ...input, servedRegistry: over.served as ReturnType<typeof snapshot> }
      : input;
  const trust = over.trust;
  return () =>
    trust === undefined
      ? verifyCloseTransaction(withSnapshot)
      : verifyCloseWith(withSnapshot, trust);
}

describe("a served registry snapshot passed to verifyCloseTransaction", () => {
  afterEach(() => setSystemTime());

  test("without one, a newly listed address is still a plain wallet", () => {
    expect(closeTo(NEW_EXCHANGE, "direct")).not.toThrow();
  });

  test("an address it lists as needing the intermediary refuses a direct merge", () => {
    const served = snapshot([servedEntry(NEW_EXCHANGE, { requiresMediator: true })]);
    expectRefusal(
      closeTo(NEW_EXCHANGE, "direct", { served }),
      "merge_direct_refused",
      DIRECT_MERGE_REFUSED
    );
  });

  test("and refuses the mediated hand-off too: a snapshot never enables the intermediary", () => {
    const served = snapshot([servedEntry(NEW_EXCHANGE, { requiresMediator: true })]);
    expectRefusal(
      closeTo(NEW_EXCHANGE, "mediated", { served }),
      "merge_destination_mismatch",
      "merged to an address you did not choose"
    );
  });

  test("an address it lists as needing a memo refuses a close without one", () => {
    const served = snapshot([servedEntry(NEW_EXCHANGE, { requiresMemo: true })]);
    expectRefusal(
      closeTo(NEW_EXCHANGE, "direct", { served }),
      "memo_required",
      "requires a deposit memo"
    );
    expect(
      closeTo(NEW_EXCHANGE, "direct", { served, memo: "deposit-1", memoType: "text" })
    ).not.toThrow();
  });

  test("a memo sent under another type than the one confirmed and listed is refused", () => {
    const served = snapshot([servedEntry(NEW_EXCHANGE, { requiresMemo: true, memoType: "id" })]);
    expect(closeTo(NEW_EXCHANGE, "direct", { served, memo: "4411", memoType: "id" })).not.toThrow();
    expectRefusal(
      closeTo(NEW_EXCHANGE, "direct", {
        served,
        memo: "4411",
        memoType: "id",
        sentMemo: Memo.text("4411"),
      }),
      "memo_type_mismatch",
      "not the id memo"
    );
  });

  test("it cannot give a bundled exchange another memo type", () => {
    const served = snapshot([
      servedEntry(COINBASE, { requiresMediator: true, requiresMemo: true, memoType: "id" }),
    ]);
    const memo = { memo: "4411", memoType: "text" as const };
    expectRefusal(
      closeTo(COINBASE, "mediated", { ...memo, served, sentMemo: Memo.id("4411") }),
      "registry_memo_type_conflict",
      "different memo type"
    );
    expectRefusal(
      closeTo(COINBASE, "mediated", { ...memo, served }),
      "registry_memo_type_conflict",
      "different memo type"
    );
  });

  test("its memo type never silently replaces the one the user confirmed", () => {
    const served = snapshot([servedEntry(NEW_EXCHANGE, { requiresMemo: true, memoType: "id" })]);
    expectRefusal(
      closeTo(NEW_EXCHANGE, "direct", {
        served,
        memo: "4411",
        memoType: "text",
        sentMemo: Memo.id("4411"),
      }),
      "registry_memo_type_unconfirmed",
      "not the text memo you confirmed"
    );
  });

  test("the registry the web holds refuses an exchange whose memo type it disputes", () => {
    const before = activeRegistry();
    setRegistry({ ...before, memoTypeDisputes: [COINBASE] });
    try {
      expectRefusal(
        closeTo(COINBASE, "mediated", { memo: "deposit-1", memoType: "text" }),
        "registry_memo_type_conflict",
        "different memo type"
      );
    } finally {
      setRegistry(before);
    }
    expect(closeTo(COINBASE, "mediated", { memo: "deposit-1", memoType: "text" })).not.toThrow();
  });

  test("a type passed with no memo is not held against its memo type", () => {
    const served = snapshot([servedEntry(NEW_EXCHANGE, { memoType: "id" })]);
    expect(closeTo(NEW_EXCHANGE, "direct", { served, memoType: "text" })).not.toThrow();
  });

  test("its memo type is never used in place of a confirmed type that could not be read", () => {
    const served = snapshot([servedEntry(NEW_EXCHANGE, { requiresMemo: true, memoType: "text" })]);
    expectRefusal(
      closeTo(NEW_EXCHANGE, "direct", { served, memo: "deposit-1", memoType: null }),
      "memo_type_unreadable",
      "could not be read"
    );
  });

  test("a transfer to a deposit address it lists is refused", () => {
    const usdc = new Asset("USDC", ISSUER);
    const key = `USDC:${ISSUER}`;
    const transfers = { [key]: { destination: NEW_EXCHANGE, amount: "5.0000000" } };
    const extraOps = [
      Operation.payment({ destination: NEW_EXCHANGE, asset: usdc, amount: "5" }),
      Operation.changeTrust({ asset: usdc, limit: "0" }),
    ];
    expect(closeTo(DEST, "direct", { transfers, extraOps })).not.toThrow();
    expectRefusal(
      closeTo(DEST, "direct", {
        transfers,
        extraOps,
        served: snapshot([servedEntry(NEW_EXCHANGE)]),
      }),
      "transfer_to_deposit_address",
      "Newly Listed deposit address"
    );
  });

  test("relaxing a bundled exchange is ignored: the mediated close stands and a direct merge is refused", () => {
    const served = snapshot([
      servedEntry(COINBASE, { requiresMediator: false, requiresMemo: false }),
    ]);
    const memo = { memo: "deposit-1", memoType: "text" as const };
    expect(closeTo(COINBASE, "mediated", { ...memo, served })).not.toThrow();
    expectRefusal(
      closeTo(COINBASE, "direct", { ...memo, served }),
      "merge_direct_refused",
      DIRECT_MERGE_REFUSED
    );
    expectRefusal(
      closeTo(COINBASE, "mediated", { served }),
      "memo_required",
      "requires a deposit memo"
    );
  });

  test("leaving a bundled exchange out removes nothing", () => {
    const served = snapshot([]);
    expect(
      closeTo(COINBASE, "mediated", { memo: "deposit-1", memoType: "text", served })
    ).not.toThrow();
    expectRefusal(
      closeTo(COINBASE, "direct", { served }),
      "merge_direct_refused",
      DIRECT_MERGE_REFUSED
    );
  });

  test("it is applied over the bundled copy, not over what the web holds in module state", () => {
    const before = activeRegistry();
    setRegistry({
      ...before,
      entries: [...before.entries, servedEntry(NEW_EXCHANGE, { requiresMediator: true })],
    });
    try {
      expectRefusal(closeTo(NEW_EXCHANGE, "direct"), "merge_direct_refused", DIRECT_MERGE_REFUSED);
      expect(closeTo(NEW_EXCHANGE, "direct", { served: snapshot([]) })).not.toThrow();
    } finally {
      setRegistry(before);
    }
  });

  test("it may extend validity past the bundled date, within the cap", () => {
    setSystemTime(PAST_BUNDLED_EXPIRY);
    const memo = { memo: "deposit-1", memoType: "text" as const };
    expectRefusal(
      closeTo(COINBASE, "mediated", { ...memo, served: snapshot([]) }),
      "registry_expired",
      "have expired"
    );
    expect(
      closeTo(COINBASE, "mediated", {
        ...memo,
        served: snapshot([], daysAfterBundled(MAX_EXTENSION_DAYS)),
      })
    ).not.toThrow();
    // Past the cap the bundled date stands.
    expectRefusal(
      closeTo(COINBASE, "mediated", {
        ...memo,
        served: snapshot([], daysAfterBundled(MAX_EXTENSION_DAYS + 1)),
      }),
      "registry_expired",
      "have expired"
    );
  });

  test("it cannot move validity earlier than the bundled date", () => {
    setSystemTime(new Date("2026-12-15T12:00:00Z"));
    const memo = { memo: "deposit-1", memoType: "text" as const };
    expect(
      closeTo(COINBASE, "mediated", { ...memo, served: snapshot([], "2026-12-01") })
    ).not.toThrow();
  });

  test("an address only the snapshot lists is held to its expiry like any listed exchange", () => {
    setSystemTime(PAST_BUNDLED_EXPIRY);
    expect(closeTo(NEW_EXCHANGE, "direct")).not.toThrow();
    expectRefusal(
      closeTo(NEW_EXCHANGE, "direct", { served: snapshot([servedEntry(NEW_EXCHANGE)]) }),
      "registry_expired",
      "have expired"
    );
  });

  test("a malformed entry is dropped, the rest of the snapshot still applies", () => {
    const served = snapshot([
      null,
      { address: 5 },
      servedEntry(NEW_EXCHANGE, { requiresMediator: true }),
    ]);
    expectRefusal(
      closeTo(NEW_EXCHANGE, "direct", { served }),
      "merge_direct_refused",
      DIRECT_MERGE_REFUSED
    );
  });

  for (const [what, served] of [
    ["null", null],
    ["a string", "registry"],
    ["no entries list", { lastVerified: "2026-11-01", validUntil: BUNDLED_UNTIL }],
    [
      "entries that are not a list",
      { entries: {}, lastVerified: "2026-11-01", validUntil: BUNDLED_UNTIL },
    ],
    ["no lastVerified", { entries: [], validUntil: BUNDLED_UNTIL }],
    ["no validUntil", { entries: [], lastVerified: "2026-11-01" }],
  ] as const) {
    test(`a snapshot with ${what} is refused rather than ignored`, () => {
      expectRefusal(
        closeTo(DEST, "direct", { served }),
        "registry_snapshot_invalid",
        "The exchange registry passed to the verifier is not a registry (it needs an entries list, lastVerified and validUntil), so this close cannot be checked against it."
      );
    });
  }

  test("passing undefined is the same as passing nothing", () => {
    expect(closeTo(NEW_EXCHANGE, "direct", { served: undefined })).not.toThrow();
  });
});

describe("a Phoenix withdrawal after the account's stakes were unbonded", () => {
  const fixture = REAL_EXIT_ENVELOPES.find((f) => f.name === "Phoenix withdraw_liquidity")!;
  const [lp] = fixture.account.defiPositions.positions;
  if (lp?.protocol !== "phoenix" || lp.positionType !== "lp") throw new Error("not a Phoenix LP");
  /** The read the user reviewed: every share was bonded, so it holds only the stake. */
  const stakeOnly = (shareToken?: string): AccountState => ({
    ...fixture.account,
    defiPositions: {
      ...fixture.account.defiPositions,
      positions: [
        {
          protocol: "phoenix",
          positionType: "stake",
          contractAddress: lp.contractAddress,
          stakedAmount: lp.shareAmount,
          stakedAtEpoch: "1700000000",
          ...(shareToken ? { shareToken } : {}),
          usdValue: null,
        },
      ],
    },
  });
  beforeEach(() => {
    setSystemTime(new Date((Number(fixture.expected.maxTime) - 300) * 1000));
  });
  afterEach(() => {
    setSystemTime();
  });

  test("is accepted when the stake carries its pool's share token", () => {
    const expected = realExitExpectation(fixture, stakeOnly(lp.shareToken));
    expect(() => verifyReal(fixture, fixture.xdr, expected)).not.toThrow();
  });

  test("is refused when the stake names no share token: the share transfer is foreign", () => {
    expectRefusal(
      () => verifyReal(fixture, fixture.xdr, realExitExpectation(fixture, stakeOnly())),
      "exit_foreign_contract",
      /has no position, balance, or pool token in/
    );
  });
});

describe("classic liquidity pool withdrawals", () => {
  const USDC = new Asset("USDC", ISSUER);
  const EURC = new Asset("EURC", ISSUER);
  const XLM_USDC = new LiquidityPoolAsset(Asset.native(), USDC, LiquidityPoolFeeV18);
  const EURC_USDC = new LiquidityPoolAsset(EURC, USDC, LiquidityPoolFeeV18);
  const idOf = (line: LiquidityPoolAsset): string =>
    toHex(getLiquidityPoolId("constant_product", line.getLiquidityPoolParameters()));
  const POOL_ID = idOf(XLM_USDC);
  // 70 of 700 shares in a pool of 1000 XLM and 500 USDC: 100 XLM and 50 USDC.
  const held = {
    [POOL_ID]: {
      shares: "700000000",
      reserveA: "10000000000",
      reserveB: "5000000000",
      totalShares: "7000000000",
    },
  };

  function opsOf(ops: xdr.Operation[]): IntentOperation[] {
    return intentFromXdr(buildXdr(ops), Networks.TESTNET).operations;
  }
  function withdraw(
    minAmountA = "99.0000000",
    minAmountB = "49.5000000",
    amount = "70.0000000",
    liquidityPoolId = POOL_ID
  ): xdr.Operation {
    return Operation.liquidityPoolWithdraw({ liquidityPoolId, amount, minAmountA, minAmountB });
  }
  const removal = (line: LiquidityPoolAsset = XLM_USDC, limit = "0"): xdr.Operation =>
    Operation.changeTrust({ asset: line, limit });
  function check(
    operations: IntentOperation[],
    poolWithdrawals: CloseExpectation["poolWithdrawals"] = held
  ): void {
    assertCloseIntent(intent({ operations }), expectation({ poolWithdrawals }));
  }

  test("the round the API builds passes: every share withdrawn, then the share line removed", () => {
    expect(() => check(opsOf([withdraw(), removal()]))).not.toThrow();
  });

  test("passes end to end through verifyCloseTransaction from the account read", () => {
    const account: AccountState = {
      ...freshAccount(SRC),
      poolShares: [
        {
          poolId: POOL_ID,
          balance: "70.0000000",
          pool: {
            assetA: "native",
            assetB: `USDC:${ISSUER}`,
            fee: 30,
            reserveA: "10000000000",
            reserveB: "5000000000",
            totalShares: "7000000000",
          },
        },
      ],
    };
    expect(poolWithdrawalExpectations(account)).toEqual(held);
    expect(poolWithdrawalExpectations(null)).toEqual({});
    expect(
      poolWithdrawalExpectations({
        ...account,
        poolShares: [{ ...account.poolShares[0]!, pool: null }],
      })
    ).toEqual({});
  });

  test("a pool the account holds no shares in is refused", () => {
    const other = idOf(EURC_USDC);
    expectRefusal(
      () => check(opsOf([withdraw(undefined, undefined, undefined, other)])),
      "pool_not_held",
      "holds no shares in"
    );
    expectRefusal(
      () => assertCloseIntent(intent({ operations: opsOf([withdraw()]) }), expectation()),
      "pool_not_held"
    );
    expectRefusal(() => check(opsOf([withdraw()]), {}), "pool_not_held");
  });

  test("a withdrawal of any other share amount is refused", () => {
    expectRefusal(
      () => check(opsOf([withdraw(undefined, undefined, "69.9999999")])),
      "pool_withdraw_amount_mismatch"
    );
    expectRefusal(
      () => check(opsOf([withdraw(undefined, undefined, "70.0000001")])),
      "pool_withdraw_amount_mismatch"
    );
  });

  test("a second withdrawal from the same pool is refused", () => {
    expectRefusal(() => check(opsOf([withdraw(), withdraw()])), "pool_withdraw_duplicate");
  });

  test("a zero minimum for a side the pool pays out is refused", () => {
    expectRefusal(() => check(opsOf([withdraw("0")])), "pool_withdraw_min_missing");
    expectRefusal(() => check(opsOf([withdraw(undefined, "0")])), "pool_withdraw_min_missing");
  });

  test("the lower bound sits at 98% of what the reserves give, to the stroop", () => {
    expect(() => check(opsOf([withdraw("98.0000000", "49.0000000")]))).not.toThrow();
    expectRefusal(
      () => check(opsOf([withdraw("97.9999999")])),
      "pool_withdraw_min_below_floor",
      "less than the pool's reserves give"
    );
    expectRefusal(
      () => check(opsOf([withdraw(undefined, "48.9999999")])),
      "pool_withdraw_min_below_floor"
    );
  });

  test("the upper bound sits at 101% of what the reserves give, to the stroop", () => {
    expect(() => check(opsOf([withdraw("101.0000000", "50.5000000")]))).not.toThrow();
    expectRefusal(
      () => check(opsOf([withdraw("101.0000001")])),
      "pool_withdraw_min_above_reserves",
      "more than the pool's reserves give"
    );
    expectRefusal(
      () => check(opsOf([withdraw(undefined, "50.5000001")])),
      "pool_withdraw_min_above_reserves"
    );
  });

  test("a side the reserves give nothing of takes exactly a zero minimum", () => {
    const dust = { [POOL_ID]: { ...held[POOL_ID]!, reserveB: "9" } };
    expect(() => check(opsOf([withdraw(undefined, "0")]), dust)).not.toThrow();
    expectRefusal(
      () => check(opsOf([withdraw(undefined, "0.0000001")]), dust),
      "pool_withdraw_min_above_reserves"
    );
  });

  test("a share line removal must name a held pool through its own asset pair and fee", () => {
    expectRefusal(() => check(opsOf([removal(EURC_USDC)])), "pool_not_held");
    const [line] = opsOf([removal()]) as [Extract<IntentOperation, { type: "change_trust" }>];
    // The line's name and its parameters disagree: the id is derived, never read from the name.
    expectRefusal(
      () => check([{ ...line, asset: `pool:liquidity_pool:${idOf(EURC_USDC)}` }]),
      "pool_line_mismatch",
      "does not match the pool it names"
    );
    expectRefusal(
      () =>
        check(
          [
            {
              ...line,
              asset: `pool:liquidity_pool:${idOf(EURC_USDC)}`,
              pool: { assetA: `EURC:${ISSUER}`, assetB: `USDC:${ISSUER}`, fee: 30 },
            },
          ],
          {}
        ),
      "pool_not_held"
    );
    expectRefusal(
      () => check([{ ...line, pool: { ...line.pool!, fee: 31 } }]),
      "pool_line_mismatch"
    );
    expectRefusal(
      () => check([{ ...line, pool: { ...line.pool!, assetB: `EURC:${ISSUER}` } }]),
      "pool_line_mismatch"
    );
    expectRefusal(
      () =>
        check([
          { ...line, pool: { assetA: line.pool!.assetB, assetB: line.pool!.assetA, fee: 30 } },
        ]),
      "pool_line_mismatch"
    );
    const { pool: _pool, ...unparameterized } = line;
    expectRefusal(() => check([unparameterized]), "pool_line_mismatch");
  });

  test("a share line can only be removed, never raised", () => {
    expectRefusal(() => check(opsOf([removal(XLM_USDC, "1")])), "trustline_not_removal");
  });
});

describe("revoking the sponsorship of an entry on another account", () => {
  const OWNER = Keypair.random().publicKey();
  const STRANGER = Keypair.random().publicKey();
  const POOL = "d714bc2e56f74a4a4de2e81284a35b6fe09582f081bf785fc698310895c2d845";
  const OTHER_POOL = "68c2effe683511c8a4c57279651751e15d55d546f646fc12b7c54aa807966a0b";
  const line = (owner: string, poolId: string): SponsoredEntry => ({
    kind: "pool_share_trustline",
    owner,
    poolId,
  });
  const sponsored = [line(OWNER, POOL)];

  const revoke = (account = OWNER, poolId = POOL): xdr.Operation =>
    Operation.revokeTrustlineSponsorship({ account, asset: new LiquidityPoolId(poolId) });
  function opsOf(ops: xdr.Operation[]): IntentOperation[] {
    return intentFromXdr(buildXdr(ops), Networks.TESTNET).operations;
  }
  function check(
    operations: IntentOperation[],
    sponsoredEntries: CloseExpectation["sponsoredEntries"] = sponsored
  ): void {
    assertCloseIntent(intent({ operations }), expectation({ sponsoredEntries }));
  }

  test("a revoke of a line the account read shows this account sponsoring passes", () => {
    expect(() => check(opsOf([revoke()]))).not.toThrow();
    expect(() =>
      check(opsOf([revoke(), revoke(OWNER, OTHER_POOL)]), [...sponsored, line(OWNER, OTHER_POOL)])
    ).not.toThrow();
  });

  test("a revoke naming a different pool for a sponsored owner is refused", () => {
    expectRefusal(
      () => check(opsOf([revoke(OWNER, OTHER_POOL)])),
      "sponsorship_revoke_unknown",
      "not known to sponsor"
    );
  });

  test("a revoke of a line on an account this account does not sponsor is refused", () => {
    expectRefusal(() => check(opsOf([revoke(STRANGER)])), "sponsorship_revoke_unknown");
  });

  test("a revoke on another account's own, unsponsored line is refused", () => {
    // The read lists no sponsored entry at all: the line is its owner's own.
    expectRefusal(() => check(opsOf([revoke()]), []), "sponsorship_revoke_unknown");
    expectRefusal(
      () => assertCloseIntent(intent({ operations: opsOf([revoke()]) }), expectation()),
      "sponsorship_revoke_unknown"
    );
  });

  test("a second revoke of the same line is refused", () => {
    expectRefusal(() => check(opsOf([revoke(), revoke()])), "sponsorship_revoke_duplicate");
  });

  test("a revoke alongside an operation the close does not expect is refused", () => {
    expectRefusal(
      () =>
        check(
          opsOf([
            Operation.beginSponsoringFutureReserves({ sponsoredId: STRANGER }),
            revoke(),
            Operation.endSponsoringFutureReserves({ source: STRANGER }),
          ])
        ),
      "operation_unknown"
    );
    expectRefusal(
      () => check(opsOf([revoke(), Operation.bumpSequence({ bumpTo: "1000" })])),
      "operation_unknown"
    );
    expectRefusal(
      () =>
        check(
          opsOf([
            revoke(),
            Operation.liquidityPoolWithdraw({
              liquidityPoolId: POOL,
              amount: "1",
              minAmountA: "0",
              minAmountB: "0",
            }),
          ])
        ),
      "pool_not_held"
    );
  });

  test("a revoke sourced from another account is refused", () => {
    expectRefusal(
      () =>
        check(
          opsOf([
            Operation.revokeTrustlineSponsorship({
              account: OWNER,
              asset: new LiquidityPoolId(POOL),
              source: STRANGER,
            }),
          ])
        ),
      "operation_source_mismatch"
    );
  });

  test("verifyCloseTransaction holds the revoke to the expectation it is given", () => {
    const unsignedXdr = buildXdr([revoke(), Operation.accountMerge({ destination: DEST })]);
    const expected = {
      source: SRC,
      destination: DEST,
      nativeBalance: "100.0000000",
      memo: null,
      memoType: null,
      claimTrustlineAssets: [],
      transfers: {},
      tokenTransfers: {},
      classicConversions: {},
      tokenConversions: {},
      conversionContracts: [],
      xlmContract: XLM_SAC,
      exitContracts: [],
      heldTokenContracts: [],
      positionTokenContracts: [],
      exitFunctions: {},
      accountSigners: [{ key: SRC, weight: 1, type: "ed25519_public_key" as const }],
      accountThresholds: { low: 0, med: 0, high: 0 },
      registryContracts: [],
      protectedTokenContracts: [],
      xbullAssets: {},
      ownTokensByContract: {},
      shareTokenContracts: [],
      debtTokenContracts: [],
      repayTokensByPool: {},
    };
    expect(() =>
      verifyCloseTransaction({
        unsignedXdr,
        network: "testnet",
        expected: { ...expected, sponsoredEntries: sponsored },
      })
    ).not.toThrow();
    expectRefusal(
      () => verifyCloseTransaction({ unsignedXdr, network: "testnet", expected }),
      "sponsorship_revoke_unknown"
    );
  });
});

// Last in the file: the tests above reached every refusal through expectRefusal, so the codes
// they saw are exactly the registry. A code nothing throws, or a refusal with no test, fails here.
test("the refusal tests cover every registered code, and nothing outside the registry", () => {
  expect([...refusalCodesSeen].sort()).toEqual([...VERIFICATION_ERROR_CODES].sort());
});

// --- A snapshot whose signature verifies -------------------------------------------------------
// The one thing a signature unlocks: the mediated hand-off for an address the snapshot adds. The
// keys are throwaway, injected through `verifyCloseWith`, which the package never exports.

describe("a signed registry snapshot passed to verifyCloseWith", () => {
  const SIGNER = Keypair.random();
  const TRUST = { keys: [SIGNER.publicKey()], bundledSequence: 5 };
  const memo = { memo: "deposit-1", memoType: "text" as const };

  const signed = (entries: unknown[], over: Partial<RegistryBody> = {}, sequence = 5) =>
    signBody(registryBody(entries, { validUntil: BUNDLED_UNTIL, ...over }), SIGNER, { sequence });
  const added = (over: Record<string, unknown> = {}) =>
    servedEntry(NEW_EXCHANGE, { requiresMediator: true, requiresMemo: true, ...over });

  beforeEach(() => setSystemTime(TEST_NOW));
  afterEach(() => setSystemTime());

  test("an added exchange that needs the intermediary is accepted through the mediated shape", () => {
    expect(
      closeTo(NEW_EXCHANGE, "mediated", { ...memo, served: signed([added()]), trust: TRUST })
    ).not.toThrow();
  });

  test("and a direct merge into it is still refused", () => {
    expectRefusal(
      closeTo(NEW_EXCHANGE, "direct", { ...memo, served: signed([added()]), trust: TRUST }),
      "merge_direct_refused",
      DIRECT_MERGE_REFUSED
    );
  });

  test("its memo requirement still holds on the mediated shape", () => {
    expectRefusal(
      closeTo(NEW_EXCHANGE, "mediated", { served: signed([added()]), trust: TRUST }),
      "memo_required",
      "requires a deposit memo"
    );
  });

  test("an added exchange that does not need the intermediary does not enable it", () => {
    const served = signed([added({ requiresMediator: false })]);
    expectRefusal(
      closeTo(NEW_EXCHANGE, "mediated", { ...memo, served, trust: TRUST }),
      "merge_destination_mismatch",
      "merged to an address you did not choose"
    );
  });

  test("the mediated shape is still refused for an address the signed snapshot does not list", () => {
    expectRefusal(
      closeTo(DEST_OTHER, "mediated", { served: signed([added()]), trust: TRUST }),
      "merge_destination_mismatch",
      "merged to an address you did not choose"
    );
  });

  test("the same snapshot without a signature keeps the stricter-only behavior", () => {
    const { signature: _drop, ...unsigned } = signed([added()]);
    expectRefusal(
      closeTo(NEW_EXCHANGE, "mediated", { ...memo, served: unsigned, trust: TRUST }),
      "merge_destination_mismatch",
      "merged to an address you did not choose"
    );
    expectRefusal(
      closeTo(NEW_EXCHANGE, "direct", { ...memo, served: unsigned, trust: TRUST }),
      "merge_direct_refused",
      DIRECT_MERGE_REFUSED
    );
  });

  test("a snapshot signed by a key that is not trusted keeps the stricter-only behavior", () => {
    const served = signed([added()]);
    expectRefusal(
      closeTo(NEW_EXCHANGE, "mediated", {
        ...memo,
        served,
        trust: { ...TRUST, keys: [Keypair.random().publicKey()] },
      }),
      "merge_destination_mismatch",
      "merged to an address you did not choose"
    );
  });

  test("the packaged entry point trusts only the pinned keys, whoever signed", () => {
    expectRefusal(
      closeTo(NEW_EXCHANGE, "mediated", { ...memo, served: signed([added()]) }),
      "merge_destination_mismatch",
      "merged to an address you did not choose"
    );
  });

  test("keys named on the input are not read", () => {
    const served = {
      ...signed([added()]),
      trustRoots: [SIGNER.publicKey()],
      keys: [SIGNER.publicKey()],
    };
    expectRefusal(
      closeTo(NEW_EXCHANGE, "mediated", { ...memo, served }),
      "merge_destination_mismatch",
      "merged to an address you did not choose"
    );
  });

  test("a snapshot changed after it was signed keeps the stricter-only behavior", () => {
    const doc = signed([added({ requiresMediator: false })]);
    const swapped = { ...doc, entries: [added()] };
    expectRefusal(
      closeTo(NEW_EXCHANGE, "mediated", { ...memo, served: swapped, trust: TRUST }),
      "merge_destination_mismatch",
      "merged to an address you did not choose"
    );
  });

  test("a document older than the bundled one keeps the stricter-only behavior", () => {
    expectRefusal(
      closeTo(NEW_EXCHANGE, "mediated", {
        ...memo,
        served: signed([added()], {}, 4),
        trust: TRUST,
      }),
      "merge_destination_mismatch",
      "merged to an address you did not choose"
    );
  });

  test("a document past its validUntil keeps the stricter-only behavior", () => {
    const served = signed([added()], { validUntil: "2026-11-26" });
    expectRefusal(
      closeTo(NEW_EXCHANGE, "mediated", { ...memo, served, trust: TRUST }),
      "merge_destination_mismatch",
      "merged to an address you did not choose"
    );
  });

  test("it cannot change a bundled exchange: relaxing is ignored and a memo type conflict stands", () => {
    const relaxed = signed([
      servedEntry(COINBASE, { requiresMediator: false, requiresMemo: false }),
    ]);
    expect(closeTo(COINBASE, "mediated", { ...memo, served: relaxed, trust: TRUST })).not.toThrow();
    expectRefusal(
      closeTo(COINBASE, "direct", { ...memo, served: relaxed, trust: TRUST }),
      "merge_direct_refused",
      DIRECT_MERGE_REFUSED
    );
    expectRefusal(
      closeTo(COINBASE, "mediated", {
        ...memo,
        served: signed([servedEntry(COINBASE, { memoType: "id" })]),
        trust: TRUST,
      }),
      "registry_memo_type_conflict",
      "different memo type"
    );
  });

  test("it cannot promote a bundled exchange that is merged into directly", () => {
    const bundledDirect = bundledRegistry().entries.find((e) => !e.requiresMediator);
    if (bundledDirect === undefined) return;
    expectRefusal(
      closeTo(bundledDirect.address, "mediated", {
        served: signed([servedEntry(bundledDirect.address, { requiresMediator: true })]),
        trust: TRUST,
      }),
      "merge_destination_mismatch",
      "merged to an address you did not choose"
    );
  });

  test("the type the user confirmed still wins over a signed addition's", () => {
    expectRefusal(
      closeTo(NEW_EXCHANGE, "mediated", {
        memo: "4411",
        memoType: "id",
        served: signed([added({ memoType: "text" })]),
        trust: TRUST,
      }),
      "registry_memo_type_unconfirmed",
      "not the id memo you confirmed"
    );
  });
});
