/**
 * The conversion round holds a Soroswap-built swap to the one shape a conversion may have. The
 * transactions here are built the way the API builds them - a router call with a path, or an
 * aggregator call with a distribution, each with the authorization tree the signature would
 * satisfy - so every refusal below is a real deviation from that shape.
 */
import {
  callOf,
  envelopeWithOperations,
  onlyOperation,
  withAuth as withAuthEntries,
  withCallArgs,
} from "../support/xdr-edit";
import { describe, expect, test } from "bun:test";
import {
  Account,
  Address,
  Contract,
  Keypair,
  Memo,
  Networks,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import type { AccountState } from "@lumenwipe/types";
import type { QuoteResponse } from "@soroswap/sdk";
import { AccountStateChangedError } from "@/lib/utils/errors";
import { soroswapQuote } from "../support/quotes";
import {
  AGGREGATOR_SWAP_FUNCTION,
  SWAP_FUNCTION,
  assertConversionShape,
  withCloseExpiry,
  buildTokenConversionRound,
  defaultTokenConversionRoundDeps,
  MAX_XBULL_PATH_HOPS,
  type ExpectedConversion,
} from "@/lib/close-api/token-conversion-round";
import { XBULL_SWAP_FUNCTION } from "@/lib/close-api/xbull-conversion-round";
import {
  CONVERSION_IMPACT_ACK_CHOICE,
  conversionImpactDecisionId,
  tokenConversionFloors,
  tokenDecisionId,
} from "@/lib/close-api/decisions";
import {
  xlmContractId,
  type ConversionSdk,
  type TokenConversionQuote,
} from "@/lib/soroswap/conversion-quotes";
import { soroswapConversionContracts } from "@/lib/contract-registry";
import realSwap from "./fixtures/soroswap-aggregator-v2-swap.json";
import { emptyDefiPositionsResult } from "./fixtures/defi-positions";
import { contractSimulation } from "./fixtures/fake-exit-adapter";
import xbullFixture from "../fixtures/xbull-strict-send-sample.json";
import xoxnoFixture from "../fixtures/xoxno-execute-strategy-sample.json";
import { confirmXoxnoSwap } from "@/lib/close-api/xoxno-conversion-round";
import { readXoxnoRoute } from "@/lib/xoxno/route";
import type { ConversionProvider } from "@/lib/kill-switches/blockers";
import { fakeFetch } from "../support/fetch";
import { registryHash } from "../support/registry-hash";
import { getFeeStatsAt } from "../support/rpc-fixtures";
import { MAX_SOROBAN_INCLUSION_FEE_STROOPS } from "@/config/constants";

const ACCOUNT = Keypair.random().publicKey();
const OTHER_ACCOUNT = Keypair.random().publicKey();
const TOKEN = Address.contract(Buffer.alloc(32, 1)).toString();
const XLM = xlmContractId("mainnet");
// The registry's mainnet Soroswap contracts, and one pair the route passes through.
const AGGREGATOR = "CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4";
const ROUTER = "CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH";
// The registry's mainnet router hash: the round resolves the live hash against the registry.
const ROUTER_HASH_LIVE = registryHash("mainnet", ROUTER);
const PAIR = Address.contract(Buffer.alloc(32, 9)).toString();
const STRANGER_PAIR = Address.contract(Buffer.alloc(32, 10)).toString();
const STRANGER = Address.contract(Buffer.alloc(32, 8)).toString();
const ALLOWED = { aggregator: [AGGREGATOR], adapters: [], routers: [ROUTER] };
// The real mainnet xBull router the fixture's own contractArgsXDR was captured from
// (`xbull-strict-send-sample.json`'s `decoded.contractAddress`).
const XBULL_ROUTER = xbullFixture.decoded.contractAddress;
// Its registry hash: distinct from Soroswap's above, so a test can prove the round resolves each
// branch's live code against the right protocol, not just "some known hash".
const XBULL_ROUTER_HASH_LIVE = registryHash("mainnet", XBULL_ROUTER);
const NOW = 1_700_000_000;
const SEQUENCE = "100";
const BALANCE = 100_000_000n;
const FLOOR = 520_000_000n;

const addr = (a: string): xdr.ScVal => new Address(a).toScVal();
const i128 = (v: bigint): xdr.ScVal => nativeToScVal(v, { type: "i128" });
const u64 = (v: bigint): xdr.ScVal => nativeToScVal(v, { type: "u64" });
const vec = (items: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(items);
const sym = (v: string): xdr.ScVal => xdr.ScVal.scvSymbol(v);
const u32 = (v: number): xdr.ScVal => xdr.ScVal.scvU32(v);
/** The aggregator's `Partner { bps, id }`, with its map entries written exactly as given. */
const partnerMap = (...entries: [string, xdr.ScVal][]): xdr.ScVal =>
  xdr.ScVal.scvMap(entries.map(([key, val]) => new xdr.ScMapEntry({ key: sym(key), val })));
const partner = (bps: number, id = "c5f66d6cf"): xdr.ScVal =>
  partnerMap(["bps", u32(bps)], ["id", sym(id)]);

function invocation(
  contract: string,
  fn: string,
  args: xdr.ScVal[],
  subs: xdr.SorobanAuthorizedInvocation[] = []
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contract).toScAddress(),
        functionName: fn,
        args,
      })
    ),
    subInvocations: subs,
  });
}

const transferLeaf = (to = PAIR, amount = BALANCE, from = ACCOUNT) =>
  invocation(TOKEN, "transfer", [addr(from), addr(to), i128(amount)]);

interface SwapShape {
  form: "router" | "aggregator";
  amountIn?: bigint;
  minOut?: bigint;
  to?: string;
  deadline?: bigint;
  path?: string[];
  tokenIn?: string;
  tokenOut?: string;
  partner?: xdr.ScVal;
  tree?: (rootArgs: xdr.ScVal[]) => xdr.SorobanAuthorizedInvocation[];
  credentials?: xdr.SorobanCredentials;
  memo?: Memo;
  fee?: string;
  sequence?: string;
  source?: string;
  contract?: string;
  fn?: string;
  extraOp?: boolean;
  maxTime?: number;
  noAuth?: boolean;
}

