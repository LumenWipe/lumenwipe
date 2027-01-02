import { setSystemTime, spyOn } from "bun:test";
import { HttpException } from "@nestjs/common";
import {
  Account,
  Address,
  Asset,
  Contract,
  FeeBumpTransaction,
  Memo,
  Networks,
  SorobanDataBuilder,
  StrKey,
  Operation,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import type { QuoteResponse } from "@soroswap/sdk";
import type { AccountState, ClaimableBalance, ConversionPath, Trustline } from "@lumenwipe/types";
import { ALL_ON, type KillSwitches } from "@/config/kill-switches";
import * as networks from "@/config/networks";
import { CloseService } from "@/close/close.service";
import type { CloseBuilderPort, ExchangeRegistryPort } from "@/common/ports";
import {
  buildCloseTransactions,
  packCloseTransactions,
  type CloseBuildResult,
} from "@/lib/close-api/build-transactions";
import {
  AGGREGATOR_SWAP_FUNCTION,
  SWAP_FUNCTION,
  defaultTokenConversionRoundDeps,
  type TokenConversionRoundDeps,
} from "@/lib/close-api/token-conversion-round";
import { XBULL_SWAP_FUNCTION } from "@/lib/close-api/xbull-conversion-round";
import {
  DESTINATION_ACK_CHOICE,
  InvalidConversionFloorError,
  MissingConversionFloorError,
  MissingTransferDestinationError,
  UnrecognizedConversionProviderError,
  claimableBalanceDecisionId,
  destinationDecisionId,
} from "@/lib/close-api/decisions";
import { mapDomainError, TRANSACTION_ERRORS } from "@/lib/close-api/domain-errors";
import type { RoundStart } from "@/lib/close-api/round-start";
import { validateTransferDestinations } from "@/lib/close-api/transfer-destinations";
import { envelopeMemoProblem, memoRuleFor } from "@/lib/close-api/memo-rules";
import * as issuance from "@/lib/close-api/issuance-preflight";
import * as stateDrift from "@/lib/close-api/state-drift";
import * as pathFinding from "@/lib/stellar/path-finding";
import * as rpcModule from "@/lib/stellar/rpc";
import { readLiquidityPools } from "@/lib/stellar/liquidity-pools";
import { readLiveLedger } from "@/lib/stellar/live-ledger";
import { readMemoRequired } from "@/lib/stellar/memo-required";
import { registryHash } from "../registry-hash";
import {
  fetchLiveTrustlineBalance,
  filterExistingClaimableBalances,
} from "@/lib/stellar/step-engine";
import { xlmContractId, type ConversionSdk } from "@/lib/soroswap/conversion-quotes";
import { servedRegistry } from "@/lib/exchange-registry";
import { AssetRouteLostError } from "@/lib/utils/errors";
import type { StatsService } from "@/stats/stats.service";
import { emptyDefiPositionsResult } from "../../unit/fixtures/defi-positions";
import { contractSimulation } from "../../unit/fixtures/fake-exit-adapter";
import { ledgerRpcServer, mirrorSnapshot } from "../../unit/fixtures/ledger-trustlines";
import xbullFixture from "../../fixtures/xbull-strict-send-sample.json";
import { soroswapQuote } from "../quotes";
import { fakeFetch } from "../fetch";
import { assessMergePreflight, quietRound } from "../round-start";
import { getFeeStatsAt } from "../rpc-fixtures";
import { reencodeSwapArg, reencodeWithRefs } from "../xbull-conversion-test-helpers";
import { callOf, onlyOperation } from "../xdr-edit";

/** Deterministic addresses: messages quote shortened addresses, so random keys would not record. */
const account = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const contract = (n: number): string => Address.contract(Buffer.alloc(32, n)).toString();

const SOURCE = account(1);
const DEST = account(2);
const ISSUER = account(3);
const OTHER = account(4);
const COSIGNER = account(6);
const RELAY = account(7);
const FEE_ACCOUNT = account(8);
const TRANSFER_TO = account(9);
const TOKEN = contract(10);
const LEDGER_TIME = 1_800_000_000;
/** The clock every build runs on, so the transactions' time bounds, and so their XDR, record. */
const NOW_MS = 1_700_000_000_000;
const NOW = NOW_MS / 1000;
const TEXT_EXCHANGE = servedRegistry().entries.find((e) => e.memoType === "text" && !e.network)!;
const ID_EXCHANGE = servedRegistry().entries.find((e) => e.memoType === "id" && !e.network)!;
const ACK = { id: destinationDecisionId(DEST), choice: DESTINATION_ACK_CHOICE };

function trustline(code: string, amount: string, over: Partial<Trustline> = {}): Trustline {
  return {
    asset: `${code}:${ISSUER}`,
    balance: amount,
    authorized: true,
    authorization: "authorized",
    clawbackEnabled: false,
    issuer: ISSUER,
    code,
    limit: "1000000.0000000",
    ...over,
  };
}

function balance(n: number, asset: string, amount: string): ClaimableBalance {
  return {
    id: `00000000${n.toString(16).padStart(64, "0")}`,
    asset,
    amount,
    claimants: [{ destination: SOURCE, predicate: { type: "unconditional" } }],
    sponsor: null,
  };
}

function state(over: Partial<AccountState> = {}): AccountState {
  return {
    address: SOURCE,
    network: "testnet",
    sequence: "100",
    nativeBalanceLumens: "500.0000000",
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
    ledgerCloseTime: LEDGER_TIME,
    ...over,
  };
}

function tokenState(
  address: string,
  tokenBalance: string,
  over: Partial<AccountState> = {},
  symbol: string | null = "TKN"
): AccountState {
  return state({
    address,
    signers: [{ key: address, weight: 1, type: "ed25519_public_key" }],
    defiPositions: emptyDefiPositionsResult(address),
    sorobanTokens: {
      tokens: [
        {
          contract: TOKEN,
          balance: tokenBalance,
          symbol,
          decimals: symbol === null ? null : 7,
          sources: ["list"],
        },
      ],
      unreadable: [],
      coverage: [],
      eventsScanned: null,
      warnings: [],
    },
    ...over,
  });
}

// ─── the route ───────────────────────────────────────────────────────────────

const unexpected = (name: string) => (): never => {
  throw new Error(`unexpected call to ${name}`);
};

interface Route {
  build?: () => Promise<CloseBuildResult>;
  read?: () => Promise<AccountState>;
  preflight?: RoundStart["mergeProblems"];
  transfers?: CloseBuilderPort["validateTransferDestinations"];
  lookup?: ExchangeRegistryPort["lookup"];
  fresh?: boolean;
  memoRequired?: () => Promise<boolean>;
}

/** The close service the route runs, over fakes for everything but the code under record. */
function service(route: Route): CloseService {
  const stats = {
    record: async () => "counted",
    rememberBuilt: async () => undefined,
  } as unknown as StatsService;
  return new CloseService(
    stats,
    {
      readAccountState: route.read ?? (async () => state()),
      readTrustlinesOnly: unexpected("readTrustlinesOnly"),
      buildAccountPlan: unexpected("buildAccountPlan"),
      planBatch: unexpected("planBatch"),
      readMemoRequired: route.memoRequired ?? (async () => false),
    },
    {
      startRound: () => quietRound(route.preflight && { mergeProblems: route.preflight }),
      buildCloseTransactions: route.build ?? unexpected("buildCloseTransactions"),
      validateTransferDestinations: route.transfers ?? (async () => []),
    },
    { submitAndWait: unexpected("submitAndWait") },
    {
      lookup:
        route.lookup ??
        ((address) => servedRegistry().entries.find((e) => e.address === address) ?? null),
      isFresh: () => route.fresh ?? true,
      requiresMediator: () => false,
    },
    () => new Date(NOW_MS)
  );
}

/** What `close/transactions` answers: the response, or the refusal with its status. A domain
 *  error is left as the error filter maps it. */
async function respond(call: () => Promise<unknown>): Promise<unknown> {
  try {
    return { status: 200, body: await call() };
  } catch (e) {
    if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
    const mapped = mapDomainError(TRANSACTION_ERRORS, e);
    if (mapped) return mapped;
    throw e;
  }
}

function transactions(route: Route, body: Record<string, unknown> = {}): Promise<unknown> {
  return respond(() =>
    service(route).transactions("testnet", {
      source: SOURCE,
      destination: DEST,
      decisions: [ACK],
      ...body,
    })
  );
}

/** A build refused or answered through the route, the builder run as given. */
function built(build: () => Promise<CloseBuildResult>): Promise<unknown> {
  return transactions({ build });
}

function domain(error: unknown): unknown {
  return mapDomainError(TRANSACTION_ERRORS, error);
}

async function domainOf(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (e) {
    return domain(e);
  }
  throw new Error("expected a refusal");
}

// ─── the build, offline ──────────────────────────────────────────────────────

interface Offline {
  issuance?: issuance.IssuanceSummary | null;
  mediator?: string;
  path?: ConversionPath;
}

/** Runs the real builder with every network read stubbed and the clock fixed, restoring each stub
 *  afterwards so nothing leaks into whatever runs next. */
async function offline<T>(
  address: string,
  snapshot: () => Trustline[],
  options: Offline,
  run: () => Promise<T>
): Promise<T> {
  const server = ledgerRpcServer(address, mirrorSnapshot(address, snapshot));
  const spies = [
    spyOn(issuance, "assessIssuance").mockResolvedValue(options.issuance ?? null),
    spyOn(stateDrift, "confirmLedgerState").mockImplementation(async ({ sequence }) => ({
      sequence,
      ledger: 1,
    })),
    spyOn(rpcModule, "getRpcServer").mockImplementation(() => server),
    spyOn(rpcModule, "pinRpcProvider").mockImplementation(async () => ({
      endpoint: { url: "https://rpc.invalid", headers: {} },
      latest: null,
    })),
    spyOn(networks, "getMediatorPublicKey").mockReturnValue(options.mediator ?? RELAY),
    spyOn(pathFinding, "fetchConversionPath").mockResolvedValue(
      options.path ? { kind: "route", path: options.path } : { kind: "none", reason: "no_market" }
    ),
  ];
  setSystemTime(new Date(NOW_MS));
  try {
    return await run();
  } finally {
    setSystemTime();
    for (const spy of spies.reverse()) spy.mockRestore();
  }
}

type Disposition = "convert" | "issuer" | "transfer" | "leave";

interface Build {
  state: AccountState;
  destination?: string;
  dispositions?: Record<string, Disposition>;
  network?: networks.Network;
  memo?: string | null;
  claims?: Record<string, "claim" | "forfeit" | "add_trustline_then_claim">;
  transfers?: Record<string, string>;
  tokenDeps?: Parameters<typeof buildCloseTransactions>[9];
  floors?: Record<string, { minAmountOut: string; provider: "soroswap" | "xbull" }>;
  classicFloors?: Record<string, bigint>;
  conversionDeps?: Partial<TokenConversionRoundDeps>;
  switches?: KillSwitches;
  offline?: Offline;
}

/** `close/transactions` for an account and its answers, built by the real builder offline. */
function close(b: Build): Promise<unknown> {
  return built(() =>
    offline(
      b.state.address,
      () => b.state.trustlines,
      b.offline ?? {},
      () =>
        buildCloseTransactions(
          b.switches ?? ALL_ON,
          b.state,
          b.destination ?? DEST,
          b.dispositions ?? {},
          b.network ?? "testnet",
          b.memo ?? null,
          b.claims ?? {},
          b.transfers ?? {},
          {},
          b.tokenDeps ?? {},
          {
            floors: b.floors ?? {},
            classicFloors: b.classicFloors ?? {},
            ...(b.conversionDeps ? { deps: b.conversionDeps } : {}),
          }
        )
    )
  );
}

// ─── token transfers ─────────────────────────────────────────────────────────

type Simulated = Awaited<ReturnType<rpc.Server["simulateTransaction"]>>;

function rootCall(
  call: xdr.InvokeContractArgs,
  over: { fn?: string; args?: xdr.ScVal[]; subs?: xdr.SorobanAuthorizedInvocation[] } = {}
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: call.contractAddress,
        functionName: over.fn ?? call.functionName,
        args: over.args ?? call.args,
      })
    ),
    subInvocations: over.subs ?? [],
  });
}

