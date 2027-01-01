/**
 * A reference exit adapter and a fake RPC, for proving the runner and the invariant harness.
 *
 * The adapter is a minimal Blend-supply-shaped implementation with knobs that make it break one
 * invariant at a time, so the suite can show each violation is caught from outside the adapter.
 * It is not a preview of the real Blend adapter (#154): it invokes a `withdraw` with a made-up
 * argument shape, on purpose, so nobody mistakes it for one.
 */
import {
  Account,
  Address,
  Asset,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
  type rpc,
  Transaction,
} from "@stellar/stellar-sdk";
import type { BlendSupplyPosition, DefiPosition } from "@lumenwipe/types";
import { NETWORK_PASSPHRASES } from "@/config/networks";
import type {
  BuiltExitStep,
  ExitAdapter,
  ExitContext,
  ExitPlan,
  ExitRpc,
  ExitStep,
  ExitStepKind,
} from "@/lib/defi-exits";
import { MIN_RECEIVED_REQUIRED, clampToBalance, minReceivedFromQuote } from "@/lib/defi-exits";
import { contractDataEntry } from "@/lib/stellar/contract-data";
import { ledgerKeyId } from "@/lib/stellar/contract-instance";
import { contractDataKey, symbolVal } from "@/lib/defi-positions/testnet-direct-read";
import { v1Transaction } from "../../support/v1-transaction";
import { getFeeStatsAt, simulation } from "../../support/rpc-fixtures";
import { archivedAnswer, autoRestoring, type EntryArchival } from "./entry-archival";
import type { LedgerEntry } from "./testnet-direct-read-helpers";

export const POSITION_CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
export const OTHER_CONTRACT = "CAIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRDB3V";
export const OTHER_ACCOUNT = Keypair.random().publicKey();

export interface FakeLiveState {
  /** Live supplied balance, base units. */
  balance: string;
}

export interface FakeAdapterKnobs {
  /** The main step's kind (default "withdraw"). */
  kind?: ExitStepKind;
  /** Report debt of 50 (in collateral units) against the live balance read as collateral, and
   *  plan a repay ahead of the main step. Health follows the live state: 75 collateral is
   *  healthy against a 110% threshold, 52 is not. */
  debt?: boolean;
  /** Report debt but plan no repay. */
  skipRepayWithDebt?: boolean;
  /** Plan an amount above the live balance. */
  overWithdraw?: boolean;
  /** Plan a price-dependent step with no floor. */
  omitMinReceived?: boolean;
  /** Plan a price-dependent step whose floor is zero. */
  zeroMinReceived?: boolean;
  /** Plan the main step ahead of the repay. */
  withdrawBeforeRepay?: boolean;
  /** Describe the invocation as a different function than the one built. */
  lieInIntent?: boolean;
  /** Describe the proceeds as going to another account. */
  lieRecipient?: boolean;
  /** Build a classic payment instead of a contract invocation. */
  buildClassicOp?: boolean;
  /** Build the invocation with another account as its source. */
  foreignSource?: boolean;
  /** Return neither steps nor blockers. */
  emptyPlan?: boolean;
  /** Throw from plan(). */
  throwInPlan?: boolean;
  /** Plan an amount that is not a base-unit integer. */
  malformedAmount?: boolean;
  /** Add a second step against OTHER_CONTRACT. */
  foreignContractStep?: boolean;
  /** Return the step as an externally built envelope instead of a local operation. */
  external?: boolean;
  /** The external envelope carries two operations. */
  externalTwoOps?: boolean;
  /** The authorization entries the external envelope carries (base64 SorobanAuthorizationEntry). */
  externalAuth?: string[];
  /** What the main step declares it takes from the account. */
  spends?: ExitStep["spends"];
  /** Throw from the post-assembly hook. */
  hardenThrows?: boolean;
  /** Have the post-assembly hook swap the invocation for a call to another function. */
  hardenChangesCall?: boolean;
  /** Have the post-assembly hook keep the call but change its amount argument. */
  hardenChangesArgs?: boolean;
  /** Have the post-assembly hook move the time bounds. */
  hardenChangesTimeBounds?: boolean;
  /** Have the post-assembly hook bump the resource fee by this many stroops. */
  hardenAddsFee?: bigint;
  /** Return no steps and one blocker with this code, as an adapter that refuses the position. */
  planBlockerCode?: string;
}

