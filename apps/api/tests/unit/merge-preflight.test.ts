import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Keypair } from "@stellar/stellar-sdk";
import { HttpException } from "@nestjs/common";
import type { AccountState } from "@lumenwipe/types";
import registryJson from "@/config/exchange-registry.json";
import type { CloseController } from "@/close/close.controller";
import { closeControllerWith, inertStats } from "../support/close-controller";
import {
  DestinationReadError,
  LedgerReadError,
  remainingTransactionBound,
  sequenceLimit,
  startMergePreflight,
  type MergePreflightDeps,
} from "@/lib/close-api/merge-preflight";
import { mapDomainError, PLAN_ERRORS, TRANSACTION_ERRORS } from "@/lib/close-api/domain-errors";
import { DESTINATION_ACK_CHOICE, destinationDecisionId } from "@/lib/close-api/decisions";
import { buildAccountPlan } from "@/lib/close-api/account-plan";
import * as readAccountModule from "@/lib/close-api/read-account";
import * as accountStateModule from "@/lib/stellar/account-state";
import * as rpcModule from "@/lib/stellar/rpc";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { stubIssuance } from "./fixtures/issuance";
import { stubLedgerConfirmation } from "./fixtures/ledger-confirmation";
import { ALL_ON } from "@/config/kill-switches";
import { fakeRpcServer } from "../support/rpc-server";
import { assessMergePreflight } from "../support/round-start";
import { latestLedger } from "../support/rpc-fixtures";
import { unhandledDuring } from "../support/unhandled-rejections";
import { UpstreamError } from "@/lib/stellar/upstream-client";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const EXCHANGE = registryJson.entries[0]!.address;
const LEDGER = 1000;
const LIMIT = sequenceLimit(LEDGER);

function state(over: Partial<AccountState> = {}): AccountState {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "1",
    nativeBalanceLumens: "5.0000000",
    dataEntries: [],
    signers: [],
    thresholds: { low: 0, med: 1, high: 1 },
    numSubEntries: 0,
    numSponsoring: 0,
    sponsoredBy: null,
    authImmutable: false,
    trustlines: [],
    openOffers: [],
    poolShares: [],
    claimableBalances: [],
    subEntryMismatch: false,
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
    defiPositions: emptyDefiPositionsResult(SOURCE),
    defiPositionsWarnings: [],
    ...over,
  };
}

const withData = (count: number): Pick<AccountState, "dataEntries"> => ({
  dataEntries: Array.from({ length: count }, (_, i) => ({ key: `k${i}`, value: "" })),
});

function deps(over: Partial<MergePreflightDeps> = {}): MergePreflightDeps & {
  reads: string[];
} {
  const reads: string[] = [];
  return {
    reads,
    accountExists: async (address) => {
      reads.push(address);
      return true;
    },
    latestLedger: async () => LEDGER,
    mediator: () => "",
    feeAccount: () => null,
    ...over,
  };
}

const seq = (n: bigint): string => (LIMIT + n).toString();
const FAR = seq(5n << 32n);

afterEach(() => {
  mock.restore();
});

