import { Address, xdr, type rpc as stellarRpc, type Transaction } from "@stellar/stellar-sdk";
import type { Network } from "@lumenwipe/types";
import { assembleSwap, readSwapCall } from "@/lib/close-api/swap-envelope";
import { addressOf, bigOf, collectAccounts, CONTRACT_ID } from "@/lib/stellar/scval-read";
import {
  fetchXBullSwapArgs,
  XBULL_QUOTE_TIMEOUT_MS,
  type XBullConversionDeps,
} from "@/lib/xbull/conversion-quotes";
import { withTimeout } from "@/lib/utils/with-timeout";
import { CheckFailed } from "@/i18n/check-failed";
import { text } from "@/i18n/text";

/**
 * The xBull PathPayment router's `strict_send` shape (spec §5.4): `(from, to, amount,
 * min_to_get, path, refs)`. Unlike Soroswap's router/aggregator shapes, `path` carries indices
 * into the contract's own on-chain asset map, not addresses inline - so the caller must supply
 * `resolvedPath`, the same index-to-address resolution `buildXBullConversion` (below) reads
 * live from the contract's storage immediately before building, re-read here rather than
 * inferred, per the hard invariant against building or verifying from stale data.
 */
export const XBULL_SWAP_FUNCTION = "strict_send";

export interface ExpectedXBullConversion {
  token: string;
  account: string;
  xlm: string;
  amountIn: bigint;
  minOut: bigint;
  /** The live-resolved chain of asset addresses `path`'s indices name, first to last hop. */
  resolvedPath: string[];
  allowed: { router: string[] };
  sequence: string;
  nowSeconds: number;
}

export function assertXBullConversionShape(
  tx: Transaction,
  expected: ExpectedXBullConversion
): void {
  const { host, call } = readSwapCall(tx, expected);
  const contract = Address.fromScAddress(call.contractAddress).toString();
  if (!expected.allowed.router.includes(contract)) {
    throw new CheckFailed(text("check.xbullRouter", { contract }));
  }
  if (call.functionName.toString() !== XBULL_SWAP_FUNCTION) {
    throw new CheckFailed(
      text("check.wrongFunction", {
        called: call.functionName.toString(),
        expected: XBULL_SWAP_FUNCTION,
      })
    );
  }
  const args = call.args;
  if (args.length !== 6)
    throw new CheckFailed(text("check.strictSendArgs", { found: args.length }));
  const [from, to, amount, minToGet, path, refs] = args;
  if (addressOf(from!) !== expected.account)
    throw new CheckFailed(text("check.notSpendingAccount"));
  if (addressOf(to!) !== expected.account) throw new CheckFailed(text("check.notPayingAccount"));
  if (bigOf(amount!) !== expected.amountIn) throw new CheckFailed(text("check.amountNotLive"));
  const min = bigOf(minToGet!);
  if (min === null || min < expected.minOut) throw new CheckFailed(text("check.minToGet"));
  if (refs!.type !== "scvVec" || (refs!.vec ?? []).length !== 0) {
    throw new CheckFailed(text("check.referralFee"));
  }
  if (path!.type !== "scvVec") throw new CheckFailed(text("check.pathNotList"));
  const hopCount = (path!.vec ?? []).length;
  if (hopCount === 0 || hopCount !== expected.resolvedPath.length - 1) {
    // resolvedPath names every asset the route touches, so it has one more entry than the
    // number of hops between them; a mismatch means the resolution the caller supplied is
    // stale against the path actually being signed.
    throw new CheckFailed(text("check.resolvedRoute"));
  }
  if (
    expected.resolvedPath[0] !== expected.token ||
    expected.resolvedPath.at(-1) !== expected.xlm
  ) {
    throw new CheckFailed(text("check.routeEnds"));
  }
  if (expected.resolvedPath.some((hop) => !CONTRACT_ID.test(hop))) {
    throw new CheckFailed(text("check.routeNotToken"));
  }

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
      rootCall.functionName.toString() !== XBULL_SWAP_FUNCTION
    ) {
      throw new CheckFailed(text("check.authOtherThanSwap"));
    }
    for (const arg of rootCall.args) collectAccounts(arg, expected.account);
    for (const sub of root.subInvocations) moved += walkXBullAuth(sub, expected, 1);
  }
  if (moved > expected.amountIn) {
    throw new CheckFailed(text("check.tokenLeaves"));
  }
}

