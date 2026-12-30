import type { AccountState, AssetDisposition, CloseTransaction, Network } from "@lumenwipe/types";
import { envelopeOps, invokedContract } from "@/lib/stellar/envelope-ops";
import {
  Address,
  Contract,
  Transaction,
  TransactionBuilder,
  rpc as stellarRpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { maxSorobanExitFeeStroops, TX_TIMEOUT_SECONDS } from "@/config/constants";
import { NETWORK_PASSPHRASES } from "@/config/networks";
import { assertStillHeld } from "@/lib/close-api/state-drift";
import {
  resolveCode,
  soroswapConversionContracts,
  xbullConversionContracts,
  xoxnoConversionContracts,
} from "@/lib/contract-registry";
import { readLiveCodeIdentity } from "@/lib/stellar/contract-instance";
import {
  SorobanFeeSurgeError,
  sorobanInclusionFee,
  withInclusionFee,
} from "@/lib/stellar/soroban-fee";
import { intentFromXdr } from "@/lib/stellar/intent/serialize";
import {
  buildTokenConversion,
  defaultConversionDeps,
  quoteTokenToXlm,
  xlmContractId,
  type ConversionDeps,
  type TokenConversionQuote,
  type XBullRawQuote,
  type XoxnoRawQuote,
} from "@/lib/soroswap/conversion-quotes";
import { CONTRACT_ID, addressOf, bigOf, collectAccounts } from "@/lib/stellar/scval-read";
import { formatTokenAmount } from "@/lib/utils/token-amounts";
import { stroopsToXlm } from "@/lib/utils/amounts";
import { TokenTransferBlockedError, liveTokenBalance } from "./token-transfer-round";
import {
  assertXBullConversionShape,
  buildXBullConversion,
  type XBullBuildDeps,
} from "./xbull-conversion-round";
import {
  assertXoxnoConversionShape,
  buildXoxnoConversion,
  type ExpectedXoxnoConversion,
  type XoxnoBuildDeps,
} from "./xoxno-conversion-round";
import { defaultXBullConversionDeps, quoteTokenToXlmViaXBull } from "@/lib/xbull/conversion-quotes";
import { defaultXoxnoConversionDeps, quoteTokenToXlmViaXoxno } from "@/lib/xoxno/conversion-quotes";
import type { ConversionProvider } from "@/lib/kill-switches/blockers";
import { CheckFailed, checkReason } from "@/i18n/check-failed";
import { messageOf, text } from "@/i18n/text";
import { withSummary } from "@/lib/stellar/intent/summary";

/**
 * The Soroban token conversion round (#161): one transaction per token the user chose to convert,
 * quoted and built through the Soroswap API against the live balance, then decoded and held to
 * the shape a swap must have before it is offered to sign. Runs after the token transfers and
 * before anything classic, one token per round like the exits.
 *
 * Trust here is by structure, not by source. The API builds the bytes; this module refuses them
 * unless: the transaction is the account's own next transaction with no memo and one operation;
 * that operation is `swap_exact_in` on the registry's Soroswap aggregator or
 * `swap_exact_tokens_for_tokens` on its router, confirmed by the contract's live code hash and not
 * just its address; the arguments spend exactly the live balance of the chosen token, deliver XLM
 * to the account itself, set a minimum no lower than the floor the user was shown, and charge no
 * partner fee; and the authorization tree the signature
 * satisfies invokes nothing but the aggregator, its adapters, the router, and the token - every
 * `transfer` of the token from the account, none to a Stellar account. The browser re-checks the
 * same shape from the user's own inputs before signing (architecture.md §10.1).
 *
 * `quote_drifted` is the market moving against the user between plan and build: the fresh quote's
 * floor falls under the one they agreed to, so the build stops and asks for a fresh decision
 * rather than swapping at a rate nobody accepted.
 */

export interface TokenConversionRoundDeps {
  rpc: Pick<stellarRpc.Server, "getFeeStats" | "simulateTransaction" | "getLedgerEntries">;
  conversion: ConversionDeps;
  /** Everything an xBull build needs: its own RPC view, its HTTP deps, and the live path
   *  resolver (`resolveXBullPath` below, by default). A sibling of `conversion` above - one
   *  provider's worth of build dependencies per field, never mixed. */
  xbull: XBullBuildDeps;
  xoxno: XoxnoBuildDeps;
  /** Which contracts a conversion may invoke on this network; the registry's, by default. */
  allowed: (network: Network) => { aggregator: string[]; adapters: string[]; routers: string[] };
  /** Which router xBull may invoke on this network; the registry's, by default. */
  xbullAllowed: (network: Network) => { router: string[] };
  /** Which aggregator a XOXNO swap may invoke on this network; the registry's, by default. */
  xoxnoAllowed: (network: Network) => { router: string[] };
}

export interface TokenConversionRound {
  transaction: CloseTransaction;
  remainingSteps: number;
}

export const SWAP_FUNCTION = "swap_exact_tokens_for_tokens";
export const AGGREGATOR_SWAP_FUNCTION = "swap_exact_in";
/** A bound, not the expected shape: the aggregator authorizes only itself and one transfer. */
const MAX_AUTH_DEPTH = 4;
/** Applied to every expiry a swap carries - the transaction's own timeBounds and the contract-level
 *  `deadline` argument alike - so a swap offered for signing has room to actually be signed. */
const SIGNING_BUFFER_SECONDS = 60n;

export function defaultTokenConversionRoundDeps(
  rpc: TokenConversionRoundDeps["rpc"]
): TokenConversionRoundDeps {
  return {
    rpc,
    conversion: defaultConversionDeps(),
    xbull: {
      rpc,
      xbull: defaultXBullConversionDeps(),
      resolvePath: (contractArgsXDR) => resolveXBullPath(rpc, contractArgsXDR),
    },
    xoxno: { rpc, xoxno: defaultXoxnoConversionDeps() },
    allowed: soroswapConversionContracts,
    xbullAllowed: xbullConversionContracts,
    xoxnoAllowed: xoxnoConversionContracts,
  };
}

/**
 * Resolves xBull's `path` argument's opaque indices to the asset addresses they name, by
 * reading the router's own `Map(u32)` persistent storage entries live - never cached, never
 * inferred from the quote - the same "re-read exact on-chain state right before building" rule
 * every other exit already follows. Confirmed field order (Task 1, cross-referenced from two
 * independent live mainnet sources: the contract's own Map(u32) storage and 15 real
 * `strict_send` events, including multi-hop self-consistency checks): `(u32, u32, u32, u32)` =
 * `[protocol_id, in_asset_index, pool_id, out_asset_index]`. `IN_INDEX_POSITION` and
 * `OUT_INDEX_POSITION` below are that confirmed order, not a guess - see
 * `apps/api/tests/fixtures/xbull-strict-send-sample.json`'s own `pathTupleOrder` field, captured
 * from the same research.
 */
/** The most hops an xBull path may have; each costs one ledger read to resolve. Real routes
 *  seen on mainnet have at most three. */
export const MAX_XBULL_PATH_HOPS = 8;

export async function resolveXBullPath(
  rpc: Pick<stellarRpc.Server, "getLedgerEntries">,
  contractArgsXDR: string
): Promise<string[]> {
  const contractArgs = xdr.InvokeContractArgs.fromXdr(contractArgsXDR, "base64");
  const args = contractArgs.args;
  const pathArg = args[4]!;
  const tuples = scValToNative(pathArg) as number[][];
  if (tuples.length > MAX_XBULL_PATH_HOPS) {
    throw new CheckFailed(
      text("check.pathHops", { hops: tuples.length, max: MAX_XBULL_PATH_HOPS })
    );
  }
  const contract = new Contract(Address.fromScAddress(contractArgs.contractAddress).toString());
  const IN_INDEX_POSITION = 1;
  const OUT_INDEX_POSITION = 3;
  const indices = new Set<number>();
  for (let i = 0; i < tuples.length; i++) {
    const hop = tuples[i]!;
    if (i > 0 && hop[IN_INDEX_POSITION] !== tuples[i - 1]![OUT_INDEX_POSITION]) {
      throw new CheckFailed(text("check.pathDisconnected", { hop: i, previous: i - 1 }));
    }
    indices.add(hop[IN_INDEX_POSITION]!);
    indices.add(hop[OUT_INDEX_POSITION]!);
  }
  const resolved = new Map<number, string>();
  for (const index of indices) {
    const key = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Map"), xdr.ScVal.scvU32(index)]);
    const entries = await rpc.getLedgerEntries(
      xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: contract.address().toScAddress(),
          key,
          durability: xdr.ContractDataDurability.persistent,
        })
      )
    );
    const entry = entries.entries?.[0];
    if (!entry) throw new CheckFailed(text("check.assetMapMissing", { index }));
    if (entry.val.type !== "contractData") {
      throw new CheckFailed(text("check.assetMapNotData", { index }));
    }
    resolved.set(index, scValToNative(entry.val.contractData.val) as string);
  }
  return tuples.flatMap((hop, i) =>
    i === 0
      ? [resolved.get(hop[IN_INDEX_POSITION]!)!, resolved.get(hop[OUT_INDEX_POSITION]!)!]
      : [resolved.get(hop[OUT_INDEX_POSITION]!)!]
  );
}