describe("sequence headroom", () => {
  test("an account created in the newest closed ledger is not refused", async () => {
    const created = (BigInt(LEDGER) << 32n).toString();
    const p = await assessMergePreflight(state({ sequence: created }), DEST, "testnet", deps());
    expect(p).toEqual([]);
  });

  test("the bound is the starting sequence of the ledger after the newest closed one", async () => {
    const next = BigInt(LEDGER + 1) << 32n;
    const at = await assessMergePreflight(
      state({ sequence: (next - 1n).toString() }),
      DEST,
      "testnet",
      deps()
    );
    expect(at.map((p) => p.code)).toEqual(["source_sequence_too_far"]);
    const below = await assessMergePreflight(
      state({ sequence: (next - 2n).toString() }),
      DEST,
      "testnet",
      deps()
    );
    expect(below).toEqual([]);
  });

  test("one transaction: exactly at the limit is refused, one below passes", async () => {
    const at = await assessMergePreflight(state({ sequence: seq(-1n) }), DEST, "testnet", deps());
    expect(at.map((p) => p.code)).toEqual(["source_sequence_too_far"]);
    const below = await assessMergePreflight(
      state({ sequence: seq(-2n) }),
      DEST,
      "testnet",
      deps()
    );
    expect(below).toEqual([]);
  });

  test("a sequence already beyond the limit is refused", async () => {
    const p = await assessMergePreflight(state({ sequence: seq(5n) }), DEST, "testnet", deps());
    expect(p.map((x) => x.code)).toEqual(["source_sequence_too_far"]);
  });

  test("a multi-round close reserves one number per transaction before the merge", async () => {
    const big = withData(150);
    expect(remainingTransactionBound(state(big), false)).toBe(2);
    const at = await assessMergePreflight(
      state({ ...big, sequence: seq(-2n) }),
      DEST,
      "testnet",
      deps()
    );
    expect(at.map((p) => p.code)).toEqual(["source_sequence_too_far"]);
    const below = await assessMergePreflight(
      state({ ...big, sequence: seq(-3n) }),
      DEST,
      "testnet",
      deps()
    );
    expect(below).toEqual([]);
  });

  test("an exchange close reserves the extra mediator transaction", async () => {
    expect(remainingTransactionBound(state(), true)).toBe(
      remainingTransactionBound(state(), false) + 1
    );
    const at = await assessMergePreflight(
      state({ sequence: seq(-2n) }),
      EXCHANGE,
      "testnet",
      deps()
    );
    expect(at.map((p) => p.code)).toEqual(["source_sequence_too_far"]);
    const below = await assessMergePreflight(
      state({ sequence: seq(-3n) }),
      EXCHANGE,
      "testnet",
      deps()
    );
    expect(below).toEqual([]);
  });

  test("a sequence more than one ledger ahead says retrying does not help", async () => {
    const [p] = await assessMergePreflight(state({ sequence: FAR }), DEST, "testnet", deps());
    expect(p!.message).toContain("too far ahead");
    expect(p!.message).toContain("Retrying does not help");
    expect(p!.message.length).toBeLessThanOrEqual(240);
  });

  test("a sequence that only waits on the next ledger asks to plan again", async () => {
    const lastOfNext = (BigInt(LEDGER + 2) << 32n) - 2n;
    for (const sequence of [seq(-1n), lastOfNext.toString()]) {
      const [p] = await assessMergePreflight(state({ sequence }), DEST, "testnet", deps());
      expect(p!.code).toBe("source_sequence_too_far");
      expect(p!.message).toContain("Plan again in a few seconds");
      expect(p!.message).not.toContain("Retrying does not help");
      expect(p!.message.length).toBeLessThanOrEqual(240);
    }
    const [beyond] = await assessMergePreflight(
      state({ sequence: (lastOfNext + 1n).toString() }),
      DEST,
      "testnet",
      deps()
    );
    expect(beyond!.message).toContain("Retrying does not help");
  });
});