/** Applied to every level below the swap's own root call. A single-contract PathPayment router
 *  needs at most one nesting level (the token's own `transfer`, pulling the input amount from
 *  the account before the contract routes it through pools with its own balance, needing no
 *  further authorization), but the same depth guard Soroswap's own walk applies protects
 *  against a pathological or hostile tree regardless. Unlike Soroswap's router/aggregator
 *  (whose auth tree legitimately reaches separate adapter and pool contracts as their own
 *  authorized calls), xBull's single contract needs no reachable contract beyond the token
 *  itself here. Returns the amount of `expected.token` this subtree moves out of the account,
 *  so the caller enforces `moved <= expected.amountIn` - without this, a hostile or buggy
 *  `path` could produce a transfer that spends more than the swap's own `amount` argument
 *  claims, to a destination this function does not otherwise inspect. */
const MAX_AUTH_DEPTH = 4;
function walkXBullAuth(
  node: xdr.SorobanAuthorizedInvocation,
  expected: ExpectedXBullConversion,
  depth: number
): bigint {
  if (depth > MAX_AUTH_DEPTH) throw new CheckFailed(text("check.authTooDeep"));
  const fn = node.function;
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") {
    throw new CheckFailed(text("check.authNotCall"));
  }
  const call = fn.contractFn;
  const contract = Address.fromScAddress(call.contractAddress).toString();
  if (contract !== expected.token) {
    throw new CheckFailed(text("check.authUnneededContract", { contract }));
  }
  if (call.functionName.toString() !== "transfer") {
    throw new CheckFailed(text("check.authOnToken", { fn: call.functionName.toString() }));
  }
  const args = call.args;
  if (args.length !== 3) throw new CheckFailed(text("check.transferThreeArgs"));
  if (addressOf(args[0]!) !== expected.account) {
    throw new CheckFailed(text("check.transferFromOther"));
  }
  const to = addressOf(args[1]!);
  if (to === null || !CONTRACT_ID.test(to)) {
    throw new CheckFailed(text("check.transferToAccountNotRouter"));
  }
  const amount = bigOf(args[2]!);
  if (amount === null || amount <= 0n) throw new CheckFailed(text("check.transferNoAmount"));
  for (const arg of call.args) collectAccounts(arg, expected.account);
  let moved = amount;
  for (const sub of node.subInvocations) moved += walkXBullAuth(sub, expected, depth + 1);
  return moved;
}

export interface XBullBuildDeps {
  rpc: Pick<stellarRpc.Server, "simulateTransaction">;
  xbull: XBullConversionDeps;
  /** Reads the router's live Map storage and resolves `path`'s indices to asset addresses,
   *  first hop to last (`resolveXBullPath` in `token-conversion-round.ts` is the real
   *  implementation `defaultTokenConversionRoundDeps` wires here; a test supplies a stub). */
  resolvePath: (contractArgsXDR: string) => Promise<string[]>;
}

/**
 * Builds and simulates the actual invokeHostFunction transaction for an xBull swap, against
 * LumenWipe's own configured RPC - never xBull's suggested one, and never the npm kit's own
 * local assembly. Returns null on any failure; the caller decides what that means for the
 * round (spec §3: this is a strictly better fit for "re-read exact on-chain state right before
 * building" than accepting a fully pre-built transaction from a third party).
 */
export async function buildXBullConversion(
  quote: { token: string; route: string; amountIn: string; minAmountOut: string },
  from: string,
  network: Network,
  sequence: string,
  inclusionFee: bigint,
  deps: XBullBuildDeps
): Promise<{ xdr: string; contractArgsXDR: string } | null> {
  let contractArgsXDR: string | null;
  try {
    contractArgsXDR = await withTimeout(
      fetchXBullSwapArgs(
        quote.route,
        from,
        BigInt(quote.amountIn),
        BigInt(quote.minAmountOut),
        deps.xbull
      ),
      XBULL_QUOTE_TIMEOUT_MS,
      `xBull build request exceeded ${XBULL_QUOTE_TIMEOUT_MS} ms`
    );
  } catch {
    return null;
  }
  if (!contractArgsXDR) return null;
  try {
    const contractArgs = xdr.InvokeContractArgs.fromXdr(contractArgsXDR, "base64");
    const built = await assembleSwap(contractArgs, from, network, sequence, inclusionFee, {
      rpc: deps.rpc,
      now: deps.xbull.now,
    });
    return built && { xdr: built.xdr, contractArgsXDR };
  } catch {
    return null;
  }
}
