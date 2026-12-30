import {
  Account,
  Address,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { spyOn } from "bun:test";
import { HttpException } from "@nestjs/common";
import { AccountController } from "@/account/account.controller";
import {
  MAX_SOROBAN_EXIT_FEE_STROOPS,
  MAX_SOROBAN_INCLUSION_FEE_STROOPS,
} from "@/config/constants";
import * as resolveModule from "@/lib/defi-positions/resolve-defi-positions";
import type { ResolveDefiPositionsDeps } from "@/lib/defi-positions/resolve-defi-positions";
import * as accountStateModule from "@/lib/stellar/account-state";
import { readAccountStateFrom } from "@/lib/stellar/account-state";
import * as allowancesModule from "@/lib/stellar/allowances";
import {
  discoverAllowances,
  MAX_CANDIDATES as MAX_ALLOWANCE_CANDIDATES,
} from "@/lib/stellar/allowances";
import { TruncatedCollectionError } from "@/lib/stellar/horizon-http";
import * as pathFindingModule from "@/lib/stellar/path-finding";
import * as rpcModule from "@/lib/stellar/rpc";
import {
  discoverSorobanTokens,
  MAX_CANDIDATES as MAX_TOKEN_CANDIDATES,
} from "@/lib/stellar/soroban-tokens";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import {
  AccountNotFoundError,
  AccountStateChangedError,
  UnusableProviderResponseError,
} from "@/lib/utils/errors";
import { emptyDefiPositionsResult } from "../../unit/fixtures/defi-positions";
import { contractSimulation } from "../../unit/fixtures/fake-exit-adapter";
import {
  fakeAllowancesDeps,
  indexerInvocation,
  indexerOperationsBody,
  OWNER as ALLOWANCE_OWNER,
} from "../../unit/fixtures/fake-allowances";
import { ACCOUNT as TOKEN_ACCOUNT, fakeSorobanDeps } from "../../unit/fixtures/fake-soroban-tokens";
import { fakeFetch } from "../fetch";
import { getFeeStatsAt } from "../rpc-fixtures";

/** Deterministic addresses: messages quote shortened addresses, so random keys would not record. */
const account = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const contract = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();

const OWNER = account(51);
const OTHER_ACCOUNT = account(52);
const TOKEN = contract(53);
const SPENDER = contract(54);
const OTHER = contract(55);

interface Restorable {
  mockRestore: () => void;
}

async function withMocks<T>(install: () => Restorable[], run: () => Promise<T>): Promise<T> {
  const mocks = install();
  try {
    return await run();
  } finally {
    for (const m of mocks) m.mockRestore();
  }
}

/** A refusal as the route answers it: its status and its envelope. */
async function refusal(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (e) {
    if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
    throw e;
  }
  throw new Error("expected a refusal");
}

const controller = (): AccountController => new AccountController();

function accountReadFailing(error: unknown): Promise<unknown> {
  return withMocks(
    () => [spyOn(accountStateModule, "getAccountState").mockRejectedValue(error)],
    () => refusal(() => controller().account("testnet", OWNER))
  );
}

// ─── revoke ─────────────────────────────────────────────────────────────────

function contractFn(
  target: string,
  name: string,
  args: xdr.ScVal[]
): xdr.SorobanAuthorizedFunction {
  return xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
    new xdr.InvokeContractArgs({
      contractAddress: new Address(target).toScAddress(),
      functionName: name,
      args,
    })
  );
}

function sourceAuth(fn: xdr.SorobanAuthorizedFunction, nested = false): string {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: fn,
      subInvocations: nested
        ? [new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: [] })]
        : [],
    }),
  }).toXDR("base64");
}

const approveArgs = (from = OWNER, spender = SPENDER, amount = 0n): xdr.ScVal[] => [
  new Address(from).toScVal(),
  new Address(spender).toScVal(),
  nativeToScVal(amount, { type: "i128" }),
  nativeToScVal(0, { type: "u32" }),
];

const PLAIN_AUTH = sourceAuth(contractFn(TOKEN, "approve", approveArgs()));

