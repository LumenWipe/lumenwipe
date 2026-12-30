/**
 * Writes the conformance vector sets, `vectors/close-v1.json` and (from `revoke-vectors.ts`)
 * `vectors/revoke-allowance-v1.json`, or with `--check` fails when a committed file differs from
 * what this script builds.
 *
 *   bun scripts/generate-vectors.ts          regenerate
 *   bun scripts/generate-vectors.ts --check  compare only (run by the package tests)
 *
 * Every transaction is built here from fixed inputs, so the output is byte-for-byte stable. Keys
 * come from fixed seeds and only their public halves are ever written; the file holds no secret.
 * Every rejection is one named mutation of an accepted vector, and its expected code and message are
 * written by hand below, never captured from a run of the verifier.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
import { signingBytes } from "../../../apps/web/lib/exchange-registry/signature";
import { bundledRegistry } from "../../../apps/web/lib/exchange-registry";
import { MAX_EXTENSION_DAYS } from "../../../apps/web/lib/exchange-registry/merge";
import { REAL_EXIT_ENVELOPES } from "../../../apps/web/tests/unit/fixtures/real-exit-envelopes";
import {
  exitExpectations,
  type AccountState,
  type CloseExpectationInput,
  type Network,
  type ServedRegistry,
  type VerificationErrorCode,
  type VerifyCloseInput,
} from "../src/index";
import {
  buildRegistrySigningVectorFile,
  REGISTRY_SIGNING_VECTORS_PATH,
} from "./registry-signing-vectors";
import { buildRevokeVectorFile, REVOKE_VECTORS_PATH } from "./revoke-vectors";

export const VECTORS_PATH = fileURLToPath(new URL("../vectors/close-v1.json", import.meta.url));

/** The clock every synthetic vector is verified at: 2026-11-01T00:00:00Z. */
const NOW = 1_793_491_200;

/** A public key from a fixed seed. The seed is derived from the label; only the public key is
 *  returned, so no secret can reach the file. */
function publicKey(label: string): string {
  return Keypair.fromRawEd25519Seed(hash(Buffer.from(`lumenwipe close-v1 ${label}`))).publicKey();
}

const SOURCE = publicKey("source");
const DESTINATION = publicKey("destination");
const ATTACKER = publicKey("attacker");
const OTHER_ACCOUNT = publicKey("other account");
const INTERMEDIARY = publicKey("intermediary");
const COSIGNER = publicKey("cosigner");
const NEW_SIGNER = publicKey("new signer");
const FRIEND = publicKey("friend");
const ISSUER = publicKey("issuer");
/** A listed exchange in the bundled registry that needs the intermediary and a text memo. */
const COINBASE = "GB5CLRWUCBQ6DFK2LR5ZMWJ7QCVEB3XKMPTQUYCDIYB4DRZJBEW6M26D";
/** The bundled registry's testnet-only exchange stand-in: the intermediary and an id memo on
 *  testnet, unlisted on mainnet. */
const TESTNET_STAND_IN = "GB4VXLVR2DDIJUPVVY74QVPEIHINBMMXO6WUY67JUEYO42LQSDS5IMKW";

const USDC = new Asset("USDC", ISSUER);
const EURT = new Asset("EURT", ISSUER);
const USDC_KEY = `USDC:${ISSUER}`;
const BALANCE_ID = `00000000${"ab".repeat(32)}`;

interface BuildOptions {
  network?: Network;
  source?: string;
  /** Per-operation base fee in stroops; the transaction's fee is this times the operations. */
  feePerOperation?: number;
  memo?: Memo;
  maxTime?: number;
}

function build(operations: xdr.Operation[], options: BuildOptions = {}): string {
  const builder = new TransactionBuilder(new Account(options.source ?? SOURCE, "4294967296"), {
    fee: String(options.feePerOperation ?? 100),
    networkPassphrase: options.network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: options.maxTime ?? NOW + 300 },
    ...(options.memo ? { memo: options.memo } : {}),
  });
  for (const operation of operations) builder.addOperation(operation);
  return builder.build().toEnvelope().toXdr("base64");
}

const signer = (key: string, weight = 1) => ({ key, weight, type: "ed25519_public_key" as const });

/** A plain account read: one master key, no thresholds, no positions. */
const PLAIN_ACCOUNT = {
  address: SOURCE,
  nativeBalanceLumens: "100.0000000",
  signers: [signer(SOURCE)],
  thresholds: { low: 0, med: 0, high: 0 },
  trustlines: [],
  defiPositions: { positions: [] },
} as unknown as AccountState;

/** The expectation an integrator builds from the user's inputs and the reviewed account read. */
function expectation(
  over: Partial<CloseExpectationInput> = {},
  network: Network = "testnet"
): CloseExpectationInput {
  return {
    source: SOURCE,
    destination: DESTINATION,
    nativeBalance: "100.0000000",
    memo: null,
    memoType: null,
    claimTrustlineAssets: [],
    accountSigners: [signer(SOURCE)],
    accountThresholds: { low: 0, med: 0, high: 0 },
    transfers: {},
    tokenTransfers: {},
    classicConversions: {},
    tokenConversions: {},
    ...exitExpectations(PLAIN_ACCOUNT, network),
    ...over,
  };
}

interface Provenance {
  network: "testnet";
  capturedAt: string;
  adapter: string;
  origin: string;
  limits: string;
  fixture: string;
}

interface AcceptVector {
  name: string;
  verdict: "accept";
  description: string;
  nowSeconds: number;
  provenance?: Provenance;
  input: VerifyCloseInput;
}

interface RejectVector {
  name: string;
  verdict: "reject";
  base: string;
  mutation: string;
  nowSeconds: number;
  input: VerifyCloseInput;
  error: { name: "VerificationError"; code: VerificationErrorCode; message: string };
}

export type Vector = AcceptVector | RejectVector;

export interface VectorFile {
  schema: 1;
  name: "close-v1";
  description: string;
  generator: string;
  vectors: Vector[];
}

const accepts: AcceptVector[] = [];
const rejects: RejectVector[] = [];

function accept(
  name: string,
  description: string,
  unsignedXdr: string,
  expected: CloseExpectationInput,
  extra: {
    nowSeconds?: number;
    provenance?: Provenance;
    servedRegistry?: ServedRegistry;
    network?: Network;
  } = {}
): AcceptVector {
  const vector: AcceptVector = {
    name,
    verdict: "accept",
    description,
    nowSeconds: extra.nowSeconds ?? NOW,
    ...(extra.provenance ? { provenance: extra.provenance } : {}),
    input: {
      unsignedXdr,
      network: extra.network ?? "testnet",
      expected,
      ...(extra.servedRegistry ? { servedRegistry: extra.servedRegistry } : {}),
    },
  };
  accepts.push(vector);
  return vector;
}

function reject(
  base: AcceptVector,
  name: string,
  mutation: string,
  unsignedXdr: string,
  code: VerificationErrorCode,
  message: string
): void {
  rejects.push({
    name,
    verdict: "reject",
    base: base.name,
    mutation,
    nowSeconds: base.nowSeconds,
    input: { ...base.input, unsignedXdr },
    error: { name: "VerificationError", code, message },
  });
}

/** A rejection whose mutation is the served registry snapshot, alone or together with the
 *  transaction (`unsignedXdr`, when given). The expectation and the clock stay the base's. */
function rejectUnderSnapshot(
  base: AcceptVector,
  name: string,
  mutation: string,
  servedRegistry: ServedRegistry,
  code: VerificationErrorCode,
  message: string,
  unsignedXdr: string = base.input.unsignedXdr
): void {
  rejects.push({
    name,
    verdict: "reject",
    base: base.name,
    mutation,
    nowSeconds: base.nowSeconds,
    input: { ...base.input, unsignedXdr, servedRegistry },
    error: { name: "VerificationError", code, message },
  });
}

const merge = (destination = DESTINATION, source?: string) =>
  Operation.accountMerge({ destination, ...(source ? { source } : {}) });

// --- A plain account merged straight to the user's own wallet ---------------------------------

