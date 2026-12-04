import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  SorobanDataBuilder,
  StrKey,
  type Transaction,
} from "@stellar/stellar-sdk";
import { unsignedEntry } from "../../../apps/api/src/lib/stellar/auth-entry";
import { writeResults } from "../src/report";
import type { Chain, Landed, Sent, Simulation } from "../src/submitter/chain";
import {
  BudgetExhausted,
  GateRefusal,
  type Executable,
  type GateNumber,
} from "../src/submitter/gates";
import { submitterJson } from "../src/submitter/report";
import {
  SubmitterRun,
  runSubmitter,
  type GatedOptions,
  type SubmitterOptions,
} from "../src/submitter/run";
import {
  ACCOUNT_WASM_HASH,
  i128,
  invocationOf,
  type ContractCall,
} from "../src/submitter/smart-account";

const token = Asset.native().contractId(Networks.TESTNET);
const subject = StrKey.encodeContract(Buffer.alloc(32, 1));
const verifier = StrKey.encodeContract(Buffer.alloc(32, 2));
const destination = Keypair.random().publicKey();
const submitter = Keypair.random();

const okSim = (): Simulation => ({
  ok: true,
  resourceFee: 1_000n,
  readWrite: [],
  transactionData: new SorobanDataBuilder().build(),
  auth: [],
  retval: null,
});

class FakeChain implements Chain {
  sent: Transaction[] = [];
  balances = new Map<string, bigint | null>();
  simulations: Simulation[] = [okSim(), okSim()];
  executables = new Map<string, Executable>([
    [subject, { kind: "wasm", hash: ACCOUNT_WASM_HASH }],
    [token, { kind: "stellar-asset" }],
  ]);
  sendError: Error | null = null;

  async assertTestnet() {
    return { protocolVersion: 30, latestLedger: 1_000 };
  }
  async latestLedger() {
    return 1_000;
  }
  async account(address: string) {
    return new Account(address, "10");
  }
  async balance(address: string) {
    return this.balances.has(address) ? this.balances.get(address)! : 500_000_000n;
  }
  async liveEntries() {
    return new Map<string, number>();
  }
  async executable(contractId: string) {
    return this.executables.get(contractId) ?? null;
  }
  async simulate() {
    return this.simulations;
  }
  async send(tx: Transaction): Promise<Sent> {
    if (this.sendError) throw this.sendError;
    this.sent.push(tx);
    return { status: "PENDING", hash: `h${this.sent.length}`, code: null };
  }
  async wait(_tx: Transaction, hash: string): Promise<Landed | null> {
    return {
      hash,
      status: "SUCCESS",
      ledger: 1_001,
      fee: { total: 1_100n, inclusion: 100n, resource: 1_000n, rent: 0n },
      code: "txSuccess",
      returnValue: null,
    };
  }
}

const options = (over: Partial<SubmitterOptions> = {}): SubmitterOptions => ({
  samples: 1,
  channels: 2,
  destination,
  subjectBalance: 50_000_000n,
  channelBalance: 30_000_000n,
  authWindow: 12,
  feeCaps: { plain: 10_000_000n, persistent: 20_000_000n },
  budgets: {
    perSubjectCalls: 10,
    perSubjectFee: 100_000_000n,
    runFee: 200_000_000n,
    floatCap: 1_000_000_000n,
  },
  ...over,
});

function setup(over: Partial<SubmitterOptions> = {}) {
  const chain = new FakeChain();
  const run = new SubmitterRun({ chain, submitter, options: options(over), sleep: async () => {} });
  run.accounts.push({ account: subject, verifier, keypair: Keypair.random() });
  return { chain, run };
}

async function refusedAt(
  gate: GateNumber,
  attempt: Promise<unknown>,
  chain: FakeChain
): Promise<void> {
  let caught: unknown;
  try {
    await attempt;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GateRefusal);
  expect((caught as GateRefusal).gate).toBe(gate);
  expect(chain.sent).toHaveLength(0);
}

