import { describe, expect, test } from "bun:test";
import { Address, Asset, Keypair, Networks, StrKey, xdr } from "@stellar/stellar-sdk";
import { unsignedEntry } from "../../../apps/api/src/lib/stellar/auth-entry";
import {
  Budget,
  BudgetExhausted,
  GateRefusal,
  classify,
  declaredTokenIds,
  gateAuth,
  gateCall,
  gateExpiry,
  gateFee,
  gateSimulation,
  type CallAllowlist,
  type Executable,
  type GateNumber,
} from "../src/submitter/gates";
import {
  ACCOUNT_WASM_HASH,
  i128,
  invocationOf,
  type ContractCall,
} from "../src/submitter/smart-account";

const subject = StrKey.encodeContract(Buffer.alloc(32, 1));
const token = Asset.native().contractId(Networks.TESTNET);
const destination = Keypair.random().publicKey();
const allow: CallAllowlist = {
  subject,
  accountWasmHash: ACCOUNT_WASM_HASH,
  tokenIds: [token],
  destinations: [destination],
};
const accountCode: Executable = { kind: "wasm", hash: ACCOUNT_WASM_HASH };
const sac: Executable = { kind: "stellar-asset" };
const addr = (a: string) => new Address(a).toScVal();
const approve = (amount = 0n): ContractCall => ({
  contract: token,
  fn: "approve",
  args: [addr(subject), addr(Keypair.random().publicKey()), i128(amount), xdr.ScVal.scvU32(10)],
});
const transfer = (to = destination, amount = 5n): ContractCall => ({
  contract: token,
  fn: "transfer",
  args: [addr(subject), addr(to), i128(amount)],
});
const removal = (fn = "remove_signer", ids = [1, 2]): ContractCall => ({
  contract: subject,
  fn,
  args: ids.map((id) => xdr.ScVal.scvU32(id)),
});

function refusedAt(gate: GateNumber, fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GateRefusal);
  expect((caught as GateRefusal).gate).toBe(gate);
}

describe("gate 1: enforcing simulation on every provider", () => {
  const ok = { ok: true as const, resourceFee: 100n, readWrite: [] };
  test("passes when every provider succeeds, keeping the highest fee", () => {
    expect(gateSimulation([ok, { ...ok, resourceFee: 250n }]).resourceFee).toBe(250n);
  });
  test("one provider's refusal refuses", () => {
    refusedAt(1, () => gateSimulation([ok, { ok: false, reason: "Error(Auth, InvalidAction)" }]));
  });
  test("no provider refuses", () => {
    refusedAt(1, () => gateSimulation([]));
  });
});

describe("gate 2: exactly one address entry, for the subject, with the built tree", () => {
  const call = approve();
  const tree = invocationOf(call);
  test("passes the subject's entry for the built tree", () => {
    expect(() => gateAuth([unsignedEntry(subject, tree)], subject, tree)).not.toThrow();
  });
  test("refuses a second address entry", () => {
    const other = unsignedEntry(Keypair.random().publicKey(), tree);
    refusedAt(2, () => gateAuth([unsignedEntry(subject, tree), other], subject, tree));
  });
  test("refuses an entry for a third contract beside the subject's", () => {
    const other = unsignedEntry(StrKey.encodeContract(Buffer.alloc(32, 8)), tree);
    refusedAt(2, () => gateAuth([unsignedEntry(subject, tree), other], subject, tree));
  });
  test("refuses two entries for the subject", () => {
    refusedAt(2, () =>
      gateAuth([unsignedEntry(subject, tree), unsignedEntry(subject, tree)], subject, tree)
    );
  });
  test("refuses an entry for another account", () => {
    refusedAt(2, () =>
      gateAuth([unsignedEntry(Keypair.random().publicKey(), tree)], subject, tree)
    );
  });
  test("refuses source-account credentials", () => {
    const source = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: tree,
    });
    refusedAt(2, () => gateAuth([unsignedEntry(subject, tree), source], subject, tree));
  });
  test("refuses an entry signing a different tree", () => {
    refusedAt(2, () => gateAuth([unsignedEntry(subject, invocationOf(approve()))], subject, tree));
  });
});