function short(id: string): string {
  return `${id.slice(0, 4)}…${id.slice(-4)}`;
}

export interface ExpectedConversion {
  token: string;
  account: string;
  xlm: string;
  amountIn: bigint;
  /** The least XLM the swap may deliver: the user's floor. */
  minOut: bigint;
  allowed: { aggregator: string[]; adapters: string[]; routers: string[] };
  /** The account's sequence number before this transaction. */
  sequence: string;
  nowSeconds: number;
}

/** The swap call's own arguments, in the shape of the contract it calls. */
function assertSwapArgs(
  args: xdr.ScVal[],
  kind: "aggregator" | "router",
  expected: ExpectedConversion
): void {
  if (kind === "router") {
    if (args.length !== 5) throw new CheckFailed(text("check.routerArgs", { found: args.length }));
    // Router: (amount_in, amount_out_min, path, to, deadline).
    const [amountIn, minOut, path, to, deadline] = args;
    if (bigOf(amountIn!) !== expected.amountIn)
      throw new CheckFailed(text("check.amountInNotLive"));
    const min = bigOf(minOut!);
    if (min === null || min < expected.minOut) throw new CheckFailed(text("check.amountOutMin"));
    if (path!.type !== "scvVec") throw new CheckFailed(text("check.pathNotList"));
    const hops = (path!.vec ?? []).map(addressOf);
    if (hops.length < 2 || hops[0] !== expected.token || hops[hops.length - 1] !== expected.xlm) {
      throw new CheckFailed(text("check.routeEnds"));
    }
    if (hops.some((h) => h === null || !CONTRACT_ID.test(h))) {
      throw new CheckFailed(text("check.routeNotToken"));
    }
    if (addressOf(to!) !== expected.account) throw new CheckFailed(text("check.notPayingAccount"));
    const dl = bigOf(deadline!);
    // The same signing buffer the transaction-level timebounds require: a deadline the
    // contract itself will already refuse by the time the user can sign is not a usable swap.
    if (dl === null || dl < BigInt(expected.nowSeconds) + SIGNING_BUFFER_SECONDS) {
      throw new CheckFailed(text("check.deadline"));
    }
    return;
  }
  // Aggregator: (user, token_in, amount_in, token_out, min_out, routes, partner). It pays `user`
  // and has no deadline of its own; the transaction's time bounds are the only expiry.
  if (args.length !== 7)
    throw new CheckFailed(text("check.aggregatorArgs", { found: args.length }));
  const [user, tokenIn, amountIn, tokenOut, minOut, routes, partner] = args;
  if (addressOf(user!) !== expected.account) throw new CheckFailed(text("check.notPayingAccount"));
  if (addressOf(tokenIn!) !== expected.token) throw new CheckFailed(text("check.tokenIn"));
  if (bigOf(amountIn!) !== expected.amountIn) throw new CheckFailed(text("check.amountInNotLive"));
  if (addressOf(tokenOut!) !== expected.xlm) throw new CheckFailed(text("check.tokenOut"));
  const min = bigOf(minOut!);
  if (min === null || min < expected.minOut) throw new CheckFailed(text("check.minOut"));
  if (routes!.type !== "scvVec") throw new CheckFailed(text("check.routesNotList"));
  if (partner!.type !== "scvVoid" && !isZeroFeePartner(partner!)) {
    throw new CheckFailed(text("check.feePartner"));
  }
}