export function balanceKey(contract: string): xdr.LedgerKey {
  return contractDataKey(contract, symbolVal("Balance"));
}

function invocation(
  step: ExitStep,
  ctx: ExitContext,
  source?: string,
  auth: string[] = []
): xdr.Operation {
  return Operation.invokeContractFunction({
    contract: step.contract,
    function: step.function,
    args: [
      new Address(ctx.account).toScVal(),
      nativeToScVal(BigInt(step.amount), { type: "i128" }),
    ],
    auth: auth.map((entry) => xdr.SorobanAuthorizationEntry.fromXdr(entry, "base64")),
    ...(source ? { source } : {}),
  });
}

export function fakeExitAdapter(
  knobs: FakeAdapterKnobs = {}
): ExitAdapter<BlendSupplyPosition, FakeLiveState> {
  const kind = knobs.kind ?? "withdraw";
  const reportsDebt = knobs.debt || knobs.skipRepayWithDebt;

  return {
    protocol: "blend",

    supports(position: DefiPosition): position is BlendSupplyPosition {
      return position.protocol === "blend" && position.positionType === "supply";
    },

    async readLive(position, _code, _ctx, rpc: ExitRpc): Promise<FakeLiveState> {
      const res = await rpc.getLedgerEntries(balanceKey(position.contractAddress));
      const entry = res.entries?.[0];
      if (!entry) throw new Error("fake adapter: no live balance entry");
      const native: unknown = scValToNative(contractDataEntry(entry.val).val);
      return { balance: String(native) };
    },

    plan(position, live, _code, ctx): ExitPlan {
      if (knobs.throwInPlan) throw new Error("fake adapter: plan exploded");
      if (knobs.emptyPlan) return { steps: [], blockers: [] };
      if (knobs.planBlockerCode) {
        return {
          steps: [],
          blockers: [
            { code: knobs.planBlockerCode, message: "The adapter refused this position." },
          ],
        };
      }
      const requested = knobs.overWithdraw
        ? (BigInt(live.balance) + 1n).toString()
        : clampToBalance(position.bTokenAmount, live.balance);
      const floors = MIN_RECEIVED_REQUIRED.includes(kind)
        ? knobs.omitMinReceived
          ? []
          : [
              {
                asset: "native",
                amount: knobs.zeroMinReceived
                  ? "0"
                  : minReceivedFromQuote(requested, ctx.slippageBps),
              },
            ]
        : [];
      const main: ExitStep = {
        kind,
        contract: position.contractAddress,
        function: kind,
        asset: position.assetAddress,
        amount: knobs.malformedAmount ? "1.5" : requested,
        ceiling: live.balance,
        minReceived: floors,
        ...(knobs.spends ? { spends: knobs.spends } : {}),
        description: `${kind} ${requested} base units from ${position.contractAddress}`,
      };
      const repay: ExitStep = {
        ...main,
        kind: "repay",
        function: "repay",
        amount: "1000",
        ceiling: "1000",
        minReceived: [],
        description: "repay 1000 base units of debt",
      };
      const steps: ExitStep[] = [];
      if (knobs.withdrawBeforeRepay) steps.push(main, repay);
      else if (reportsDebt && !knobs.skipRepayWithDebt) steps.push(repay, main);
      else steps.push(main);
      if (knobs.foreignContractStep) {
        steps.push({
          ...main,
          kind: "claim",
          function: "claim",
          contract: OTHER_CONTRACT,
          minReceived: [],
          description: "claim rewards",
        });
      }
      return { steps, blockers: [] };
    },

    health(_position, live) {
      if (!reportsDebt) return null;
      // The live balance read as collateral, in whole units (7 decimals), against a fixed debt.
      const balance = BigInt(live.balance);
      const whole = balance / 10_000_000n;
      const fraction = (balance % 10_000_000n).toString().padStart(7, "0");
      return {
        collateralValue: `${whole}.${fraction}`,
        debtValue: "50",
        minHealthFactorBps: 11_000,
      };
    },

    buildStep(step, _live, ctx): BuiltExitStep {
      const op = knobs.buildClassicOp
        ? Operation.payment({ destination: ctx.account, asset: Asset.native(), amount: "1" })
        : invocation(
            step,
            ctx,
            knobs.foreignSource ? OTHER_ACCOUNT : undefined,
            knobs.externalAuth
          );
      const intent = {
        contract: step.contract,
        function: knobs.lieInIntent ? "claim" : step.function,
        args: [ctx.account, step.amount],
        minReceived: step.minReceived,
        recipient: knobs.lieRecipient ? OTHER_ACCOUNT : ctx.account,
      };
      if (knobs.external) {
        const builder = new TransactionBuilder(new Account(ctx.account, ctx.sequence), {
          fee: "100",
          networkPassphrase: NETWORK_PASSPHRASES[ctx.network],
        }).addOperation(op);
        if (knobs.externalTwoOps) builder.addOperation(op);
        // Bounds from the context's clock, not the wall clock: the harness builds the same state
        // twice and expects the same bytes, and a second boundary between the two must not differ.
        const envelopeXdr = builder
          .setTimebounds(0, Math.floor(ctx.now.getTime() / 1000) + 300)
          .build()
          .toXdr();
        return { step, build: { source: "external", provider: "fake-api", envelopeXdr }, intent };
      }
      return { step, build: { source: "local", op }, intent };
    },

    ...(knobs.hardenThrows ||
    knobs.hardenChangesCall ||
    knobs.hardenChangesArgs ||
    knobs.hardenChangesTimeBounds ||
    knobs.hardenAddsFee !== undefined
      ? {
          hardenBuilt(tx: Transaction, step: ExitStep, _live: FakeLiveState, ctx: ExitContext) {
            if (knobs.hardenThrows) throw new Error("fake adapter: harden exploded");
            const ext = v1Transaction(tx).ext;
            if (ext.type !== "sorobanData") throw new Error("fake adapter: no soroban data");
            const data = ext.sorobanData;
            const resourceFee = data.resourceFee;
            const sorobanData = new SorobanDataBuilder(data)
              .setResourceFee(resourceFee + (knobs.hardenAddsFee ?? 0n))
              .build();
            const builder = TransactionBuilder.cloneFrom(tx, {
              fee: (BigInt(tx.fee) - resourceFee).toString(),
              sorobanData,
            });
            if (knobs.hardenChangesCall) {
              builder.clearOperations();
              builder.addOperation(invocation({ ...step, function: "claim" }, ctx));
            }
            if (knobs.hardenChangesArgs) {
              builder.clearOperations();
              builder.addOperation(invocation({ ...step, amount: "1" }, ctx));
            }
            const built = builder.build();
            if (!knobs.hardenChangesTimeBounds) return built;
            // The builder refuses to overwrite bounds; a hook bent on it can still edit the XDR.
            const original = v1Transaction(built);
            const envelope = xdr.TransactionEnvelope.envelopeTypeTx(
              new xdr.TransactionV1Envelope({
                tx: new xdr.Transaction({
                  sourceAccount: original.sourceAccount,
                  fee: original.fee,
                  seqNum: original.seqNum,
                  cond: xdr.Preconditions.precondTime(
                    new xdr.TimeBounds({
                      minTime: 0n,
                      maxTime: BigInt(Math.floor(Date.now() / 1000) + 3_600),
                    })
                  ),
                  memo: original.memo,
                  operations: original.operations,
                  ext: original.ext,
                }),
                signatures: [],
              })
            );
            return new Transaction(envelope, built.networkPassphrase);
          },
        }
      : {}),
  };
}