/** A swap as the Soroswap API builds one, with every knob a test may turn. */
function swapTx(shape: SwapShape): Transaction {
  const amountIn = shape.amountIn ?? BALANCE;
  const minOut = shape.minOut ?? FLOOR;
  const to = shape.to ?? ACCOUNT;
  const deadline = shape.deadline ?? BigInt(NOW + 600);
  const contract = shape.contract ?? (shape.form === "router" ? ROUTER : AGGREGATOR);
  const args =
    shape.form === "router"
      ? [
          i128(amountIn),
          i128(minOut),
          vec((shape.path ?? [TOKEN, XLM]).map(addr)),
          addr(to),
          u64(deadline),
        ]
      : [
          addr(to),
          addr(shape.tokenIn ?? TOKEN),
          i128(amountIn),
          addr(shape.tokenOut ?? XLM),
          i128(minOut),
          vec([]),
          shape.partner ?? xdr.ScVal.scvVoid(),
        ];
  // The aggregator pulls the whole amount to itself and pays the pools from its own balance.
  const defaultTree = (): xdr.SorobanAuthorizedInvocation[] =>
    shape.form === "router" ? [transferLeaf()] : [transferLeaf(AGGREGATOR)];
  const fn = shape.fn ?? (shape.form === "router" ? SWAP_FUNCTION : AGGREGATOR_SWAP_FUNCTION);
  const root = invocation(contract, fn, args, (shape.tree ?? defaultTree)(args));
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: shape.credentials ?? xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: root,
  });
  const op = new Contract(contract).call(fn, ...args);
  // The SDK's Contract.call carries no auth; rebuild the operation with the entry attached.
  const withAuth = withAuthEntries(xdr.Operation.fromXdr(op.toXdr()), shape.noAuth ? [] : [auth]);
  const builder = new TransactionBuilder(
    new Account(shape.source ?? ACCOUNT, shape.sequence ?? SEQUENCE),
    {
      fee: shape.fee ?? "52485",
      networkPassphrase: Networks.PUBLIC,
      memo: shape.memo,
    }
  )
    .addOperation(withAuth)
    .setTimebounds(0, shape.maxTime ?? NOW + 300)
    .setSorobanData(new SorobanDataBuilder().setResourceFee(50_000n).build());
  if (shape.extraOp) builder.addOperation(new Contract(TOKEN).call("balance", addr(ACCOUNT)));
  return builder.build();
}

const expected = (over: Partial<ExpectedConversion> = {}): ExpectedConversion => ({
  token: TOKEN,
  account: ACCOUNT,
  xlm: XLM,
  amountIn: BALANCE,
  minOut: FLOOR,
  allowed: ALLOWED,
  sequence: SEQUENCE,
  nowSeconds: NOW,
  ...over,
});