function sourceAuth(root: xdr.SorobanAuthorizedInvocation): string {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: root,
  }).toXDR("base64");
}

function otherAuth(root: xdr.SorobanAuthorizedInvocation): string {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(OTHER).toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 1,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: root,
  }).toXDR("base64");
}

/** Answers the token's `balance`, and simulates its `transfer` as `transfer` says. */
function tokenRpc(
  tokenBalance: bigint | null,
  transfer: (call: xdr.InvokeContractArgs) => Simulated = (call) =>
    contractSimulation("ok", [sourceAuth(rootCall(call))], "1000"),
  fee?: string
): Pick<rpc.Server, "getFeeStats" | "simulateTransaction"> {
  return {
    getFeeStats: getFeeStatsAt(fee),
    async simulateTransaction(tx) {
      const call = callOf(onlyOperation(tx as Transaction));
      if (call.functionName.toString() === "balance") {
        if (tokenBalance === null) return contractSimulation("error", [], "0");
        const type = tokenBalance > 2n ** 127n - 1n ? "u256" : "i128";
        return contractSimulation("ok", [], "100", nativeToScVal(tokenBalance, { type }));
      }
      return transfer(call);
    },
  };
}

function sendToken(
  rpcServer: ReturnType<typeof tokenRpc>,
  over: Partial<Build> = {}
): Promise<unknown> {
  return close({
    state: tokenState(SOURCE, "250"),
    dispositions: { [TOKEN]: "transfer" },
    transfers: { [TOKEN]: TRANSFER_TO },
    tokenDeps: { rpc: rpcServer },
    ...over,
  });
}