const minimal = accept(
  "minimal-direct-merge",
  "A plain account with no subentries, merged straight to the address the user typed.",
  build([merge()]),
  expectation()
);
reject(
  minimal,
  "unknown-operation",
  "Adds a bump sequence operation, which no close uses.",
  build([Operation.bumpSequence({ bumpTo: "9" }), merge()]),
  "operation_unknown",
  "The transaction contains an unrecognized operation."
);
reject(
  minimal,
  "wrong-merge-destination",
  "Merges to an address the user did not type.",
  build([merge(ATTACKER)]),
  "merge_destination_mismatch",
  "The account would be merged to an address you did not choose."
);
reject(
  minimal,
  "intermediary-for-a-wallet-close",
  "Routes a close to a plain wallet through an intermediary that forwards the whole balance.",
  build([
    merge(INTERMEDIARY),
    Operation.payment({
      destination: DESTINATION,
      asset: Asset.native(),
      amount: "100",
      source: INTERMEDIARY,
    }),
  ]),
  "merge_destination_mismatch",
  "The account would be merged to an address you did not choose."
);
reject(
  minimal,
  "second-merge",
  "Adds a second merge, of another account, into the same destination.",
  build([merge(), merge(DESTINATION, OTHER_ACCOUNT)]),
  "merge_multiple",
  "The transaction would merge more than one account."
);
reject(
  minimal,
  "merge-sent-by-another-account",
  "The merge names another account as its source.",
  build([merge(DESTINATION, OTHER_ACCOUNT)]),
  "operation_source_mismatch",
  "The account merge is not sent by the account being closed."
);
reject(
  minimal,
  "fee-above-classic-cap",
  "Raises the fee to one stroop above 1,000 per operation.",
  build([merge()], { feePerOperation: 1001 }),
  "fee_above_cap",
  "This transaction would pay a network fee far above what its operations need."
);
reject(
  minimal,
  "never-expires",
  "Removes the upper time bound.",
  build([merge()], { maxTime: 0 }),
  "expiry_missing",
  "This transaction never expires, so it could be submitted long after you approved it."
);
reject(
  minimal,
  "valid-too-long",
  "Sets the upper time bound 901 seconds after the clock.",
  build([merge()], { maxTime: NOW + 901 }),
  "expiry_too_far",
  "This transaction stays valid for far longer than a close needs. If your device clock is wrong, correct it and try again."
);
reject(
  minimal,
  "not-for-this-account",
  "Builds the transaction for another source account.",
  build([merge(DESTINATION, SOURCE)], { source: OTHER_ACCOUNT }),
  "transaction_source_mismatch",
  "The transaction is not for your account."
);
reject(
  minimal,
  "memo-not-set",
  "Adds a text memo the user never set.",
  build([merge()], { memo: Memo.text("surprise") }),
  "memo_unexpected",
  "The transaction carries a memo you did not set."
);

// --- An account with subentries -------------------------------------------------------------

const subentries = accept(
  "simple-account-with-subentries",
  "Removes a data entry, cancels an offer and removes an empty trustline, then merges to the user's wallet.",
  build([
    Operation.manageData({ name: "note", value: null }),
    Operation.manageSellOffer({
      selling: USDC,
      buying: Asset.native(),
      amount: "0",
      price: "1",
      offerId: "12345",
    }),
    Operation.changeTrust({ asset: USDC, limit: "0" }),
    merge(),
  ]),
  expectation()
);
reject(
  subentries,
  "data-entry-written",
  "The data entry operation writes a value instead of removing it.",
  build([
    Operation.manageData({ name: "note", value: "kept" }),
    Operation.manageSellOffer({
      selling: USDC,
      buying: Asset.native(),
      amount: "0",
      price: "1",
      offerId: "12345",
    }),
    Operation.changeTrust({ asset: USDC, limit: "0" }),
    merge(),
  ]),
  "data_entry_not_removal",
  "A data entry would be written, not removed."
);
reject(
  subentries,
  "offer-created",
  "The offer operation sells 10 USDC instead of cancelling.",
  build([
    Operation.manageData({ name: "note", value: null }),
    Operation.manageSellOffer({
      selling: USDC,
      buying: Asset.native(),
      amount: "10",
      price: "1",
      offerId: "12345",
    }),
    Operation.changeTrust({ asset: USDC, limit: "0" }),
    merge(),
  ]),
  "offer_not_cancellation",
  "An offer would be created, not cancelled."
);
reject(
  subentries,
  "operation-for-another-account",
  "The data entry removal names another account as its source.",
  build([
    Operation.manageData({ name: "note", value: null, source: OTHER_ACCOUNT }),
    Operation.manageSellOffer({
      selling: USDC,
      buying: Asset.native(),
      amount: "0",
      price: "1",
      offerId: "12345",
    }),
    Operation.changeTrust({ asset: USDC, limit: "0" }),
    merge(),
  ]),
  "operation_source_mismatch",
  "The transaction would act for an account other than the one being closed."
);

// --- A claimable balance claim --------------------------------------------------------------

const claim = accept(
  "claimable-balance-claim",
  "Adds the trustline the user chose to claim a balance into, then claims it. A claim round delivers nothing, so it carries no memo.",
  build([
    Operation.changeTrust({ asset: USDC }),
    Operation.claimClaimableBalance({ balanceId: BALANCE_ID }),
  ]),
  expectation({ claimTrustlineAssets: [USDC_KEY] })
);
reject(
  claim,
  "trustline-for-an-unchosen-asset",
  "Adds a trustline for EURT, which the user did not choose to claim.",
  build([
    Operation.changeTrust({ asset: EURT }),
    Operation.claimClaimableBalance({ balanceId: BALANCE_ID }),
  ]),
  "trustline_not_removal",
  "A trustline would be created or raised, not removed."
);

// --- A classic liquidity pool withdrawn ahead of the close -----------------------------------

const XLM_USDC_POOL = new LiquidityPoolAsset(Asset.native(), USDC, LiquidityPoolFeeV18);
const EURT_USDC_POOL = new LiquidityPoolAsset(EURT, USDC, LiquidityPoolFeeV18);
const poolIdOf = (line: LiquidityPoolAsset): string =>
  Buffer.from(getLiquidityPoolId("constant_product", line.getLiquidityPoolParameters())).toString(
    "hex"
  );
const POOL_ID = poolIdOf(XLM_USDC_POOL);
const poolWithdraw = (over: Partial<Parameters<typeof Operation.liquidityPoolWithdraw>[0]> = {}) =>
  Operation.liquidityPoolWithdraw({
    liquidityPoolId: POOL_ID,
    amount: "70",
    minAmountA: "99",
    minAmountB: "49.5",
    ...over,
  });
const poolLineRemoval = (line = XLM_USDC_POOL) =>
  Operation.changeTrust({ asset: line, limit: "0" });