function addressCredentialsAuth(): string {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(OWNER).toScAddress(),
        nonce: xdr.Int64.fromString("1"),
        signatureExpirationLedger: 1,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: contractFn(TOKEN, "approve", approveArgs()),
      subInvocations: [],
    }),
  }).toXDR("base64");
}

function createContractAuth(): string {
  return sourceAuth(
    xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractHostFn(
      new xdr.CreateContractArgs({
        contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
          new xdr.ContractIdPreimageFromAddress({
            address: new Address(OWNER).toScAddress(),
            salt: Buffer.alloc(32, 1),
          })
        ),
        executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 2)),
      })
    )
  );
}

interface RevokeWorld {
  mode?: "ok" | "error" | "restore";
  auth?: string[];
  minResourceFee?: string;
  accountMissing?: boolean;
  getAccountThrows?: string;
  fee?: string;
}

function revokeRpc(
  world: RevokeWorld
): Pick<rpc.Server, "getAccount" | "getFeeStats" | "simulateTransaction"> {
  return {
    getFeeStats: getFeeStatsAt(world.fee),
    async getAccount(address: string) {
      if (world.accountMissing) throw new Error(`Account not found: ${address}`);
      if (world.getAccountThrows) throw new Error(world.getAccountThrows);
      return new Account(address, "100") as unknown as Awaited<
        ReturnType<rpc.Server["getAccount"]>
      >;
    },
    async simulateTransaction() {
      return contractSimulation(
        world.mode ?? "ok",
        world.auth ?? [PLAIN_AUTH],
        world.minResourceFee ?? "1000"
      );
    },
  };
}

function revoke(world: RevokeWorld): Promise<unknown> {
  return withMocks(
    () => [
      spyOn(rpcModule, "getRpcServer").mockReturnValue(
        revokeRpc(world) as unknown as ReturnType<typeof rpcModule.getRpcServer>
      ),
    ],
    () =>
      refusal(() =>
        controller().revokeAllowance("testnet", { owner: OWNER, token: TOKEN, spender: SPENDER })
      )
  );
}

function shapedTx(ops: xdr.Operation[]): Transaction {
  const builder = new TransactionBuilder(new Account(OWNER, "100"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  });
  for (const op of ops) builder.addOperation(op);
  return builder.setTimeout(0).build();
}

function invoke(
  target: string,
  name: string,
  args: xdr.ScVal[],
  auth: string[] = [PLAIN_AUTH]
): xdr.Operation {
  return Operation.invokeHostFunction({
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(target).toScAddress(),
        functionName: name,
        args,
      })
    ),
    auth: auth.map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, "base64")),
  });
}

/** A revocation whose assembled transaction is `tx`: the shape checks the builder's own output
 *  never trips, reached by handing them a transaction of another shape. */
function revokeAssembledAs(tx: () => Transaction): Promise<unknown> {
  return withMocks(
    () => [
      spyOn(rpc, "assembleTransaction").mockImplementation((() => ({
        build: tx,
      })) as unknown as typeof rpc.assembleTransaction),
    ],
    () => revoke({})
  );
}

const REVOKE_SHAPES: Record<string, () => Transaction> = {
  twoOperations: () =>
    shapedTx([invoke(TOKEN, "approve", approveArgs()), invoke(TOKEN, "approve", approveArgs())]),
  notInvocation: () => shapedTx([Operation.bumpSequence({ bumpTo: "200" })]),
  notContractCall: () => shapedTx([Operation.uploadContractWasm({ wasm: Buffer.alloc(8, 1) })]),
  otherContract: () => shapedTx([invoke(OTHER, "approve", approveArgs())]),
  notApprove: () => shapedTx([invoke(TOKEN, "transfer", approveArgs())]),
  argumentCount: () => shapedTx([invoke(TOKEN, "approve", approveArgs().slice(0, 3))]),
  fromOther: () => shapedTx([invoke(TOKEN, "approve", approveArgs(OTHER_ACCOUNT))]),
  spenderOther: () => shapedTx([invoke(TOKEN, "approve", approveArgs(OWNER, OTHER))]),
  amountNonZero: () => shapedTx([invoke(TOKEN, "approve", approveArgs(OWNER, SPENDER, 5n))]),
  noAuthorization: () => shapedTx([invoke(TOKEN, "approve", approveArgs(), [])]),
};