describe("the ledger the headroom is judged against", () => {
  const refused = async (): Promise<number> => {
    throw new UpstreamError("rate_limited", "rpc");
  };

  test("an unreadable RPC falls back to the snapshot's ledger, bound at its limit", async () => {
    const snapshot = { snapshotLedger: LEDGER };
    const at = await assessMergePreflight(
      state({ ...snapshot, sequence: seq(-1n) }),
      DEST,
      "testnet",
      deps({ latestLedger: refused })
    );
    expect(at.map((p) => p.code)).toEqual(["source_sequence_too_far"]);
    const below = await assessMergePreflight(
      state({ ...snapshot, sequence: seq(-2n) }),
      DEST,
      "testnet",
      deps({ latestLedger: refused })
    );
    expect(below).toEqual([]);
  });

  test("an unreadable RPC with no snapshot ledger is still a ledger read failure", async () => {
    const e = await assessMergePreflight(state(), DEST, "testnet", deps({ latestLedger: refused }))
      .then(() => null)
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(LedgerReadError);
  });

  test("a snapshot ledger ahead of the RPC cannot loosen the bound", async () => {
    const p = await assessMergePreflight(
      state({ snapshotLedger: LEDGER + 5, sequence: seq(-1n) }),
      DEST,
      "testnet",
      deps()
    );
    expect(p.map((x) => x.code)).toEqual(["source_sequence_too_far"]);
  });

  test("an RPC ahead of the snapshot ledger cannot loosen the bound", async () => {
    const p = await assessMergePreflight(
      state({ snapshotLedger: LEDGER, sequence: seq(-1n) }),
      DEST,
      "testnet",
      deps({ latestLedger: async () => LEDGER + 5 })
    );
    expect(p.map((x) => x.code)).toEqual(["source_sequence_too_far"]);
  });

  test("an RPC one ledger behind the snapshot asks to plan again, and planning again passes", async () => {
    const created = {
      snapshotLedger: LEDGER + 1,
      sequence: (BigInt(LEDGER + 1) << 32n).toString(),
    };
    const [p, ...rest] = await assessMergePreflight(
      state(created),
      DEST,
      "testnet",
      deps({ latestLedger: async () => LEDGER })
    );
    expect(rest).toEqual([]);
    expect(p!.code).toBe("source_sequence_too_far");
    expect(p!.message).toContain("Plan again in a few seconds");
    const caughtUp = await assessMergePreflight(
      state(created),
      DEST,
      "testnet",
      deps({ latestLedger: async () => LEDGER + 1 })
    );
    expect(caughtUp).toEqual([]);
  });
});