/**
 * `Some(Partner { bps: 0, id })`, which the Soroswap API attaches to every keyed build: a partner
 * at 0 bps only labels the swap, and the aggregator charges its own 10 bps as with `None`. Any
 * other bps replaces that fee with the partner's, from 25 bps up to 10%. The entries are read in
 * order because the host stores a map's keys sorted and unique, so `bps` then `id` is the only
 * encoding of the struct; the id is trusted for nothing.
 */
function isZeroFeePartner(partner: xdr.ScVal): boolean {
  if (partner.type !== "scvMap") return false;
  const entries = partner.map ?? [];
  if (entries.length !== 2) return false;
  const [bps, id] = entries as [xdr.ScMapEntry, xdr.ScMapEntry];
  return (
    bps.key.type === "scvSymbol" &&
    bps.key.sym.toString() === "bps" &&
    bps.val.type === "scvU32" &&
    bps.val.u32 === 0 &&
    id.key.type === "scvSymbol" &&
    id.key.sym.toString() === "id" &&
    id.val.type === "scvSymbol"
  );
}

/**
 * Walks one authorized invocation: every contract must be one a conversion may reach, every
 * transfer of the token must be the account's own and to a contract, and nothing may be deeper
 * than a route needs. Returns the token amount the tree moves out of the account.
 */