// ─── Soroswap conversions ────────────────────────────────────────────────────

const XLM = xlmContractId("mainnet");
const AGGREGATOR = "CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4";
const ROUTER = "CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH";
const ROUTER_HASH_LIVE = registryHash("mainnet", ROUTER);
const XBULL_ROUTER = xbullFixture.decoded.contractAddress;
const XBULL_ROUTER_HASH_LIVE = registryHash("mainnet", XBULL_ROUTER);
const PAIR = contract(9);
const STRANGER = contract(8);
const ALLOWED = { aggregator: [AGGREGATOR], adapters: [], routers: [ROUTER] };
const SEQUENCE = "100";
const BALANCE = 100_000_000n;
const FLOOR = 520_000_000n;
/** A quote whose 99.5% floor still clears FLOOR, and that floor, which a sound swap carries. */
const SOUND_QUOTE = 523_000_000n;
const FRESH_FLOOR = (SOUND_QUOTE * 9950n) / 10_000n;

const addr = (a: string): xdr.ScVal => new Address(a).toScVal();
const i128 = (v: bigint): xdr.ScVal => nativeToScVal(v, { type: "i128" });
const u64 = (v: bigint): xdr.ScVal => nativeToScVal(v, { type: "u64" });
const u32 = (v: number): xdr.ScVal => xdr.ScVal.scvU32(v);
const sym = (v: string): xdr.ScVal => xdr.ScVal.scvSymbol(v);
const vec = (items: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(items);

function invocation(
  target: string,
  fn: string,
  args: xdr.ScVal[],
  subs: xdr.SorobanAuthorizedInvocation[] = []
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(target).toScAddress(),
        functionName: fn,
        args,
      })
    ),
    subInvocations: subs,
  });
}

const transferLeaf = (to = PAIR, amount = BALANCE, from = SOURCE, token = TOKEN) =>
  invocation(token, "transfer", [addr(from), addr(to), i128(amount)]);

interface SwapShape {
  form: "router" | "aggregator";
  amountIn?: bigint;
  minOut?: bigint;
  to?: string;
  deadline?: bigint;
  path?: xdr.ScVal;
  tokenIn?: string;
  tokenOut?: string;
  partner?: xdr.ScVal;
  routes?: xdr.ScVal;
  argCount?: number;
  tree?: () => xdr.SorobanAuthorizedInvocation[];
  root?: xdr.SorobanAuthorizedInvocation;
  rootFn?: string;
  otherCredentials?: boolean;
  memo?: boolean;
  resourceFee?: bigint;
  sequence?: string;
  source?: string;
  opSource?: string;
  op?: "classic" | "createContract";
  contract?: string;
  fn?: string;
  extraOp?: boolean;
  minTime?: number;
  noAuth?: boolean;
  preconditions?: boolean;
  feeBump?: boolean;
}

/** An authorization that creates a contract rather than calling one. */
const creation = (): xdr.SorobanAuthorizedInvocation =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractHostFn(
      new xdr.CreateContractArgs({
        contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAsset(
          xdr.Asset.assetTypeNative()
        ),
        executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
      })
    ),
    subInvocations: [],
  });

/** The same transaction with a text memo, which a builder would not put on a Soroban call. */
function withMemo(tx: Transaction): Transaction {
  const envelope = tx.toEnvelope();
  if (envelope.type !== "envelopeTypeTx") throw new Error("not a v1 envelope");
  const inner = envelope.v1.tx;
  return new Transaction(
    xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({
        tx: new xdr.Transaction({
          sourceAccount: inner.sourceAccount,
          fee: inner.fee,
          seqNum: inner.seqNum,
          cond: inner.cond,
          memo: xdr.Memo.memoText("hi"),
          operations: inner.operations,
          ext: inner.ext,
        }),
        signatures: [],
      })
    ),
    Networks.PUBLIC
  );
}

/** A swap as the Soroswap API builds one, with every knob a recorded refusal turns. */
function swapTx(shape: SwapShape): Transaction | FeeBumpTransaction {
  const amountIn = shape.amountIn ?? BALANCE;
  const minOut = shape.minOut ?? FRESH_FLOOR;
  const to = shape.to ?? SOURCE;
  const target = shape.contract ?? (shape.form === "router" ? ROUTER : AGGREGATOR);
  const allArgs =
    shape.form === "router"
      ? [
          i128(amountIn),
          i128(minOut),
          shape.path ?? vec([TOKEN, XLM].map(addr)),
          addr(to),
          u64(shape.deadline ?? BigInt(NOW + 600)),
        ]
      : [
          addr(to),
          addr(shape.tokenIn ?? TOKEN),
          i128(amountIn),
          addr(shape.tokenOut ?? XLM),
          i128(minOut),
          shape.routes ?? vec([]),
          shape.partner ?? xdr.ScVal.scvVoid(),
        ];
  const args = shape.argCount === undefined ? allArgs : allArgs.slice(0, shape.argCount);
  const tree =
    shape.tree ?? (() => (shape.form === "router" ? [transferLeaf()] : [transferLeaf(AGGREGATOR)]));
  const fn = shape.fn ?? (shape.form === "router" ? SWAP_FUNCTION : AGGREGATOR_SWAP_FUNCTION);
  const root = shape.root ?? invocation(target, shape.rootFn ?? fn, args, tree());
  const auth = xdr.SorobanAuthorizationEntry.fromXDR(
    shape.otherCredentials ? otherAuth(root) : sourceAuth(root),
    "base64"
  );
  const operation =
    shape.op === "classic"
      ? Operation.bumpSequence({ bumpTo: "1", source: shape.opSource })
      : shape.op === "createContract"
        ? Operation.createStellarAssetContract({ asset: Asset.native(), source: shape.opSource })
        : Operation.invokeContractFunction({
            contract: target,
            function: fn,
            args,
            auth: shape.noAuth ? [] : [auth],
            source: shape.opSource,
          });
  const builder = new TransactionBuilder(
    new Account(shape.source ?? SOURCE, shape.sequence ?? SEQUENCE),
    { fee: "52485", networkPassphrase: Networks.PUBLIC }
  )
    .addOperation(operation)
    .setTimebounds(shape.minTime ?? 0, NOW + 300)
    .setSorobanData(new SorobanDataBuilder().setResourceFee(shape.resourceFee ?? 50_000n).build());
  if (shape.preconditions) builder.setMinAccountSequenceAge(1n);
  if (shape.extraOp) builder.addOperation(new Contract(TOKEN).call("balance", addr(SOURCE)));
  const tx = builder.build();
  if (shape.feeBump) {
    return TransactionBuilder.buildFeeBumpTransaction(OTHER, "1000000", tx, Networks.PUBLIC);
  }
  return shape.memo ? withMemo(tx) : tx;
}

