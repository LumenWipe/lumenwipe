import { randomBytes } from "node:crypto";
import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import {
  addressCredentialsOf,
  unsignedEntry,
} from "../../../../apps/api/src/lib/stellar/auth-entry";
import { LabRefusal } from "../home";
import type { Chain, Landed, Simulation } from "./chain";
import type { FeeSplit } from "./fees";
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
  type BudgetLimits,
  type CallAllowlist,
  type CallClass,
  type FeeCaps,
  type GateNumber,
} from "./gates";
import {
  ACCOUNT_WASM_HASH,
  POLICY_WASM_HASH,
  VERIFIER_WASM_HASH,
  addRuleArgs,
  authDigest,
  authDigestPreimage,
  constructorArgs,
  externalSigner,
  i128,
  invocationOf,
  invokeArgs,
  ruleIdsOf,
  signAccountEntry,
  type ContractCall,
  type RuleIds,
  type SmartAccountKey,
} from "./smart-account";

const PASSPHRASE = Networks.TESTNET;
/** The one asset a run declares: its token calls go to this Stellar Asset Contract only. */
const DECLARED_ASSETS = [Asset.native()];
const TX_TIMEOUT_S = 180;
const TRANSFER_STROOPS = 100_000n;
/** Accepted for submission, then never applied: another transaction used its sequence. */
const DROPPED = "dropped: sequence used by another transaction";

export interface SubmitterOptions {
  /** Samples of each call kind for the fee table. */
  samples: number;
  /** Channel accounts for the contention and race measurements, at least 2. */
  channels: number;
  /** The stated `G...` destination a `transfer` may pay. */
  destination: string;
  /** Native balance moved into the subject account for its transfers, in stroops. */
  subjectBalance: bigint;
  /** Native balance each channel account starts with, in stroops. */
  channelBalance: bigint;
  /** How many ledgers ahead a subject's signature may stay valid. */
  authWindow: number;
  feeCaps: FeeCaps;
  budgets: BudgetLimits;
}

export interface SubmitterDeps {
  chain: Chain;
  submitter: Keypair;
  /** A fresh ed25519 key: the smart accounts' signer, extra rule signers, spenders, channels. */
  newKeypair?: () => Keypair;
  options: SubmitterOptions;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export interface TxRecord {
  label: string;
  hash: string;
  status: string;
  code: string | null;
  fee: FeeSplit | null;
}

export interface SampleRow {
  call: string;
  callClass: CallClass;
  hash: string;
  status: string;
  fee: FeeSplit;
}

export interface ContentionRow {
  mode: string;
  calls: number;
  landedFirstTry: number;
  rejections: Record<string, number>;
  retries: number;
  wallMs: number;
  latenciesMs: number[];
  feeTotal: bigint;
}

export interface RefusalRow {
  scenario: string;
  expectedGate: GateNumber;
  refusedAtGate: GateNumber | null;
  message: string;
  /** The submitter's native balance after minus before, in stroops. */
  balanceDelta: bigint;
}

export interface RaceAttempt {
  hash: string | null;
  sendStatus: string;
  status: string;
  code: string | null;
  fee: FeeSplit | null;
}

export interface RaceRow {
  race: string;
  attempts: RaceAttempt[];
  note: string;
}

export interface CleanupResult {
  swept: string[];
  merged: string[];
  failed: { address: string; reason: string }[];
}

export interface SubmitterReport {
  meta: Record<string, string>;
  samples: SampleRow[];
  contention: ContentionRow[];
  refusals: RefusalRow[];
  races: RaceRow[];
  stoppedBy: string | null;
  cleanup: CleanupResult;
  transactions: TxRecord[];
}

interface Prepared {
  tx: Transaction;
  source: Keypair;
  subject: string;
  callClass: CallClass;
  label: string;
  /** The last ledger the subject's signature is valid for. */
  expiration: number;
}

interface Attempt {
  sendStatus: string;
  code: string | null;
  landed: Landed | null;
  hash: string;
}

export interface GatedOptions {
  source?: Keypair;
  /** Ledgers ahead the signature expires; the auth window by default. */
  expiresIn?: number;
  /** An entry the subject already signed, used as is. */
  signedEntry?: xdr.SorobanAuthorizationEntry;
  /** Have the subject sign this call while the transaction invokes another. */
  signFor?: ContractCall;
  extraAuth?: xdr.SorobanAuthorizationEntry[];
  feeCaps?: FeeCaps;
}

type Phase = (run: SubmitterRun) => Promise<void>;

export class SubmitterRun {
  readonly budget: Budget;
  readonly report: SubmitterReport;
  readonly channels: Keypair[] = [];
  readonly accounts: SmartAccountKey[] = [];
  verifier = "";
  policy = "";
  rules: RuleIds[] = [];
  private readonly chain: Chain;
  private readonly submitter: Keypair;
  private readonly newKeypair: () => Keypair;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly tokenId: string;