function walkAuth(
  node: xdr.SorobanAuthorizedInvocation,
  expected: ExpectedConversion,
  depth: number
): bigint {
  if (depth > MAX_AUTH_DEPTH) throw new CheckFailed(text("check.authTooDeep"));
  const fn = node.function;
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") {
    throw new CheckFailed(text("check.authNotCall"));
  }
  const call = fn.contractFn;
  const contract = Address.fromScAddress(call.contractAddress).toString();
  const name = call.functionName.toString();
  const reachable = new Set([
    ...expected.allowed.aggregator,
    ...expected.allowed.adapters,
    ...expected.allowed.routers,
    expected.token,
  ]);
  if (!reachable.has(contract)) {
    throw new CheckFailed(text("check.authUnneededContract", { contract: short(contract) }));
  }
  let moved = 0n;
  if (contract !== expected.token && !name.startsWith("swap")) {
    // A prefix rather than an exact name: the aggregator, its adapters, and the router each have
    // their own swap entry points, and a route may legitimately use any of them. What this rules
    // out is everything that is not a swap at all - an admin call, an upgrade, an approval.
    throw new CheckFailed(text("check.authNotSwap", { fn: name, contract: short(contract) }));
  }
  if (contract === expected.token) {
    if (name !== "transfer") throw new CheckFailed(text("check.authOnToken", { fn: name }));
    const args = call.args;
    if (args.length !== 3) throw new CheckFailed(text("check.transferThreeArgs"));
    if (addressOf(args[0]!) !== expected.account) {
      throw new CheckFailed(text("check.transferFromOther"));
    }
    const to = addressOf(args[1]!);
    if (to === null || !CONTRACT_ID.test(to)) {
      throw new CheckFailed(text("check.transferToAccountNotPool"));
    }
    const amount = bigOf(args[2]!);
    if (amount === null || amount <= 0n) throw new CheckFailed(text("check.transferNoAmount"));
    moved += amount;
  }
  for (const arg of call.args) {
    // No Stellar account may appear anywhere but as the account itself.
    collectAccounts(arg, expected.account);
  }
  for (const sub of node.subInvocations) moved += walkAuth(sub, expected, depth + 1);
  return moved;
}

/**
 * Replaces the expiry the Soroswap API gave its unsigned swap with the one every close
 * transaction carries. Its own window is more than a day.
 */
export function withCloseExpiry(tx: Transaction, nowSeconds: number): Transaction {
  const envelope = tx.toEnvelope();
  if (envelope.type !== "envelopeTypeTx") throw new CheckFailed(text("check.notPlain"));
  const inner = envelope.v1.tx;
  if (inner.cond.type !== "precondTime" && inner.cond.type !== "precondNone") {
    throw new CheckFailed(text("check.preconditions"));
  }
  const minTime = inner.cond.type === "precondTime" ? inner.cond.timeBounds.minTime : 0n;
  if (minTime > BigInt(nowSeconds)) throw new CheckFailed(text("check.notValidYet"));
  const rebuilt = xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx: new xdr.Transaction({
        sourceAccount: inner.sourceAccount,
        fee: inner.fee,
        seqNum: inner.seqNum,
        cond: xdr.Preconditions.precondTime(
          new xdr.TimeBounds({ minTime, maxTime: BigInt(nowSeconds + TX_TIMEOUT_SECONDS) })
        ),
        memo: inner.memo,
        operations: inner.operations,
        ext: inner.ext,
      }),
      signatures: envelope.v1.signatures,
    })
  );
  return new Transaction(rebuilt, tx.networkPassphrase);
}