describe("assertConversionShape", () => {
  test("accepts the two shapes the API builds: a router call with a path, an aggregator call with routes", () => {
    expect(() => assertConversionShape(swapTx({ form: "router" }), expected())).not.toThrow();
    expect(() => assertConversionShape(swapTx({ form: "aggregator" }), expected())).not.toThrow();
    // The Soroswap API's keyed builds name a 0-bps partner, which pays the same fee as none.
    for (const id of ["c5f66d6cf", "5637e5344", ""]) {
      expect(() =>
        assertConversionShape(swapTx({ form: "aggregator", partner: partner(0, id) }), expected())
      ).not.toThrow();
    }
    // A minimum above the floor, and a route split into two transfers that add up, are fine.
    expect(() =>
      assertConversionShape(swapTx({ form: "router", minOut: FLOOR + 1n }), expected())
    ).not.toThrow();
    expect(() =>
      assertConversionShape(
        swapTx({
          form: "router",
          tree: () => [transferLeaf(PAIR, BALANCE / 2n), transferLeaf(STRANGER_PAIR, BALANCE / 2n)],
        }),
        expected()
      )
    ).not.toThrow();
  });

  const refusals: Array<[string, SwapShape, RegExp]> = [
    [
      "another account's transaction",
      { form: "router", source: OTHER_ACCOUNT },
      /not this account's/,
    ],
    ["the wrong sequence", { form: "router", sequence: "200" }, /next transaction/],
    ["a memo", { form: "router", memo: Memo.text("hi") }, /memo/],
    ["an outsized fee", { form: "router", fee: "20000000" }, /fee exceeds/],
    ["an expiry too close", { form: "router", maxTime: NOW + 10 }, /expires/],
    ["an expiry further out than a close allows", { form: "router", maxTime: NOW + 361 }, /longer/],
    ["a second operation", { form: "router", extraOp: true }, /one operation/],
    [
      "a contract outside the registry",
      { form: "router", contract: STRANGER },
      /aggregator or router/,
    ],
    [
      "another function",
      { form: "router", fn: "remove_liquidity" },
      /not swap_exact_tokens_for_tokens/,
    ],
    // The dangerous lookalike: swap_exact_out takes the same seven arguments with the two
    // amounts meaning (max_in, amount_out), so reading them as an exact-in swap would hold the
    // wrong figures to the balance and the floor. The name is what stops it.
    [
      "the exact-out sibling, whose arguments would otherwise read as an exact-in swap",
      { form: "aggregator", fn: "swap_exact_out" },
      /not swap_exact_in/,
    ],
    [
      "the router's function called on the aggregator",
      { form: "aggregator", fn: SWAP_FUNCTION },
      /not swap_exact_in/,
    ],
    [
      "the aggregator paying another account",
      { form: "aggregator", to: OTHER_ACCOUNT },
      /does not pay this account/,
    ],
    [
      "an aggregator minimum under the floor",
      { form: "aggregator", minOut: FLOOR - 1n },
      /below your floor/,
    ],
    [
      "an aggregator swap spending less than the live balance",
      { form: "aggregator", amountIn: BALANCE - 1n },
      /amount_in/,
    ],
    ...([1, 25, 100] as const).map((bps): [string, SwapShape, RegExp] => [
      `a ${bps}-bps fee partner on the aggregator`,
      { form: "aggregator", partner: partner(bps) },
      /fee partner/,
    ]),
    ...(
      [
        ["its keys out of order", partnerMap(["id", sym("x")], ["bps", u32(0)])],
        ["bps twice", partnerMap(["bps", u32(0)], ["bps", u32(0)])],
        ["a third key", partnerMap(["bps", u32(0)], ["id", sym("x")], ["to", addr(STRANGER)])],
        ["no id", partnerMap(["bps", u32(0)])],
        ["another key in place of bps", partnerMap(["fee", u32(0)], ["id", sym("x")])],
        ["another key in place of id", partnerMap(["bps", u32(0)], ["to", sym("x")])],
        ["bps as an i32", partnerMap(["bps", xdr.ScVal.scvI32(0)], ["id", sym("x")])],
        ["bps as a u64", partnerMap(["bps", u64(0n)], ["id", sym("x")])],
        ["the id as a string", partnerMap(["bps", u32(0)], ["id", xdr.ScVal.scvString("x")])],
        ["a list, not a map", vec([u32(0), sym("x")])],
      ] as const
    ).map(([what, value]): [string, SwapShape, RegExp] => [
      `a 0-bps partner with ${what}`,
      { form: "aggregator", partner: value },
      /fee partner/,
    ]),
    ["less than the live balance", { form: "router", amountIn: BALANCE - 1n }, /amount_in/],
    ["a minimum under the floor", { form: "router", minOut: FLOOR - 1n }, /below your floor/],
    [
      "a route into something other than XLM",
      { form: "router", path: [TOKEN, STRANGER] },
      /token to XLM/,
    ],
    ["a route from another token", { form: "router", path: [STRANGER, XLM] }, /token to XLM/],
    ["paying another account", { form: "router", to: OTHER_ACCOUNT }, /does not pay this account/],
    ["a passed deadline", { form: "router", deadline: BigInt(NOW - 1) }, /deadline/],
    // A deadline in the future but inside the signing buffer: still refused, matching the same
    // 60-second buffer the transaction's own timeBounds are held to - a swap offered for signing
    // that the contract would already refuse by the time it is actually signed is not usable.
    [
      "a deadline too close to leave time to sign",
      { form: "router", deadline: BigInt(NOW + 30) },
      /deadline/,
    ],
    [
      "the aggregator swapping another token",
      { form: "aggregator", tokenIn: STRANGER },
      /token_in/,
    ],
    [
      "the aggregator buying another token",
      { form: "aggregator", tokenOut: STRANGER },
      /token_out/,
    ],
    [
      "foreign credentials",
      {
        form: "router",
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({
            address: new Address(ACCOUNT).toScAddress(),
            nonce: 1n,
            signatureExpirationLedger: 1,
            signature: xdr.ScVal.scvVoid(),
          })
        ),
      },
      /credentials other than/,
    ],
    [
      "a transfer to a Stellar account hidden in the tree",
      { form: "router", tree: () => [transferLeaf(OTHER_ACCOUNT)] },
      /Stellar account, not a pool/,
    ],
    [
      "a transfer of someone else's balance",
      { form: "router", tree: () => [transferLeaf(PAIR, BALANCE, OTHER_ACCOUNT)] },
      /other than this account's/,
    ],
    [
      "the tree moving more than the swap spends",
      { form: "router", tree: () => [transferLeaf(PAIR, BALANCE), transferLeaf(PAIR, 1n)] },
      /more of the token leave/,
    ],
    [
      "a call on a contract no swap needs",
      { form: "router", tree: () => [invocation(STRANGER, "transfer", [])] },
      /no swap needs/,
    ],
    [
      "something other than transfer on the token",
      {
        form: "router",
        tree: () => [invocation(TOKEN, "approve", [addr(ACCOUNT), addr(PAIR), i128(1n), u64(1n)])],
      },
      /authorize approve on the token/,
    ],
    [
      "another account named in a nested argument",
      {
        form: "router",
        tree: () => [invocation(ROUTER, SWAP_FUNCTION, [addr(OTHER_ACCOUNT)], [transferLeaf()])],
      },
      /account other than the one being closed/,
    ],
    [
      "a tree deeper than any route",
      {
        form: "aggregator",
        tree: () => [
          invocation(
            ROUTER,
            SWAP_FUNCTION,
            [],
            [
              invocation(
                ROUTER,
                SWAP_FUNCTION,
                [],
                [
                  invocation(
                    ROUTER,
                    SWAP_FUNCTION,
                    [],
                    [invocation(ROUTER, SWAP_FUNCTION, [], [transferLeaf()])]
                  ),
                ]
              ),
            ]
          ),
        ],
      },
      /deeper than a swap/,
    ],
    ["no authorization at all", { form: "router", noAuth: true }, /no authorization/],
  ];
  for (const [what, shape, message] of refusals) {
    test(`refuses ${what}`, () => {
      expect(() => assertConversionShape(swapTx(shape), expected())).toThrow(message);
    });
  }
});

