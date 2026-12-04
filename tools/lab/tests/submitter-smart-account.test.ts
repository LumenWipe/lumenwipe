import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  Address,
  Keypair,
  Networks,
  StrKey,
  buildAuthorizationEntryPreimage,
  xdr,
} from "@stellar/stellar-sdk";
import { unsignedEntry } from "../../../apps/api/src/lib/stellar/auth-entry";
import {
  addRuleArgs,
  authDigest,
  authDigestPreimage,
  authPayload,
  constructorArgs,
  externalSigner,
  invocationOf,
  ruleIdsOf,
  signAccountEntry,
} from "../src/submitter/smart-account";

const account = StrKey.encodeContract(Buffer.alloc(32, 3));
const verifier = StrKey.encodeContract(Buffer.alloc(32, 4));
const policy = StrKey.encodeContract(Buffer.alloc(32, 5));
const keypair = Keypair.random();

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const keysOf = (val: xdr.ScVal): string[] =>
  val.type === "scvMap"
    ? (val.map ?? []).map((e) => (e.key.type === "scvSymbol" ? e.key.sym.toString() : "?"))
    : [];
const fieldOf = (val: xdr.ScVal, name: string): xdr.ScVal => {
  if (val.type !== "scvMap") throw new Error("not a map");
  const entry = (val.map ?? []).find((e) => e.key.equals(sym(name)));
  if (!entry) throw new Error(`no ${name}`);
  return entry.val;
};

describe("OpenZeppelin v0.8.0 encodings", () => {
  test("Signer::External is a vector of its variant, the verifier and the key", () => {
    const signer = externalSigner(verifier, keypair.rawPublicKey());
    expect(
      signer.equals(
        xdr.ScVal.scvVec([
          sym("External"),
          new Address(verifier).toScVal(),
          xdr.ScVal.scvBytes(keypair.rawPublicKey()),
        ])
      )
    ).toBe(true);
  });

  test("the constructor takes the signers and an empty policy map", () => {
    const signer = externalSigner(verifier, keypair.rawPublicKey());
    const [signers, policies] = constructorArgs([signer]);
    expect(signers!.equals(xdr.ScVal.scvVec([signer]))).toBe(true);
    expect(policies!.equals(xdr.ScVal.scvMap([]))).toBe(true);
  });

  test("add_context_rule passes the threshold parameters keyed by the policy", () => {
    const args = addRuleArgs(
      "lab-1",
      [externalSigner(verifier, keypair.rawPublicKey())],
      policy,
      1
    );
    expect(args).toHaveLength(5);
    expect(args[0]!.equals(xdr.ScVal.scvVec([sym("Default")]))).toBe(true);
    expect(args[2]!.type).toBe("scvVoid");
    const policies = args[4]!;
    if (policies.type !== "scvMap") throw new Error("not a map");
    expect(policies.map![0]!.key.equals(new Address(policy).toScVal())).toBe(true);
    expect(keysOf(policies.map![0]!.val)).toEqual(["threshold"]);
  });

  test("the digest preimage is a map in field-name order", () => {
    expect(keysOf(authDigestPreimage(account, Buffer.alloc(32), [0]))).toEqual([
      "account",
      "context_rule_ids",
      "signature_payload",
    ]);
  });

  test("the digest is SHA-256 of the preimage's XDR", () => {
    const payload = Buffer.alloc(32, 7);
    const expected = createHash("sha256")
      .update(authDigestPreimage(account, payload, [0, 2]).toXdr())
      .digest();
    expect(authDigest(account, payload, [0, 2]).equals(expected)).toBe(true);
    expect(authDigest(account, payload, [0]).equals(expected)).toBe(false);
  });

  test("the payload maps the signer to its signature, rule ids first", () => {
    const signer = externalSigner(verifier, keypair.rawPublicKey());
    const payload = authPayload(signer, Buffer.alloc(64, 1), [0]);
    expect(keysOf(payload)).toEqual(["context_rule_ids", "signers"]);
  });

  test("reads the ids of a returned context rule", () => {
    const rule = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: sym("id"), val: xdr.ScVal.scvU32(4) }),
      new xdr.ScMapEntry({ key: sym("policy_ids"), val: xdr.ScVal.scvVec([xdr.ScVal.scvU32(1)]) }),
      new xdr.ScMapEntry({
        key: sym("signer_ids"),
        val: xdr.ScVal.scvVec([xdr.ScVal.scvU32(2), xdr.ScVal.scvU32(3)]),
      }),
    ]);
    expect(ruleIdsOf(rule)).toEqual({ id: 4, signerIds: [2, 3], policyIds: [1] });
    expect(() => ruleIdsOf(xdr.ScVal.scvU32(1))).toThrow();
  });
});

describe("signAccountEntry", () => {
  test("signs the digest of the host's payload with the account's key, and sets the expiry", async () => {
    const entry = unsignedEntry(
      account,
      invocationOf({ contract: account, fn: "remove_context_rule", args: [xdr.ScVal.scvU32(1)] })
    );
    const signed = await signAccountEntry(
      entry,
      { account, verifier, keypair },
      120,
      Networks.TESTNET
    );
    if (signed.credentials.type !== "sorobanCredentialsAddress")
      throw new Error("wrong credentials");
    const credentials = signed.credentials.address;
    expect(credentials.signatureExpirationLedger).toBe(120);

    const payload = createHash("sha256")
      .update(buildAuthorizationEntryPreimage(entry, 120, Networks.TESTNET).toXdr())
      .digest();
    const signers = fieldOf(credentials.signature, "signers");
    if (signers.type !== "scvMap") throw new Error("no signer map");
    const [only] = signers.map ?? [];
    expect(only!.key.equals(externalSigner(verifier, keypair.rawPublicKey()))).toBe(true);
    if (only!.val.type !== "scvBytes") throw new Error("no signature bytes");
    const signature = Buffer.from(only!.val.bytes.toBytes());
    expect(keypair.verify(authDigest(account, payload, [0]), signature)).toBe(true);
    expect(
      fieldOf(credentials.signature, "context_rule_ids").equals(
        xdr.ScVal.scvVec([xdr.ScVal.scvU32(0)])
      )
    ).toBe(true);
  });
});