/**
 * Refuses a built swap whose shape is anything but the one described above. Exported for direct
 * coverage; the round below calls it on every build before offering the transaction.
 */
export function assertConversionShape(tx: Transaction, expected: ExpectedConversion): void {
  if (tx.source !== expected.account) throw new CheckFailed(text("check.notThisAccount"));
  if (tx.sequence !== (BigInt(expected.sequence) + 1n).toString()) {
    throw new CheckFailed(text("check.notNextTransaction"));
  }
  if (tx.memo.type !== "none") throw new CheckFailed(text("check.swapMemo"));
  if (BigInt(tx.fee) > maxSorobanExitFeeStroops(tx.networkPassphrase)) {
    throw new CheckFailed(text("check.swapFee"));
  }
  // A swap must expire, and not before it can be signed. Without an upper time bound a signed
  // swap stays submittable indefinitely, at whatever rate the market reaches later.
  const maxTime = tx.timeBounds ? BigInt(tx.timeBounds.maxTime) : 0n;
  if (maxTime === 0n) throw new CheckFailed(text("check.swapNeverExpires"));
  if (maxTime < BigInt(expected.nowSeconds) + SIGNING_BUFFER_SECONDS) {
    throw new CheckFailed(text("check.expiresBeforeSigning"));
  }
  if (maxTime > BigInt(expected.nowSeconds) + BigInt(TX_TIMEOUT_SECONDS) + SIGNING_BUFFER_SECONDS) {
    throw new CheckFailed(text("check.swapTooLong"));
  }
  const ops = envelopeOps(tx);
  if (ops.length !== 1) throw new CheckFailed(text("check.operationCount", { found: ops.length }));
  const op = ops[0]!;
  const src = op.sourceAccount;
  if (src) {
    if (
      src.type !== "keyTypeEd25519" ||
      Address.account(src.ed25519.toBytes()).toString() !== expected.account
    ) {
      throw new CheckFailed(text("check.operationSource"));
    }
  }
  if (op.body.type !== "invokeHostFunction") {
    throw new CheckFailed(text("check.notInvocation"));
  }
  const host = op.body.invokeHostFunctionOp;
  const fn = host.hostFunction;
  if (fn.type !== "hostFunctionTypeInvokeContract") {
    throw new CheckFailed(text("check.notContractCall"));
  }
  const call = fn.invokeContract;
  const contract = Address.fromScAddress(call.contractAddress).toString();
  const kind = expected.allowed.aggregator.includes(contract)
    ? "aggregator"
    : expected.allowed.routers.includes(contract)
      ? "router"
      : null;
  if (kind === null) {
    throw new CheckFailed(text("check.soroswapContract", { contract: short(contract) }));
  }
  const swapFunction = kind === "aggregator" ? AGGREGATOR_SWAP_FUNCTION : SWAP_FUNCTION;
  if (call.functionName.toString() !== swapFunction) {
    throw new CheckFailed(
      text("check.wrongFunction", {
        called: call.functionName.toString(),
        expected: swapFunction,
      })
    );
  }
  assertSwapArgs(call.args, kind, expected);

  if (host.auth.length === 0) throw new CheckFailed(text("check.noSwapAuth"));
  let moved = 0n;
  for (const auth of host.auth) {
    if (auth.credentials.type !== "sorobanCredentialsSourceAccount") {
      throw new CheckFailed(text("check.foreignCredentials"));
    }
    const root = auth.rootInvocation;
    const rootFn = root.function;
    if (rootFn.type !== "sorobanAuthorizedFunctionTypeContractFn") {
      throw new CheckFailed(text("check.authNotContractCall"));
    }
    const rootCall = rootFn.contractFn;
    if (
      Address.fromScAddress(rootCall.contractAddress).toString() !== contract ||
      rootCall.functionName.toString() !== swapFunction
    ) {
      throw new CheckFailed(text("check.authOtherThanSwap"));
    }
    moved += walkAuth(root, expected, 1);
  }
  if (moved > expected.amountIn) {
    throw new CheckFailed(text("check.tokenLeaves"));
  }
}