describe("assertConversionShape on a swap the Soroswap API really built", () => {
  // Captured from the live API on mainnet (10 USDC -> XLM for a real holder), unsigned. The
  // registry that ships is what vouches for the contract it calls.
  const raw = TransactionBuilder.fromXDR(realSwap.xdr, Networks.PUBLIC) as Transaction;
  const capturedAt = Math.floor(Date.parse(realSwap.capturedAt) / 1000);
  const tx = withCloseExpiry(raw, capturedAt);
  const real = (over: Partial<ExpectedConversion> = {}): ExpectedConversion => ({
    token: realSwap.token,
    account: realSwap.account,
    xlm: XLM,
    amountIn: BigInt(realSwap.amountIn),
    minOut: BigInt(realSwap.minAmountOut),
    allowed: soroswapConversionContracts("mainnet", new Date(realSwap.capturedAt)),
    sequence: realSwap.sequenceBefore,
    nowSeconds: capturedAt,
    ...over,
  });

  test("is accepted with the close expiry, against the registry's aggregator", () => {
    expect(real().allowed.aggregator).toEqual([AGGREGATOR]);
    expect(() => assertConversionShape(tx, real())).not.toThrow();
  });

  test("is refused with the expiry the provider gave it", () => {
    expect(() => assertConversionShape(raw, real())).toThrow(/longer/);
  });

  test("keeps every part of the swap but the expiry when the close expiry replaces it", () => {
    expect(tx.timeBounds).toEqual({ minTime: "0", maxTime: String(capturedAt + 300) });
    expect(tx.fee).toBe(raw.fee);
    expect(tx.sequence).toBe(raw.sequence);
    const body = (t: Transaction) => {
      const envelope = t.toEnvelope();
      if (envelope.type !== "envelopeTypeTx") throw new Error("not a v1 envelope");
      const inner = envelope.v1.tx;
      return [inner.ext.toXDR("base64"), ...inner.operations.map((o) => o.toXDR("base64"))];
    };
    expect(body(tx)).toEqual(body(raw));
  });

  test("is accepted with a 0-bps partner written into it, and refused with a fee partner", () => {
    const original = withCloseExpiry(
      TransactionBuilder.fromXDR(realSwap.xdr, Networks.PUBLIC) as Transaction,
      capturedAt
    );
    const withPartner = (value: xdr.ScVal): Transaction => {
      const args = [...callOf(onlyOperation(original)).args];
      args[6] = value;
      const envelope = envelopeWithOperations(original, [
        withCallArgs(onlyOperation(original), args),
      ]);
      return TransactionBuilder.fromXDR(envelope, Networks.PUBLIC) as Transaction;
    };
    expect(() => assertConversionShape(withPartner(partner(0)), real())).not.toThrow();
    for (const bps of [1, 25, 100]) {
      expect(() => assertConversionShape(withPartner(partner(bps)), real())).toThrow(/fee partner/);
    }
  });

  test("is refused once a fee partner is written into it", () => {
    const original = withCloseExpiry(
      TransactionBuilder.fromXDR(realSwap.xdr, Networks.PUBLIC) as Transaction,
      capturedAt
    );
    const args = [...callOf(onlyOperation(original)).args];
    args[6] = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("bps"), val: xdr.ScVal.scvU32(1000) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("id"), val: xdr.ScVal.scvSymbol("x") }),
    ]);
    const envelope = envelopeWithOperations(original, [
      withCallArgs(onlyOperation(original), args),
    ]);
    const tampered = TransactionBuilder.fromXDR(envelope, Networks.PUBLIC) as Transaction;
    expect(() => assertConversionShape(tampered, real())).toThrow(/fee partner/);
  });

  test("is refused when the floor the user accepted is above what it guarantees", () => {
    expect(() =>
      assertConversionShape(tx, real({ minOut: BigInt(realSwap.minAmountOut) + 1n }))
    ).toThrow(/below your floor/);
  });
});

// ─── the round ───────────────────────────────────────────────────────────────

function account(balance: string, over: Partial<AccountState> = {}): AccountState {
  return {
    address: ACCOUNT,
    network: "mainnet",
    sequence: SEQUENCE,
    nativeBalanceLumens: "5.0000000",
    dataEntries: [],
    signers: [{ key: ACCOUNT, weight: 1, type: "ed25519_public_key" }],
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
    defiPositions: emptyDefiPositionsResult(ACCOUNT),
    defiPositionsWarnings: [],
    sorobanTokens: {
      tokens: [{ contract: TOKEN, balance, symbol: "TKN", decimals: 7, sources: ["list"] }],
      unreadable: [],
      coverage: [],
      eventsScanned: null,
      warnings: [],
    },
    ...over,
  };
}