  constructor(readonly deps: SubmitterDeps) {
    this.chain = deps.chain;
    this.submitter = deps.submitter;
    this.newKeypair = deps.newKeypair ?? (() => Keypair.random());
    this.now = deps.now ?? (() => performance.now());
    this.sleep = deps.sleep ?? ((ms) => Bun.sleep(ms));
    this.log = deps.log ?? (() => {});
    this.budget = new Budget(deps.options.budgets);
    this.tokenId = declaredTokenIds(DECLARED_ASSETS)[0]!;
    this.report = {
      meta: {},
      samples: [],
      contention: [],
      refusals: [],
      races: [],
      stoppedBy: null,
      cleanup: { swept: [], merged: [], failed: [] },
      transactions: [],
    };
  }

  get subject(): SmartAccountKey {
    const subject = this.accounts[0];
    if (!subject) throw new Error("the subject account is not deployed yet");
    return subject;
  }

  private async submitterBalance(): Promise<bigint> {
    const balance = await this.chain.balance(this.submitter.publicKey());
    if (balance === null) throw new LabRefusal("the submitter account does not exist on testnet");
    return balance;
  }

  private build(
    source: Account,
    operation: xdr.Operation,
    inclusionFee: bigint,
    data?: xdr.SorobanTransactionData
  ): Transaction {
    // `build()` advances the account's sequence, so every draft starts from a copy.
    const builder = new TransactionBuilder(
      new Account(source.accountId(), source.sequenceNumber()),
      {
        fee: inclusionFee.toString(),
        networkPassphrase: PASSPHRASE,
      }
    )
      .addOperation(operation)
      .setTimeout(TX_TIMEOUT_S);
    // The builder adds the data's resource fee to the inclusion fee.
    if (data) builder.setSorobanData(data);
    return builder.build();
  }

  /** The final transaction: the first provider's footprint and resources, with the highest
   *  resource fee any provider asked for. */
  private assemble(
    source: Account,
    operation: xdr.Operation,
    sims: readonly Simulation[],
    resourceFee: bigint
  ): Transaction {
    const primary = sims[0];
    if (!primary?.ok) throw new Error("no successful simulation to build from");
    const data = new xdr.SorobanTransactionData({
      ext: primary.transactionData.ext,
      resources: primary.transactionData.resources,
      resourceFee,
    });
    return this.build(source, operation, BigInt(BASE_FEE), data);
  }

  private record(label: string, attempt: Attempt): void {
    this.report.transactions.push({
      label,
      hash: attempt.hash,
      status: attempt.landed?.status ?? attempt.sendStatus,
      code: attempt.landed?.code ?? attempt.code,
      fee: attempt.landed?.fee ?? null,
    });
  }

  /** Sends a signed transaction and waits for the ledger's verdict. */
  private async sendAndWait(tx: Transaction, label: string): Promise<Attempt> {
    const sent = await this.chain.send(tx);
    let attempt: Attempt = {
      sendStatus: sent.status,
      code: sent.code,
      hash: sent.hash,
      landed: null,
    };
    if (sent.status === "PENDING" || sent.status === "DUPLICATE") {
      const landed = await this.chain.wait(tx, sent.hash);
      attempt = { ...attempt, landed, code: landed ? null : DROPPED };
    }
    this.record(label, attempt);
    return attempt;
  }

