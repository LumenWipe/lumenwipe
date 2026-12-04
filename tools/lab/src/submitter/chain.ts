import {
  Account,
  Contract,
  Keypair,
  Networks,
  rpc,
  xdr,
  type FeeBumpTransaction,
  type Transaction,
} from "@stellar/stellar-sdk";
import { LabRefusal } from "../home";
import { feeSplit, resultCode, type FeeSplit } from "./fees";
import type { Executable, ProviderSimulation } from "./gates";

/** What the submitter asks of a testnet RPC provider. */
export type SubmitterRpc = Pick<
  rpc.Server,
  | "getNetwork"
  | "getLatestLedger"
  | "getLedgerEntries"
  | "simulateTransaction"
  | "sendTransaction"
  | "getTransaction"
  | "getAccount"
  | "getAccountEntry"
>;

export type Simulation =
  | (Extract<ProviderSimulation, { ok: true }> & {
      transactionData: xdr.SorobanTransactionData;
      auth: xdr.SorobanAuthorizationEntry[];
      retval: xdr.ScVal | null;
    })
  | Extract<ProviderSimulation, { ok: false }>;

export interface Sent {
  status: rpc.Api.SendTransactionStatus;
  hash: string;
  /** The result code when the provider refused the transaction outright. */
  code: string | null;
}

export interface Landed {
  hash: string;
  status: "SUCCESS" | "FAILED";
  ledger: number;
  fee: FeeSplit;
  code: string;
  returnValue: xdr.ScVal | null;
}

export interface Chain {
  /** Every provider's passphrase must be testnet's; returns the network's protocol and ledger. */
  assertTestnet(): Promise<{ protocolVersion: number; latestLedger: number }>;
  latestLedger(): Promise<number>;
  account(address: string): Promise<Account>;
  /** Native balance in stroops; null when the account does not exist. */
  balance(address: string): Promise<bigint | null>;
  /** The live entries among `keys`, by base64 key, with the ledger each lives until. */
  liveEntries(keys: readonly xdr.LedgerKey[]): Promise<Map<string, number>>;
  executable(contractId: string): Promise<Executable>;
  /** The same simulation on every provider, in their configured order. */
  simulate(tx: Transaction, mode: "enforce" | "record"): Promise<Simulation[]>;
  send(tx: Transaction | FeeBumpTransaction): Promise<Sent>;
  /** The ledger's verdict, or null when the transaction was dropped: its source's sequence moved
   *  past it, through another transaction, without it ever landing. */
  wait(tx: Transaction, hash: string): Promise<Landed | null>;
}

/** Refuses unless every provider reports testnet's passphrase. */
export function assertTestnetPassphrases(passphrases: readonly string[]): void {
  if (passphrases.length === 0) throw new LabRefusal("no RPC provider is configured");
  for (const [i, passphrase] of passphrases.entries()) {
    if (passphrase !== Networks.TESTNET) {
      throw new LabRefusal(
        `RPC provider ${i + 1} is not on testnet; the submitter runs on testnet only`
      );
    }
  }
}

/** The host error code of a failed simulation, never its free text. */
export function simulationReason(error: string): string {
  return /Error\([^)]*\)/.exec(error)?.[0] ?? "the simulation failed";
}

const POLL_MS = 1_000;
const WAIT_MS = 90_000;
const ENTRIES_PER_READ = 200;
/** Polls without the transaction while its sequence is already used, before calling it dropped:
 *  the provider can index a landed transaction a moment after the account moves. */
const DROP_POLLS = 3;