describe("gate 3: allowed contract and function", () => {
  test("passes every allowed call", () => {
    for (const fn of ["remove_signer", "remove_policy"]) {
      expect(() => gateCall(removal(fn), accountCode, allow)).not.toThrow();
    }
    expect(() => gateCall(removal("remove_context_rule", [3]), accountCode, allow)).not.toThrow();
    expect(() => gateCall(approve(), sac, allow)).not.toThrow();
    expect(() => gateCall(transfer(), sac, allow)).not.toThrow();
  });
  test("refuses the subject running another build", () => {
    refusedAt(3, () => gateCall(removal(), { kind: "wasm", hash: "00".repeat(32) }, allow));
  });
  test("refuses an account function outside the list", () => {
    refusedAt(3, () => gateCall(removal("add_signer"), accountCode, allow));
    refusedAt(3, () => gateCall(removal("upgrade", [1]), accountCode, allow));
  });
  test("refuses removal arguments of the wrong shape", () => {
    refusedAt(3, () => gateCall(removal("remove_signer", [1]), accountCode, allow));
  });
  test("refuses a contract that is neither the subject nor a declared token", () => {
    refusedAt(3, () =>
      gateCall({ ...transfer(), contract: StrKey.encodeContract(Buffer.alloc(32, 9)) }, sac, allow)
    );
  });
  test("a token is allowed by its declared id, not because it is a Stellar Asset Contract", () => {
    const other = new Asset("USD", Keypair.random().publicKey()).contractId(Networks.TESTNET);
    refusedAt(3, () => gateCall({ ...transfer(), contract: other }, sac, allow));
  });
  test("refuses a declared token id whose ledger code is not a Stellar Asset Contract", () => {
    refusedAt(3, () => gateCall(transfer(), accountCode, allow));
  });
  test("refuses approve with a non-zero amount", () => {
    refusedAt(3, () => gateCall(approve(1n), sac, allow));
  });
  test("refuses moving another holder's balance", () => {
    const call = transfer();
    call.args[0] = addr(Keypair.random().publicKey());
    refusedAt(3, () => gateCall(call, sac, allow));
  });
  test("refuses a transfer to an address that is not stated", () => {
    refusedAt(3, () => gateCall(transfer(Keypair.random().publicKey()), sac, allow));
  });
  test("refuses a token function outside the list", () => {
    refusedAt(3, () => gateCall({ ...transfer(), fn: "burn" }, sac, allow));
  });
  test("declared token ids are the testnet Stellar Asset Contract ids", () => {
    expect(declaredTokenIds([Asset.native()])).toEqual([token]);
  });
});

describe("gate 4: fee cap per call class", () => {
  const caps = { plain: 1_000n, persistent: 5_000n };
  const persistentKey = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(token).toScAddress(),
      key: xdr.ScVal.scvSymbol("Balance"),
      durability: xdr.ContractDataDurability.persistent,
    })
  );
  const temporaryKey = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(token).toScAddress(),
      key: xdr.ScVal.scvSymbol("Allowance"),
      durability: xdr.ContractDataDurability.temporary,
    })
  );
  test("a call writing a new persistent entry is in the persistent class", () => {
    expect(classify([persistentKey], new Set())).toBe("persistent");
    expect(classify([persistentKey], new Set([persistentKey.toXdr("base64")]))).toBe("plain");
    expect(classify([temporaryKey], new Set())).toBe("plain");
  });
  test("passes a fee under its class cap", () => {
    expect(() => gateFee(1_000n, "plain", caps)).not.toThrow();
    expect(() => gateFee(5_000n, "persistent", caps)).not.toThrow();
  });
  test("refuses a fee above its class cap", () => {
    refusedAt(4, () => gateFee(1_001n, "plain", caps));
    refusedAt(4, () => gateFee(5_001n, "persistent", caps));
  });
});

describe("gate 5: the signature expires within the window", () => {
  test("passes an expiration inside the window", () => {
    expect(() => gateExpiry(112, 100, 12)).not.toThrow();
  });
  test("refuses an expiration past the window", () => {
    refusedAt(5, () => gateExpiry(113, 100, 12));
  });
  test("refuses an expiration already reached", () => {
    refusedAt(5, () => gateExpiry(100, 100, 12));
  });
});

describe("gate 6: budgets and the float cap", () => {
  const limits = { perSubjectCalls: 2, perSubjectFee: 1_000n, runFee: 1_500n, floatCap: 10_000n };
  test("refuses a submitter holding more than the float cap", () => {
    expect(() => new Budget(limits).assertFloat(10_001n)).toThrow(BudgetExhausted);
    expect(() => new Budget(limits).assertFloat(10_000n)).not.toThrow();
  });
  test("stops at the subject's call count", () => {
    const budget = new Budget(limits);
    budget.record(10n, subject);
    budget.record(10n, subject);
    expect(() => budget.assertSubject(subject, 10n, 0n)).toThrow(BudgetExhausted);
    expect(() => budget.assertSubject(destination, 10n, 0n)).not.toThrow();
  });
  test("stops at the subject's fee budget, counting the call at its most", () => {
    const budget = new Budget(limits);
    budget.record(600n, subject);
    expect(() => budget.assertSubject(subject, 401n, 0n)).toThrow(BudgetExhausted);
    expect(() => budget.assertSubject(subject, 400n, 0n)).not.toThrow();
  });
  test("stops at the run's fee budget, whoever spent it", () => {
    const budget = new Budget(limits);
    budget.record(1_400n);
    expect(() => budget.assertRun(101n, 0n)).toThrow(BudgetExhausted);
  });
  test("a budget refusal is a gate 6 refusal", () => {
    refusedAt(6, () => new Budget(limits).assertFloat(20_000n));
  });
});
