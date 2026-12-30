/**
 * The Soroban token round: one plain `transfer(account, destination, balance)` per token the user
 * chose to send as-is, simulated, assembled, and refused by name whenever its shape is anything
 * other than that one call under the account's own credentials.
 */
import { callOf, onlyOperation } from "../support/xdr-edit";
import { describe, expect, test } from "bun:test";
import {
  Address,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import type { AccountState } from "@lumenwipe/types";
import {
  TokenTransferBlockedError,
  buildTokenTransferRound,
} from "@/lib/close-api/token-transfer-round";
import { AccountStateChangedError } from "@/lib/utils/errors";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { contractSimulation } from "./fixtures/fake-exit-adapter";
import { getFeeStatsAt } from "../support/rpc-fixtures";
import { MAX_SOROBAN_INCLUSION_FEE_STROOPS } from "@/config/constants";

const SOURCE = Keypair.random().publicKey();
const DEST = Keypair.random().publicKey();
const TOKEN_A = Address.contract(Buffer.alloc(32, 1)).toString();
const TOKEN_B = Address.contract(Buffer.alloc(32, 2)).toString();
const OTHER = Address.contract(Buffer.alloc(32, 9)).toString();
const OTHER_DEST = Keypair.random().publicKey();

function account(
  tokens: Array<{ contract: string; balance: string; symbol?: string }>
): AccountState {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "100",
    nativeBalanceLumens: "5.0000000",
    dataEntries: [],
    signers: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }],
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
    sorobanTokens: {
      tokens: tokens.map((t) => ({
        contract: t.contract,
        balance: t.balance,
        symbol: t.symbol ?? "TKN",
        decimals: 7,
        sources: ["list"],
      })),
      unreadable: [],
      coverage: [],
      eventsScanned: null,
      warnings: [],
    },
  };
}

function calledFunction(tx: Transaction): { contract: string; fn: string; args: xdr.ScVal[] } {
  const call = callOf(onlyOperation(tx));
  return {
    contract: Address.fromScAddress(call.contractAddress).toString(),
    fn: call.functionName.toString(),
    args: call.args,
  };
}

interface AuthShape {
  /** The token's transfer under the account's own credentials, as a well-behaved token asks. */
  nested?: boolean;
  addressCredentials?: boolean;
  otherFunction?: string;
  otherContract?: string;
}

function authEntry(token: string, args: xdr.ScVal[], shape: AuthShape = {}): string {
  const fn = (contract: string, name: string, a: xdr.ScVal[]): xdr.SorobanAuthorizedFunction =>
    xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contract).toScAddress(),
        functionName: name,
        args: a,
      })
    );
  const credentials = shape.addressCredentials
    ? xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: new Address(SOURCE).toScAddress(),
          nonce: 1n,
          signatureExpirationLedger: 1,
          signature: xdr.ScVal.scvVoid(),
        })
      )
    : xdr.SorobanCredentials.sorobanCredentialsSourceAccount();
  return new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: fn(shape.otherContract ?? token, shape.otherFunction ?? "transfer", args),
      subInvocations: shape.nested
        ? [
            new xdr.SorobanAuthorizedInvocation({
              function: fn(OTHER, "transfer", []),
              subInvocations: [],
            }),
          ]
        : [],
    }),
  }).toXDR("base64");
}

interface FakeOptions {
  balances: Record<string, bigint>;
  /** How the token's `transfer` simulates: the auth it asks for, or a failure. */
  transfer?: { auth?: AuthShape; mode?: "ok" | "error" | "restore"; minResourceFee?: string };
  getFeeStats?: rpc.Server["getFeeStats"];
}

function fakeRpc(options: FakeOptions): {
  getFeeStats: rpc.Server["getFeeStats"];
  simulateTransaction: rpc.Server["simulateTransaction"];
  simulated: Array<{ contract: string; fn: string }>;
} {
  const simulated: Array<{ contract: string; fn: string }> = [];
  return {
    simulated,
    getFeeStats: options.getFeeStats ?? getFeeStatsAt(),
    async simulateTransaction(tx) {
      const call = calledFunction(tx as Transaction);
      simulated.push({ contract: call.contract, fn: call.fn });
      if (call.fn === "balance") {
        const balance = options.balances[call.contract];
        if (balance === undefined) return contractSimulation("error", [], "0");
        return contractSimulation(
          "ok",
          [],
          "100",
          // A hostile or exotic token may answer with a u128 past what a transfer can carry.
          nativeToScVal(balance, {
            type: balance > 2n ** 127n - 1n ? "u128" : "i128",
          })
        );
      }
      if (call.fn === "transfer") {
        const t = options.transfer ?? {};
        return contractSimulation(
          t.mode ?? "ok",
          [authEntry(call.contract, call.args, t.auth ?? {})],
          t.minResourceFee ?? "1000"
        );
      }
      return contractSimulation("error", [], "0");
    },
  };
}