const poolRound = accept(
  "liquidity-pool-withdrawal",
  "Withdraws all 70 shares the account holds in an XLM/USDC pool of 1000 XLM and 500 USDC against 700 shares, at minimums 1% under the 100 XLM and 50 USDC those reserves give, then removes the pool share trustline.",
  build([poolWithdraw(), poolLineRemoval()]),
  expectation({
    poolWithdrawals: {
      [POOL_ID]: {
        shares: "700000000",
        reserveA: "10000000000",
        reserveB: "5000000000",
        totalShares: "7000000000",
      },
    },
  })
);
reject(
  poolRound,
  "pool-withdrawal-swapped-pool",
  "Withdraws from the EURT/USDC pool, which the account holds no shares in.",
  build([poolWithdraw({ liquidityPoolId: poolIdOf(EURT_USDC_POOL) }), poolLineRemoval()]),
  "pool_not_held",
  "A withdrawal names a liquidity pool your account holds no shares in."
);
reject(
  poolRound,
  "pool-withdrawal-changed-amount",
  "Withdraws 69 shares instead of the 70 the account holds.",
  build([poolWithdraw({ amount: "69" }), poolLineRemoval()]),
  "pool_withdraw_amount_mismatch",
  "A pool withdrawal does not withdraw exactly the shares your account holds."
);
reject(
  poolRound,
  "pool-withdrawal-zero-minimum",
  "Sets the XLM minimum to zero.",
  build([poolWithdraw({ minAmountA: "0" }), poolLineRemoval()]),
  "pool_withdraw_min_missing",
  "A pool withdrawal has no minimum for an asset the pool pays out."
);
reject(
  poolRound,
  "pool-withdrawal-minimum-below-floor",
  "Sets the USDC minimum to 1 USDC, far under the 50 the reserves give.",
  build([poolWithdraw({ minAmountB: "1" }), poolLineRemoval()]),
  "pool_withdraw_min_below_floor",
  "A pool withdrawal would accept less than the pool's reserves give. If the pool moved since the analysis, run it again."
);
reject(
  poolRound,
  "pool-withdrawal-inflated-minimum",
  "Sets the XLM minimum to 150 XLM, more than the 100 the reserves give.",
  build([poolWithdraw({ minAmountA: "150" }), poolLineRemoval()]),
  "pool_withdraw_min_above_reserves",
  "A pool withdrawal asks for more than the pool's reserves give. If the pool moved since the analysis, run it again."
);
reject(
  poolRound,
  "pool-line-of-another-pool",
  "Removes the share trustline whose asset pair and fee hash to the EURT/USDC pool, not the pool withdrawn from.",
  build([poolWithdraw(), poolLineRemoval(EURT_USDC_POOL)]),
  "pool_not_held",
  "A trustline change names a liquidity pool your account holds no shares in."
);

// --- Sponsorships of entries on other accounts, revoked before the merge ----------------------

const PRE_AUTH = hash(Buffer.from("lumenwipe close-v1 pre-auth signer"));
const HASH_X = hash(Buffer.from("lumenwipe close-v1 hash-x signer"));
const SPONSORED_OFFER = "4815162342";
const SPONSORED_DATA = "config";
const sponsored = {
  account: { kind: "account", owner: FRIEND },
  trustline: { kind: "trustline", owner: FRIEND, asset: USDC_KEY },
  poolLine: { kind: "pool_share_trustline", owner: FRIEND, poolId: POOL_ID },
  offer: { kind: "offer", owner: FRIEND, offerId: SPONSORED_OFFER },
  data: { kind: "data_entry", owner: FRIEND, name: SPONSORED_DATA },
  ed25519: { kind: "signer", owner: FRIEND, signerKey: COSIGNER },
  preAuth: { kind: "signer", owner: FRIEND, signerKey: StrKey.encodePreAuthTx(PRE_AUTH) },
  hashX: { kind: "signer", owner: FRIEND, signerKey: StrKey.encodeSha256Hash(HASH_X) },
} as const;
const revokes = (owner: string) => ({
  account: Operation.revokeAccountSponsorship({ account: owner }),
  trustline: Operation.revokeTrustlineSponsorship({ account: owner, asset: USDC }),
  poolLine: Operation.revokeTrustlineSponsorship({
    account: owner,
    asset: new LiquidityPoolId(POOL_ID),
  }),
  offer: Operation.revokeOfferSponsorship({ seller: owner, offerId: SPONSORED_OFFER }),
  data: Operation.revokeDataSponsorship({ account: owner, name: SPONSORED_DATA }),
  ed25519: Operation.revokeSignerSponsorship({
    account: owner,
    signer: { ed25519PublicKey: COSIGNER },
  }),
  preAuth: Operation.revokeSignerSponsorship({ account: owner, signer: { preAuthTx: PRE_AUTH } }),
  hashX: Operation.revokeSignerSponsorship({ account: owner, signer: { sha256Hash: HASH_X } }),
});
const friendRevokes = revokes(FRIEND);
const otherRevokes = revokes(OTHER_ACCOUNT);
type SponsoredKind = keyof typeof sponsored;
const sponsoredKinds = Object.keys(sponsored) as SponsoredKind[];
const SPONSORSHIP_UNKNOWN_MESSAGE =
  "A sponsorship revoke names an entry your account is not known to sponsor.";

const sponsorshipRevokes = accept(
  "sponsorship-revokes",
  "Revokes the sponsorship of one entry of every kind the account read shows this account sponsoring on another account (its account, an asset trustline, a pool share trustline, an offer, a data entry, and an ed25519, a pre-authorized transaction and a hash signer), then merges.",
  build([...sponsoredKinds.map((kind) => friendRevokes[kind]), merge()]),
  expectation({ sponsoredEntries: Object.values(sponsored) })
);
for (const kind of sponsoredKinds) {
  const others = sponsoredKinds.filter((k) => k !== kind).map((k) => friendRevokes[k]);
  reject(
    sponsorshipRevokes,
    `sponsorship-revoke-${kind}-other-account`,
    `Revokes the sponsorship of the same ${kind} entry on another account, which this account is not known to sponsor.`,
    build([...others, otherRevokes[kind], merge()]),
    "sponsorship_revoke_unknown",
    SPONSORSHIP_UNKNOWN_MESSAGE
  );
  reject(
    sponsorshipRevokes,
    `sponsorship-revoke-${kind}-twice`,
    `Revokes the sponsorship of the same ${kind} entry twice.`,
    build([...sponsoredKinds.map((k) => friendRevokes[k]), friendRevokes[kind], merge()]),
    "sponsorship_revoke_duplicate",
    "The transaction would revoke the sponsorship of the same entry more than once."
  );
}
reject(
  sponsorshipRevokes,
  "sponsorship-revoke-other-asset",
  "Revokes the sponsorship of the same account's EURT trustline, which this account is not known to sponsor.",
  build([Operation.revokeTrustlineSponsorship({ account: FRIEND, asset: EURT }), merge()]),
  "sponsorship_revoke_unknown",
  SPONSORSHIP_UNKNOWN_MESSAGE
);
reject(
  sponsorshipRevokes,
  "sponsorship-revoke-other-pool",
  "Revokes the sponsorship of the same account's share trustline in the EURT/USDC pool, which this account is not known to sponsor.",
  build([
    Operation.revokeTrustlineSponsorship({
      account: FRIEND,
      asset: new LiquidityPoolId(poolIdOf(EURT_USDC_POOL)),
    }),
    merge(),
  ]),
  "sponsorship_revoke_unknown",
  SPONSORSHIP_UNKNOWN_MESSAGE
);
reject(
  sponsorshipRevokes,
  "sponsorship-revoke-other-offer",
  "Revokes the sponsorship of another offer of the same account.",
  build([Operation.revokeOfferSponsorship({ seller: FRIEND, offerId: "4815162343" }), merge()]),
  "sponsorship_revoke_unknown",
  SPONSORSHIP_UNKNOWN_MESSAGE
);
reject(
  sponsorshipRevokes,
  "sponsorship-revoke-other-data-name",
  "Revokes the sponsorship of another data entry of the same account.",
  build([Operation.revokeDataSponsorship({ account: FRIEND, name: "config2" }), merge()]),
  "sponsorship_revoke_unknown",
  SPONSORSHIP_UNKNOWN_MESSAGE
);
reject(
  sponsorshipRevokes,
  "sponsorship-revoke-other-signer",
  "Revokes the sponsorship of another signer of the same account.",
  build([
    Operation.revokeSignerSponsorship({ account: FRIEND, signer: { ed25519PublicKey: SOURCE } }),
    merge(),
  ]),
  "sponsorship_revoke_unknown",
  SPONSORSHIP_UNKNOWN_MESSAGE
);

// --- A multisig close -----------------------------------------------------------------------

const multisigExpected = expectation({
  accountSigners: [signer(SOURCE), signer(COSIGNER)],
  accountThresholds: { low: 1, med: 2, high: 2 },
});
const multisigOps = (signerOp: xdr.Operation, thresholdOp: xdr.Operation) => [
  signerOp,
  thresholdOp,
  merge(),
];
const removeCosigner = Operation.setOptions({ signer: { ed25519PublicKey: COSIGNER, weight: 0 } });
const lowerThresholds = Operation.setOptions({
  lowThreshold: 0,
  medThreshold: 1,
  highThreshold: 1,
});