function instanceEntry(contract: string, hashHex: string): rpc.Api.LedgerEntryResult {
  const key = new Contract(contract).getFootprint();
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(contract).toScAddress(),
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

function quoteFor(amountIn: bigint, amountOut: bigint): QuoteResponse {
  return soroswapQuote(TOKEN, XLM, { amountIn, amountOut });
}

const XOXNO_ROUTER = "CCVENFSVCBYDHVOACFZXMNNYVOZ3LKXPZYU5LUI4N7KTXOKRVYD7F3TR";

interface RoundWorld {
  balance: bigint | null;
  getFeeStats?: rpc.Server["getFeeStats"];
  /** XLM out the API quotes for the balance; null = no route. */
  quotedOut: bigint | null;
  /** What the API builds; defaults to a sound router swap at the quoted floor. */
  built?: (quote: QuoteResponse) => Transaction | null;
  /** The code hash the ledger reports for the called contract, when it is one of the Soroswap
   *  contracts (ROUTER/AGGREGATOR); defaults to the registry's real, matching mainnet hash. */
  liveHash?: string;
  /** The code hash the ledger reports when the called contract is the xBull router; defaults to
   *  the registry's real, matching mainnet hash so the pre-existing xBull round tests (which
   *  never set this) exercise the same live-code check Fix 1 added, without changing their own
   *  bodies. */
  xbullLiveHash?: string;
  /** When true, Soroswap's own quote/build stubs throw instead of running - proves a token
   *  pinned to another provider never touches Soroswap. */
  forbidSoroswap?: boolean;
  /** xBull's own fetch stub, serving both `/swaps/quote` and `/swaps/strict-send`; `null` (the
   *  default) means xBull is unreachable, matching every pre-existing test never entering that
   *  branch at all. */
  xbullFetch?: typeof fetch | null;
  /** The router(s) the xBull dispatch may call; defaults to the fixture's own real router. */
  xbullRouterAllowed?: string[];
  /** Authorization entries xBull's own simulation reports; empty unless set. */
  xbullAuth?: string[];
  xbullResourceFee?: string;
  /** Resolves xBull's opaque path indices to asset addresses; throws by default so a test that
   *  reaches it without configuring one fails loudly instead of silently returning nonsense. */
  xbullResolvePath?: (contractArgsXDR: string) => Promise<string[]>;
  /** XOXNO's own fetch stub; unreachable unless set. */
  xoxnoFetch?: typeof fetch;
  xoxnoAuth?: string[];
  xoxnoReverts?: boolean;
  xoxnoRouterAllowed?: string[];
  xoxnoLiveHash?: string;
}

function roundDeps(world: RoundWorld) {
  const sdk: ConversionSdk = {
    async quote() {
      if (world.quotedOut === null) throw new Error("No path found");
      return quoteFor(world.balance ?? 0n, world.quotedOut);
    },
    async build({ quote }) {
      const q = quote as QuoteResponse;
      const min = (BigInt(q.amountOut) * 9950n) / 10_000n;
      const tx = world.built
        ? world.built(q)
        : swapTx({ form: "router", amountIn: BigInt(q.amountIn), minOut: min });
      return { xdr: tx ? tx.toXDR() : "", action: "swap", description: "" };
    },
  };
  const forbiddenSdk: ConversionSdk = {
    async quote() {
      throw new Error("Soroswap must not be consulted for a token pinned to another provider");
    },
    async build() {
      throw new Error("Soroswap must not be consulted for a token pinned to another provider");
    },
  };
  return {
    rpc: {
      getFeeStats: world.getFeeStats ?? getFeeStatsAt(),
      async simulateTransaction() {
        if (world.balance === null) return contractSimulation("error", [], "0");
        return contractSimulation("ok", [], "100", nativeToScVal(world.balance, { type: "i128" }));
      },
      async getLedgerEntries(...keys: xdr.LedgerKey[]) {
        const key0 = keys[0]!;
        if (key0.type !== "contractData") throw new Error("not stubbed");
        const contract = Address.fromScAddress(key0.contractData.contract).toString();
        if (contract === XOXNO_ROUTER) {
          const live = world.xoxnoLiveHash ?? registryHash("mainnet", XOXNO_ROUTER);
          return { latestLedger: 1, entries: [instanceEntry(contract, live)] };
        }
        const defaultHash = contract === XBULL_ROUTER ? XBULL_ROUTER_HASH_LIVE : ROUTER_HASH_LIVE;
        const hash =
          contract === XBULL_ROUTER
            ? (world.xbullLiveHash ?? defaultHash)
            : (world.liveHash ?? defaultHash);
        return {
          latestLedger: 1,
          entries: [instanceEntry(contract, hash)],
        };
      },
    },
    conversion: { sdk: world.forbidSoroswap ? forbiddenSdk : sdk, now: () => NOW * 1000 },
    allowed: () => ALLOWED,
    xbull: {
      rpc: {
        async simulateTransaction() {
          return contractSimulation("ok", world.xbullAuth ?? [], world.xbullResourceFee ?? "0");
        },
      },
      xbull: {
        fetch: world.xbullFetch ?? null,
        baseUrl: "https://swap-api.xbull.io",
        now: () => NOW * 1000,
      },
      resolvePath:
        world.xbullResolvePath ??
        (async () => {
          throw new Error("resolvePath should not be called in this test");
        }),
    },
    xbullAllowed: () => ({ router: world.xbullRouterAllowed ?? [XBULL_ROUTER] }),
    xoxno: {
      rpc: {
        async simulateTransaction() {
          if (world.xoxnoReverts) return contractSimulation("error", [], "0");
          return contractSimulation(
            "ok",
            world.xoxnoAuth ?? [],
            "0",
            nativeToScVal(1n, { type: "i128" })
          );
        },
      },
      xoxno: {
        fetch: world.xoxnoFetch ?? null,
        baseUrl: "https://stellar-swap.xoxno.com",
        now: () => NOW * 1000,
      },
    },
    xoxnoAllowed: () => ({ router: world.xoxnoRouterAllowed ?? [XOXNO_ROUTER] }),
  };
}

const run = (
  state: AccountState,
  floors: Record<string, string | { minAmountOut: string; provider: ConversionProvider }>,
  world: RoundWorld
) =>
  buildTokenConversionRound(
    state,
    { [TOKEN]: "convert" },
    Object.fromEntries(
      Object.entries(floors).map(([contract, value]) => [
        contract,
        typeof value === "string" ? { minAmountOut: value, provider: "soroswap" as const } : value,
      ])
    ),
    "mainnet",
    SEQUENCE,
    5_000,
    roundDeps(world)
  );

describe("the token conversion round", () => {
  test("nothing due: no token answered convert, or the answered one was read as empty", async () => {
    expect(
      await buildTokenConversionRound(
        account("5"),
        { [TOKEN]: "leave" },
        {},
        "mainnet",
        SEQUENCE,
        5_000,
        roundDeps({ balance: 5n, quotedOut: 1n })
      )
    ).toBeNull();
    expect(await run(account("0"), { [TOKEN]: "1" }, { balance: 0n, quotedOut: 1n })).toBeNull();
  });

  test("a token that was held when the account was read and is gone now is a change of state", async () => {
    await expect(
      run(account("5"), { [TOKEN]: "1" }, { balance: 0n, quotedOut: 1n })
    ).rejects.toBeInstanceOf(AccountStateChangedError);
  });

  test("a missing floor, an unreadable balance, and a lost route are each named", async () => {
    await expect(run(account("5"), {}, { balance: 5n, quotedOut: 1n })).rejects.toMatchObject({
      code: "conversion_floor_missing",
    });
    await expect(
      run(account("5"), { [TOKEN]: "1" }, { balance: null, quotedOut: 1n })
    ).rejects.toMatchObject({
      code: "soroban_token_unreadable",
    });
    await expect(
      run(account("5"), { [TOKEN]: "1" }, { balance: 5n, quotedOut: null })
    ).rejects.toMatchObject({
      code: "soroban_token_route_lost",
    });
  });

  test("a sound build is offered as the round's transaction, decoded and summarized", async () => {
    const round = await run(
      account(BALANCE.toString()),
      { [TOKEN]: FLOOR.toString() },
      {
        balance: BALANCE,
        quotedOut: 524_963_090n,
      }
    );
    expect(round).not.toBeNull();
    expect(round!.transaction.covers).toEqual(["HANDLE_ASSETS"]);
    expect(round!.transaction.sourceSequence).toBe(SEQUENCE);
    expect(round!.remainingSteps).toBe(0);
    expect(round!.transaction.intent.summary).toBe(
      "Exchange 10 TKN for at least 52 XLM through Soroswap"
    );
    const op = round!.transaction.intent.operations[0]!;
    expect(op.type).toBe("invoke_host_function");
    if (op.type === "invoke_host_function") {
      expect(op.contract).toBe(ROUTER);
      expect(op.function).toBe(SWAP_FUNCTION);
      expect(op.accountsReferenced).toEqual([ACCOUNT]);
      expect(op.authDepth).toBe(1);
    }
  });

  test("a Soroswap build bids the inclusion fee the fee stats price, whatever the API put in it", async () => {
    const round = await run(
      account(BALANCE.toString()),
      { [TOKEN]: FLOOR.toString() },
      { balance: BALANCE, quotedOut: 524_963_090n, getFeeStats: getFeeStatsAt("200") }
    );
    expect(TransactionBuilder.fromXDR(round!.transaction.xdr, Networks.PUBLIC).fee).toBe(
      String(50_000 + 400)
    );
  });

  test("a fee surge above the cap refuses the conversion by name", async () => {
    await expect(
      run(
        account(BALANCE.toString()),
        { [TOKEN]: FLOOR.toString() },
        {
          balance: BALANCE,
          quotedOut: 524_963_090n,
          getFeeStats: getFeeStatsAt(String(MAX_SOROBAN_INCLUSION_FEE_STROOPS)),
        }
      )
    ).rejects.toMatchObject({
      code: "soroban_token_conversion_failed",
      message: expect.stringMatching(/fees are surging/),
    });
  });

  test("a build whose shape deviates, or whose contract runs other code than the registry verified, is refused", async () => {
    const diverted = run(
      account(BALANCE.toString()),
      { [TOKEN]: FLOOR.toString() },
      {
        balance: BALANCE,
        quotedOut: 524_963_090n,
        // minOut set to clear the round's own fresh-quote floor (the same 9950/10000 the default
        // build applies), so the deviation under test - the destination - is what trips the check.
        built: (q) =>
          swapTx({
            form: "router",
            amountIn: BigInt(q.amountIn),
            minOut: (BigInt(q.amountOut) * 9950n) / 10_000n,
            to: OTHER_ACCOUNT,
          }),
      }
    );
    await expect(diverted).rejects.toMatchObject({ code: "soroban_token_conversion_unsafe" });
    await expect(diverted).rejects.toThrow(/does not pay this account/);

    const otherCode = run(
      account(BALANCE.toString()),
      { [TOKEN]: FLOOR.toString() },
      {
        balance: BALANCE,
        quotedOut: 524_963_090n,
        liveHash: "00".repeat(32),
      }
    );
    await expect(otherCode).rejects.toMatchObject({ code: "soroban_token_conversion_unsafe" });
    await expect(otherCode).rejects.toThrow(/not the code the registry verified/);

    const empty = run(
      account(BALANCE.toString()),
      { [TOKEN]: FLOOR.toString() },
      {
        balance: BALANCE,
        quotedOut: 524_963_090n,
        built: () => null,
      }
    );
    await expect(empty).rejects.toMatchObject({ code: "soroban_token_conversion_failed" });
  });

  test("a fresh quote whose floor falls under the one agreed to is a drift, with both figures", async () => {
    const promise = run(
      account(BALANCE.toString()),
      { [TOKEN]: FLOOR.toString() },
      {
        balance: BALANCE,
        quotedOut: 521_000_000n, // floor under slippage: 518,395,000 < 520,000,000
      }
    );
    await expect(promise).rejects.toMatchObject({ code: "quote_drifted" });
    await expect(promise).rejects.toThrow(/51\.8395 XLM, below the 52 XLM you agreed to/);
  });

  test("a conversion-impact confirmation changes nothing the build holds the swap to: the pinned floor and quote_drifted stand as before", async () => {
    // The confirmation is a plan and interface gate. The build reads only the convert answer's
    // floor and provider, so the same answers with and without a confirmation pin the same floor.
    const byId = [{ id: tokenDecisionId(TOKEN), asset: TOKEN }];
    const convert = {
      id: tokenDecisionId(TOKEN),
      choice: "convert_to_xlm",
      params: { minAmountOut: FLOOR.toString(), provider: "soroswap" as const },
    };
    const confirmation = {
      id: conversionImpactDecisionId(TOKEN),
      choice: CONVERSION_IMPACT_ACK_CHOICE,
      params: { minAmountOut: FLOOR.toString() },
    };
    const without = tokenConversionFloors([convert], byId);
    const withIt = tokenConversionFloors([convert, confirmation], byId);
    expect(withIt).toEqual(without);
    const promise = run(account(BALANCE.toString()), withIt, {
      balance: BALANCE,
      quotedOut: 521_000_000n,
    });
    await expect(promise).rejects.toMatchObject({ code: "quote_drifted" });
    await expect(promise).rejects.toThrow(/51\.8395 XLM, below the 52 XLM you agreed to/);
  });

  /** Serves `/swaps/quote` and `/swaps/strict-send` from one stub, the way `defaultXBullConversionDeps`
   *  wires a single `fetch` to both call sites (the round's quote call and `buildXBullConversion`'s
   *  build call). `/swaps/quote` echoes the caller's own requested amount back as `fromAmount` so
   *  the quote always clears `quoteTokenToXlmViaXBull`'s `quotedIn !== amountIn` check regardless
   *  of which balance a given test uses. */
  function xbullFetchStub(toAmount: string, contractArgsXDR: string | null): typeof fetch {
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

  /** A bare `strict_send` root authorization, with no sub-invocations - the round's own dispatch
   *  never inspects `walkXBullAuth`'s tree shape beyond what `assertXBullConversionShape` (unit-
   *  tested directly in `xbull-conversion-round.test.ts`) already covers, so an empty tree that
   *  moves nothing is sufficient to prove the round wires xBull's build through correctly. */
  function xbullAuthEntry(router: string): string {
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(router).toScAddress(),
            functionName: XBULL_SWAP_FUNCTION,
            args: [],
          })
        ),
        subInvocations: [],
      }),
    }).toXDR("base64");
  }

  test("a token pinned to the xbull provider is built and validated through the xbull path, never soroswap's", async () => {
    // The fixture's own contractArgsXDR bakes in a fixed amount (478,000,000) and min_to_get
    // (9,129,329,763), captured from a real, already-executed mainnet transaction (Task 1) - so
    // the live balance this round re-reads, and the pinned/fresh floors it computes, are chosen
    // to be consistent with those baked figures rather than the file's other TOKEN/BALANCE/FLOOR
    // constants (which this test does not use for the balance or floor math).
    const liveBalance = BigInt(xbullFixture.amount);
    const freshAmountOut = "9175000000"; // floor 9,129,125,000: under the baked min_to_get, above the pinned floor
    const pinnedFloor = "9000000000";
    const round = await run(
      account(xbullFixture.amount, { address: xbullFixture.decoded.from }),
      { [TOKEN]: { minAmountOut: pinnedFloor, provider: "xbull" } },
      {
        balance: liveBalance,
        quotedOut: null,
        forbidSoroswap: true,
        xbullFetch: xbullFetchStub(freshAmountOut, xbullFixture.contractArgsXDR),
        xbullAuth: [xbullAuthEntry(XBULL_ROUTER)],
        xbullResolvePath: async () => [TOKEN, XLM],
        getFeeStats: getFeeStatsAt("200"),
      }
    );
    expect(round).not.toBeNull();
    expect(round!.transaction.covers).toEqual(["HANDLE_ASSETS"]);
    expect(round!.transaction.sourceSequence).toBe(SEQUENCE);
    expect(TransactionBuilder.fromXDR(round!.transaction.xdr, Networks.PUBLIC).fee).toBe("400");
    expect(round!.transaction.intent.summary).toContain("through xBull");
    expect(round!.transaction.intent.summary).not.toContain("Soroswap");
  });

  test("an xbull build whose called contract runs code other than the registry's xbull router is refused", async () => {
    // Fix 1: the xBull branch must re-read the live wasm hash behind the called address, exactly
    // like the Soroswap branch already does, not merely check the address against an allowlist.
    const liveBalance = BigInt(xbullFixture.amount);
    const freshAmountOut = "9175000000";
    const pinnedFloor = "9000000000";
    const promise = run(
      account(xbullFixture.amount, { address: xbullFixture.decoded.from }),
      { [TOKEN]: { minAmountOut: pinnedFloor, provider: "xbull" } },
      {
        balance: liveBalance,
        quotedOut: null,
        forbidSoroswap: true,
        xbullFetch: xbullFetchStub(freshAmountOut, xbullFixture.contractArgsXDR),
        xbullAuth: [xbullAuthEntry(XBULL_ROUTER)],
        xbullResolvePath: async () => [TOKEN, XLM],
        // The router's address is still in the allowlist, but the code the ledger actually
        // reports behind it is not the one the registry verified.
        xbullLiveHash: "00".repeat(32),
      }
    );
    await expect(promise).rejects.toMatchObject({ code: "soroban_token_conversion_unsafe" });
    await expect(promise).rejects.toThrow(/not the code the registry verified/);
  });

  test("quote_drifted still fires when the pinned provider's fresh floor falls under the accepted one", async () => {
    const promise = run(
      account(BALANCE.toString()),
      { [TOKEN]: { minAmountOut: "9200000000", provider: "xbull" } },
      {
        balance: BALANCE,
        quotedOut: null,
        forbidSoroswap: true,
        // toAmount 9,000,000,000 -> floor 8,955,000,000, under the 9,200,000,000 pinned above.
        xbullFetch: xbullFetchStub("9000000000", null),
      }
    );
    await expect(promise).rejects.toMatchObject({ code: "quote_drifted" });
  });
});