const REVOKE_AUTH: Record<string, () => string[]> = {
  addressCredentials: () => [addressCredentialsAuth()],
  nestedCall: () => [sourceAuth(contractFn(TOKEN, "approve", approveArgs()), true)],
  notContractFn: () => [createContractAuth()],
  otherFunction: () => [sourceAuth(contractFn(TOKEN, "transfer", approveArgs()))],
  otherAuthContract: () => [sourceAuth(contractFn(OTHER, "approve", approveArgs()))],
  differentArguments: () => [sourceAuth(contractFn(TOKEN, "approve", approveArgs(OWNER, OTHER)))],
};

const REVOKE_SCENARIOS: Record<string, () => unknown> = {
  "account.revoke.invalidOwner": () =>
    refusal(() =>
      controller().revokeAllowance("testnet", { owner: "nope", token: TOKEN, spender: SPENDER })
    ),
  "account.revoke.contractOwner": () =>
    refusal(() =>
      controller().revokeAllowance("testnet", { owner: TOKEN, token: TOKEN, spender: SPENDER })
    ),
  "account.revoke.invalidToken": () =>
    refusal(() =>
      controller().revokeAllowance("testnet", { owner: OWNER, token: "nope", spender: SPENDER })
    ),
  "account.revoke.invalidSpender": () =>
    refusal(() =>
      controller().revokeAllowance("testnet", { owner: OWNER, token: TOKEN, spender: "nope" })
    ),
  "account.revoke.ownerNotFound": () => revoke({ accountMissing: true }),
  "account.revoke.unexpected": () => revoke({ getAccountThrows: "socket hang up" }),
  "account.revoke.feeSurge": () => revoke({ fee: String(MAX_SOROBAN_INCLUSION_FEE_STROOPS) }),
  "account.revoke.needsRestore": () => revoke({ mode: "restore" }),
  "account.revoke.simulationFailed": () => revoke({ mode: "error" }),
  "account.revoke.unsafe.feeTooHigh": () =>
    revoke({ minResourceFee: String(MAX_SOROBAN_EXIT_FEE_STROOPS.testnet + 1) }),
  ...Object.fromEntries(
    Object.entries(REVOKE_AUTH).map(([name, auth]) => [
      `account.revoke.unsafe.${name}`,
      () => revoke({ auth: auth() }),
    ])
  ),
  ...Object.fromEntries(
    Object.entries(REVOKE_SHAPES).map(([name, tx]) => [
      `account.revoke.unsafe.${name}`,
      () => revokeAssembledAs(tx),
    ])
  ),
};

// ─── account read ───────────────────────────────────────────────────────────

const UPSTREAM_KINDS = ["rate_limited", "timeout", "unavailable", "bad_response"] as const;

const READ_SCENARIOS: Record<string, () => unknown> = {
  "account.read.invalidTokens": () =>
    refusal(() => controller().account("testnet", OWNER, "not-a-contract")),
  "account.read.notFound": () => accountReadFailing(new AccountNotFoundError(OWNER)),
  "account.read.tooLarge": () =>
    accountReadFailing(
      new TruncatedCollectionError("This account has more than 10000 entries in /offers.")
    ),
  "account.read.stateChanged": () =>
    accountReadFailing(new AccountStateChangedError("account reads spanned ledgers 100 to 110")),
  "account.read.providerUnusable": () =>
    accountReadFailing(new UnusableProviderResponseError(OWNER, ["sequence", "balances"])),
  "account.read.upstream": async () => {
    const out: unknown[] = [];
    for (const kind of UPSTREAM_KINDS) {
      out.push(await accountReadFailing(new UpstreamError(kind, "horizon")));
    }
    return out;
  },
  "account.read.unexpected": () => accountReadFailing(new Error("boom")),
};

const NO_DEFI: ResolveDefiPositionsDeps = {
  octopos: { baseUrl: "" },
  directRead: { registryEntries: [] },
};