const multisig = accept(
  "multisig-close",
  "A 2-of-2 account: removes the co-signer, lowers the thresholds to 0/1/1, then merges.",
  build(multisigOps(removeCosigner, lowerThresholds)),
  multisigExpected
);
reject(
  multisig,
  "signer-added",
  "Adds a new signer with weight 1 instead of removing the co-signer.",
  build(
    multisigOps(
      Operation.setOptions({ signer: { ed25519PublicKey: NEW_SIGNER, weight: 1 } }),
      lowerThresholds
    )
  ),
  "signer_added",
  "A signer would be added or empowered."
);
reject(
  multisig,
  "signer-not-on-the-account",
  "Removes a signer the account read does not list.",
  build(
    multisigOps(
      Operation.setOptions({ signer: { ed25519PublicKey: NEW_SIGNER, weight: 0 } }),
      lowerThresholds
    )
  ),
  "signer_unknown",
  "This transaction touches a signer that wasn't on your account when we last read it. Re-run the analysis and try again."
);
reject(
  multisig,
  "threshold-raised",
  "Sets the high threshold to 2 instead of 1.",
  build(
    multisigOps(
      removeCosigner,
      Operation.setOptions({ lowThreshold: 0, medThreshold: 1, highThreshold: 2 })
    )
  ),
  "thresholds_raised",
  "Account thresholds would be raised."
);
reject(
  multisig,
  "master-weight-changed",
  "Sets the master key's weight alongside the thresholds.",
  build(
    multisigOps(
      removeCosigner,
      Operation.setOptions({ masterWeight: 2, lowThreshold: 0, medThreshold: 1, highThreshold: 1 })
    )
  ),
  "master_weight_changed",
  "The master key's weight would be changed."
);

const normalizationFirst = accept(
  "multisig-normalization-first",
  "The first transaction of a 2-of-2 close: removes the co-signer and lowers the thresholds to 0/1/1, with no merge.",
  build([removeCosigner, lowerThresholds]),
  multisigExpected
);
reject(
  normalizationFirst,
  "normalization-first-threshold-raised",
  "Sets the high threshold to 2 instead of 1 in the normalization transaction.",
  build([
    removeCosigner,
    Operation.setOptions({ lowThreshold: 0, medThreshold: 1, highThreshold: 2 }),
  ]),
  "thresholds_raised",
  "Account thresholds would be raised."
);
reject(
  normalizationFirst,
  "normalization-first-signer-added",
  "Adds a new signer with weight 1 in the normalization transaction.",
  build([
    removeCosigner,
    Operation.setOptions({ signer: { ed25519PublicKey: NEW_SIGNER, weight: 1 } }),
    lowerThresholds,
  ]),
  "signer_added",
  "A signer would be added or empowered."
);

// --- A memo the user confirmed --------------------------------------------------------------

const memoId = accept(
  "direct-merge-with-id-memo",
  "Merges to a wallet the user typed with the id memo they confirmed.",
  build([merge()], { memo: Memo.id("4411") }),
  expectation({ memo: "4411", memoType: "id" })
);
reject(
  memoId,
  "memo-type-changed",
  "Sends the same digits as a text memo.",
  build([merge()], { memo: Memo.text("4411") }),
  "memo_type_mismatch",
  "The transaction would send your memo as a text memo, not the id memo you confirmed."
);
reject(
  memoId,
  "memo-value-changed",
  "Sends id memo 4412.",
  build([merge()], { memo: Memo.id("4412") }),
  "memo_value_mismatch",
  "The transaction carries a memo you did not set."
);
reject(
  memoId,
  "memo-dropped",
  "Drops the memo.",
  build([merge()]),
  "memo_missing",
  "The transaction is missing the memo you set."
);

// --- An exchange close through the intermediary ---------------------------------------------

const forward = (over: { destination?: string; amount?: string; source?: string } = {}) =>
  Operation.payment({
    destination: over.destination ?? COINBASE,
    asset: Asset.native(),
    amount: over.amount ?? "100",
    source: over.source ?? INTERMEDIARY,
  });
const deposit = Memo.text("deposit-1");

const exchange = accept(
  "exchange-close-through-intermediary",
  "A close to a listed exchange: the merge pays an intermediary that forwards the whole balance to the exchange address the user typed, with their text memo.",
  build([merge(INTERMEDIARY), forward()], { memo: deposit }),
  expectation({ destination: COINBASE, memo: "deposit-1", memoType: "text" })
);
reject(
  exchange,
  "forward-short",
  "Forwards 99.98 XLM of a 100 XLM balance, below the 0.01 XLM tolerance.",
  build([merge(INTERMEDIARY), forward({ amount: "99.98" })], { memo: deposit }),
  "mediator_forward_short",
  "This transaction would hand your balance to an intermediary and pass on only part of it."
);
const exchangeRoundUnread = accept(
  "exchange-round-before-merge-without-balance",
  "A round ahead of the merge to a listed exchange removes a data entry; it moves no balance, so it is verified with no balance read.",
  build([Operation.manageData({ name: "note", value: null })]),
  expectation({ destination: COINBASE, memo: "deposit-1", memoType: "text", nativeBalance: "0" })
);
reject(
  exchangeRoundUnread,
  "forward-balance-unread",
  "Adds the intermediary hand-off to the round verified with no balance read, forwarding one stroop.",
  build([merge(INTERMEDIARY), forward({ amount: "0.0000001" })], { memo: deposit }),
  "mediator_forward_balance_unknown",
  "The balance this close would pass on is unknown or too small to check, so the hand-off is refused. Run the analysis again, or close to a wallet you control."
);
reject(
  exchange,
  "forward-elsewhere",
  "Forwards the balance to another address.",
  build([merge(INTERMEDIARY), forward({ destination: ATTACKER })], { memo: deposit }),
  "mediator_forward_destination_mismatch",
  `The transaction would pay funds to an unexpected address (${ATTACKER}).`
);
reject(
  exchange,
  "forward-sent-by-another-account",
  "The forward is sent by an account other than the one the merge paid.",
  build([merge(INTERMEDIARY), forward({ source: OTHER_ACCOUNT })], { memo: deposit }),
  "mediator_forward_source_mismatch",
  "The balance would be handed to one account and forwarded by another. Nothing guarantees the account receiving your funds is the one passing them on."
);
reject(
  exchange,
  "direct-merge-into-exchange",
  "Merges straight into the exchange, which cannot credit a merge.",
  build([merge(COINBASE)], { memo: deposit }),
  "merge_direct_refused",
  "This exchange cannot credit an account merge, so the balance has to reach it as a payment. This transaction would merge your account straight into it."
);

// --- The testnet-only exchange stand-in ------------------------------------------------------

const idDeposit = Memo.id("4411");
const standInExpected = (network: Network) =>
  expectation({ destination: TESTNET_STAND_IN, memo: "4411", memoType: "id" }, network);
const relayToStandIn = (network: Network) =>
  build([merge(INTERMEDIARY), forward({ destination: TESTNET_STAND_IN })], {
    memo: idDeposit,
    network,
  });

accept(
  "testnet-stand-in-close-through-intermediary",
  "A testnet close to the bundled registry's testnet-only exchange stand-in: the merge pays an intermediary that forwards the whole balance to it, with the user's id memo.",
  relayToStandIn("testnet"),
  standInExpected("testnet")
);
const standInOnMainnet = accept(
  "testnet-stand-in-is-a-wallet-on-mainnet",
  "On mainnet the testnet-only stand-in is not listed, so a close to it is a plain merge straight to the address the user typed, with their memo.",
  build([merge(TESTNET_STAND_IN)], { memo: idDeposit, network: "mainnet" }),
  standInExpected("mainnet"),
  { network: "mainnet" }
);
reject(
  standInOnMainnet,
  "testnet-stand-in-through-intermediary-on-mainnet",
  "Routes the mainnet close through an intermediary, the shape accepted on testnet. On mainnet the stand-in is not listed, so the intermediary is not allowed.",
  relayToStandIn("mainnet"),
  "merge_destination_mismatch",
  "The account would be merged to an address you did not choose."
);