// ─── a token pinned to XOXNO ─────────────────────────────────────────────────

describe("a conversion pinned to XOXNO", () => {
  const { token, account: holder, quote } = xoxnoFixture;
  const floor = readXoxnoRoute(Buffer.from(quote.routeXdr, "base64"))!.minOut;
  const envelope = (
    TransactionBuilder.fromXDR(xoxnoFixture.xdr, Networks.PUBLIC) as Transaction
  ).toEnvelope();
  if (envelope.type !== "envelopeTypeTx") throw new Error("the fixture is not a v1 envelope");
  const body = envelope.v1.tx.operations[0]!.body;
  if (body.type !== "invokeHostFunction") throw new Error("the fixture is not a contract call");
  const auth = body.invokeHostFunctionOp.auth.map((entry) => entry.toXdr("base64"));

  const convert = (world: Partial<RoundWorld> = {}, minAmountOut = floor.toString()) => {
    const state = account(quote.amountIn, { address: holder });
    state.sorobanTokens!.tokens[0]!.contract = token;
    return buildTokenConversionRound(
      state,
      { [token]: "convert" },
      { [token]: { minAmountOut, provider: "xoxno" } },
      "mainnet",
      SEQUENCE,
      5_000,
      roundDeps({
        balance: BigInt(quote.amountIn),
        quotedOut: null,
        forbidSoroswap: true,
        xoxnoFetch: fakeFetch(async () => new Response(JSON.stringify(quote))),
        xoxnoAuth: auth,
        ...world,
      })
    );
  };

  test("is quoted, built and checked through XOXNO alone", async () => {
    const round = await convert({ getFeeStats: getFeeStatsAt("200") });
    expect(round!.transaction.coversTargets).toEqual([token]);
    expect(round!.transaction.intent.summary).toContain("through XOXNO");
    expect(TransactionBuilder.fromXDR(round!.transaction.xdr, Networks.PUBLIC).fee).toBe("400");
    const op = round!.transaction.intent.operations[0]!;
    if (op.type !== "invoke_host_function") throw new Error("not an invocation");
    expect([op.contract, op.function]).toEqual([XOXNO_ROUTER, "execute_strategy"]);
    expect(op.args).toEqual([
      holder,
      quote.amountIn,
      Buffer.from(quote.routeXdr, "base64").toString("hex"),
    ]);
  });

  test("is refused by name when the registry, the route, the rate, the simulation or the code is not there", async () => {
    await expect(convert({ xoxnoRouterAllowed: [] })).rejects.toMatchObject({
      code: "soroban_token_conversion_unavailable",
      message: expect.stringContaining("through XOXNO"),
    });
    const noRoute = fakeFetch(
      async () => new Response(JSON.stringify({ code: "no_route" }), { status: 404 })
    );
    await expect(convert({ xoxnoFetch: noRoute })).rejects.toMatchObject({
      code: "soroban_token_route_lost",
    });
    await expect(convert({}, (floor + 1n).toString())).rejects.toMatchObject({
      code: "quote_drifted",
    });
    await expect(convert({ xoxnoReverts: true })).rejects.toMatchObject({
      code: "soroban_token_conversion_failed",
    });
    await expect(convert({ xoxnoAuth: [] })).rejects.toMatchObject({
      code: "soroban_token_conversion_unsafe",
    });
    await expect(convert({ xoxnoLiveHash: "00".repeat(32) })).rejects.toThrow(
      /not the code the registry verified/
    );
  });

  test("is confirmed at plan time only when the simulated swap runs, pays the minimum and has the right shape", async () => {
    const planned: TokenConversionQuote = {
      token,
      amountIn: quote.amountIn,
      amountOut: quote.amountOut,
      minAmountOut: floor.toString(),
      platform: "aggregator",
      route: ["xoxno"],
      raw: quote,
    };
    const confirm = (delivers: bigint, entries = auth, router = [XOXNO_ROUTER]) =>
      confirmXoxnoSwap(
        planned,
        holder,
        "mainnet",
        SEQUENCE,
        { router },
        {
          rpc: {
            simulateTransaction: async () =>
              contractSimulation("ok", entries, "0", nativeToScVal(delivers, { type: "i128" })),
          },
          xoxno: { fetch: null, baseUrl: "https://unset.test", now: () => NOW * 1000 },
        }
      );
    expect(await confirm(floor)).toBe(true);
    expect(await confirm(floor - 1n)).toBe(false);
    expect(await confirm(floor, [])).toBe(false);
    expect(await confirm(floor, auth, [])).toBe(false);
  });
});