// ─── Fake RPC ────────────────────────────────────────────────────────────────

/** "restore" is the pre-CAP-66 answer; "autoRestore" is what the RPC returns since Protocol 23. */
export type SimulationMode = "ok" | "error" | "restore" | "autoRestore";

export interface FakeRpcOptions {
  /** What a contract instance reports as its code hash; null means "contract not found". */
  liveWasmHash: string | null;
  /** Per-contract overrides of `liveWasmHash`. */
  hashesByContract?: Record<string, string | null>;
  /** Live balance the fake adapter reads, base units. */
  liveBalance: string;
  /** Whatever else the ledger holds. */
  entries?: LedgerEntry[];
  /** How the ledger serves the entries it holds. */
  archival?: EntryArchival;
  simulation?: SimulationMode;
  /** Authorization entries the simulation "discovers" (base64 SorobanAuthorizationEntry). */
  simulatedAuth?: string[];
  /** The resource fee the simulation prices, stroops. */
  simulatedResourceFee?: string;
}

function instanceEntry(contract: string, wasmHash: string): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasmHash, "hex")),
          storage: null,
        })
      ),
    })
  );
}

function balanceEntry(contract: string, balance: string): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(contract).toScAddress(),
      key: symbolVal("Balance"),
      durability: xdr.ContractDataDurability.persistent,
      val: nativeToScVal(BigInt(balance), { type: "i128" }),
    })
  );
}