describe("destination", () => {
  test("a healthy account and a funded destination raise nothing", async () => {
    const d = deps();
    expect(await assessMergePreflight(state(), DEST, "testnet", d)).toEqual([]);
    expect(d.reads).toEqual([DEST]);
  });

  test("a registry exchange is never read and never refused", async () => {
    const d = deps({
      accountExists: async () => {
        throw new Error("must not be read");
      },
    });
    expect(await assessMergePreflight(state(), EXCHANGE, "testnet", d)).toEqual([]);
  });

  test("no destination (a plan without one) checks only the sequence", async () => {
    const d = deps();
    expect(await assessMergePreflight(state(), null, "testnet", d)).toEqual([]);
    expect(d.reads).toEqual([]);
  });

  test("the destination being the source is refused without a read", async () => {
    const d = deps();
    const p = await assessMergePreflight(state(), SOURCE, "testnet", d);
    expect(p.map((x) => x.code)).toEqual(["destination_is_source"]);
    expect(d.reads).toEqual([]);
  });

  test("the mediator and the fee account are refused without a read", async () => {
    const mediator = Keypair.random().publicKey();
    const fee = Keypair.random().publicKey();
    const d = deps({ mediator: () => mediator, feeAccount: () => fee });
    expect(
      (await assessMergePreflight(state(), mediator, "testnet", d)).map((x) => x.code)
    ).toEqual(["destination_is_relay"]);
    expect((await assessMergePreflight(state(), fee, "testnet", d)).map((x) => x.code)).toEqual([
      "destination_is_fee_account",
    ]);
    expect(d.reads).toEqual([]);
  });

  test("an unfunded destination is refused", async () => {
    const p = await assessMergePreflight(
      state(),
      DEST,
      "testnet",
      deps({ accountExists: async () => false })
    );
    expect(p.map((x) => x.code)).toEqual(["destination_missing"]);
  });

  test("a failed read throws a retryable error instead of reporting the destination missing", async () => {
    const promise = assessMergePreflight(
      state(),
      DEST,
      "testnet",
      deps({
        accountExists: async () => {
          throw new Error("horizon 500");
        },
      })
    );
    await expect(promise).rejects.toBeInstanceOf(DestinationReadError);
    for (const table of [PLAN_ERRORS, TRANSACTION_ERRORS]) {
      expect(mapDomainError(table, await promise.catch((e) => e))).toMatchObject({
        code: "destination_read_failed",
        status: 503,
      });
    }
  });

  test("the read starts before the closing account is known, and only when the merge lands there", async () => {
    const mediator = Keypair.random().publicKey();
    const fee = Keypair.random().publicKey();
    const d = deps({ mediator: () => mediator, feeAccount: () => fee });
    for (const unread of [null, SOURCE, mediator, fee, EXCHANGE]) {
      startMergePreflight(SOURCE, unread, "testnet", d);
    }
    expect(d.reads).toEqual([]);
    const judge = startMergePreflight(SOURCE, DEST, "testnet", d);
    expect(d.reads).toEqual([DEST]);
    expect(await judge(state({ sequence: seq(-1n) }))).toMatchObject([
      { code: "source_sequence_too_far" },
    ]);
    expect(d.reads).toEqual([DEST]);
  });

  test("with both reads failing the ledger is the one reported, and neither goes unhandled", async () => {
    const failing = deps({
      accountExists: () => Promise.reject(new Error("horizon 500")),
      latestLedger: () => Promise.reject(new Error("rpc down")),
    });
    const unhandled = await unhandledDuring(async () => {
      await expect(
        startMergePreflight(SOURCE, DEST, "testnet", failing)(state())
      ).rejects.toBeInstanceOf(LedgerReadError);
    });
    expect(unhandled).toEqual([]);
  });

  test("every refusal message reads as plain language", async () => {
    const mediator = Keypair.random().publicKey();
    const fee = Keypair.random().publicKey();
    const d = deps({
      mediator: () => mediator,
      feeAccount: () => fee,
      accountExists: async () => false,
    });
    const all = [
      ...(await assessMergePreflight(state(), SOURCE, "testnet", d)),
      ...(await assessMergePreflight(state(), mediator, "testnet", d)),
      ...(await assessMergePreflight(state(), fee, "testnet", d)),
      ...(await assessMergePreflight(state(), DEST, "testnet", d)),
    ];
    expect(all).toHaveLength(4);
    for (const p of all) {
      expect(p.message.length).toBeLessThanOrEqual(240);
      expect(p.message).not.toMatch(/\b(tx|op)_[a-z_]+\b|Error|\(\d{3}\)/);
    }
  });
});

describe("POST close/transactions", () => {
  function controller(): CloseController {
    return closeControllerWith(inertStats());
  }

  function arrange(destination: string, opts: { exists: boolean | Error }): void {
    spyOn(readAccountModule, "readAccountState").mockResolvedValue(state());
    spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
      fakeRpcServer({
        getLatestLedger: () => Promise.resolve(latestLedger(LEDGER)),
        getLedgerEntries: () => Promise.resolve({ entries: [], latestLedger: LEDGER }),
      })
    );
    spyOn(accountStateModule, "readTrustlinesOnly").mockImplementation(async () => {
      if (opts.exists instanceof Error) throw opts.exists;
      return opts.exists ? { address: destination, trustlines: [], memoRequired: false } : null;
    });
  }

  function request(destination: string): Promise<unknown> {
    return controller().transactions("testnet", {
      source: SOURCE,
      destination,
      decisions: [{ id: destinationDecisionId(destination), choice: DESTINATION_ACK_CHOICE }],
    });
  }

  async function refusal(
    promise: Promise<unknown>
  ): Promise<{ status: number; error: { code: string } }> {
    const e = await promise.catch((err: unknown) => err);
    expect(e).toBeInstanceOf(HttpException);
    const http = e as HttpException;
    return { status: http.getStatus(), ...(http.getResponse() as { error: { code: string } }) };
  }

  test("a destination equal to the source is a 422 with no transactions", async () => {
    arrange(SOURCE, { exists: true });
    const r = await refusal(request(SOURCE));
    expect(r.status).toBe(422);
    expect(r.error.code).toBe("merge_destination_unusable");
  });

  test("an unfunded destination is a 422 with no transactions", async () => {
    arrange(DEST, { exists: false });
    const r = await refusal(request(DEST));
    expect(r.status).toBe(422);
    expect(r.error.code).toBe("merge_destination_unusable");
  });

  test("a sequence at the limit is a 422 with its own code", async () => {
    arrange(DEST, { exists: true });
    spyOn(readAccountModule, "readAccountState").mockResolvedValue(state({ sequence: seq(-1n) }));
    const r = await refusal(request(DEST));
    expect(r.status).toBe(422);
    expect(r.error.code).toBe("source_sequence_too_far");
  });

  test("a failed destination read is a retryable 503, not a missing destination", async () => {
    arrange(DEST, { exists: new Error("horizon 500") });
    const e = await request(DEST).catch((err: unknown) => err);
    expect(mapDomainError(TRANSACTION_ERRORS, e)).toMatchObject({
      code: "destination_read_failed",
      status: 503,
    });
  });
});