function instanceEntry(target: string, hashHex: string): rpc.Api.LedgerEntryResult {
  const key = new Contract(target).getFootprint();
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(target).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(hashHex, "hex")),
          storage: null,
        })
      ),
    })
  );
  return { key, val, lastModifiedLedgerSeq: 1, liveUntilLedgerSeq: 100 };
}

interface World {
  balance: bigint | null;
  quotedOut: bigint | null;
  built?: () => Transaction | FeeBumpTransaction | null;
  liveHash?: string;
  fee?: string;
  allowed?: typeof ALLOWED;
  xbullFetch?: typeof fetch | null;
  xbullRouters?: string[];
  xbullAuth?: string[];
  resolvePath?: (contractArgsXDR: string) => Promise<string[]>;
}

/** The conversion round's dependencies: a quote, a build, the live code and the registry. */
function conversionDeps(world: World): TokenConversionRoundDeps {
  const sdk: ConversionSdk = {
    async quote() {
      if (world.quotedOut === null) throw new Error("No path found");
      return soroswapQuote(TOKEN, XLM, {
        amountIn: world.balance ?? 0n,
        amountOut: world.quotedOut,
      }) as QuoteResponse;
    },
    async build() {
      const tx = world.built ? world.built() : swapTx({ form: "router" });
      return { xdr: tx ? tx.toXDR() : "", action: "swap", description: "" };
    },
  };
  const rpcServer = {
    getFeeStats: getFeeStatsAt(world.fee),
    async simulateTransaction() {
      if (world.balance === null) return contractSimulation("error", [], "0");
      return contractSimulation("ok", [], "100", nativeToScVal(world.balance, { type: "i128" }));
    },
    async getLedgerEntries(...keys: xdr.LedgerKey[]) {
      const key0 = keys[0]!;
      if (key0.type !== "contractData") throw new Error("not stubbed");
      const called = Address.fromScAddress(key0.contractData.contract).toString();
      const hash =
        world.liveHash ?? (called === XBULL_ROUTER ? XBULL_ROUTER_HASH_LIVE : ROUTER_HASH_LIVE);
      return { latestLedger: 1, entries: [instanceEntry(called, hash)] };
    },
  } as unknown as TokenConversionRoundDeps["rpc"];
  return {
    rpc: rpcServer,
    conversion: { sdk, now: () => NOW_MS },
    allowed: () => world.allowed ?? ALLOWED,
    xbull: {
      rpc: {
        async simulateTransaction() {
          return contractSimulation("ok", world.xbullAuth ?? [], "0");
        },
      },
      xbull: {
        fetch: world.xbullFetch ?? null,
        baseUrl: "https://swap-api.xbull.io",
        now: () => NOW_MS,
      },
      resolvePath: world.resolvePath ?? (async () => [TOKEN, XLM]),
    },
    xbullAllowed: () => ({ router: world.xbullRouters ?? [XBULL_ROUTER] }),
    xoxno: {
      rpc: {
        async simulateTransaction() {
          throw new Error("XOXNO is off in this suite");
        },
      },
      xoxno: { fetch: null, baseUrl: "https://stellar-swap.xoxno.com", now: () => NOW_MS },
    },
    xoxnoAllowed: () => ({ router: [] }),
  };
}

function convert(
  world: World,
  floor: { minAmountOut: string; provider: "soroswap" | "xbull" } = {
    minAmountOut: FLOOR.toString(),
    provider: "soroswap",
  },
  over: Partial<Build> = {},
  address = SOURCE
): Promise<unknown> {
  return close({
    state: tokenState(address, String(world.balance ?? BALANCE), { network: "mainnet" }),
    network: "mainnet",
    dispositions: { [TOKEN]: "convert" },
    floors: { [TOKEN]: floor },
    conversionDeps: conversionDeps(world),
    ...over,
  });
}

const soroswap = (shape: SwapShape): Promise<unknown> =>
  convert({ balance: BALANCE, quotedOut: SOUND_QUOTE, built: () => swapTx(shape) });

// ─── xBull conversions ───────────────────────────────────────────────────────

const XBULL_FROM = xbullFixture.decoded.from;
const XBULL_AMOUNT = BigInt(xbullFixture.amount);

function xbullFetch(toAmount: string, contractArgsXDR: string | null): typeof fetch {
  return fakeFetch(async (input: string | URL) => {
    const url = new URL(input.toString());
    if (url.pathname === "/swaps/quote") {
      return new Response(
        JSON.stringify({
          route: "route-1",
          fromAsset: TOKEN,
          toAsset: XLM,
          fromAmount: url.searchParams.get("amount"),
          toAmount,
          fee: { platformFee: "0", referralsFee: "0" },
        }),
        { status: 200 }
      );
    }
    if (url.pathname === "/swaps/strict-send") {
      return new Response(JSON.stringify({ contractArgsXDR }), {
        status: contractArgsXDR ? 200 : 400,
      });
    }
    return new Response("not found", { status: 404 });
  });
}

function xbullRoot(subs: xdr.SorobanAuthorizedInvocation[] = [], target = XBULL_ROUTER): string {
  return sourceAuth(invocation(target, XBULL_SWAP_FUNCTION, [], subs));
}

interface XBullWorld extends Partial<World> {
  args?: string | null;
  toAmount?: string;
}

/** An xBull conversion of the fixture's own captured swap, changed as `world` says. */
function xbull(world: XBullWorld): Promise<unknown> {
  const { args, toAmount, ...rest } = world;
  return convert(
    {
      balance: XBULL_AMOUNT,
      quotedOut: null,
      xbullFetch: xbullFetch(
        toAmount ?? "9175000000",
        args === undefined ? xbullFixture.contractArgsXDR : args
      ),
      xbullAuth: [xbullRoot()],
      ...rest,
    },
    { minAmountOut: "9000000000", provider: "xbull" },
    {},
    XBULL_FROM
  );
}

const xbullArg = (index: number, value: xdr.ScVal): string =>
  reencodeSwapArg(xbullFixture.contractArgsXDR, index, value);