const HORIZON = {
  baseUrl: "https://horizon.example",
  fetch: fakeFetch(async (url) => {
    const body =
      url.includes("/offers") || url.includes("/claimable_balances")
        ? { _embedded: { records: [] } }
        : {
            sequence: "42",
            subentry_count: 0,
            thresholds: { low_threshold: 0, med_threshold: 1, high_threshold: 1 },
            signers: [{ key: OWNER, weight: 1, type: "ed25519_public_key" }],
            balances: [{ asset_type: "native", balance: "100.0000000" }],
            data: {},
            flags: { auth_immutable: false },
            num_sponsoring: 0,
          };
    return new Response(JSON.stringify(body), { status: 200 });
  }),
};

// ─── Soroban token warnings ─────────────────────────────────────────────────

const LATEST = 1_000_000;

const heldToken = (c: string, balance: bigint | null) => ({
  contract: c,
  balance,
  symbol: "TKN",
  decimals: 7,
});

async function tokenWarnings(
  options: Parameters<typeof fakeSorobanDeps>[0],
  tweak?: (deps: ReturnType<typeof fakeSorobanDeps>) => void
): Promise<unknown> {
  const deps = fakeSorobanDeps(options);
  tweak?.(deps);
  const result = await discoverSorobanTokens(TOKEN_ACCOUNT, "testnet", deps);
  return { coverage: result.coverage, warnings: result.warnings };
}

const TOKEN_SCENARIOS: Record<string, () => unknown> = {
  "account.tokens.scanFailed": () =>
    withMocks(
      () => [
        spyOn(resolveModule, "resolveDefiPositions").mockResolvedValue(
          emptyDefiPositionsResult(OWNER)
        ),
      ],
      async () => {
        const state = await readAccountStateFrom(OWNER, "testnet", HORIZON, NO_DEFI, {
          buildsNothing: true,
          ledgerCloseTime: () => Promise.resolve(null),
          sorobanTokensDeps: () => {
            throw new Error("no deps today");
          },
        });
        return state.sorobanTokens?.warnings;
      }
    ),
  "account.tokens.capped": () => {
    const many = Array.from({ length: MAX_TOKEN_CANDIDATES + 5 }, (_, i) => contract(100 + i));
    return tokenWarnings({
      world: {
        latestLedger: LATEST,
        tokens: many.map((c) => heldToken(c, 1n)),
        events: many.map((c) => ({ contract: c })),
      },
      listCandidates: [contract(60)],
    });
  },
  "account.tokens.instancesUnreadable": () =>
    tokenWarnings(
      { world: { tokens: [heldToken(contract(60), 1n)] }, listCandidates: [contract(60)] },
      (deps) => {
        deps.rpc.getLedgerEntries = async () => {
          throw new Error("rpc down");
        };
      }
    ),
  "account.tokens.manualIgnored": () =>
    tokenWarnings({
      world: {
        latestLedger: LATEST,
        tokens: [
          heldToken(contract(61), 1n),
          { contract: contract(62), isStellarAsset: true, balance: 9n },
        ],
      },
      manualCandidates: [contract(61), contract(63), contract(62)],
    }),
  "account.tokens.balanceUnreadable": () =>
    tokenWarnings({
      world: { tokens: [heldToken(contract(64), null), heldToken(contract(65), null)] },
      listCandidates: [contract(64), contract(65)],
    }),
  "account.tokens.sourceFailed": () =>
    tokenWarnings({
      world: {
        latestLedger: LATEST,
        tokens: [heldToken(contract(66), 3n)],
        eventsRefused: { error: "socket hang up" },
      },
      listCandidates: [contract(66)],
    }),
};

// ─── allowances ─────────────────────────────────────────────────────────────

const ALLOWANCE_TOKEN = "CCZGLAUBDKJSQK72QOZHVU7CUWKW45OZWYWCLL27AEK74U2OIBK6LXF2";
const ALLOWANCE_SPENDER = "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF";
const NOT_FOUND = { status: 404, body: { error: "not found" } };

async function allowanceWarnings(
  options: Parameters<typeof fakeAllowancesDeps>[0],
  tweak?: (deps: ReturnType<typeof fakeAllowancesDeps>) => void
): Promise<unknown> {
  const deps = fakeAllowancesDeps(options);
  tweak?.(deps);
  const result = await discoverAllowances(ALLOWANCE_OWNER, "testnet", deps);
  return { coverage: result.coverage, warnings: result.warnings };
}

