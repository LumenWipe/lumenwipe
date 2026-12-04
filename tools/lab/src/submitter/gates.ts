import { Address, Networks, scValToNative, type Asset, xdr } from "@stellar/stellar-sdk";
import { soleAccountEntry } from "../../../../apps/api/src/lib/stellar/auth-entry";
import { LabRefusal } from "../home";
import type { ContractCall } from "./smart-account";

export type GateNumber = 1 | 2 | 3 | 4 | 5 | 6;

/** A call the submitter refuses before anything is signed with its key or sent. */
export class GateRefusal extends LabRefusal {
  constructor(
    readonly gate: GateNumber,
    message: string
  ) {
    super(`gate ${gate}: ${message}`);
    this.name = "GateRefusal";
  }
}

/** A budget ran out: the run stops here rather than skipping the call. */
export class BudgetExhausted extends GateRefusal {
  constructor(message: string) {
    super(6, message);
    this.name = "BudgetExhausted";
  }
}

/** One provider's enforcing simulation of the call. */
export type ProviderSimulation =
  { ok: true; resourceFee: bigint; readWrite: xdr.LedgerKey[] } | { ok: false; reason: string };

/** Gate 1: every configured provider simulated the call in enforce mode and it succeeded. Returns
 *  the highest resource fee any of them asked for, and the first provider's writes. */
export function gateSimulation(simulations: readonly ProviderSimulation[]): {
  resourceFee: bigint;
  readWrite: xdr.LedgerKey[];
} {
  if (simulations.length === 0) throw new GateRefusal(1, "no provider simulated the call");
  const ok: Extract<ProviderSimulation, { ok: true }>[] = [];
  for (const [i, s] of simulations.entries()) {
    if (!s.ok) throw new GateRefusal(1, `provider ${i + 1} refused the simulation: ${s.reason}`);
    ok.push(s);
  }
  return {
    resourceFee: ok.reduce((max, s) => (s.resourceFee > max ? s.resourceFee : max), 0n),
    readWrite: ok[0]!.readWrite,
  };
}

/** Gate 2: exactly one entry, with address credentials, for the subject, whose tree is the one the
 *  tool built. The same check the API's contract-account sign-in makes. */
export function gateAuth(
  auth: readonly xdr.SorobanAuthorizationEntry[],
  subject: string,
  expected: xdr.SorobanAuthorizedInvocation
): xdr.SorobanAddressCredentials {
  const sole = soleAccountEntry(auth, subject, []);
  if (!sole) {
    throw new GateRefusal(2, "the call must carry exactly one address entry, for the subject");
  }
  if (!sole.entry.rootInvocation.equals(expected)) {
    throw new GateRefusal(2, "the subject's entry signs a different invocation tree");
  }
  return sole.credentials;
}

export type Executable = { kind: "wasm"; hash: string } | { kind: "stellar-asset" } | null;

export interface CallAllowlist {
  subject: string;
  accountWasmHash: string;
  /** Contract ids of the assets the run declares, derived on testnet. */
  tokenIds: readonly string[];
  /** Where a `transfer` may send. */
  destinations: readonly string[];
}

/** The Stellar Asset Contract ids of the assets a run declares. A token is allowed by this id,
 *  never because its executable happens to be a Stellar Asset Contract. */
export function declaredTokenIds(assets: readonly Asset[]): string[] {
  return assets.map((asset) => asset.contractId(Networks.TESTNET));
}

const ACCOUNT_FUNCTIONS: Readonly<Record<string, number>> = {
  remove_context_rule: 1,
  remove_signer: 2,
  remove_policy: 2,
};

function addressArg(val: xdr.ScVal | undefined): string | null {
  return val?.type === "scvAddress" ? Address.fromScAddress(val.address).toString() : null;
}

function i128Arg(val: xdr.ScVal | undefined): bigint | null {
  if (val?.type !== "scvI128") return null;
  return scValToNative(val) as bigint;
}

/** Gate 3: the invoked contract is allowed by its Wasm hash or declared asset, and the function and
 *  its arguments are one of the cleanup calls. */