const build = (
  state: AccountState,
  dispositions: Record<string, "transfer" | "leave" | "convert">,
  destinations: Record<string, string>,
  options: FakeOptions
) =>
  buildTokenTransferRound(state, dispositions, destinations, "testnet", "100", 5_000, {
    rpc: fakeRpc(options),
  });

describe("the Soroban token transfer round", () => {
  test("builds one plain transfer of the live balance to the chosen account, ready to verify and sign", async () => {
    const round = await build(
      account([{ contract: TOKEN_A, balance: "500", symbol: "XTAR" }]),
      { [TOKEN_A]: "transfer" },
      { [TOKEN_A]: DEST },
      { balances: { [TOKEN_A]: 700n } } // grew since the analysis: the live figure wins
    );
    expect(round).not.toBeNull();
    const tx = TransactionBuilder.fromXDR(round!.transaction.xdr, Networks.TESTNET) as Transaction;
    const call = calledFunction(tx);
    expect(call.contract).toBe(TOKEN_A);
    expect(call.fn).toBe("transfer");
    expect(Address.fromScVal(call.args[0]!).toString()).toBe(SOURCE);
    expect(Address.fromScVal(call.args[1]!).toString()).toBe(DEST);
    expect(round!.transaction.covers).toEqual(["HANDLE_ASSETS"]);
    expect(round!.transaction.sourceSequence).toBe("100");
    expect(round!.remainingSteps).toBe(0);
    const op = round!.transaction.intent.operations[0]!;
    expect(op.type).toBe("invoke_host_function");
    if (op.type === "invoke_host_function") {
      expect(op.args).toEqual([SOURCE, DEST, "700"]);
      expect(op.authDepth).toBe(0);
      expect(op.authorizesBeyondSelf).toBe(false);
      expect(op.accountsReferenced.sort()).toEqual([SOURCE, DEST].sort());
      expect(op.contractsReferenced).toEqual([TOKEN_A]);
    }
    // 700 base units at 7 decimals, rendered the way the plan step renders it.
    expect(round!.transaction.intent.summary).toContain("Send 0.00007 XTAR to");
  });

  test("bids the inclusion fee the network's fee stats price, on top of the simulated resource fee", async () => {
    const round = await build(
      account([{ contract: TOKEN_A, balance: "5", symbol: "XTAR" }]),
      { [TOKEN_A]: "transfer" },
      { [TOKEN_A]: DEST },
      { balances: { [TOKEN_A]: 5n }, getFeeStats: getFeeStatsAt("200") }
    );
    const tx = TransactionBuilder.fromXDR(round!.transaction.xdr, Networks.TESTNET);
    expect(tx.fee).toBe(String(1000 + 400));
  });

  test("a fee surge above the cap refuses the transfer by name, with nothing built", async () => {
    const options: FakeOptions = {
      balances: { [TOKEN_A]: 5n },
      getFeeStats: getFeeStatsAt(String(MAX_SOROBAN_INCLUSION_FEE_STROOPS)),
    };
    const rpc = fakeRpc(options);
    const attempt = buildTokenTransferRound(
      account([{ contract: TOKEN_A, balance: "5" }]),
      { [TOKEN_A]: "transfer" },
      { [TOKEN_A]: DEST },
      "testnet",
      "100",
      5_000,
      { rpc }
    );
    await expect(attempt).rejects.toMatchObject({
      code: "soroban_token_transfer_failed",
      message: expect.stringMatching(/fees are surging/),
    });
    expect(rpc.simulated.map((c) => c.fn)).toEqual(["balance"]);
  });

  test("one token per round, in a stable order, and one read as empty is skipped for the next", async () => {
    const holding = (a: string, b: string) =>
      account([
        { contract: TOKEN_B, balance: b },
        { contract: TOKEN_A, balance: a },
      ]);
    const first = await build(
      holding("5", "5"),
      { [TOKEN_A]: "transfer", [TOKEN_B]: "transfer" },
      { [TOKEN_A]: DEST, [TOKEN_B]: DEST },
      { balances: { [TOKEN_A]: 5n, [TOKEN_B]: 5n } }
    );
    expect(
      calledFunction(
        TransactionBuilder.fromXDR(first!.transaction.xdr, Networks.TESTNET) as Transaction
      ).contract
    ).toBe([TOKEN_A, TOKEN_B].sort()[0]);
    expect(first!.remainingSteps).toBe(1);

    // The next round reads the first token as empty and moves straight to the second.
    const [moved, next] = [TOKEN_A, TOKEN_B].sort();
    const second = await build(
      moved === TOKEN_A ? holding("0", "5") : holding("5", "0"),
      { [TOKEN_A]: "transfer", [TOKEN_B]: "transfer" },
      { [TOKEN_A]: DEST, [TOKEN_B]: DEST },
      { balances: { [moved!]: 0n, [next!]: 5n } }
    );
    expect(
      calledFunction(
        TransactionBuilder.fromXDR(second!.transaction.xdr, Networks.TESTNET) as Transaction
      ).contract
    ).toBe(next);
    expect(second!.remainingSteps).toBe(0);

    // Both gone: nothing left for this round.
    const done = await build(
      holding("0", "0"),
      { [TOKEN_A]: "transfer", [TOKEN_B]: "transfer" },
      { [TOKEN_A]: DEST, [TOKEN_B]: DEST },
      { balances: { [TOKEN_A]: 0n, [TOKEN_B]: 0n } }
    );
    expect(done).toBeNull();
  });

  test("a token that was held when the account was read and is gone now is a change of state", async () => {
    const [first, second] = [TOKEN_A, TOKEN_B].sort() as [string, string];
    for (const other of [0n, 5n]) {
      const attempt = build(
        account([
          { contract: first, balance: "5" },
          { contract: second, balance: "5" },
        ]),
        { [first]: "transfer", [second]: "transfer" },
        { [first]: DEST, [second]: DEST },
        { balances: { [first]: 0n, [second]: other } }
      );
      await expect(attempt).rejects.toBeInstanceOf(AccountStateChangedError);
    }
  });

  test("tokens left on record, or chosen for conversion, are not this round's business", async () => {
    const round = await build(
      account([
        { contract: TOKEN_A, balance: "5" },
        { contract: TOKEN_B, balance: "5" },
      ]),
      { [TOKEN_A]: "leave", [TOKEN_B]: "convert" },
      {},
      { balances: { [TOKEN_A]: 5n, [TOKEN_B]: 5n } }
    );
    expect(round).toBeNull();
  });

  test("a transfer with no destination is refused by name, never defaulted", async () => {
    const promise = build(
      account([{ contract: TOKEN_A, balance: "5" }]),
      { [TOKEN_A]: "transfer" },
      {},
      { balances: { [TOKEN_A]: 5n } }
    );
    await expect(promise).rejects.toBeInstanceOf(TokenTransferBlockedError);
    await expect(promise).rejects.toMatchObject({ code: "transfer_destination_missing" });
  });

  test("a token that will not report its balance stops the build: the user chose to keep that value", async () => {
    const promise = build(
      account([{ contract: TOKEN_A, balance: "5" }]),
      { [TOKEN_A]: "transfer" },
      { [TOKEN_A]: DEST },
      { balances: {} }
    );
    await expect(promise).rejects.toMatchObject({ code: "soroban_token_unreadable" });
  });

  test("a transfer the ledger refuses in simulation, or one needing a restore, is a plain-language stop", async () => {
    const refused = build(
      account([{ contract: TOKEN_A, balance: "5" }]),
      { [TOKEN_A]: "transfer" },
      { [TOKEN_A]: DEST },
      { balances: { [TOKEN_A]: 5n }, transfer: { mode: "error" } }
    );
    await expect(refused).rejects.toMatchObject({ code: "soroban_token_transfer_failed" });
    const archived = build(
      account([{ contract: TOKEN_A, balance: "5" }]),
      { [TOKEN_A]: "transfer" },
      { [TOKEN_A]: DEST },
      { balances: { [TOKEN_A]: 5n }, transfer: { mode: "restore" } }
    );
    await expect(archived).rejects.toMatchObject({ code: "soroban_token_needs_restore" });
  });

  test("a token whose transfer asks the account to authorize anything else is refused, not signed", async () => {
    const cases: Array<[AuthShape, RegExp]> = [
      [{ nested: true }, /nested call/],
      [{ addressCredentials: true }, /credentials other than the account's own/],
      [{ otherFunction: "approve" }, /other than this transfer/],
      [{ otherContract: OTHER }, /other than this transfer/],
    ];
    for (const [auth, message] of cases) {
      const promise = build(
        account([{ contract: TOKEN_A, balance: "5" }]),
        { [TOKEN_A]: "transfer" },
        { [TOKEN_A]: DEST },
        { balances: { [TOKEN_A]: 5n }, transfer: { auth } }
      );
      await expect(promise).rejects.toMatchObject({ code: "soroban_token_transfer_unsafe" });
      await expect(promise).rejects.toThrow(message);
    }
  });

  test("a fee beyond what a transfer can need is refused", async () => {
    const promise = build(
      account([{ contract: TOKEN_A, balance: "5" }]),
      { [TOKEN_A]: "transfer" },
      { [TOKEN_A]: DEST },
      { balances: { [TOKEN_A]: 5n }, transfer: { minResourceFee: "60000000" } }
    );
    await expect(promise).rejects.toMatchObject({ code: "soroban_token_transfer_unsafe" });
    await expect(promise).rejects.toThrow(/fee exceeds/);
  });

  test("an answered token missing from a read that fell short stops the close; missing from a clean read, it has moved", async () => {
    const withWarning = account([]);
    withWarning.sorobanTokens!.warnings = [{ code: "soroban_tokens_partial", message: "x" }];
    await expect(
      build(withWarning, { [TOKEN_A]: "transfer" }, { [TOKEN_A]: DEST }, { balances: {} })
    ).rejects.toMatchObject({ code: "soroban_token_unreadable" });

    const unreadable = account([]);
    unreadable.sorobanTokens!.unreadable = [TOKEN_A];
    await expect(
      build(unreadable, { [TOKEN_A]: "transfer" }, { [TOKEN_A]: DEST }, { balances: {} })
    ).rejects.toMatchObject({ code: "soroban_token_unreadable" });

    const noRead = account([]);
    delete (noRead as { sorobanTokens?: unknown }).sorobanTokens;
    await expect(
      build(noRead, { [TOKEN_A]: "transfer" }, { [TOKEN_A]: DEST }, { balances: {} })
    ).rejects.toMatchObject({ code: "soroban_token_unreadable" });

    // A clean read that simply no longer lists the token: its balance is zero, it was moved.
    await expect(
      build(account([]), { [TOKEN_A]: "transfer" }, { [TOKEN_A]: DEST }, { balances: {} })
    ).resolves.toBeNull();
  });

  test("a balance beyond what an i128 transfer can carry is refused by name, not a crash", async () => {
    await expect(
      build(
        account([{ contract: TOKEN_A, balance: "5" }]),
        { [TOKEN_A]: "transfer" },
        { [TOKEN_A]: DEST },
        { balances: { [TOKEN_A]: 2n ** 127n } }
      )
    ).rejects.toMatchObject({ code: "soroban_token_unreadable" });
  });

  test("an authorization entry whose arguments differ from the call, or no entry at all, is refused", async () => {
    const rpcNoAuth = fakeRpc({ balances: { [TOKEN_A]: 5n } });
    const original = rpcNoAuth.simulateTransaction.bind(rpcNoAuth);
    rpcNoAuth.simulateTransaction = (async (tx) => {
      const call = calledFunction(tx as Transaction);
      if (call.fn === "transfer") return contractSimulation("ok", [], "1000");
      return original(tx);
    }) as typeof rpcNoAuth.simulateTransaction;
    await expect(
      buildTokenTransferRound(
        account([{ contract: TOKEN_A, balance: "5" }]),
        { [TOKEN_A]: "transfer" },
        { [TOKEN_A]: DEST },
        "testnet",
        "100",
        5_000,
        { rpc: rpcNoAuth }
      )
    ).rejects.toThrow(/no authorization/);

    const rpcOtherArgs = fakeRpc({ balances: { [TOKEN_A]: 5n } });
    const orig2 = rpcOtherArgs.simulateTransaction.bind(rpcOtherArgs);
    rpcOtherArgs.simulateTransaction = (async (tx) => {
      const call = calledFunction(tx as Transaction);
      if (call.fn === "transfer") {
        const swapped = [call.args[0]!, new Address(OTHER_DEST).toScVal(), call.args[2]!];
        return contractSimulation("ok", [authEntry(TOKEN_A, swapped)], "1000");
      }
      return orig2(tx);
    }) as typeof rpcOtherArgs.simulateTransaction;
    await expect(
      buildTokenTransferRound(
        account([{ contract: TOKEN_A, balance: "5" }]),
        { [TOKEN_A]: "transfer" },
        { [TOKEN_A]: DEST },
        "testnet",
        "100",
        5_000,
        { rpc: rpcOtherArgs }
      )
    ).rejects.toThrow(/different arguments/);
  });
});