async function conversionInclusionFee(rpc: TokenConversionRoundDeps["rpc"]): Promise<bigint> {
  try {
    return await sorobanInclusionFee(rpc);
  } catch (err) {
    if (err instanceof SorobanFeeSurgeError) {
      throw new TokenTransferBlockedError("soroban_token_conversion_failed", messageOf(err));
    }
    throw err;
  }
}

/** A provider whose swap LumenWipe assembles itself, as the round below drives it. */
interface RouterSource {
  label: string;
  allowed: { router: string[] };
  /** What the registry calls the contract its swaps enter through. */
  kind: "router" | "aggregator";
  now: () => number;
  quote(token: string, balance: bigint): Promise<TokenConversionQuote | null>;
  build(
    quote: TokenConversionQuote,
    account: string,
    sequence: string,
    inclusionFee: bigint
  ): Promise<{
    xdr: string;
    assertShape: (tx: Transaction, expected: ExpectedXoxnoConversion) => Promise<void>;
  } | null>;
}

function routerSource(
  provider: Exclude<ConversionProvider, "soroswap">,
  network: Network,
  deps: TokenConversionRoundDeps
): RouterSource {
  if (provider === "xoxno") {
    const allowed = deps.xoxnoAllowed(network);
    return {
      label: "XOXNO",
      allowed,
      kind: "aggregator",
      now: deps.xoxno.xoxno.now,
      quote: (token, balance) => quoteTokenToXlmViaXoxno(token, balance, network, deps.xoxno.xoxno),
      async build(quote, account, sequence, inclusionFee) {
        const built = await buildXoxnoConversion(
          { routeXdr: (quote.raw as XoxnoRawQuote).routeXdr, amountIn: quote.amountIn },
          allowed.router[0]!,
          account,
          network,
          sequence,
          inclusionFee,
          deps.xoxno
        );
        return (
          built && {
            xdr: built.xdr,
            assertShape: async (tx, expected) => assertXoxnoConversionShape(tx, expected),
          }
        );
      },
    };
  }
  return {
    label: "xBull",
    allowed: deps.xbullAllowed(network),
    kind: "router",
    now: deps.xbull.xbull.now,
    quote: (token, balance) => quoteTokenToXlmViaXBull(token, balance, network, deps.xbull.xbull),
    async build(quote, account, sequence, inclusionFee) {
      const built = await buildXBullConversion(
        {
          token: quote.token,
          route: (quote.raw as XBullRawQuote).route,
          amountIn: quote.amountIn,
          minAmountOut: quote.minAmountOut,
        },
        account,
        network,
        sequence,
        inclusionFee,
        deps.xbull
      );
      return (
        built && {
          xdr: built.xdr,
          assertShape: async (tx, expected) => {
            // resolvePath takes the raw contractArgsXDR xBull returned, never the assembled
            // transaction: a smaller XDR structure that `resolveXBullPath` parses directly.
            const resolvedPath = await deps.xbull.resolvePath(built.contractArgsXDR);
            assertXBullConversionShape(tx, { ...expected, resolvedPath });
          },
        }
      );
    },
  };
}

/**
 * Builds the next token conversion, or null when no held token is due to be converted. Every
 * refusal is a named 422 for the client to act on; `quote_drifted` asks for a fresh decision.
 */