export class RpcChain implements Chain {
  constructor(
    private readonly providers: readonly SubmitterRpc[],
    private readonly sleep: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms)
  ) {}

  private get primary(): SubmitterRpc {
    const first = this.providers[0];
    if (!first) throw new LabRefusal("no RPC provider is configured");
    return first;
  }

  async assertTestnet(): Promise<{ protocolVersion: number; latestLedger: number }> {
    const networks = await Promise.all(this.providers.map((p) => p.getNetwork()));
    assertTestnetPassphrases(networks.map((n) => n.passphrase));
    const latest = await this.primary.getLatestLedger();
    return { protocolVersion: Number(latest.protocolVersion), latestLedger: latest.sequence };
  }

  async latestLedger(): Promise<number> {
    return (await this.primary.getLatestLedger()).sequence;
  }

  account(address: string): Promise<Account> {
    return this.primary.getAccount(address);
  }

  async balance(address: string): Promise<bigint | null> {
    const key = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() })
    );
    const { entries } = await this.primary.getLedgerEntries(key);
    const data = entries[0]?.val;
    return data?.type === "account" ? data.account.balance : null;
  }

  async liveEntries(keys: readonly xdr.LedgerKey[]): Promise<Map<string, number>> {
    const live = new Map<string, number>();
    for (let i = 0; i < keys.length; i += ENTRIES_PER_READ) {
      const res = await this.primary.getLedgerEntries(...keys.slice(i, i + ENTRIES_PER_READ));
      for (const e of res.entries) {
        if ((e.liveUntilLedgerSeq ?? res.latestLedger) >= res.latestLedger) {
          live.set(e.key.toXdr("base64"), e.liveUntilLedgerSeq ?? res.latestLedger);
        }
      }
    }
    return live;
  }

  async executable(contractId: string): Promise<Executable> {
    const { entries } = await this.primary.getLedgerEntries(
      new Contract(contractId).getFootprint()
    );
    const data = entries[0]?.val;
    if (data?.type !== "contractData") return null;
    const val = data.contractData.val;
    if (val.type !== "scvContractInstance") return null;
    const executable = val.instance.executable;
    if (executable.type === "contractExecutableStellarAsset") return { kind: "stellar-asset" };
    if (executable.type === "contractExecutableWasm") {
      return { kind: "wasm", hash: Buffer.from(executable.wasmHash.toBytes()).toString("hex") };
    }
    return null;
  }

  async simulate(tx: Transaction, mode: "enforce" | "record"): Promise<Simulation[]> {
    return Promise.all(
      this.providers.map(async (provider): Promise<Simulation> => {
        let sim: rpc.Api.SimulateTransactionResponse;
        try {
          sim = await provider.simulateTransaction(tx, undefined, mode, false);
        } catch {
          return { ok: false, reason: "the provider did not answer" };
        }
        if (rpc.Api.isSimulationError(sim))
          return { ok: false, reason: simulationReason(sim.error) };
        if (rpc.Api.isSimulationRestore(sim)) {
          return { ok: false, reason: "an entry the call reads is archived" };
        }
        const transactionData = sim.transactionData.build();
        return {
          ok: true,
          resourceFee: BigInt(sim.minResourceFee),
          readWrite: sim.transactionData.getReadWrite(),
          transactionData,
          auth: sim.result?.auth ?? [],
          retval: sim.result?.retval ?? null,
        };
      })
    );
  }

  async send(tx: Transaction | FeeBumpTransaction): Promise<Sent> {
    const res = await this.primary.sendTransaction(tx);
    return {
      status: res.status,
      hash: res.hash,
      code: res.errorResult ? resultCode(res.errorResult) : null,
    };
  }

  async wait(tx: Transaction, hash: string): Promise<Landed | null> {
    let passed = 0;
    for (let waited = 0; waited <= WAIT_MS; waited += POLL_MS) {
      const res = await this.primary.getTransaction(hash);
      if (res.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
        return {
          hash,
          status: res.status === rpc.Api.GetTransactionStatus.SUCCESS ? "SUCCESS" : "FAILED",
          ledger: res.ledger,
          fee: feeSplit(res.resultXdr, res.resultMetaXdr),
          code: resultCode(res.resultXdr),
          returnValue:
            res.status === rpc.Api.GetTransactionStatus.SUCCESS ? (res.returnValue ?? null) : null,
        };
      }
      // A source that is gone (merged by this very transaction) decides nothing: keep waiting.
      const sequence = await this.primary
        .getAccount(tx.source)
        .then((source) => BigInt(source.sequenceNumber()))
        .catch(() => null);
      passed = sequence !== null && sequence >= BigInt(tx.sequence) ? passed + 1 : 0;
      if (passed >= DROP_POLLS) return null;
      await this.sleep(POLL_MS);
    }
    throw new Error(`transaction ${hash} did not land within ${WAIT_MS / 1000} s`);
  }
}