function xbullCall(over: { fn?: string; args?: xdr.ScVal[]; target?: string }): string {
  const base = xdr.InvokeContractArgs.fromXDR(xbullFixture.contractArgsXDR, "base64");
  return new xdr.InvokeContractArgs({
    contractAddress: over.target ? new Address(over.target).toScAddress() : base.contractAddress,
    functionName: over.fn ?? base.functionName,
    args: over.args ?? base.args,
  }).toXDR("base64");
}

/** xBull's asset map as the router's storage holds it, by index. */
function xbullStorage(map: Record<string, string>): TokenConversionRoundDeps["rpc"] {
  return {
    getFeeStats: getFeeStatsAt(),
    async getLedgerEntries(...keys: xdr.LedgerKey[]) {
      const key0 = keys[0]!;
      if (key0.type !== "contractData") throw new Error("not stubbed");
      const data = key0.contractData;
      const index = data.key.type === "scvVec" ? data.key.vec![1]! : null;
      if (index?.type !== "scvU32") throw new Error("not stubbed");
      const address = map[String(index.u32)];
      if (address === undefined) return { latestLedger: 1, entries: [] };
      const val = xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.v0(),
          contract: data.contract,
          key: data.key,
          durability: xdr.ContractDataDurability.persistent,
          val: new Address(address).toScVal(),
        })
      );
      return {
        latestLedger: 1,
        entries: [{ key: keys[0]!, val, lastModifiedLedgerSeq: 1, liveUntilLedgerSeq: 100 }],
      };
    },
    async simulateTransaction() {
      throw new Error("path resolution never simulates");
    },
  } as unknown as TokenConversionRoundDeps["rpc"];
}

/** xBull's path argument, rewritten to `tuples`, resolved by the real reader over `map`. */
function xbullPath(tuples: number[][], map: Record<string, string>): Promise<unknown> {
  return xbull({
    args: xbullArg(4, vec(tuples.map((hop) => vec(hop.map(u32))))),
    resolvePath: defaultTokenConversionRoundDeps(xbullStorage(map)).xbull.resolvePath,
  });
}

// ─── memo rules on a signed envelope, and live reads ─────────────────────────

const accountRule = memoRuleFor(null, true, null);
const registryRule = memoRuleFor(TEXT_EXCHANGE, false, null);
const idRule = memoRuleFor(ID_EXCHANGE, false, null);

const failingServer = {
  async getLedgerEntries(): Promise<never> {
    throw new Error("unreachable");
  },
} as unknown as ReturnType<typeof rpcModule.getRpcServer>;

const classicPath = (code: string, destMin: string) => ({
  fromAsset: `${code}:${ISSUER}`,
  toAsset: "native",
  path: [],
  estimatedReceive: "3.0000000",
  destMin,
});

const normalizing = (others: number): AccountState =>
  state({
    signers: [
      { key: SOURCE, weight: 1, type: "ed25519_public_key" },
      ...Array.from({ length: others }, (_, i) => ({
        key: account(20 + i),
        weight: 1,
        type: "ed25519_public_key" as const,
      })),
    ],
    thresholds: { low: 2, med: 2, high: 2 },
    numSubEntries: others + 1,
    dataEntries: [{ key: "a", value: "" }],
  });

/** One after another: every build stubs the same reads and the clock, so none may overlap. */
async function inOrder<T>(
  items: readonly T[],
  run: (item: T) => Promise<unknown>
): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const item of items) out.push(await run(item));
  return out;
}

/** Nested deeper than any swap's authorization: five transfers, each under the last. */
const deepTree = (from = SOURCE, to = PAIR): xdr.SorobanAuthorizedInvocation[] => {
  let leaf = transferLeaf(to, 1n, from);
  for (let i = 0; i < 4; i++) {
    leaf = invocation(TOKEN, "transfer", [addr(from), addr(to), i128(1n)], [leaf]);
  }
  return [leaf];
};