export async function buildTokenConversionRound(
  accountState: AccountState,
  dispositions: Record<string, AssetDisposition>,
  floors: Record<string, { minAmountOut: string; provider: ConversionProvider }>,
  network: Network,
  sequence: string,
  validUntilLedger: number,
  deps: TokenConversionRoundDeps
): Promise<TokenConversionRound | null> {
  const answered = Object.keys(dispositions)
    .filter((c) => CONTRACT_ID.test(c) && dispositions[c] === "convert")
    .sort();
  if (answered.length === 0) return null;
  const read = accountState.sorobanTokens;
  const readFellShort =
    !read ||
    read.warnings.some(
      (w) => w.code === "soroban_tokens_partial" || w.code === "soroban_tokens_unreadable"
    );
  const unaccounted = answered.filter(
    (c) =>
      !read?.tokens.some((t) => t.contract === c) && (readFellShort || read.unreadable.includes(c))
  );
  if (unaccounted.length > 0) {
    throw new TokenTransferBlockedError(
      "soroban_token_unreadable",
      text("conversion.unaccounted", { names: unaccounted.map(short).join(", ") })
    );
  }
  const due = (read?.tokens ?? []).map((t) => t.contract).filter((c) => answered.includes(c));
  const passphrase = NETWORK_PASSPHRASES[network];
  const account = accountState.address;
  const allowed = deps.allowed(network);
  const xlm = xlmContractId(network);

  for (let i = 0; i < due.length; i++) {
    const token = due[i]!;
    const meta = read!.tokens.find((t) => t.contract === token)!;
    const name = meta.symbol ?? short(token);
    if (meta.symbol === null || meta.decimals === null) {
      // Without decimals no amount shown about this swap means anything, so it is not a decision
      // anyone could have made. The plan never offers convert for such a token; an API caller
      // that answers it anyway is refused rather than shown a figure nobody can read.
      throw new TokenTransferBlockedError(
        "soroban_token_conversion_unavailable",
        text("conversion.noMetadata", { name })
      );
    }
    const pinned = floors[token]; // { minAmountOut, provider }, never a bare string (Step 4)
    if (pinned === undefined) {
      throw new TokenTransferBlockedError(
        "conversion_floor_missing",
        `Converting ${name} needs the least XLM you were shown it would deliver (params.minAmountOut).`
      );
    }
    const provider = pinned.provider;
    const floor = BigInt(pinned.minAmountOut);
    const balance = await liveTokenBalance(deps.rpc, network, account, token);
    if (balance === null) {
      throw new TokenTransferBlockedError(
        "soroban_token_unreadable",
        text("conversion.balanceUnreadable", { name })
      );
    }
    assertStillHeld(token, BigInt(meta.balance), balance);
    if (balance <= 0n) continue;

    if (provider !== "soroswap") {
      // The plan showed the user this provider's quote and they accepted it; this build never
      // falls back to another one, even if it would now quote better - that would build a swap
      // the user never saw priced.
      const source = routerSource(provider, network, deps);
      const label = source.label;
      if (source.allowed.router.length === 0) {
        throw new TokenTransferBlockedError(
          "soroban_token_conversion_unavailable",
          text("conversion.providerUnavailable", { name, provider: label })
        );
      }
      const quote = await source.quote(token, balance);
      if (!quote) {
        throw new TokenTransferBlockedError(
          "soroban_token_route_lost",
          text("conversion.providerRouteLost", { name, provider: label })
        );
      }
      const freshFloor = BigInt(quote.minAmountOut);
      if (freshFloor < floor) {
        throw new TokenTransferBlockedError(
          "quote_drifted",
          text("conversion.drifted", {
            amount: formatTokenAmount(balance.toString(), meta.decimals),
            name,
            fresh: stroopsToXlm(quote.minAmountOut),
            agreed: stroopsToXlm(pinned.minAmountOut),
          })
        );
      }
      const built = await source.build(
        quote,
        account,
        sequence,
        await conversionInclusionFee(deps.rpc)
      );
      if (!built) {
        throw new TokenTransferBlockedError(
          "soroban_token_conversion_failed",
          text("conversion.providerBuildFailed", { name, provider: label })
        );
      }
      const xdrBase64 = built.xdr;
      try {
        const tx = TransactionBuilder.fromXDR(xdrBase64, passphrase) as Transaction;
        if (!("operations" in tx)) throw new CheckFailed(text("check.notPlain"));
        await built.assertShape(tx, {
          token,
          account,
          xlm,
          amountIn: balance,
          minOut: freshFloor,
          allowed: source.allowed,
          sequence,
          nowSeconds: Math.floor(source.now() / 1000),
        });
        // The address is in the registry; the code behind it must be what the registry verified.
        const called = invokedContract(tx);
        const code = await readLiveCodeIdentity(deps.rpc, called);
        const resolved = code ? resolveCode(network, code) : null;
        if (
          !resolved ||
          resolved.status !== "known" ||
          resolved.protocol !== provider ||
          resolved.kind !== source.kind
        ) {
          throw new CheckFailed(text("check.liveCode"));
        }
      } catch (err) {
        throw new TokenTransferBlockedError(
          "soroban_token_conversion_unsafe",
          text("conversion.unsafe", { name, reason: checkReason(err) })
        );
      }
      return {
        transaction: {
          id: "tx-1",
          order: 0,
          dependsOn: [],
          xdr: xdrBase64,
          networkPassphrase: passphrase,
          sourceSequence: sequence,
          validUntilLedger,
          covers: ["HANDLE_ASSETS"],
          coversTargets: [token],
          intent: withSummary(
            intentFromXdr(xdrBase64, passphrase),
            text("summary.exchange", {
              amount: formatTokenAmount(balance.toString(), meta.decimals),
              name,
              xlm: stroopsToXlm(pinned.minAmountOut),
              provider: label,
            })
          ),
        },
        remainingSteps: due.length - i - 1,
      };
    }

    // provider === "soroswap": the original body, unchanged below this point except reading
    // `pinned.minAmountOut` instead of the old bare `floorRaw`, and the summary text staying
    // "through Soroswap" explicitly (rather than a shared variable) so a reviewer sees at a
    // glance that this branch's behavior is byte-for-byte what shipped before this feature.
    const quote = await quoteTokenToXlm(token, balance, network, deps.conversion);
    if (!quote) {
      throw new TokenTransferBlockedError(
        "soroban_token_route_lost",
        text("conversion.routeLost", { name })
      );
    }
    const freshFloor = BigInt(quote.minAmountOut);
    if (freshFloor < floor) {
      throw new TokenTransferBlockedError(
        "quote_drifted",
        text("conversion.drifted", {
          amount: formatTokenAmount(balance.toString(), meta.decimals),
          name,
          fresh: stroopsToXlm(quote.minAmountOut),
          agreed: stroopsToXlm(pinned.minAmountOut),
        })
      );
    }
    if (allowed.aggregator.length === 0 && allowed.routers.length === 0) {
      throw new TokenTransferBlockedError(
        "soroban_token_conversion_unavailable",
        text("conversion.soroswapUnavailable", { name })
      );
    }
    const inclusionFee = await conversionInclusionFee(deps.rpc);
    const xdrBase64 = await buildTokenConversion(quote, account, network, deps.conversion);
    if (!xdrBase64) {
      throw new TokenTransferBlockedError(
        "soroban_token_conversion_failed",
        text("conversion.buildFailed", { name })
      );
    }
    let tx: Transaction;
    try {
      const nowSeconds = Math.floor(deps.conversion.now() / 1000);
      const built = TransactionBuilder.fromXDR(xdrBase64, passphrase);
      if (!(built instanceof Transaction)) throw new CheckFailed(text("check.notPlain"));
      tx = withInclusionFee(withCloseExpiry(built, nowSeconds), inclusionFee);
      assertConversionShape(tx, {
        token,
        account,
        xlm,
        amountIn: balance,
        // The fresh quote's floor, not the user's: it is quoted for the balance actually being
        // spent, so a balance that grew since the plan cannot clear a floor computed for a
        // smaller one. It is never below what the user accepted - the drift check above refuses
        // that outright - so this is the same promise or a stricter one.
        minOut: freshFloor,
        allowed,
        sequence,
        nowSeconds,
      });
      // The address is in the registry; the code behind it must be what the registry verified.
      const called = invokedContract(tx);
      const code = await readLiveCodeIdentity(deps.rpc, called);
      const resolved = code ? resolveCode(network, code) : null;
      if (
        !resolved ||
        resolved.status !== "known" ||
        resolved.protocol !== "soroswap" ||
        (resolved.kind !== "aggregator" && resolved.kind !== "router")
      ) {
        throw new CheckFailed(text("check.liveCode"));
      }
    } catch (err) {
      throw new TokenTransferBlockedError(
        "soroban_token_conversion_unsafe",
        text("conversion.unsafe", { name, reason: checkReason(err) })
      );
    }
    return {
      transaction: {
        id: "tx-1",
        order: 0,
        dependsOn: [],
        xdr: tx.toXDR(),
        networkPassphrase: passphrase,
        sourceSequence: sequence,
        validUntilLedger,
        covers: ["HANDLE_ASSETS"],
        coversTargets: [token],
        intent: withSummary(
          intentFromXdr(tx.toXDR(), passphrase),
          text("summary.exchange", {
            amount: formatTokenAmount(balance.toString(), meta.decimals),
            name,
            xlm: stroopsToXlm(pinned.minAmountOut),
            provider: "Soroswap",
          })
        ),
      },
      remainingSteps: due.length - i - 1,
    };
  }
  return null;
}