describe("the gated path refuses before anything is sent", () => {
  const prepare = (run: SubmitterRun, call: ContractCall, opts?: GatedOptions) =>
    run.prepareGated("test", run.subject, call, opts);

  test("a compliant call is prepared, then landed and counted", async () => {
    const { chain, run } = setup();
    const prepared = await prepare(run, run.approveZero());
    expect(chain.sent).toHaveLength(0);
    const attempt = await run.land(prepared);
    expect(attempt.landed?.status).toBe("SUCCESS");
    expect(chain.sent).toHaveLength(1);
    expect(chain.sent[0]!.fee).toBe("1100");
    expect(run.budget.spentByRun).toBe(1_100n);
  });

  test("gate 1: one provider refusing the simulation", async () => {
    const { chain, run } = setup();
    chain.simulations = [okSim(), { ok: false, reason: "Error(Contract, #3000)" }];
    await refusedAt(1, prepare(run, run.approveZero()), chain);
  });

  test("gate 2: a second address entry", async () => {
    const { chain, run } = setup();
    const extra = unsignedEntry(Keypair.random().publicKey(), invocationOf(run.approveZero()));
    await refusedAt(2, prepare(run, run.approveZero(), { extraAuth: [extra] }), chain);
  });

  test("gate 2: the subject signs another call", async () => {
    const { chain, run } = setup();
    await refusedAt(2, prepare(run, run.approveZero(), { signFor: run.approveZero() }), chain);
  });

  test("gate 3: an approval of a non-zero amount", async () => {
    const { chain, run } = setup();
    const call = run.approveZero();
    call.args[2] = i128(1n);
    await refusedAt(3, prepare(run, call), chain);
  });

  test("gate 3: a subject running another build", async () => {
    const { chain, run } = setup();
    chain.executables.set(subject, { kind: "wasm", hash: "ab".repeat(32) });
    await refusedAt(3, prepare(run, run.accountCall("remove_context_rule", [1])), chain);
  });

  test("gate 3: a transfer to an address that is not stated", async () => {
    const { chain, run } = setup();
    await refusedAt(3, prepare(run, run.transfer(Keypair.random().publicKey())), chain);
  });

  test("gate 4: a fee above the class cap", async () => {
    const { chain, run } = setup({ feeCaps: { plain: 1_099n, persistent: 1_099n } });
    await refusedAt(4, prepare(run, run.approveZero()), chain);
  });

  test("gate 5: a signature valid past the window", async () => {
    const { chain, run } = setup();
    await refusedAt(5, prepare(run, run.approveZero(), { expiresIn: 13 }), chain);
  });

  test("gate 6: the subject's call budget", async () => {
    const { chain, run } = setup({
      budgets: {
        perSubjectCalls: 1,
        perSubjectFee: 100_000_000n,
        runFee: 200_000_000n,
        floatCap: 1_000_000_000n,
      },
    });
    await run.land(await prepare(run, run.approveZero()));
    chain.sent = [];
    await refusedAt(6, prepare(run, run.approveZero()), chain);
  });

  test("gate 6: the float is checked again right before each submission", async () => {
    const { chain, run } = setup();
    const prepared = await prepare(run, run.approveZero());
    chain.balances.set(submitter.publicKey(), 1_000_000_001n);
    await refusedAt(6, run.land(prepared), chain);
  });

  test("gate 6: the run's fee budget applies to the tool's own transactions too", async () => {
    const { chain, run } = setup({
      budgets: {
        perSubjectCalls: 10,
        perSubjectFee: 100_000_000n,
        runFee: 100n,
        floatCap: 1_000_000_000n,
      },
    });
    await refusedAt(6, run.openChannels(), chain);
  });
});

describe("runSubmitter", () => {
  const merges = (chain: FakeChain) =>
    chain.sent.filter((tx) => tx.operations.some((op) => op.type === "accountMerge"));

  test("merges the accounts it opened back into the submitter after an error, and rethrows it", async () => {
    const chain = new FakeChain();
    const channel = Keypair.random();
    await expect(
      runSubmitter({ chain, submitter, options: options() }, [
        async (run) => {
          run.channels.push(channel);
          throw new Error("provider went away");
        },
      ])
    ).rejects.toThrow("provider went away");
    expect(merges(chain)).toHaveLength(1);
    expect(merges(chain)[0]!.source).toBe(channel.publicKey());
  });

  test("a budget that runs out stops the run, which still cleans up and reports", async () => {
    const chain = new FakeChain();
    let later = false;
    const report = await runSubmitter({ chain, submitter, options: options() }, [
      async (run) => {
        run.channels.push(Keypair.random());
        throw new BudgetExhausted("the run's fee budget is spent");
      },
      async () => {
        later = true;
      },
    ]);
    expect(later).toBe(false);
    expect(report.stoppedBy).toBe("gate 6: the run's fee budget is spent");
    expect(report.cleanup.merged).toHaveLength(1);
  });

  test("what cannot be merged is reported, not thrown", async () => {
    const chain = new FakeChain();
    chain.sendError = new Error("connection reset");
    const channel = Keypair.random();
    const report = await runSubmitter({ chain, submitter, options: options() }, [
      async (run) => {
        run.channels.push(channel);
      },
    ]);
    expect(report.cleanup.failed).toEqual([
      { address: channel.publicKey(), reason: "connection reset" },
    ]);
  });

  test("a channel that never got created is skipped", async () => {
    const chain = new FakeChain();
    const channel = Keypair.random();
    chain.balances.set(channel.publicKey(), null);
    const report = await runSubmitter({ chain, submitter, options: options() }, [
      async (run) => {
        run.channels.push(channel);
      },
    ]);
    expect(chain.sent).toHaveLength(0);
    expect(report.cleanup).toEqual({ swept: [], merged: [], failed: [] });
  });
});

describe("results", () => {
  test("a seed never reaches the results folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "lab-submitter-results-"));
    try {
      const report = {
        meta: { note: Keypair.random().secret() },
        samples: [],
        contention: [],
        refusals: [],
        races: [],
        stoppedBy: null,
        cleanup: { swept: [], merged: [], failed: [] },
        transactions: [],
      };
      const out = join(dir, "results", "submitter-x");
      expect(() => writeResults(out, { "results.json": submitterJson(report) }, [])).toThrow(
        /refusing/
      );
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