/** One round packed from `n` of every operation a summary names, built on the fixed clock. */
function packed(n: number): unknown {
  const codes = (prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
  setSystemTime(new Date(NOW_MS));
  try {
    return packCloseTransactions(
      new Account(SOURCE, "100"),
      {
        needsSignerNormalization: false,
        signers: [{ key: SOURCE, weight: 1, type: "ed25519_public_key" }],
        revokeSponsorshipEntries: codes("d").map((name) => ({
          kind: "data_entry" as const,
          owner: OTHER,
          name,
        })),
        dataEntries: [],
        openOffers: [],
        claimableBalances: codes("").map((_, i) => balance(i + 1, "native", "1.0000000")),
        trustlinesToAddForClaim: [],
        assetActions: [
          ...codes("C").map((code) => ({
            trustline: trustline(code, "1.0000000"),
            action: "convert" as const,
            path: classicPath(code, "0.9000000"),
          })),
          ...codes("I").map((code) => ({
            trustline: trustline(code, "1.0000000"),
            action: "issuer" as const,
          })),
          ...codes("T").map((code) => ({
            trustline: trustline(code, "1.0000000"),
            action: "transfer" as const,
            destination: TRANSFER_TO,
          })),
        ],
        trustlines: [...codes("C"), ...codes("I"), ...codes("T")].map((code) =>
          trustline(code, "0")
        ),
        destinationAddress: DEST,
        memo: null,
        memoType: null,
        includeMerge: true,
      },
      "testnet",
      1000,
      state(),
      false
    );
  } finally {
    setSystemTime();
  }
}

/**
 * Every text `close/transactions` writes outside the plan, each under a stable name: the
 * transaction summaries, the route's refusals, the build-time refusals and the integrity checks
 * a swap or a token transfer is held to before it is offered for signing.
 */
export const TRANSACTIONS_TEXT_SCENARIOS: Record<string, () => unknown> = {
  // The route's own refusals, ahead of any build.
  "transactions.route.invalidSource": () => transactions({}, { source: "nope" }),
  "transactions.route.invalidDestination": () => transactions({}, { destination: "nope" }),
  "transactions.route.invalidPlanHash": () => transactions({}, { planHash: "nope" }),
  "transactions.route.invalidMemoType": () => transactions({}, { memo: "1", memoType: "x" }),
  "transactions.route.memoNotString": () => transactions({}, { memo: 4 }),
  "transactions.route.hashMemoType": () => transactions({}, { memo: "a", memoType: "hash" }),
  "transactions.route.exchangeMemoType": () =>
    transactions({}, { destination: TEXT_EXCHANGE.address, memo: "1", memoType: "id" }),
  "transactions.route.exchangeIdMemoType": () =>
    transactions({}, { destination: ID_EXCHANGE.address, memo: "a", memoType: "text" }),
  "transactions.route.idMemoRange": () =>
    transactions({}, { destination: ID_EXCHANGE.address, memo: "abc" }),
  "transactions.route.idMemoLeadingZero": () =>
    transactions({}, { destination: ID_EXCHANGE.address, memo: "007" }),
  "transactions.route.textMemoTooLong": () => transactions({}, { memo: "x".repeat(29) }),
  "transactions.route.exchangeMemoMissing": () =>
    transactions({}, { destination: TEXT_EXCHANGE.address }),
  "transactions.route.ledgerMemoMissing": () => transactions({ memoRequired: async () => true }),
  "transactions.route.ledgerMemoUnreadable": () =>
    transactions({ memoRequired: () => readMemoRequired(failingServer, DEST) }),
  "transactions.route.registryExpired": () =>
    transactions({ fresh: false }, { destination: TEXT_EXCHANGE.address, memo: "a" }),
  "transactions.route.destinationNotAcknowledged": () => transactions({}, { decisions: [] }),
  "transactions.route.planHashChanged": () => transactions({}, { planHash: "0".repeat(64) }),
  "transactions.route.claimAnswerStale": () => {
    const unclaimable = balance(1, `NEW:${ISSUER}`, "1.0000000");
    return transactions(
      { read: async () => state({ claimableBalances: [unclaimable] }) },
      { decisions: [ACK, { id: claimableBalanceDecisionId(unclaimable.id), choice: "claim" }] }
    );
  },
  "transactions.route.needsDecisions": () =>
    transactions({ read: async () => state({ trustlines: [trustline("USDC", "1.0000000")] }) }),
  "transactions.route.mergeProblem": () =>
    transactions({
      preflight: () =>
        assessMergePreflight(state(), SOURCE, "testnet", {
          accountExists: async () => true,
          latestLedger: async () => 10,
          mediator: () => RELAY,
          feeAccount: () => FEE_ACCOUNT,
        }),
    }),
  "transactions.route.transferProblem": () =>
    transactions({
      transfers: () =>
        validateTransferDestinations(
          { [`USDC:${ISSUER}`]: OTHER },
          [trustline("USDC", "1.0000000")],
          SOURCE,
          "testnet",
          async () => null
        ),
    }),
  "transactions.route.failed": () =>
    built(async () => {
      throw new Error("secret internals");
    }),

  // Refusals the error filter maps.
  "transactions.domain.assetRouteLost": () =>
    domain(new AssetRouteLostError(`USDC:${ISSUER}`, "USDC")),
  "transactions.domain.transferDestinationMissing": () =>
    domain(new MissingTransferDestinationError(`USDC:${ISSUER}`)),
  "transactions.domain.conversionFloorMissing": () =>
    domain(new MissingConversionFloorError(TOKEN)),
  "transactions.domain.conversionFloorInvalid": () =>
    domain(new InvalidConversionFloorError(`USDC:${ISSUER}`)),
  "transactions.domain.conversionProviderUnrecognized": () =>
    domain(new UnrecognizedConversionProviderError(TOKEN, "xbulll")),
  "transactions.domain.liveRead": () =>
    Promise.all([
      domainOf(() => fetchLiveTrustlineBalance(trustline("USDC", "1"), SOURCE, failingServer)),
      domainOf(() =>
        filterExistingClaimableBalances([balance(1, "native", "1.0000000")], failingServer)
      ),
      domainOf(() => readLiquidityPools(failingServer, ["ab".repeat(32)])),
      domainOf(() => readLiveLedger(failingServer, state())),
    ]),

  // The memo rules a signed envelope is held to.
  "transactions.memo.envelope": () => [
    envelopeMemoProblem(Memo.none(), accountRule),
    envelopeMemoProblem(Memo.none(), registryRule),
    envelopeMemoProblem(Memo.hash("00".repeat(32)), registryRule),
    envelopeMemoProblem(Memo.text("a"), idRule),
    envelopeMemoProblem(Memo.return("00".repeat(32)), accountRule),
  ],

  // Transaction summaries.
  "transactions.summary.close": () =>
    close({
      state: state({
        dataEntries: [{ key: "a", value: "" }],
        trustlines: [trustline("USDC", "0.0000000")],
        numSubEntries: 2,
      }),
    }),
  "transactions.summary.everyAction": () =>
    close({
      state: state({
        trustlines: [trustline("ISS", "1.0000000"), trustline("CON", "3.0000000")],
        numSubEntries: 2,
      }),
      dispositions: { [`ISS:${ISSUER}`]: "issuer", [`CON:${ISSUER}`]: "convert" },
      offline: { path: classicPath("CON", "2.9000000") },
    }),
  "transactions.summary.singular": () => packed(1),
  "transactions.summary.plural": () => packed(2),
  "transactions.summary.split": () =>
    close({
      state: state({
        dataEntries: Array.from({ length: 150 }, (_, i) => ({ key: `k${i}`, value: "" })),
        numSubEntries: 150,
      }),
    }),
  "transactions.summary.normalizeFirst": () =>
    inOrder([1, 2], (others) => close({ state: normalizing(others) })),
  "transactions.summary.mediator": () =>
    close({ state: state(), destination: TEXT_EXCHANGE.address, memo: "a" }),
  "transactions.summary.tokenTransfer": () => sendToken(tokenRpc(250n)),
  "transactions.summary.soroswap": () =>
    convert({ balance: BALANCE, quotedOut: SOUND_QUOTE, built: () => swapTx({ form: "router" }) }),
  "transactions.summary.xbull": () => xbull({}),

  // Refusals a build raises.
  "transactions.build.mediatorNotConfigured": () =>
    close({
      state: state(),
      destination: TEXT_EXCHANGE.address,
      memo: "a",
      offline: { mediator: "" },
    }),
  "transactions.build.feeShortMediator": () =>
    close({
      state: state({ nativeBalanceLumens: "1.0000000" }),
      destination: TEXT_EXCHANGE.address,
      memo: "a",
    }),
  "transactions.summary.mediatorCleanup": () =>
    close({
      state: state({
        nativeBalanceLumens: "2.0000000",
        dataEntries: [{ key: "a", value: "" }],
        numSubEntries: 1,
      }),
      destination: TEXT_EXCHANGE.address,
      memo: "a",
    }),
  "transactions.build.trustlineCannotBeLeft": () =>
    close({
      state: state({ trustlines: [trustline("USDC", "1.0000000")], numSubEntries: 1 }),
      dispositions: { [`USDC:${ISSUER}`]: "leave" },
    }),
  "transactions.build.trustlineCannotBeLeftNormalizing": () =>
    close({
      state: state({
        signers: [
          { key: SOURCE, weight: 1, type: "ed25519_public_key" },
          { key: COSIGNER, weight: 1, type: "ed25519_public_key" },
        ],
        thresholds: { low: 2, med: 2, high: 2 },
        trustlines: [trustline("USDC", "1.0000000")],
        numSubEntries: 2,
      }),
      dispositions: { [`USDC:${ISSUER}`]: "leave" },
    }),
  "transactions.build.classicQuoteDrifted": () =>
    close({
      state: state({ trustlines: [trustline("CON", "3.0000000")], numSubEntries: 1 }),
      dispositions: { [`CON:${ISSUER}`]: "convert" },
      classicFloors: { [`CON:${ISSUER}`]: 29_500_000n },
      offline: { path: classicPath("CON", "2.9000000") },
    }),
  "transactions.build.classicRouteLost": () =>
    close({
      state: state({ trustlines: [trustline("CON", "3.0000000")], numSubEntries: 1 }),
      dispositions: { [`CON:${ISSUER}`]: "convert" },
    }),
  "transactions.build.classicTransferMissing": () =>
    close({
      state: state({ trustlines: [trustline("TRA", "3.0000000")], numSubEntries: 1 }),
      dispositions: { [`TRA:${ISSUER}`]: "transfer" },
    }),
  "transactions.build.signerUnsafe": () =>
    close({
      state: state({
        signers: [
          { key: SOURCE, weight: 0, type: "ed25519_public_key" },
          { key: COSIGNER, weight: 1, type: "ed25519_public_key" },
        ],
        numSubEntries: 1,
      }),
    }),
  "transactions.build.trustlineDeauthorized": () =>
    close({
      state: state({
        trustlines: [
          trustline("USDC", "1.0000000", { authorized: false, authorization: "unauthorized" }),
        ],
        numSubEntries: 1,
      }),
      dispositions: { [`USDC:${ISSUER}`]: "issuer" },
    }),
  "transactions.build.defiUnconfirmed": () =>
    close({
      state: state({
        defiPositions: { ...emptyDefiPositionsResult(SOURCE), timestamp: null },
        trustlines: [trustline("USDC", "0.0000000")],
        numSubEntries: 1,
      }),
    }),
  "transactions.build.switchedOff": () =>
    close({
      state: state(),
      destination: TEXT_EXCHANGE.address,
      memo: "a",
      switches: { ...ALL_ON, mediatorForward: false },
    }),
  "transactions.build.issuance": () =>
    close({ state: state(), offline: { issuance: { assetCount: 1, holderCount: 2 } } }),
  "transactions.build.planRefusal": () =>
    close({ state: state({ subEntryMismatch: true, numSubEntries: 3 }) }),
  "transactions.build.claimReserveShort": () => {
    const due = balance(1, `NEW:${ISSUER}`, "1.0000000");
    return close({
      state: state({ nativeBalanceLumens: "1.0000000", claimableBalances: [due] }),
      claims: { [due.id]: "add_trustline_then_claim" },
    });
  },
  "transactions.build.claimsTooMany": () =>
    close({ state: state({ claimableBalancesMore: true }) }),

  // A Soroban token transfer.
  "transactions.token.destinationMissing": () => sendToken(tokenRpc(250n), { transfers: {} }),
  "transactions.token.unreadable": () =>
    sendToken(tokenRpc(250n), {
      state: tokenState(SOURCE, "250", {
        sorobanTokens: {
          tokens: [],
          unreadable: [TOKEN],
          coverage: [],
          eventsScanned: null,
          warnings: [],
        },
      }),
    }),
  "transactions.token.balanceUnreadable": () => sendToken(tokenRpc(null)),
  "transactions.token.balanceTooLarge": () => sendToken(tokenRpc(2n ** 127n)),
  "transactions.token.feeSurge": () => sendToken(tokenRpc(250n, undefined, "999999999")),
  "transactions.token.needsRestore": () =>
    sendToken(tokenRpc(250n, () => contractSimulation("restore", [], "1000"))),
  "transactions.token.refused": () =>
    sendToken(tokenRpc(250n, () => contractSimulation("error", [], "0"))),
  "transactions.token.leaveTrustline": () =>
    sendToken(tokenRpc(250n), {
      state: tokenState(SOURCE, "250", {
        trustlines: [trustline("USDC", "1.0000000")],
        numSubEntries: 1,
      }),
      dispositions: { [TOKEN]: "transfer", [`USDC:${ISSUER}`]: "leave" },
    }),
  "transactions.token.checks": () =>
    inOrder(
      [
        () => contractSimulation("ok", [], "1000"),
        (call: xdr.InvokeContractArgs) =>
          contractSimulation("ok", [otherAuth(rootCall(call))], "1000"),
        (call: xdr.InvokeContractArgs) =>
          contractSimulation(
            "ok",
            [sourceAuth(rootCall(call, { subs: [transferLeaf(OTHER, 1n)] }))],
            "1000"
          ),
        () => contractSimulation("ok", [sourceAuth(creation())], "1000"),
        (call: xdr.InvokeContractArgs) =>
          contractSimulation("ok", [sourceAuth(rootCall(call, { fn: "approve" }))], "1000"),
        (call: xdr.InvokeContractArgs) =>
          contractSimulation(
            "ok",
            [sourceAuth(rootCall(call, { args: [addr(SOURCE), addr(OTHER), i128(250n)] }))],
            "1000"
          ),
        (call: xdr.InvokeContractArgs) =>
          contractSimulation("ok", [sourceAuth(rootCall(call))], "999999999"),
      ],
      (transfer) => sendToken(tokenRpc(250n, transfer))
    ),

  // A Soroswap conversion.
  "transactions.soroswap.unreadable": () =>
    convert({ balance: BALANCE, quotedOut: SOUND_QUOTE }, undefined, {
      state: tokenState(SOURCE, "100", {
        network: "mainnet",
        sorobanTokens: {
          tokens: [],
          unreadable: [TOKEN],
          coverage: [],
          eventsScanned: null,
          warnings: [],
        },
      }),
    }),
  "transactions.soroswap.noSymbol": () =>
    convert({ balance: BALANCE, quotedOut: SOUND_QUOTE }, undefined, {
      state: tokenState(SOURCE, "100", { network: "mainnet" }, null),
    }),
  "transactions.soroswap.floorMissing": () =>
    convert({ balance: BALANCE, quotedOut: SOUND_QUOTE }, undefined, { floors: {} }),
  "transactions.soroswap.balanceUnreadable": () =>
    convert({ balance: null, quotedOut: SOUND_QUOTE }),
  "transactions.soroswap.routeLost": () => convert({ balance: BALANCE, quotedOut: null }),
  "transactions.soroswap.quoteDrifted": () =>
    convert({ balance: BALANCE, quotedOut: 521_000_000n }),
  "transactions.soroswap.unavailable": () =>
    convert({
      balance: BALANCE,
      quotedOut: SOUND_QUOTE,
      allowed: { aggregator: [], adapters: [], routers: [] },
    }),
  "transactions.soroswap.feeSurge": () =>
    convert({ balance: BALANCE, quotedOut: SOUND_QUOTE, fee: "999999999" }),
  "transactions.soroswap.buildFailed": () =>
    convert({ balance: BALANCE, quotedOut: SOUND_QUOTE, built: () => null }),
  "transactions.soroswap.liveCode": () =>
    convert({
      balance: BALANCE,
      quotedOut: SOUND_QUOTE,
      built: () => swapTx({ form: "router" }),
      liveHash: "00".repeat(32),
    }),
  "transactions.soroswap.checks": () =>
    inOrder(
      [
        { form: "router", source: OTHER },
        { form: "router", sequence: "200" },
        { form: "router", memo: true },
        { form: "router", resourceFee: 20_000_000n },
        { form: "router", minTime: NOW + 100 },
        { form: "router", preconditions: true },
        { form: "router", extraOp: true },
        { form: "router", feeBump: true },
        { form: "router", opSource: OTHER },
        { form: "router", op: "classic" },
        { form: "router", op: "createContract" },
        { form: "router", contract: STRANGER },
        { form: "router", fn: "remove_liquidity" },
        { form: "aggregator", fn: "swap_exact_out" },
        { form: "router", argCount: 4 },
        { form: "router", amountIn: BALANCE - 1n },
        { form: "router", minOut: FRESH_FLOOR - 1n },
        { form: "router", path: u32(1) },
        { form: "router", path: vec([TOKEN, STRANGER].map(addr)) },
        { form: "router", path: vec([addr(TOKEN), addr(OTHER), addr(XLM)]) },
        { form: "router", to: OTHER },
        { form: "router", deadline: BigInt(NOW + 10) },
        { form: "aggregator", argCount: 6 },
        { form: "aggregator", to: OTHER },
        { form: "aggregator", tokenIn: STRANGER },
        { form: "aggregator", amountIn: BALANCE - 1n },
        { form: "aggregator", tokenOut: STRANGER },
        { form: "aggregator", minOut: FRESH_FLOOR - 1n },
        { form: "aggregator", routes: u32(1) },
        { form: "aggregator", routes: vec([addr(OTHER)]) },
        {
          form: "aggregator",
          routes: vec([addr(StrKey.encodeMed25519PublicKey(Buffer.alloc(40, 1)))]),
        },
        { form: "aggregator", partner: vec([u32(1)]) },
        { form: "router", noAuth: true },
        { form: "router", otherCredentials: true },
        { form: "router", rootFn: "remove_liquidity" },
        { form: "router", root: creation() },
        { form: "router", tree: () => [creation()] },
        { form: "router", tree: () => [transferLeaf(PAIR, BALANCE + 1n)] },
        { form: "router", tree: () => deepTree() },
        { form: "router", tree: () => [invocation(STRANGER, "transfer", [])] },
        { form: "router", tree: () => [invocation(ROUTER, "upgrade", [])] },
        { form: "router", tree: () => [invocation(TOKEN, "approve", [])] },
        { form: "router", tree: () => [invocation(TOKEN, "transfer", [addr(SOURCE)])] },
        { form: "router", tree: () => [transferLeaf(PAIR, BALANCE, OTHER)] },
        { form: "router", tree: () => [transferLeaf(OTHER)] },
        {
          form: "router",
          tree: () => [invocation(TOKEN, "transfer", [addr(SOURCE), addr(PAIR), sym("x")])],
        },
      ] as SwapShape[],
      soroswap
    ),

  // An xBull conversion.
  "transactions.xbull.unavailable": () => xbull({ xbullRouters: [] }),
  "transactions.xbull.routeLost": () => xbull({ xbullFetch: null }),
  "transactions.xbull.quoteDrifted": () => xbull({ toAmount: "9000000000" }),
  "transactions.xbull.buildFailed": () => xbull({ args: null }),
  "transactions.xbull.liveCode": () => xbull({ liveHash: "00".repeat(32) }),
  "transactions.xbull.checks": () =>
    inOrder<XBullWorld>(
      [
        { args: xbullCall({ target: STRANGER }) },
        { args: xbullCall({ fn: "strict_receive" }) },
        { args: xbullCall({ args: [] }) },
        { args: xbullArg(0, addr(OTHER)) },
        { args: xbullArg(1, addr(OTHER)) },
        { args: xbullArg(2, i128(1n)) },
        { args: xbullArg(3, i128(1n)) },
        { args: reencodeWithRefs(xbullFixture.contractArgsXDR, [[OTHER, "1"]]) },
        { args: xbullArg(4, u32(1)) },
        { resolvePath: async () => [TOKEN] },
        { resolvePath: async () => [STRANGER, XLM] },
        { resolvePath: async () => [TOKEN, OTHER] },
        {
          args: xbullArg(4, vec([vec([25, 1, 30, 33].map(u32)), vec([30, 2, 31, 33].map(u32))])),
          resolvePath: async () => [TOKEN, OTHER, XLM],
        },
        { xbullAuth: [] },
        { xbullAuth: [otherAuth(invocation(XBULL_ROUTER, XBULL_SWAP_FUNCTION, []))] },
        { xbullAuth: [xbullRoot([], STRANGER)] },
        { xbullAuth: [sourceAuth(creation())] },
        { xbullAuth: [xbullRoot([creation()])] },
        { xbullAuth: [xbullRoot(deepTree(XBULL_FROM, XBULL_ROUTER))] },
        { xbullAuth: [xbullRoot([invocation(STRANGER, "transfer", [])])] },
        { xbullAuth: [xbullRoot([invocation(TOKEN, "approve", [])])] },
        { xbullAuth: [xbullRoot([invocation(TOKEN, "transfer", [])])] },
        { xbullAuth: [xbullRoot([transferLeaf(XBULL_ROUTER, XBULL_AMOUNT, OTHER)])] },
        { xbullAuth: [xbullRoot([transferLeaf(OTHER, XBULL_AMOUNT, XBULL_FROM)])] },
        {
          xbullAuth: [
            xbullRoot([
              invocation(TOKEN, "transfer", [addr(XBULL_FROM), addr(XBULL_ROUTER), sym("x")]),
            ]),
          ],
        },
        {
          xbullAuth: [xbullRoot([transferLeaf(XBULL_ROUTER, XBULL_AMOUNT + 1n, XBULL_FROM)])],
        },
      ],
      xbull
    ),
  "transactions.xbull.path": () =>
    inOrder<number[][]>(
      [
        Array.from({ length: 9 }, () => [4, 25, 1112, 25]),
        [
          [4, 25, 1112, 33],
          [4, 99, 1, 33],
        ],
        [[4, 25, 1112, 33]],
      ],
      (tuples) => xbullPath(tuples, {})
    ),
};