describe("POST close/plan", () => {
  beforeEach(() => {
    stubIssuance();
    stubLedgerConfirmation();
    stubLedgerConfirmation();
  });

  function arrange(account: AccountState, exists: boolean): void {
    spyOn(readAccountModule, "readAccountState").mockResolvedValue(account);
    spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
      fakeRpcServer({
        getLatestLedger: () => Promise.resolve(latestLedger(LEDGER)),
      })
    );
    spyOn(accountStateModule, "readTrustlinesOnly").mockImplementation(async () =>
      exists ? { address: DEST, trustlines: [], memoRequired: false } : null
    );
  }

  test("a destination equal to the source blocks the plan", async () => {
    arrange(state(), true);
    const plan = await buildAccountPlan(SOURCE, SOURCE, [], "testnet", ALL_ON);
    expect(plan.status).toBe("blocked");
    expect(plan.blockers).toContainEqual(
      expect.objectContaining({ code: "destination_is_source" })
    );
  });

  test("an unfunded destination blocks the plan", async () => {
    arrange(state(), false);
    const plan = await buildAccountPlan(SOURCE, DEST, [], "testnet", ALL_ON);
    expect(plan.status).toBe("blocked");
    expect(plan.blockers).toContainEqual(expect.objectContaining({ code: "destination_missing" }));
  });

  test("a sequence far beyond the limit blocks the plan with the real explanation", async () => {
    arrange(state({ sequence: FAR }), true);
    const plan = await buildAccountPlan(SOURCE, DEST, [], "testnet", ALL_ON);
    expect(plan.status).toBe("blocked");
    expect(plan.blockers).toContainEqual(
      expect.objectContaining({ code: "source_sequence_too_far" })
    );
  });

  test("a refused RPC ledger read still plans when the snapshot carries its ledger", async () => {
    arrange(state({ snapshotLedger: LEDGER }), true);
    spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
      fakeRpcServer({
        getLatestLedger: () => Promise.reject(new UpstreamError("rate_limited", "rpc")),
      })
    );
    const plan = await buildAccountPlan(SOURCE, null, [], "testnet", ALL_ON);
    expect(plan.blockers).toEqual([]);
  });

  test("a refused RPC ledger read with no snapshot ledger is a retryable 503", async () => {
    arrange(state(), true);
    spyOn(rpcModule, "getRpcServer").mockImplementation(() =>
      fakeRpcServer({
        getLatestLedger: () => Promise.reject(new UpstreamError("rate_limited", "rpc")),
      })
    );
    const e = await buildAccountPlan(SOURCE, null, [], "testnet", ALL_ON).catch(
      (err: unknown) => err
    );
    expect(mapDomainError(PLAN_ERRORS, e)).toMatchObject({ status: 503 });
  });

  test("a healthy account and funded destination add no blocker", async () => {
    arrange(state(), true);
    const plan = await buildAccountPlan(SOURCE, DEST, [], "testnet", ALL_ON);
    expect(plan.blockers).toEqual([]);
  });
});