// --- A transfer the user chose --------------------------------------------------------------

const transferExpected = expectation({
  transfers: { [USDC_KEY]: { destination: FRIEND, amount: "25.0000000" } },
});
const transferOps = (destination: string, amount: string) => [
  Operation.payment({ destination, asset: USDC, amount }),
  Operation.changeTrust({ asset: USDC, limit: "0" }),
  merge(),
];

const transfer = accept(
  "transfer-to-chosen-account",
  "Sends the USDC balance to the account the user chose for it, removes the trustline, then merges.",
  build(transferOps(FRIEND, "25")),
  transferExpected
);
reject(
  transfer,
  "transfer-elsewhere",
  "Sends the USDC to another address.",
  build(transferOps(ATTACKER, "25")),
  "transfer_destination_mismatch",
  "The transaction would send USDC to an address you did not choose."
);
reject(
  transfer,
  "transfer-short",
  "Sends 24 USDC of the 25 the user approved.",
  build(transferOps(FRIEND, "24")),
  "transfer_amount_short",
  "The transaction would send less USDC than you approved."
);

// --- A served registry snapshot ------------------------------------------------------------
// The snapshot is the integrator's copy of `GET /v1/config/exchange-registry`. It is merged over
// the bundled registry and can only tighten; it never enables the intermediary.

/** The date the bundled exchange registry is valid until, the first second past it, the last
 *  date a snapshot may extend it to, and the day after that. */