const approveEvent = (spender: string, ledger: number) => ({
  token: ALLOWANCE_TOKEN,
  spender,
  ledger,
  amount: 1n,
  expirationLedger: 1_100_000,
});

const ALLOWANCE_SCENARIOS: Record<string, () => unknown> = {
  "account.allowances.readFailed": () =>
    withMocks(
      () => [spyOn(allowancesModule, "discoverAllowances").mockRejectedValue(new Error("boom"))],
      () => refusal(() => controller().allowances("testnet", OWNER))
    ),
  "account.allowances.sourcesSkipped": () => allowanceWarnings({ world: { allowances: [] } }),
  "account.allowances.eventsFailed": () =>
    allowanceWarnings({
      world: { allowances: [], events: { "996001-1000000": { error: "getEvents unavailable" } } },
    }),
  "account.allowances.eventsStoppedEarly": () =>
    allowanceWarnings({
      world: {
        allowances: [],
        events: {
          "996001-1000000": Array.from({ length: 60 }, (_, i) =>
            approveEvent(contract(150 + i), 999_000 + i)
          ),
        },
      },
    }),
  "account.allowances.indexerStoppedEarly": () => {
    let page = 0;
    return allowanceWarnings({
      world: { allowances: [] },
      indexer: (path) =>
        path === `/accounts/${ALLOWANCE_OWNER}`
          ? NOT_FOUND
          : { status: 200, body: indexerOperationsBody([], `c${page++}`) },
    });
  },
  "account.allowances.capped": () =>
    allowanceWarnings({
      world: { allowances: [] },
      indexer: () => ({
        status: 200,
        body: indexerOperationsBody(
          Array.from({ length: MAX_ALLOWANCE_CANDIDATES + 5 }, (_, i) =>
            indexerInvocation(contract(100 + i), "approve", [
              ALLOWANCE_OWNER,
              ALLOWANCE_SPENDER,
              "1",
              "2000000",
            ])
          ),
          null
        ),
      }),
    }),
  "account.allowances.unreadable": () =>
    allowanceWarnings(
      {
        world: {
          allowances: [{ token: ALLOWANCE_TOKEN, spender: ALLOWANCE_SPENDER, amount: 5n }],
          events: { "996001-1000000": [approveEvent(ALLOWANCE_SPENDER, 999_000)] },
        },
      },
      (deps) => {
        deps.rpc.simulateTransaction = async () => {
          throw new Error("simulation refused");
        };
      }
    ),
};

// ─── paths ──────────────────────────────────────────────────────────────────

const PATH_SCENARIOS: Record<string, () => unknown> = {
  "account.paths.missing": () => refusal(() => controller().paths("testnet", "native")),
  "account.paths.unavailable": async () => {
    const out: unknown[] = [];
    for (const kind of UPSTREAM_KINDS) {
      out.push(
        await withMocks(
          () => [
            spyOn(pathFindingModule, "fetchConversionPath").mockResolvedValue({
              kind: "unavailable",
              error: new UpstreamError(kind, "paths"),
            }),
          ],
          () => refusal(() => controller().paths("testnet", "native", "1"))
        )
      );
    }
    return out;
  },
  "account.paths.failed": () =>
    withMocks(
      () => [spyOn(pathFindingModule, "fetchConversionPath").mockRejectedValue(new Error("boom"))],
      () => refusal(() => controller().paths("testnet", "native", "1"))
    ),
};

/**
 * Every text the account routes write: the account read's refusals and its Soroban token
 * warnings, the allowance read's warnings, every refusal of a revocation (each check it can fail
 * named inside its sentence), and the path lookup's refusals.
 */
export const ACCOUNT_TEXT_SCENARIOS: Record<string, () => unknown> = {
  ...READ_SCENARIOS,
  ...TOKEN_SCENARIOS,
  ...ALLOWANCE_SCENARIOS,
  ...REVOKE_SCENARIOS,
  ...PATH_SCENARIOS,
};