  /**
   * One of the tool's own calls (setup and cleanup), not a gated one: its tree is recorded by
   * simulation, the smart accounts in `signers` sign their entries, and every provider must then
   * accept it in enforce mode. `exempt` skips the budgets, for cleanup only.
   */
  async ownCall(
    label: string,
    source: Keypair,
    operation: (auth: xdr.SorobanAuthorizationEntry[]) => xdr.Operation,
    signers: readonly SmartAccountKey[],
    exempt = false
  ): Promise<Landed> {
    const account = await this.chain.account(source.publicKey());
    const recorded = (
      await this.chain.simulate(this.build(account, operation([]), BigInt(BASE_FEE)), "record")
    )[0];
    if (!recorded?.ok) throw new Error(`${label}: ${recorded?.reason ?? "no simulation"}`);
    const until = (await this.chain.latestLedger()) + this.deps.options.authWindow;
    const auth = await Promise.all(
      recorded.auth.map((entry) => {
        const credentials = addressCredentialsOf(entry);
        if (!credentials) return entry;
        const address = Address.fromScAddress(credentials.address).toString();
        const key = signers.find((s) => s.account === address);
        if (!key) throw new Error(`${label}: an entry for ${address}, which the run does not sign`);
        return signAccountEntry(entry, key, until, PASSPHRASE);
      })
    );
    const draft = this.build(account, operation(auth), BigInt(BASE_FEE));
    const sims = await this.chain.simulate(draft, "enforce");
    const { resourceFee } = gateSimulation(sims);
    const fee = BigInt(BASE_FEE) + resourceFee;
    const tx = this.assemble(account, operation(auth), sims, resourceFee);
    if (!exempt) this.budget.assertRun(fee, await this.submitterBalance());
    tx.sign(source);
    const attempt = await this.sendAndWait(tx, label);
    if (!exempt) this.budget.record(attempt.landed?.fee.total ?? 0n);
    if (attempt.landed?.status !== "SUCCESS") {
      throw new Error(`${label}: ${attempt.landed?.code ?? attempt.code ?? attempt.sendStatus}`);
    }
    return attempt.landed;
  }