export function gateCall(call: ContractCall, executable: Executable, allow: CallAllowlist): void {
  if (call.contract === allow.subject) {
    if (executable?.kind !== "wasm" || executable.hash !== allow.accountWasmHash) {
      throw new GateRefusal(3, "the subject does not run the allowed smart account build");
    }
    const arity = ACCOUNT_FUNCTIONS[call.fn];
    if (arity === undefined) throw new GateRefusal(3, `${call.fn} is not an allowed account call`);
    if (call.args.length !== arity || !call.args.every((a) => a.type === "scvU32")) {
      throw new GateRefusal(3, `${call.fn} takes ${arity} rule or signer ids`);
    }
    return;
  }
  if (!allow.tokenIds.includes(call.contract)) {
    throw new GateRefusal(3, "the contract is neither the subject nor a declared token");
  }
  if (executable?.kind !== "stellar-asset") {
    throw new GateRefusal(3, "the declared token is not a Stellar Asset Contract on the ledger");
  }
  if (addressArg(call.args[0]) !== allow.subject) {
    throw new GateRefusal(3, "the token call must move the subject's own balance");
  }
  if (call.fn === "approve") {
    if (call.args.length !== 4 || addressArg(call.args[1]) === null) {
      throw new GateRefusal(3, "approve takes from, spender, amount and an expiration");
    }
    if (i128Arg(call.args[2]) !== 0n) throw new GateRefusal(3, "approve is allowed for 0 only");
    if (call.args[3]?.type !== "scvU32") throw new GateRefusal(3, "approve needs an expiration");
    return;
  }
  if (call.fn === "transfer") {
    const to = addressArg(call.args[1]);
    const amount = i128Arg(call.args[2]);
    if (call.args.length !== 3 || to === null || amount === null || amount <= 0n) {
      throw new GateRefusal(3, "transfer takes from, to and a positive amount");
    }
    if (!allow.destinations.includes(to)) {
      throw new GateRefusal(3, "transfer goes to an address that is not a stated destination");
    }
    return;
  }
  throw new GateRefusal(3, `${call.fn} is not an allowed token call`);
}

export type CallClass = "plain" | "persistent";

/** A call is in the persistent class when it writes a ledger entry that does not exist yet and is
 *  not a temporary contract data entry. `existing` holds the base64 keys the ledger has now. */
export function classify(
  readWrite: readonly xdr.LedgerKey[],
  existing: ReadonlySet<string>
): CallClass {
  for (const key of readWrite) {
    if (existing.has(key.toXdr("base64"))) continue;
    if (key.type === "contractData" && key.contractData.durability.name === "temporary") continue;
    return "persistent";
  }
  return "plain";
}

export type FeeCaps = Readonly<Record<CallClass, bigint>>;

/** Gate 4: the total fee the simulation asks for stays under the cap of the call's class. */
export function gateFee(fee: bigint, callClass: CallClass, caps: FeeCaps): void {
  if (fee > caps[callClass]) {
    throw new GateRefusal(
      4,
      `the fee of ${fee} stroops is above the ${callClass} cap of ${caps[callClass]}`
    );
  }
}

/** Gate 5: the subject's signature expires soon, no more than `window` ledgers ahead. */
export function gateExpiry(expirationLedger: number, latestLedger: number, window: number): void {
  if (expirationLedger <= latestLedger)
    throw new GateRefusal(5, "the signature has already expired");
  if (expirationLedger > latestLedger + window) {
    throw new GateRefusal(5, `the signature stays valid more than ${window} ledgers ahead`);
  }
}

export interface BudgetLimits {
  perSubjectCalls: number;
  perSubjectFee: bigint;
  runFee: bigint;
  /** The most native balance, in stroops, the submitter may hold. */
  floatCap: bigint;
}

/**
 * Gate 6. Each check counts a call's fee at the most it can be charged, before it is sent; what the
 * ledger then charged is recorded instead. Exhausting any budget stops the run.
 */
export class Budget {
  private readonly calls = new Map<string, number>();
  private readonly spent = new Map<string, bigint>();
  private runSpent = 0n;

  constructor(readonly limits: BudgetLimits) {}

  assertFloat(balance: bigint): void {
    if (balance > this.limits.floatCap) {
      throw new BudgetExhausted(
        `the submitter holds ${balance} stroops, above the float cap of ${this.limits.floatCap}`
      );
    }
  }

  /** Before any submission: the float, and the run's fee budget. */
  assertRun(maxFee: bigint, balance: bigint): void {
    this.assertFloat(balance);
    if (this.runSpent + maxFee > this.limits.runFee) {
      throw new BudgetExhausted(`the run's fee budget of ${this.limits.runFee} stroops is spent`);
    }
  }

  /** Before a gated call: the run's checks, then the subject's call count and fee budget. */
  assertSubject(subject: string, maxFee: bigint, balance: bigint): void {
    this.assertRun(maxFee, balance);
    if ((this.calls.get(subject) ?? 0) >= this.limits.perSubjectCalls) {
      throw new BudgetExhausted(`the subject reached its ${this.limits.perSubjectCalls} calls`);
    }
    if ((this.spent.get(subject) ?? 0n) + maxFee > this.limits.perSubjectFee) {
      throw new BudgetExhausted(
        `the subject's fee budget of ${this.limits.perSubjectFee} stroops is spent`
      );
    }
  }

  record(charged: bigint, subject?: string): void {
    this.runSpent += charged;
    if (subject === undefined) return;
    this.calls.set(subject, (this.calls.get(subject) ?? 0) + 1);
    this.spent.set(subject, (this.spent.get(subject) ?? 0n) + charged);
  }

  get spentByRun(): bigint {
    return this.runSpent;
  }
}