// ─── resolveXBullPath, reached only through defaultTokenConversionRoundDeps's own wiring ────────
//
// resolveXBullPath itself is not exported; every real caller reaches it through
// `defaultTokenConversionRoundDeps(rpc).xbull.resolvePath`, so these tests do too. Fixture:
// `xbull-strict-send-sample.json`'s own `assetMap` (the contract's real Map(u32) storage, indices
// 0-40) and `corroboratingEvents` (real multi-hop `strict_send` paths the contract itself emitted).

describe("resolveXBullPath (via defaultTokenConversionRoundDeps)", () => {
  const assetMap = xbullFixture.assetMap as unknown as Record<string, string>;

  /** Serves the fixture's Map(u32) storage: `getLedgerEntries` decodes the queried index out of
   *  the key resolveXBullPath itself builds (`scvVec([scvSymbol("Map"), scvU32(index)])`) and
   *  answers from `map`, or an empty result for an index the map does not have - proving a
   *  missing entry is a real "no ledger entry" case, not a stubbing shortcut. */
  function xbullStorageRpc(
    map: Record<string, string>
  ): Pick<rpc.Server, "getFeeStats" | "getLedgerEntries" | "simulateTransaction"> {
    return {
      getFeeStats: getFeeStatsAt(),
      async getLedgerEntries(...keys: xdr.LedgerKey[]) {
        const key0 = keys[0]!;
        if (key0.type !== "contractData") throw new Error("not stubbed");
        const contractData = key0.contractData;
        const mapKey = contractData.key;
        if (mapKey.type !== "scvVec") throw new Error("not stubbed");
        const indexVal = mapKey.vec![1]!;
        if (indexVal.type !== "scvU32") throw new Error("not stubbed");
        const index = indexVal.u32;
        const address = map[String(index)];
        if (address === undefined) {
          return { latestLedger: 1, entries: [] };
        }
        const val = xdr.LedgerEntryData.contractData(
          new xdr.ContractDataEntry({
            ext: xdr.ExtensionPoint.v0(),
            contract: contractData.contract,
            key: contractData.key,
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
        throw new Error("resolveXBullPath must never simulate a transaction");
      },
    };
  }

  /** The fixture's own captured `contractArgsXDR`, with its `path` argument (index 4) swapped for
   *  a different set of tuples - everything else (contract address, from/to/amount/refs) is left
   *  exactly as captured, since resolveXBullPath reads only the contract address and the path. */
  function withPath(tuples: number[][]): string {
    const base = xdr.InvokeContractArgs.fromXDR(xbullFixture.contractArgsXDR, "base64");
    const args = base.args;
    const pathScVal = xdr.ScVal.scvVec(
      tuples.map((hop) => xdr.ScVal.scvVec(hop.map((n) => xdr.ScVal.scvU32(n))))
    );
    const newArgs = args.map((a, i) => (i === 4 ? pathScVal : a));
    return new xdr.InvokeContractArgs({
      contractAddress: base.contractAddress,
      functionName: base.functionName,
      args: newArgs,
    }).toXDR("base64");
  }

  test("resolves the fixture's own one-hop path ([[4,25,1112,33]]) to [fromAsset, toAsset]", async () => {
    const deps = defaultTokenConversionRoundDeps(xbullStorageRpc(assetMap));
    const resolved = await deps.xbull.resolvePath(xbullFixture.contractArgsXDR);
    expect(resolved).toEqual([xbullFixture.fromAsset, xbullFixture.toAsset]);
  });

  test("resolves a real 3-hop corroborating path to its correct 4-address chain, proving the new hop-continuity check does not false-positive on real data", async () => {
    const threeHop = xbullFixture.corroboratingEvents.find((e) => e.path.length === 3)!;
    const deps = defaultTokenConversionRoundDeps(xbullStorageRpc(assetMap));
    const resolved = await deps.xbull.resolvePath(withPath(threeHop.path));
    expect(resolved).toEqual([assetMap["0"], assetMap["25"], assetMap["38"], assetMap["33"]]);
  });

  test("a missing map entry throws a clear error instead of resolving to undefined", async () => {
    const deps = defaultTokenConversionRoundDeps(xbullStorageRpc(assetMap));
    // Index 999 is not in the fixture's map (captured for indices 0-40 only).
    await expect(deps.xbull.resolvePath(withPath([[4, 25, 1112, 999]]))).rejects.toThrow(
      /no entry for index 999/
    );
  });

  test("a disconnected path - a middle hop whose in-index does not match the previous hop's out-index - is refused", async () => {
    const deps = defaultTokenConversionRoundDeps(xbullStorageRpc(assetMap));
    // Hop 0 ends at index 33; hop 1 starts at index 99, not 33 - the chain does not continue.
    await expect(
      deps.xbull.resolvePath(
        withPath([
          [4, 25, 1112, 33],
          [4, 99, 1, 33],
        ])
      )
    ).rejects.toThrow(/disconnected/);
  });

  test("a path longer than MAX_XBULL_PATH_HOPS is refused before any ledger read", async () => {
    let reads = 0;
    const storage = xbullStorageRpc(assetMap);
    const counting = {
      ...storage,
      getLedgerEntries: (...keys: xdr.LedgerKey[]) => {
        reads++;
        return storage.getLedgerEntries(...keys);
      },
    };
    const hops = Array.from({ length: MAX_XBULL_PATH_HOPS + 1 }, () => [4, 25, 1112, 25]);
    const deps = defaultTokenConversionRoundDeps(counting);
    await expect(deps.xbull.resolvePath(withPath(hops))).rejects.toThrow(/more than the 8/);
    expect(reads).toBe(0);
  });
});