  /** A classic transaction of the tool's own (create or merge accounts). */
  async classic(
    label: string,
    source: Keypair,
    operations: xdr.Operation[],
    exempt = false
  ): Promise<Landed> {
    const account = await this.chain.account(source.publicKey());
    const builder = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: PASSPHRASE,
    });
    for (const op of operations) builder.addOperation(op);
    const tx = builder.setTimeout(TX_TIMEOUT_S).build();
    const fee = BigInt(BASE_FEE) * BigInt(operations.length);
    if (!exempt) this.budget.assertRun(fee, await this.submitterBalance());
    tx.sign(source);
    const attempt = await this.sendAndWait(tx, label);
    if (!exempt) this.budget.record(attempt.landed?.fee.total ?? 0n);
    if (attempt.landed?.status !== "SUCCESS") {
      throw new Error(`${label}: ${attempt.landed?.code ?? attempt.code ?? attempt.sendStatus}`);
    }
    return attempt.landed;
  }

  /**
   * The gated path: the subject signs the entry the tool built, the transaction is rebuilt with the
   * submitter (or a channel) as source, and the six gates run in turn. A refusal throws before
   * anything is signed by the source or sent.
   */
  async prepareGated(
    label: string,
    subject: SmartAccountKey,
    call: ContractCall,
    opts: GatedOptions = {}
  ): Promise<Prepared> {
    const { options } = this.deps;
    const source = opts.source ?? this.submitter;
    const invocation = invocationOf(call);
    const latest = await this.chain.latestLedger();
    const signed =
      opts.signedEntry ??
      (await signAccountEntry(
        unsignedEntry(subject.account, invocationOf(opts.signFor ?? call)),
        subject,
        latest + (opts.expiresIn ?? options.authWindow),
        PASSPHRASE
      ));
    const auth = [signed, ...(opts.extraAuth ?? [])];
    const credentials = gateAuth(auth, subject.account, invocation);
    const allow: CallAllowlist = {
      subject: subject.account,
      accountWasmHash: ACCOUNT_WASM_HASH,
      tokenIds: [this.tokenId],
      destinations: [options.destination, ...this.accounts.slice(1).map((a) => a.account)],
    };
    gateCall(call, await this.chain.executable(call.contract), allow);
    gateExpiry(credentials.signatureExpirationLedger, latest, options.authWindow);

    const account = await this.chain.account(source.publicKey());
    const operation = Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeInvokeContract(invokeArgs(call)),
      auth,
    });
    const sims = await this.chain.simulate(
      this.build(account, operation, BigInt(BASE_FEE)),
      "enforce"
    );
    const { resourceFee, readWrite } = gateSimulation(sims);
    const callClass = classify(
      readWrite,
      new Set((await this.chain.liveEntries(readWrite)).keys())
    );
    const fee = BigInt(BASE_FEE) + resourceFee;
    gateFee(fee, callClass, opts.feeCaps ?? options.feeCaps);
    this.budget.assertSubject(subject.account, fee, await this.submitterBalance());

    const tx = this.assemble(account, operation, sims, resourceFee);
    return {
      tx,
      source,
      subject: subject.account,
      callClass,
      label,
      expiration: credentials.signatureExpirationLedger,
    };
  }

  /** Signs with the source and sends; the float is checked again right before. */
  async land(prepared: Prepared): Promise<Attempt> {
    this.budget.assertFloat(await this.submitterBalance());
    prepared.tx.sign(prepared.source);
    const attempt = await this.sendAndWait(prepared.tx, prepared.label);
    this.budget.record(attempt.landed?.fee.total ?? 0n, prepared.subject);
    return attempt;
  }

  approveZero(spender = this.newKeypair().publicKey(), expiration = 0): ContractCall {
    return {
      contract: this.tokenId,
      fn: "approve",
      args: [
        new Address(this.subject.account).toScVal(),
        new Address(spender).toScVal(),
        i128(0n),
        xdr.ScVal.scvU32(expiration),
      ],
    };
  }

  transfer(to: string, amount = TRANSFER_STROOPS, from = this.subject.account): ContractCall {
    return {
      contract: this.tokenId,
      fn: "transfer",
      args: [new Address(from).toScVal(), new Address(to).toScVal(), i128(amount)],
    };
  }

  accountCall(fn: string, ids: readonly number[]): ContractCall {
    return {
      contract: this.subject.account,
      fn,
      args: ids.map((id) => xdr.ScVal.scvU32(id)),
    };
  }

  async preflight(): Promise<void> {
    const network = await this.chain.assertTestnet();
    const codeKeys = [ACCOUNT_WASM_HASH, VERIFIER_WASM_HASH, POLICY_WASM_HASH].map((hash) =>
      xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, "hex") }))
    );
    const live = await this.chain.liveEntries(codeKeys);
    for (const [i, key] of codeKeys.entries()) {
      if (!live.has(key.toXdr("base64"))) {
        const hash = [ACCOUNT_WASM_HASH, VERIFIER_WASM_HASH, POLICY_WASM_HASH][i];
        throw new LabRefusal(
          `the Wasm ${hash} is not live on testnet (a reset removes it); see the README to rebuild and install it`
        );
      }
    }
    this.budget.assertFloat(await this.submitterBalance());
    if ((await this.chain.balance(this.deps.options.destination)) === null) {
      throw new LabRefusal("the destination account does not exist on testnet");
    }
    Object.assign(this.report.meta, {
      network: "testnet",
      "protocol version": String(network.protocolVersion),
      "first ledger": String(network.latestLedger),
      submitter: this.submitter.publicKey(),
      "account wasm": ACCOUNT_WASM_HASH,
      "verifier wasm": VERIFIER_WASM_HASH,
      "policy wasm": POLICY_WASM_HASH,
      token: `${this.tokenId} (native)`,
    });
  }

  private async deploy(label: string, wasmHash: string, args: xdr.ScVal[]): Promise<string> {
    const salt = randomBytes(32);
    const landed = await this.ownCall(
      label,
      this.submitter,
      (auth) =>
        Operation.createCustomContract({
          address: new Address(this.submitter.publicKey()),
          wasmHash: Buffer.from(wasmHash, "hex"),
          constructorArgs: args,
          salt,
          auth,
        }),
      []
    );
    const value = landed.returnValue;
    if (value?.type !== "scvAddress") throw new Error(`${label}: no contract address returned`);
    return Address.fromScAddress(value.address).toString();
  }

  async setup(): Promise<void> {
    const signer = this.newKeypair();
    this.verifier = await this.deploy("deploy verifier", VERIFIER_WASM_HASH, []);
    this.policy = await this.deploy("deploy policy", POLICY_WASM_HASH, []);
    const signers = [externalSigner(this.verifier, signer.rawPublicKey())];
    for (const name of ["subject", "destination"]) {
      const account = await this.deploy(
        `deploy ${name} account`,
        ACCOUNT_WASM_HASH,
        constructorArgs(signers)
      );
      this.accounts.push({ account, verifier: this.verifier, keypair: signer });
    }
    await this.assertDigestFormat();
    await this.ownCall(
      "subject balance",
      this.submitter,
      (auth) =>
        Operation.invokeContractFunction({
          ...callOpts(
            this.transfer(
              this.subject.account,
              this.deps.options.subjectBalance,
              this.submitter.publicKey()
            )
          ),
          auth,
        }),
      []
    );
    for (let i = 0; i <= this.deps.options.samples; i++) {
      const extra = [this.newKeypair(), this.newKeypair()].map((k) =>
        externalSigner(this.verifier, k.rawPublicKey())
      );
      const landed = await this.ownCall(
        `add rule ${i + 1}`,
        this.submitter,
        (auth) =>
          Operation.invokeContractFunction({
            contract: this.subject.account,
            function: "add_context_rule",
            args: addRuleArgs(`lab-${i + 1}`, extra, this.policy, 1),
            auth,
          }),
        [this.subject]
      );
      if (!landed.returnValue) throw new Error("add_context_rule returned nothing");
      this.rules.push(ruleIdsOf(landed.returnValue));
    }
    Object.assign(this.report.meta, {
      "subject account": this.subject.account,
      "destination account": this.accounts[1]!.account,
      verifier: this.verifier,
      policy: this.policy,
    });
  }

  /** The account's own `auth_digest` must equal the digest this tool signs; otherwise nothing it
   *  signs could verify, and the run stops before any measurement. */
  async assertDigestFormat(): Promise<void> {
    const payload = randomBytes(32);
    const account = await this.chain.account(this.submitter.publicKey());
    const call: ContractCall = {
      contract: this.subject.account,
      fn: "auth_digest",
      args: [authDigestPreimage(this.subject.account, payload, [0])],
    };
    const op = Operation.invokeContractFunction({ ...callOpts(call), auth: [] });
    const sim = (await this.chain.simulate(this.build(account, op, BigInt(BASE_FEE)), "record"))[0];
    const onChain =
      sim?.ok && sim.retval?.type === "scvBytes" ? Buffer.from(sim.retval.bytes.toBytes()) : null;
    if (!onChain || !onChain.equals(authDigest(this.subject.account, payload, [0]))) {
      throw new LabRefusal(
        "the account's auth_digest differs from the digest this tool signs; stopping"
      );
    }
    this.report.meta["digest check"] = "auth_digest on the deployed account matches";
  }

  private async sample(call: string, contractCall: ContractCall): Promise<void> {
    const prepared = await this.prepareGated(call, this.subject, contractCall);
    const attempt = await this.land(prepared);
    if (!attempt.landed)
      throw new Error(`${call}: refused at submission (${attempt.code ?? attempt.sendStatus})`);
    this.report.samples.push({
      call,
      callClass: prepared.callClass,
      hash: attempt.hash,
      status: attempt.landed.status,
      fee: attempt.landed.fee,
    });
  }

  async feeSamples(): Promise<void> {
    const { samples, destination } = this.deps.options;
    for (let i = 0; i < samples; i++) {
      const rule = this.rules[i]!;
      this.log(`fee samples ${i + 1}/${samples}`);
      await this.sample("approve 0", this.approveZero());
      await this.sample(
        "remove_signer",
        this.accountCall("remove_signer", [rule.id, rule.signerIds[1]!])
      );
      await this.sample(
        "remove_policy",
        this.accountCall("remove_policy", [rule.id, rule.policyIds[0]!])
      );
      await this.sample("remove_context_rule", this.accountCall("remove_context_rule", [rule.id]));
      await this.sample("transfer to G", this.transfer(destination));
      await this.sample("transfer to C", this.transfer(this.accounts[1]!.account));
    }
  }

  async openChannels(): Promise<void> {
    const keys = Array.from({ length: this.deps.options.channels }, () => this.newKeypair());
    this.channels.push(...keys);
    await this.classic(
      "open channels",
      this.submitter,
      keys.map((k) =>
        Operation.createAccount({
          destination: k.publicKey(),
          startingBalance: stroopsToXlm(this.deps.options.channelBalance),
        })
      )
    );
  }

  /** `calls` independent approvals at once, each retried until it lands; `sources` pick who sends. */
  private async concurrent(mode: string, sources: readonly Keypair[]): Promise<void> {
    const calls = this.deps.options.channels;
    const row: ContentionRow = {
      mode,
      calls,
      landedFirstTry: 0,
      rejections: {},
      retries: 0,
      wallMs: 0,
      latenciesMs: [],
      feeTotal: 0n,
    };
    const start = this.now();
    await Promise.all(
      Array.from({ length: calls }, async (_, i) => {
        const source = sources[i % sources.length]!;
        const began = this.now();
        for (let attempt = 0; attempt <= calls + 1; attempt++) {
          const prepared = await this.prepareGated(
            `${mode} ${i + 1}`,
            this.subject,
            this.approveZero(),
            { source }
          );
          const result = await this.land(prepared);
          if (result.landed) {
            if (attempt === 0) row.landedFirstTry += 1;
            row.latenciesMs.push(Math.round(this.now() - began));
            row.feeTotal += result.landed.fee.total;
            return;
          }
          const reason = result.code ?? result.sendStatus;
          row.rejections[reason] = (row.rejections[reason] ?? 0) + 1;
          row.retries += 1;
          await this.sleep(500);
        }
      })
    );
    row.wallMs = Math.round(this.now() - start);
    this.report.contention.push(row);
  }

  async contention(): Promise<void> {
    this.log("sequence contention");
    await this.concurrent("one submitter", [this.submitter]);
    await this.concurrent(`${this.channels.length} channel accounts`, this.channels);
  }

  private async refusal(
    scenario: string,
    expectedGate: GateNumber,
    attempt: () => Promise<unknown>
  ): Promise<void> {
    const before = await this.submitterBalance();
    let refusedAtGate: GateNumber | null = null;
    let message = "not refused (nothing was sent)";
    try {
      await attempt();
    } catch (error) {
      if (error instanceof BudgetExhausted || !(error instanceof GateRefusal)) throw error;
      refusedAtGate = error.gate;
      message = error.message;
    }
    this.report.refusals.push({
      scenario,
      expectedGate,
      refusedAtGate,
      message,
      balanceDelta: (await this.submitterBalance()) - before,
    });
  }

  async refusals(): Promise<void> {
    this.log("refusals");
    const subject = this.subject;
    const prepare = (call: ContractCall, opts?: GatedOptions) =>
      this.prepareGated("refusal", subject, call, opts);
    await this.refusal("simulation fails: a rule the account does not have", 1, () =>
      prepare(this.accountCall("remove_signer", [999_999, 0]))
    );
    await this.refusal("a second address entry", 2, () =>
      prepare(this.approveZero(), {
        extraAuth: [unsignedEntry(this.newKeypair().publicKey(), invocationOf(this.approveZero()))],
      })
    );
    await this.refusal("the entry signs another call", 2, () =>
      prepare(this.approveZero(), { signFor: this.approveZero() })
    );
    await this.refusal("approve a non-zero amount", 3, () =>
      prepare({
        ...this.approveZero(),
        args: this.approveZero().args.map((a, i) => (i === 2 ? i128(1n) : a)),
      })
    );
    await this.refusal("a function outside the list", 3, () =>
      prepare(this.accountCall("batch_add_signer", [0]))
    );
    await this.refusal("transfer to an address that is not stated", 3, () =>
      prepare(this.transfer(this.newKeypair().publicKey()))
    );
    await this.refusal("a contract that is not a declared token", 3, () =>
      prepare({ ...this.transfer(this.deps.options.destination), contract: this.verifier })
    );
    await this.refusal("a fee above the cap", 4, () =>
      prepare(this.approveZero(), { feeCaps: { plain: 1n, persistent: 1n } })
    );
    await this.refusal("a signature valid past the window", 5, () =>
      prepare(this.approveZero(), { expiresIn: this.deps.options.authWindow + 50 })
    );
  }

  private raceAttempt(attempt: Attempt): RaceAttempt {
    return {
      hash: attempt.hash,
      sendStatus: attempt.sendStatus,
      status: attempt.landed?.status ?? attempt.sendStatus,
      code: attempt.landed?.code ?? attempt.code,
      fee: attempt.landed?.fee ?? null,
    };
  }

  async races(): Promise<void> {
    this.log("races");
    const [first, second] = this.channels;
    if (!first || !second) throw new Error("the races need two channel accounts");
    const rule = this.rules[this.deps.options.samples]!;
    const removal = this.accountCall("remove_signer", [rule.id, rule.signerIds[1]!]);
    const both = await Promise.all([
      this.prepareGated("race: same removal 1", this.subject, removal, { source: first }),
      this.prepareGated("race: same removal 2", this.subject, removal, { source: second }),
    ]);
    this.report.races.push({
      race: "passes simulation, fails on chain",
      attempts: (await Promise.all(both.map((p) => this.land(p)))).map((a) => this.raceAttempt(a)),
      note: "two removals of the same signer, both simulated before either landed",
    });

    const call = this.approveZero();
    const latest = await this.chain.latestLedger();
    const entry = await signAccountEntry(
      unsignedEntry(this.subject.account, invocationOf(call)),
      this.subject,
      latest + this.deps.options.authWindow,
      PASSPHRASE
    );
    const replays = await Promise.all([
      this.prepareGated("race: replay 1", this.subject, call, {
        source: first,
        signedEntry: entry,
      }),
      this.prepareGated("race: replay 2", this.subject, call, {
        source: second,
        signedEntry: entry,
      }),
    ]);
    const landedReplays = (await Promise.all(replays.map((p) => this.land(p)))).map((a) =>
      this.raceAttempt(a)
    );
    let after = "a third use after both landed was not refused";
    try {
      await this.prepareGated("race: replay 3", this.subject, call, {
        source: first,
        signedEntry: entry,
      });
    } catch (error) {
      if (!(error instanceof GateRefusal) || error instanceof BudgetExhausted) throw error;
      after = `a third use after both landed was refused at gate ${error.gate}, nothing sent`;
    }
    this.report.races.push({
      race: "the same entry used twice",
      attempts: landedReplays,
      note: `one signed entry in two transactions simulated before either landed; ${after}`,
    });

    const expiring = await this.prepareGated("race: expiry", this.subject, this.approveZero(), {
      expiresIn: 2,
    });
    while ((await this.chain.latestLedger()) <= expiring.expiration) await this.sleep(1_000);
    this.report.races.push({
      race: "the entry expires between simulation and submission",
      attempts: [this.raceAttempt(await this.land(expiring))],
      note: "signed 2 ledgers ahead, sent once the ledger had passed it, without simulating again",
    });
  }

  /** Approvals until the subject's budget refuses one: the refusal stops the run. */
  async exhaustBudget(): Promise<void> {
    this.log("budget");
    for (let i = 0; i <= this.deps.options.budgets.perSubjectCalls; i++) {
      await this.land(await this.prepareGated("budget", this.subject, this.approveZero()));
    }
    throw new Error("the subject's call budget never refused a call");
  }

  /** Sweeps the smart accounts' balances and merges every account the run opened back into the
   *  submitter. Each step runs whatever happened before; what fails is reported, not thrown. */
  async cleanup(): Promise<CleanupResult> {
    const result = this.report.cleanup;
    for (const key of this.accounts) {
      try {
        const balance = await this.tokenBalance(key.account);
        if (balance > 0n) {
          await this.ownCall(
            "sweep",
            this.submitter,
            (auth) =>
              Operation.invokeContractFunction({
                ...callOpts(this.transfer(this.submitter.publicKey(), balance, key.account)),
                auth,
              }),
            [key],
            true
          );
        }
        result.swept.push(key.account);
      } catch (error) {
        result.failed.push({ address: key.account, reason: reasonOf(error) });
      }
    }
    for (const channel of this.channels) {
      try {
        if ((await this.chain.balance(channel.publicKey())) === null) continue;
        await this.classic(
          "merge channel",
          channel,
          [Operation.accountMerge({ destination: this.submitter.publicKey() })],
          true
        );
        result.merged.push(channel.publicKey());
      } catch (error) {
        result.failed.push({ address: channel.publicKey(), reason: reasonOf(error) });
      }
    }
    return result;
  }

  private async tokenBalance(holder: string): Promise<bigint> {
    const account = await this.chain.account(this.submitter.publicKey());
    const op = Operation.invokeContractFunction({
      contract: this.tokenId,
      function: "balance",
      args: [new Address(holder).toScVal()],
      auth: [],
    });
    const sim = (await this.chain.simulate(this.build(account, op, BigInt(BASE_FEE)), "record"))[0];
    if (!sim?.ok || sim.retval?.type !== "scvI128") throw new Error("could not read the balance");
    return scValToNative(sim.retval) as bigint;
  }
}