const BUNDLED_UNTIL = bundledRegistry().validUntil;
const daysAfterBundled = (days: number): string =>
  new Date(Date.parse(`${BUNDLED_UNTIL}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const PAST_BUNDLED_EXPIRY = Date.parse(`${daysAfterBundled(1)}T00:00:00Z`) / 1000;
const EXTENDED_UNTIL = daysAfterBundled(MAX_EXTENSION_DAYS);
const PAST_CAP = daysAfterBundled(MAX_EXTENSION_DAYS + 1);
const NEW_EXCHANGE = publicKey("newly listed exchange");

const listing = (
  address: string,
  rules: { requiresMediator: boolean; requiresMemo: boolean; memoType: "text" | "id" | "hash" }
) => ({ address, name: "Newly Listed", domain: "newly-listed.example", ...rules });
const snapshot = (
  entries: ServedRegistry["entries"],
  validUntil = BUNDLED_UNTIL
): ServedRegistry => ({ entries, lastVerified: "2026-10-25", validUntil });

const DIRECT_MERGE_REFUSED =
  "This exchange cannot credit an account merge, so the balance has to reach it as a payment. This transaction would merge your account straight into it.";

// A snapshot that tries to relax a bundled exchange, or to forget it, changes nothing.
const relaxingSnapshot = snapshot([
  {
    ...listing(COINBASE, { requiresMediator: false, requiresMemo: false, memoType: "text" }),
    name: "Coinbase",
    domain: "coinbase.com",
  },
]);
const underRelaxing = accept(
  "exchange-close-under-relaxing-snapshot",
  "The exchange close through the intermediary, with a served snapshot that lists the exchange as needing neither the intermediary nor a memo. A bundled exchange's rules cannot be relaxed, so the close stands as it is.",
  build([merge(INTERMEDIARY), forward()], { memo: deposit }),
  expectation({ destination: COINBASE, memo: "deposit-1", memoType: "text" }),
  { servedRegistry: relaxingSnapshot }
);
reject(
  underRelaxing,
  "direct-merge-into-exchange-under-relaxing-snapshot",
  "Merges straight into the exchange, which the snapshot claims can be merged into.",
  build([merge(COINBASE)], { memo: deposit }),
  "merge_direct_refused",
  DIRECT_MERGE_REFUSED
);
const underEmptied = accept(
  "exchange-close-under-emptied-snapshot",
  "The exchange close through the intermediary, with a served snapshot that lists no exchange at all. A bundled exchange cannot be removed.",
  build([merge(INTERMEDIARY), forward()], { memo: deposit }),
  expectation({ destination: COINBASE, memo: "deposit-1", memoType: "text" }),
  { servedRegistry: snapshot([]) }
);
reject(
  underEmptied,
  "direct-merge-into-exchange-under-emptied-snapshot",
  "Merges straight into the exchange the snapshot leaves out.",
  build([merge(COINBASE)], { memo: deposit }),
  "merge_direct_refused",
  DIRECT_MERGE_REFUSED
);

// A snapshot that lists the user's plain wallet as an exchange needing the intermediary: a direct
// merge is refused, and the hand-off is refused too, since served data never enables it.
const walletAsExchange = snapshot([
  listing(DESTINATION, { requiresMediator: true, requiresMemo: false, memoType: "text" }),
]);
rejectUnderSnapshot(
  minimal,
  "snapshot-lists-destination-as-needing-intermediary",
  "Passes a snapshot listing the destination as an exchange that needs the intermediary.",
  walletAsExchange,
  "merge_direct_refused",
  DIRECT_MERGE_REFUSED
);
rejectUnderSnapshot(
  minimal,
  "snapshot-enables-intermediary-for-destination",
  "Routes the merge through an intermediary that forwards the balance to the destination, with a snapshot listing the destination as needing the intermediary. A snapshot never enables the hand-off.",
  walletAsExchange,
  "merge_destination_mismatch",
  "The account would be merged to an address you did not choose.",
  build([merge(INTERMEDIARY), forward({ destination: DESTINATION })])
);

// A signature gates the hand-off only when a key pinned in the package made it. The signing key
// below is a throwaway from a fixed seed and is not pinned, so even a signature that verifies
// under it, and a signature of the right shape that verifies under nothing, change nothing.
const walletAsExchangeBody = {
  ...walletAsExchange,
  version: "2026-10-25",
  source: "https://registry.example/directory",
};
const unpinnedSigner = Keypair.fromRawEd25519Seed(
  hash(Buffer.from("lumenwipe close-v1 unpinned registry signer"))
);
const unpinnedMeta = { sequence: 1000, issuedAt: "2026-10-25" };
const unpinnedBytes = signingBytes(walletAsExchangeBody, unpinnedMeta);
if (unpinnedBytes === null) throw new Error("the unpinned-signer registry must be canonical");
const withSignature = (signature: string): ServedRegistry => ({
  ...walletAsExchangeBody,
  signature: { format: 1, ...unpinnedMeta, signature },
});
rejectUnderSnapshot(
  minimal,
  "snapshot-signed-by-unpinned-key-enables-intermediary",
  "Routes the merge through an intermediary that forwards the balance to the destination, with a snapshot listing the destination as needing the intermediary and carrying a valid signature by a key this package does not pin. Only a pinned key's signature enables the hand-off.",
  withSignature(Buffer.from(unpinnedSigner.sign(Buffer.from(unpinnedBytes))).toString("base64")),
  "merge_destination_mismatch",
  "The account would be merged to an address you did not choose.",
  build([merge(INTERMEDIARY), forward({ destination: DESTINATION })])
);
rejectUnderSnapshot(
  minimal,
  "snapshot-with-forged-signature-enables-intermediary",
  "The same close and snapshot, with a signature of the right shape that no key made. A signature that does not verify leaves the snapshot unsigned.",
  withSignature(Buffer.alloc(64, 7).toString("base64")),
  "merge_destination_mismatch",
  "The account would be merged to an address you did not choose.",
  build([merge(INTERMEDIARY), forward({ destination: DESTINATION })])
);
rejectUnderSnapshot(
  minimal,
  "snapshot-with-truncated-signature-lists-destination-as-needing-intermediary",
  "A direct merge to the destination, with the snapshot listing it as needing the intermediary and carrying a truncated signature. The snapshot is unsigned, so it still refuses the direct merge.",
  withSignature(Buffer.alloc(63, 7).toString("base64")),
  "merge_direct_refused",
  DIRECT_MERGE_REFUSED
);

// Tightening is honored.
rejectUnderSnapshot(
  minimal,
  "snapshot-requires-memo-for-destination",
  "Passes a snapshot listing the destination as needing a deposit memo; the close carries none.",
  snapshot([
    listing(DESTINATION, { requiresMediator: false, requiresMemo: true, memoType: "text" }),
  ]),
  "memo_required",
  "This destination requires a deposit memo."
);
rejectUnderSnapshot(
  transfer,
  "snapshot-lists-transfer-destination-as-deposit-address",
  "Passes a snapshot listing the USDC transfer's destination as an exchange deposit address.",
  snapshot([listing(FRIEND, { requiresMediator: false, requiresMemo: true, memoType: "text" })]),
  "transfer_to_deposit_address",
  "The transaction would send USDC to a Newly Listed deposit address. A transfer in a close carries no deposit memo, so Newly Listed could not credit it. Go back to the plan and choose a wallet you control."
);
const listedBySnapshot = accept(
  "close-to-exchange-listed-by-snapshot",
  "A direct merge to an exchange only the served snapshot lists, which accepts a merge but needs an id memo. The user confirmed an id memo, the snapshot's type.",
  build([merge(NEW_EXCHANGE)], { memo: Memo.id("4411") }),
  expectation({ destination: NEW_EXCHANGE, memo: "4411", memoType: "id" }),
  {
    servedRegistry: snapshot([
      listing(NEW_EXCHANGE, { requiresMediator: false, requiresMemo: true, memoType: "id" }),
    ]),
  }
);
reject(
  listedBySnapshot,
  "memo-type-other-than-snapshot",
  "Sends the memo as text instead of the id the user confirmed and the snapshot lists.",
  build([merge(NEW_EXCHANGE)], { memo: Memo.text("4411") }),
  "memo_type_mismatch",
  "The transaction would send your memo as a text memo, not the id memo you confirmed."
);
rejectUnderSnapshot(
  listedBySnapshot,
  "snapshot-memo-type-other-than-confirmed",
  "Passes a snapshot listing the exchange with a text memo, though the user confirmed an id memo. A served type never replaces the confirmed one.",
  snapshot([
    listing(NEW_EXCHANGE, { requiresMediator: false, requiresMemo: true, memoType: "text" }),
  ]),
  "registry_memo_type_unconfirmed",
  "The served exchange registry lists Newly Listed with a text memo, not the id memo you confirmed."
);

// A snapshot never changes the memo type of a bundled exchange: the close is refused instead.
const numericTextMemo = Memo.text("4411");
const exchangeNumericTextMemo = accept(
  "exchange-close-with-numeric-text-memo",
  "The exchange close through the intermediary, with a text memo of digits, the type the bundled registry gives the exchange.",
  build([merge(INTERMEDIARY), forward()], { memo: numericTextMemo }),
  expectation({ destination: COINBASE, memo: "4411", memoType: "text" })
);
rejectUnderSnapshot(
  exchangeNumericTextMemo,
  "snapshot-changes-exchange-memo-type",
  "Passes a snapshot listing the exchange with an id memo and sends the memo as an id memo. A snapshot cannot change a bundled exchange's memo type.",
  snapshot([
    {
      ...listing(COINBASE, { requiresMediator: true, requiresMemo: true, memoType: "id" }),
      name: "Coinbase",
    },
  ]),
  "registry_memo_type_conflict",
  "The served exchange registry gives Coinbase a different memo type than the bundled one, so the memo this close needs cannot be checked.",
  build([merge(INTERMEDIARY), forward()], { memo: Memo.id("4411") })
);
rejectUnderSnapshot(
  exchangeNumericTextMemo,
  "snapshot-disputes-exchange-memo-type",
  "Passes a snapshot listing the exchange with an id memo; the close still sends the bundled text memo. A disputed memo type refuses the close whatever memo it carries.",
  snapshot([
    {
      ...listing(COINBASE, { requiresMediator: true, requiresMemo: true, memoType: "id" }),
      name: "Coinbase",
    },
  ]),
  "registry_memo_type_conflict",
  "The served exchange registry gives Coinbase a different memo type than the bundled one, so the memo this close needs cannot be checked."
);

// Validity only moves later, within the cap, never earlier.
accept(
  "exchange-close-under-snapshot-with-earlier-expiry",
  "The exchange close through the intermediary, with a snapshot valid only until 2026-10-15, before the clock. A snapshot cannot move the bundled expiry earlier, so the bundled date stands.",
  build([merge(INTERMEDIARY), forward()], { memo: deposit }),
  expectation({ destination: COINBASE, memo: "deposit-1", memoType: "text" }),
  { servedRegistry: snapshot([], "2026-10-15") }
);
const extended = accept(
  "exchange-close-past-bundled-expiry-extended-by-snapshot",
  `The exchange close through the intermediary at the start of ${daysAfterBundled(1)}, past the bundled registry's validity, with a snapshot valid until ${EXTENDED_UNTIL}: exactly ${MAX_EXTENSION_DAYS} days after the bundled date, so it extends it.`,
  build([merge(INTERMEDIARY), forward()], { memo: deposit, maxTime: PAST_BUNDLED_EXPIRY + 300 }),
  expectation({ destination: COINBASE, memo: "deposit-1", memoType: "text" }),
  { nowSeconds: PAST_BUNDLED_EXPIRY, servedRegistry: snapshot([], EXTENDED_UNTIL) }
);
rejectUnderSnapshot(
  extended,
  "snapshot-extends-expiry-past-cap",
  `Passes a snapshot valid until ${PAST_CAP}, ${MAX_EXTENSION_DAYS + 1} days past the bundled date, so the bundled date stands and has passed.`,
  snapshot([], PAST_CAP),
  "registry_expired",
  "The exchange deposit rules have expired and have not been re-verified, so this close cannot be checked. Refresh the page; if it persists, the registry needs updating."
);

// A snapshot that is not a registry is refused, not ignored.
rejectUnderSnapshot(
  minimal,
  "snapshot-not-a-registry",
  "Passes a snapshot whose entries are not a list.",
  {
    entries: "none",
    lastVerified: "2026-10-25",
    validUntil: BUNDLED_UNTIL,
  } as unknown as ServedRegistry,
  "registry_snapshot_invalid",
  "The exchange registry passed to the verifier is not a registry (it needs an entries list, lastVerified and validUntil), so this close cannot be checked against it."
);

// --- A classic conversion -------------------------------------------------------------------

const conversionOps = (destination: string, destMin: string) => [
  Operation.pathPaymentStrictSend({
    sendAsset: USDC,
    sendAmount: "25",
    destination,
    destAsset: Asset.native(),
    destMin,
    path: [],
  }),
  Operation.changeTrust({ asset: USDC, limit: "0" }),
  merge(),
];

const conversion = accept(
  "classic-conversion-to-xlm",
  "Converts the USDC balance to XLM into the account with at least the 9.5 XLM the user was shown, then merges.",
  build(conversionOps(SOURCE, "9.5")),
  expectation({ classicConversions: { [USDC_KEY]: { minAmountOut: "95000000" } } })
);
reject(
  conversion,
  "conversion-pays-out",
  "The conversion pays another address instead of the account.",
  build(conversionOps(ATTACKER, "9.5")),
  "conversion_recipient_mismatch",
  "A conversion would send funds out of your account."
);
reject(
  conversion,
  "conversion-below-floor",
  "Lowers the conversion's minimum to 9.4 XLM.",
  build(conversionOps(SOURCE, "9.4")),
  "conversion_min_out_below_floor",
  "A conversion of USDC would accept less XLM than the minimum you were shown."
);

// --- A Soroban token conversion through the Soroswap aggregator ----------------------------

/** The bundled registry's mainnet Soroswap aggregator. */
const AGGREGATOR = "CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4";
const SWAP_TOKEN = StrKey.encodeContract(hash(Buffer.from("lumenwipe close-v1 swap token")));
const SWAP_PAIR = StrKey.encodeContract(hash(Buffer.from("lumenwipe close-v1 swap pair")));
const SWAP_AMOUNT = BigInt(100_000_000);
const SWAP_QUOTE = "760000000";
const SWAP_FLOOR = "756200000";
const swapExpected = expectation(
  {
    tokenConversions: {
      [SWAP_TOKEN]: {
        minAmountOut: SWAP_FLOOR,
        amountOut: SWAP_QUOTE,
        amountIn: String(SWAP_AMOUNT),
      },
    },
  },
  "mainnet"
);
if (!swapExpected.conversionContracts.includes(AGGREGATOR)) {
  throw new Error("the bundled registry no longer lists the mainnet Soroswap aggregator");
}

const symbol = (value: string): xdr.ScVal => xdr.ScVal.scvSymbol(value);
const struct = (fields: [string, xdr.ScVal][]): xdr.ScVal =>
  xdr.ScVal.scvMap(fields.map(([key, val]) => new xdr.ScMapEntry({ key: symbol(key), val })));
const address = (value: string): xdr.ScVal => nativeToScVal(value, { type: "address" });
const i128 = (value: bigint): xdr.ScVal => nativeToScVal(value, { type: "i128" });
const partnerOf = (bps: number, extra: [string, xdr.ScVal][] = []): xdr.ScVal =>
  struct([["bps", xdr.ScVal.scvU32(bps)], ["id", symbol("c5f66d6cf")], ...extra]);

/** `swap_exact_in` as the Soroswap API builds it for a keyed request: one route through a Soroswap
 *  pair for the amount less the aggregator's 10 bps, the source account's own authorization, and
 *  `partner` as given. */
function aggregatorSwap(partner: xdr.ScVal): string {
  const route = struct([
    ["amount_in", i128(SWAP_AMOUNT - SWAP_AMOUNT / BigInt(1000))],
    [
      "hops",
      xdr.ScVal.scvVec([
        xdr.ScVal.scvVec([
          symbol("Soroswap"),
          struct([
            ["pair", address(SWAP_PAIR)],
            ["token_in", address(SWAP_TOKEN)],
            ["token_out", address(swapExpected.xlmContract)],
          ]),
        ]),
      ]),
    ],
  ]);
  const args = [
    address(SOURCE),
    address(SWAP_TOKEN),
    i128(SWAP_AMOUNT),
    address(swapExpected.xlmContract),
    i128(BigInt(SWAP_FLOOR)),
    xdr.ScVal.scvVec([route]),
    partner,
  ];
  const call = (contract: string, functionName: string, callArgs: xdr.ScVal[]) =>
    xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contract).toScAddress(),
        functionName,
        args: callArgs,
      })
    );
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: call(AGGREGATOR, "swap_exact_in", args),
      subInvocations: [
        new xdr.SorobanAuthorizedInvocation({
          function: call(SWAP_TOKEN, "transfer", [
            address(SOURCE),
            address(AGGREGATOR),
            i128(SWAP_AMOUNT),
          ]),
          subInvocations: [],
        }),
      ],
    }),
  });
  return build(
    [
      Operation.invokeContractFunction({
        contract: AGGREGATOR,
        function: "swap_exact_in",
        args,
        auth: [auth],
      }),
    ],
    { network: "mainnet", feePerOperation: 500_000 }
  );
}

