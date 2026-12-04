import { createHash } from "node:crypto";
import {
  Address,
  authorizeEntry,
  nativeToScVal,
  scValToNative,
  xdr,
  type Keypair,
} from "@stellar/stellar-sdk";

/**
 * The OpenZeppelin stellar-contracts v0.8.0 builds a run deploys, by the Wasm hash already
 * installed on testnet: the multisig smart account (`examples/multisig-smart-account/account`, the
 * build smart-account-kit deploys for new wallets), its ed25519 verifier and its simple threshold
 * policy. A run deploys fresh instances of each and never uploads code.
 */
export const ACCOUNT_WASM_HASH = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
export const VERIFIER_WASM_HASH =
  "60e8798db610bdaf3370d39ebda56ee1dc2c15ce1c3a9e28b528bfa24a06b477";
export const POLICY_WASM_HASH = "f72a11de6e2d5d2495d98fe61e04cd13544e64156a5a3be83ef8c2e403d14a94";

/** The rule every instance is born with: `__constructor` adds it as the first context rule. */
export const DEFAULT_RULE_ID = 0;

const symbol = (name: string): xdr.ScVal => xdr.ScVal.scvSymbol(name);
const field = (name: string, val: xdr.ScVal): xdr.ScMapEntry =>
  new xdr.ScMapEntry({ key: symbol(name), val });
const u32Vec = (ids: readonly number[]): xdr.ScVal =>
  xdr.ScVal.scvVec(ids.map((id) => xdr.ScVal.scvU32(id)));

/** `Signer::External(verifier, key_data)`: an ed25519 public key the verifier contract checks. */
export function externalSigner(verifier: string, publicKey: Uint8Array): xdr.ScVal {
  return xdr.ScVal.scvVec([
    symbol("External"),
    new Address(verifier).toScVal(),
    xdr.ScVal.scvBytes(publicKey),
  ]);
}

/** `__constructor(signers, policies)`: the default rule with these signers and no policy. */
export function constructorArgs(signers: readonly xdr.ScVal[]): xdr.ScVal[] {
  return [xdr.ScVal.scvVec([...signers]), xdr.ScVal.scvMap([])];
}

/** `add_context_rule(Default, name, None, signers, { policy: SimpleThresholdAccountParams })`. */
export function addRuleArgs(
  name: string,
  signers: readonly xdr.ScVal[],
  policy: string,
  threshold: number
): xdr.ScVal[] {
  return [
    xdr.ScVal.scvVec([symbol("Default")]),
    xdr.ScVal.scvString(name),
    xdr.ScVal.scvVoid(),
    xdr.ScVal.scvVec([...signers]),
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: new Address(policy).toScVal(),
        val: xdr.ScVal.scvMap([field("threshold", xdr.ScVal.scvU32(threshold))]),
      }),
    ]),
  ];
}

export interface RuleIds {
  id: number;
  signerIds: number[];
  policyIds: number[];
}

/** The ids of a `ContextRule` a call returned. */
export function ruleIdsOf(value: xdr.ScVal): RuleIds {
  const rule = scValToNative(value) as { id?: unknown; signer_ids?: unknown; policy_ids?: unknown };
  const ids = (v: unknown): number[] => {
    if (!Array.isArray(v) || !v.every((n) => typeof n === "number")) {
      throw new Error("the account returned a context rule this tool cannot read");
    }
    return v as number[];
  };
  if (typeof rule.id !== "number") {
    throw new Error("the account returned a context rule this tool cannot read");
  }
  return { id: rule.id, signerIds: ids(rule.signer_ids), policyIds: ids(rule.policy_ids) };
}

/**
 * `AuthDigestPreimage { account, signature_payload, context_rule_ids }`. A `contracttype` struct
 * encodes as a map keyed by field name, in sorted order.
 */
export function authDigestPreimage(
  account: string,
  signaturePayload: Uint8Array,
  ruleIds: readonly number[]
): xdr.ScVal {
  return xdr.ScVal.scvMap([
    field("account", new Address(account).toScVal()),
    field("context_rule_ids", u32Vec(ruleIds)),
    field("signature_payload", xdr.ScVal.scvBytes(signaturePayload)),
  ]);
}

/** What an External signer signs: SHA-256 of the preimage's XDR, as `AuthDigestPreimage::digest`. */
export function authDigest(
  account: string,
  signaturePayload: Uint8Array,
  ruleIds: readonly number[]
): Buffer {
  return createHash("sha256")
    .update(authDigestPreimage(account, signaturePayload, ruleIds).toXdr())
    .digest();
}

/** `AuthPayload { context_rule_ids, signers: Map<Signer, Bytes> }` with one signer. */
export function authPayload(
  signer: xdr.ScVal,
  signature: Uint8Array,
  ruleIds: readonly number[]
): xdr.ScVal {
  return xdr.ScVal.scvMap([
    field("context_rule_ids", u32Vec(ruleIds)),
    field(
      "signers",
      xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: signer, val: xdr.ScVal.scvBytes(signature) })])
    ),
  ]);
}

/** A smart account the run deployed, and the ed25519 key its default rule accepts. */
export interface SmartAccountKey {
  account: string;
  verifier: string;
  keypair: Keypair;
}

/**
 * Signs the account's entry: the host's payload for the entry, bound to the account and the rules
 * selected for its contexts, signed by the ed25519 key. One context per entry here, since every
 * call the run signs requires the account's authorization once, at the root.
 */
export function signAccountEntry(
  entry: xdr.SorobanAuthorizationEntry,
  key: SmartAccountKey,
  validUntilLedger: number,
  networkPassphrase: string,
  ruleIds: readonly number[] = [DEFAULT_RULE_ID]
): Promise<xdr.SorobanAuthorizationEntry> {
  const signer = externalSigner(key.verifier, key.keypair.rawPublicKey());
  return authorizeEntry(
    entry,
    async (_preimage, payload) => ({
      signatureScVal: authPayload(
        signer,
        key.keypair.sign(authDigest(key.account, payload, ruleIds)),
        ruleIds
      ),
    }),
    validUntilLedger,
    networkPassphrase
  );
}

export interface ContractCall {
  contract: string;
  fn: string;
  args: xdr.ScVal[];
}

export function invokeArgs(call: ContractCall): xdr.InvokeContractArgs {
  return new xdr.InvokeContractArgs({
    contractAddress: new Address(call.contract).toScAddress(),
    functionName: call.fn,
    args: call.args,
  });
}

/** The tree the tool expects the subject to sign: the call itself, with nothing beneath it. */
export function invocationOf(call: ContractCall): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      invokeArgs(call)
    ),
    subInvocations: [],
  });
}

export const i128 = (value: bigint): xdr.ScVal => nativeToScVal(value, { type: "i128" });