function callOpts(call: ContractCall) {
  return { contract: call.contract, function: call.fn, args: call.args };
}

function stroopsToXlm(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const fraction = (stroops % 10_000_000n).toString().padStart(7, "0");
  return `${whole}.${fraction}`;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const PHASES: readonly Phase[] = [
  (run) => run.preflight(),
  (run) => run.setup(),
  (run) => run.feeSamples(),
  (run) => run.openChannels(),
  (run) => run.contention(),
  (run) => run.refusals(),
  (run) => run.races(),
  (run) => run.exhaustBudget(),
];

/**
 * Runs the phases in order. A budget that runs out stops the run and its report is returned; any
 * other error is thrown. Either way, the cleanup runs first.
 */
export async function runSubmitter(
  deps: SubmitterDeps,
  phases: readonly Phase[] = PHASES
): Promise<SubmitterReport> {
  const run = new SubmitterRun(deps);
  let failure: unknown = null;
  try {
    for (const phase of phases) await phase(run);
  } catch (error) {
    if (error instanceof BudgetExhausted) run.report.stoppedBy = error.message;
    else failure = error;
  } finally {
    await run.cleanup();
  }
  if (failure !== null) {
    for (const f of run.report.cleanup.failed) {
      deps.log?.(`not swept or merged: ${f.address} (${f.reason})`);
    }
    throw failure;
  }
  run.report.meta["run fees"] = `${run.budget.spentByRun} stroops`;
  return run.report;
}