const aggregatorConversion = accept(
  "token-conversion-aggregator-zero-fee-partner",
  "Swaps the token the user chose to convert into XLM for the account through the Soroswap aggregator, at no less than the minimum they were shown, with the 0-bps partner the Soroswap API names on every keyed build: it only labels the swap, which pays the aggregator's own 10 bps as with no partner.",
  aggregatorSwap(partnerOf(0)),
  swapExpected,
  { network: "mainnet" }
);
for (const bps of [1, 25, 100]) {
  reject(
    aggregatorConversion,
    `token-conversion-aggregator-partner-${bps}-bps`,
    `Raises the partner's bps to ${bps}, a partner fee charged in place of the aggregator's own 10 bps.`,
    aggregatorSwap(partnerOf(bps)),
    "swap_args_unreadable",
    "A swap's arguments could not be read."
  );
}
reject(
  aggregatorConversion,
  "token-conversion-aggregator-partner-third-key",
  "Keeps the partner at 0 bps but adds a third key to its map, which is not the aggregator's Partner struct.",
  aggregatorSwap(partnerOf(0, [["to", address(ATTACKER)]])),
  "swap_args_unreadable",
  "A swap's arguments could not be read."
);

// --- A Soroban token conversion through XOXNO's swap aggregator ------------------------------

/** The bundled registry's mainnet XOXNO aggregator. */
const XOXNO = "CCVENFSVCBYDHVOACFZXMNNYVOZ3LKXPZYU5LUI4N7KTXOKRVYD7F3TR";
if (!swapExpected.conversionContracts.includes(XOXNO)) {
  throw new Error("the bundled registry no longer lists XOXNO's mainnet aggregator");
}
const OTHER_TOKEN = StrKey.encodeContract(hash(Buffer.from("lumenwipe close-v1 other token")));

interface XoxnoSwap {
  sender?: string;
  tokenIn?: string;
  tokenOut?: string;
  minOut?: bigint;
  /** The referral id in the route, which pays that referral a fee when it is not 0. */
  referral?: number;
  /** Who the authorized transfer pays. */
  payee?: string;
  /** What the authorized transfer moves. */
  moved?: bigint;
}

/** `execute_strategy(sender, total_in, swap_xdr)` with a one-swap route, as the API builds it. */
function xoxnoSwap(edit: XoxnoSwap = {}): string {
  const route = struct([
    ["amounts", xdr.ScVal.scvVec([i128(edit.minOut ?? BigInt(SWAP_FLOOR))])],
    [
      "assets",
      xdr.ScVal.scvVec([
        address(edit.tokenIn ?? SWAP_TOKEN),
        address(edit.tokenOut ?? swapExpected.xlmContract),
        address(SWAP_PAIR),
      ]),
    ],
    [
      "ops",
      xdr.ScVal.scvBytes(
        Uint8Array.from([1, 0, 1, 0, 0, 0, 0, edit.referral ?? 0, 1, 0, 0, 0, 2, 0, 1])
      ),
    ],
  ]);
  const args = [
    address(edit.sender ?? SOURCE),
    i128(SWAP_AMOUNT),
    xdr.ScVal.scvBytes(route.toXdr()),
  ];
  const call = (contract: string, functionName: string, callArgs: xdr.ScVal[]) =>
    xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contract).toScAddress(),
        functionName,
        args: callArgs,
      })
    );
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: call(XOXNO, "execute_strategy", args),
      subInvocations: [
        new xdr.SorobanAuthorizedInvocation({
          function: call(SWAP_TOKEN, "transfer", [
            address(SOURCE),
            address(edit.payee ?? XOXNO),
            i128(edit.moved ?? SWAP_AMOUNT),
          ]),
          subInvocations: [],
        }),
      ],
    }),
  });
  return build(
    [
      Operation.invokeContractFunction({
        contract: XOXNO,
        function: "execute_strategy",
        args,
        auth: [auth],
      }),
    ],
    { network: "mainnet", feePerOperation: 500_000 }
  );
}