const BALANCE_KEY = symbolVal("Balance");
const BALANCE_KEY_XDR = BALANCE_KEY.toXdr("base64");

/** A contract-call simulation answer, parsed as `rpc.Server.simulateTransaction` returns it. */
export function contractSimulation(
  mode: SimulationMode,
  auth: string[],
  minResourceFee: string,
  retval: xdr.ScVal = xdr.ScVal.scvVoid()
): rpc.Api.SimulateTransactionResponse {
  const data = new SorobanDataBuilder().setResourceFee(BigInt(minResourceFee));
  if (mode === "autoRestore") data.setFootprint([], [contractDataKey(OTHER_CONTRACT, BALANCE_KEY)]);
  const built = data.build();
  const transactionData = (mode === "autoRestore" ? autoRestoring(built) : built).toXdr("base64");
  const base = { events: [] };
  const body =
    mode === "error"
      ? { ...base, error: "HostError: Error(Contract, #3)" }
      : {
          ...base,
          minResourceFee,
          transactionData,
          results: [{ auth, xdr: retval.toXdr("base64") }],
          ...(mode === "restore"
            ? { restorePreamble: { minResourceFee: "500", transactionData } }
            : {}),
        };
  return simulation(body);
}

/** Serves each contract's instance entry (or nothing) and one Balance entry, by exact key. */
export function fakeExitRpc(options: FakeRpcOptions): ExitRpc & {
  simulateCalls: Transaction[];
  simulateLeeway: (rpc.Server.ResourceLeeway | undefined)[];
} {
  const simulateCalls: Transaction[] = [];
  const simulateLeeway: (rpc.Server.ResourceLeeway | undefined)[] = [];
  const hashFor = (contract: string): string | null =>
    options.hashesByContract && contract in options.hashesByContract
      ? options.hashesByContract[contract]!
      : options.liveWasmHash;

  return {
    simulateCalls,
    getFeeStats: getFeeStatsAt(),
    simulateLeeway,
    async getLedgerEntries(...keys: xdr.LedgerKey[]): Promise<rpc.Api.GetLedgerEntriesResponse> {
      const entries = keys.flatMap((key) => {
        if (key.type !== "contractData") return [];
        const data = key.contractData;
        const contract = Address.fromScAddress(data.contract).toString();
        let val: xdr.LedgerEntryData | null = null;
        const other = options.entries?.find((e) => ledgerKeyId(e.key) === ledgerKeyId(key));
        if (other) {
          val = other.val;
        } else if (data.key.type === "scvLedgerKeyContractInstance") {
          const hash = hashFor(contract);
          val = hash === null ? null : instanceEntry(contract, hash);
        } else if (data.key.toXdr("base64") === BALANCE_KEY_XDR) {
          val = balanceEntry(contract, options.liveBalance);
        }
        return val ? [{ key, val, lastModifiedLedgerSeq: 1, liveUntilLedgerSeq: 100 }] : [];
      });
      return archivedAnswer({ latestLedger: 1, entries }, options.archival ?? "live");
    },
    async simulateTransaction(
      tx: Transaction,
      leeway?: rpc.Server.ResourceLeeway
    ): Promise<rpc.Api.SimulateTransactionResponse> {
      simulateCalls.push(tx);
      simulateLeeway.push(leeway);
      return contractSimulation(
        options.simulation ?? "ok",
        options.simulatedAuth ?? [],
        options.simulatedResourceFee ?? "12345"
      );
    },
  };
}

export function fakeSupplyPosition(
  overrides: Partial<BlendSupplyPosition> = {}
): BlendSupplyPosition {
  return {
    protocol: "blend",
    positionType: "supply",
    contractAddress: POSITION_CONTRACT,
    assetAddress: OTHER_CONTRACT,
    bTokenAmount: "1000000000",
    usdValue: null,
    ...overrides,
  };
}