const xoxnoConversion = accept(
  "token-conversion-xoxno",
  "Swaps the token the user chose to convert into XLM for the account through XOXNO's swap aggregator. The tokens and the minimum are read from the route packed in the call's bytes argument.",
  xoxnoSwap(),
  swapExpected,
  { network: "mainnet" }
);
const xoxnoRejections: [string, string, XoxnoSwap, VerificationErrorCode, string][] = [
  [
    "below-floor",
    "Lowers the minimum inside the packed route to 7 XLM, under the one shown.",
    { minOut: BigInt(70_000_000) },
    "conversion_min_out_below_floor",
    "A swap would accept less XLM than the minimum you were shown.",
  ],
  [
    "buys-another-token",
    "The packed route buys a token that is not XLM.",
    { tokenOut: OTHER_TOKEN },
    "conversion_not_to_xlm",
    "A swap would buy something other than XLM.",
  ],
  [
    "sells-another-token",
    "The packed route sells a token the user did not choose to convert.",
    { tokenIn: OTHER_TOKEN },
    "conversion_asset_not_chosen",
    "A swap would exchange a token you did not choose to convert.",
  ],
  [
    "referral",
    "The packed route names a referral, which takes a fee out of the swap.",
    { referral: 1 },
    "swap_args_unreadable",
    "A swap's arguments could not be read.",
  ],
  [
    "pays-another-account",
    "Names another account as the sender, which is who the aggregator pays.",
    { sender: ATTACKER },
    "conversion_recipient_mismatch",
    "A swap would pay the proceeds to an address other than the account being closed.",
  ],
  [
    "transfer-to-another-contract",
    "The authorized transfer pays a contract other than the aggregator.",
    { payee: SWAP_PAIR },
    "swap_auth_unexpected_call",
    "A swap would authorize something other than paying in the token you chose to convert.",
  ],
  [
    "transfer-too-large",
    "The authorized transfer moves one unit more than the swap sells.",
    { moved: SWAP_AMOUNT + BigInt(1) },
    "swap_auth_exceeds_amount",
    "A swap would authorize spending more than the balance it sells.",
  ],
];
for (const [name, mutation, edit, code, message] of xoxnoRejections) {
  reject(
    xoxnoConversion,
    `token-conversion-xoxno-${name}`,
    mutation,
    xoxnoSwap(edit),
    code,
    message
  );
}

// --- Real DeFi exits, built by the API's adapters on testnet --------------------------------

/** The real Phoenix withdrawal with its contract call's arguments, and its authorization's, replaced
 *  by `edit`'s result. */
function withPhoenixWithdrawArgs(
  realXdr: string,
  edit: (args: xdr.ScVal[], pool: xdr.ScAddress) => xdr.ScVal[]
): string {
  const envelope = xdr.TransactionEnvelope.fromXdr(realXdr, "base64");
  if (envelope.type !== "envelopeTypeTx") throw new Error("the Phoenix withdrawal is not v1");
  const body = envelope.v1.tx.operations[0]!.body;
  if (body.type !== "invokeHostFunction") throw new Error("the Phoenix withdrawal is not a call");
  const host = body.invokeHostFunctionOp.hostFunction;
  if (host.type !== "hostFunctionTypeInvokeContract") throw new Error("not a contract call");
  const call = host.invokeContract;
  const args = edit(call.args, call.contractAddress);
  (call as { args: xdr.ScVal[] }).args = args;
  for (const entry of body.invokeHostFunctionOp.auth) {
    const fn = entry.rootInvocation.function;
    if (fn.type === "sorobanAuthorizedFunctionTypeContractFn") {
      (fn.contractFn as { args: xdr.ScVal[] }).args = args;
    }
  }
  return envelope.toXdr("base64");
}

/**
 * The real withdrawal passes the six arguments every registered pool code takes, with no deadline
 * and `auto_unstake` set to `None`. The same call without `auto_unstake`, one that unbonds inside
 * the call, and one that withdraws for another address are each refused.
 */
function phoenixWithdrawalVectors(real: AcceptVector, realXdr: string): void {
  reject(
    real,
    "phoenix-withdraw-liquidity-five-args",
    "Drops the sixth argument, auto_unstake, the shape of an older pool build no registered code runs.",
    withPhoenixWithdrawArgs(realXdr, (args) => args.slice(0, 5)),
    "exit_arguments_unexpected",
    "A DeFi exit would withdraw liquidity with arguments LumenWipe does not use to leave the pool."
  );
  const autoUnstake = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("stake_amount"),
      val: nativeToScVal(BigInt(1000), { type: "i128" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("stake_timestamp"),
      val: nativeToScVal(BigInt(1), { type: "u64" }),
    }),
  ]);
  reject(
    real,
    "phoenix-withdraw-liquidity-auto-unstake",
    "Sets the sixth argument, auto_unstake, to a stake, so the withdrawal would unbond inside the call.",
    withPhoenixWithdrawArgs(realXdr, (args) => [...args.slice(0, 5), autoUnstake]),
    "exit_arguments_unexpected",
    "A DeFi exit would withdraw liquidity with arguments LumenWipe does not use to leave the pool."
  );
  reject(
    real,
    "phoenix-withdraw-liquidity-sender-not-source",
    "Names the pool itself, not the account being closed, as the sender whose shares are withdrawn.",
    withPhoenixWithdrawArgs(realXdr, (args, pool) => [
      xdr.ScVal.scvAddress(pool),
      ...args.slice(1),
    ]),
    "exit_argument_party_mismatch",
    "A DeFi exit would act for, or pay, an address other than the account being closed."
  );
}

for (const fixture of REAL_EXIT_ENVELOPES) {
  const { account } = fixture;
  const slug = fixture.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const real = accept(
    `real-exit-${slug}`,
    `The real ${fixture.name} envelope the API's adapter built on testnet, verified at the moment it was built.`,
    fixture.xdr,
    {
      source: account.address,
      destination: DESTINATION,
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
    },
    {
      nowSeconds: Number(fixture.expected.maxTime) - 300,
      provenance: {
        ...fixture.provenance,
        fixture: "apps/web/tests/unit/fixtures/real-exit-envelopes.ts",
      },
    }
  );
  const envelope = xdr.TransactionEnvelope.fromXdr(fixture.xdr, "base64");
  if (envelope.type !== "envelopeTypeTx") throw new Error(`${fixture.name} is not a v1 envelope`);
  (envelope.v1.tx as { fee: number }).fee = 50_000_001;
  reject(
    real,
    `real-exit-${slug}-fee-above-cap`,
    "Raises the envelope's fee to 50,000,001 stroops, one above the 5 XLM testnet cap on a DeFi exit.",
    envelope.toXdr("base64"),
    "fee_above_cap",
    "A DeFi exit would pay a network fee far above what any exit needs."
  );
  if (fixture.name === "Phoenix withdraw_liquidity") phoenixWithdrawalVectors(real, fixture.xdr);
}

export function buildVectorFile(): VectorFile {
  return {
    schema: 1,
    name: "close-v1",
    description:
      "Conformance vectors for verifyCloseTransaction. Set the clock to nowSeconds, call the verifier with input, and expect it to return (accept) or to throw a VerificationError with exactly error.code and error.message (reject). The code is the stable reason to branch on; the message is the current English wording. Each reject is one named mutation of the accept named in base: its transaction, its served registry snapshot, or both. Pass input.servedRegistry to the verifier when it is present. Every key is public.",
    generator: "packages/verify/scripts/generate-vectors.ts",
    vectors: [...accepts, ...rejects],
  };
}

export const serialize = (file: unknown): string => `${JSON.stringify(file, null, 2)}\n`;

const OUTPUTS: [path: string, build: () => unknown][] = [
  [VECTORS_PATH, buildVectorFile],
  [REVOKE_VECTORS_PATH, buildRevokeVectorFile],
  [REGISTRY_SIGNING_VECTORS_PATH, buildRegistrySigningVectorFile],
];

if (import.meta.main) {
  const check = process.argv.includes("--check");
  let stale = false;
  for (const [path, buildFile] of OUTPUTS) {
    const fresh = serialize(buildFile());
    const file = `vectors/${path.split("/").pop()}`;
    if (check) {
      let committed: string;
      try {
        committed = readFileSync(path, "utf8");
      } catch {
        committed = "";
      }
      if (committed !== fresh) {
        console.error(
          `${file} is out of date. Run \`bun run --filter '@lumenwipe/verify' vectors\` and commit the result.`
        );
        stale = true;
      } else {
        console.log(`${file} is up to date.`);
      }
    } else {
      writeFileSync(path, fresh);
      console.log(`Wrote ${path}.`);
    }
  }
  if (stale) process.exit(1);
}
