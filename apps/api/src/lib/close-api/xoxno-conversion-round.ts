import {
  Address,
  Transaction,
  nativeToScVal,
  scValToBigInt,
  xdr,
  type rpc as stellarRpc,
} from "@stellar/stellar-sdk";
import { BASE_FEE_STROOPS } from "@/config/constants";
import { NETWORK_PASSPHRASES } from "@/config/networks";
import type { Network } from "@lumenwipe/types";
import { assembleSwap, readSwapCall } from "@/lib/close-api/swap-envelope";
import {
  xlmContractId,
  type TokenConversionQuote,
  type XoxnoRawQuote,
} from "@/lib/soroswap/conversion-quotes";
import { addressOf, bigOf } from "@/lib/stellar/scval-read";
import type { XoxnoConversionDeps } from "@/lib/xoxno/conversion-quotes";
import { readXoxnoRoute } from "@/lib/xoxno/route";
import { CheckFailed } from "@/i18n/check-failed";
import { text } from "@/i18n/text";

/**
 * A conversion through XOXNO's swap aggregator: `execute_strategy(sender, total_in, swap_xdr)`.
 * The contract always pays `sender`, takes `total_in` with a single transfer to itself, and
 * reverts when the route delivers less than the minimum written inside `swap_xdr`. LumenWipe
 * writes the call itself; the only part that comes from XOXNO is that route, read in full by
 * `readXoxnoRoute` before it is used.
 */
export const XOXNO_SWAP_FUNCTION = "execute_strategy";

export interface ExpectedXoxnoConversion {
  token: string;
  account: string;
  xlm: string;
  amountIn: bigint;
  minOut: bigint;
  allowed: { router: string[] };
  sequence: string;
  nowSeconds: number;
}

function sameArgs(a: xdr.ScVal[], b: xdr.ScVal[]): boolean {
  return a.length === b.length && a.every((v, i) => v.toXdr("base64") === b[i]!.toXdr("base64"));
}

export function assertXoxnoConversionShape(
  tx: Transaction,
  expected: ExpectedXoxnoConversion
): void {
  const { host, call } = readSwapCall(tx, expected);
  const contract = Address.fromScAddress(call.contractAddress).toString();
  if (!expected.allowed.router.includes(contract)) {
    throw new CheckFailed(text("check.xoxnoRouter", { contract }));
  }
  if (call.functionName.toString() !== XOXNO_SWAP_FUNCTION) {
    throw new CheckFailed(
      text("check.wrongFunction", {
        called: call.functionName.toString(),
        expected: XOXNO_SWAP_FUNCTION,
      })
    );
  }
  const args = call.args;
  if (args.length !== 3) {
    throw new CheckFailed(text("check.executeStrategyArgs", { found: args.length }));
  }
  const [sender, totalIn, swapXdr] = args;
  if (addressOf(sender!) !== expected.account) {
    throw new CheckFailed(text("check.notPayingAccount"));
  }
  if (bigOf(totalIn!) !== expected.amountIn) throw new CheckFailed(text("check.amountNotLive"));
  const route = swapXdr!.type === "scvBytes" ? readXoxnoRoute(swapXdr!.bytes.toBytes()) : null;
  if (!route) throw new CheckFailed(text("check.routeUnreadable"));
  if (route.tokenIn !== expected.token || route.tokenOut !== expected.xlm) {
    throw new CheckFailed(text("check.routeEnds"));
  }
  if (route.minOut < expected.minOut) throw new CheckFailed(text("check.minOut"));

  if (host.auth.length === 0) throw new CheckFailed(text("check.noSwapAuth"));
  if (host.auth.length !== 1) throw new CheckFailed(text("check.authOtherThanSwap"));
  const auth = host.auth[0]!;
  if (auth.credentials.type !== "sorobanCredentialsSourceAccount") {
    throw new CheckFailed(text("check.foreignCredentials"));
  }
  const root = auth.rootInvocation;
  if (root.function.type !== "sorobanAuthorizedFunctionTypeContractFn") {
    throw new CheckFailed(text("check.authNotContractCall"));
  }
  const rootCall = root.function.contractFn;
  if (
    Address.fromScAddress(rootCall.contractAddress).toString() !== contract ||
    rootCall.functionName.toString() !== XOXNO_SWAP_FUNCTION ||
    !sameArgs(rootCall.args, args)
  ) {
    throw new CheckFailed(text("check.authOtherThanSwap"));
  }
  if (root.subInvocations.length !== 1) throw new CheckFailed(text("check.authOtherThanSwap"));
  assertPaysInOnly(root.subInvocations[0]!, contract, expected);
}

/** The one call below the swap: the token's own `transfer` of the amount sold, to the router. */
function assertPaysInOnly(
  node: xdr.SorobanAuthorizedInvocation,
  router: string,
  expected: ExpectedXoxnoConversion
): void {
  if (node.function.type !== "sorobanAuthorizedFunctionTypeContractFn") {
    throw new CheckFailed(text("check.authNotCall"));
  }
  const call = node.function.contractFn;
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
  if (addressOf(args[1]!) !== router) {
    throw new CheckFailed(text("check.transferNotToRouter"));
  }
  if (bigOf(args[2]!) !== expected.amountIn) throw new CheckFailed(text("check.amountNotLive"));
  if (node.subInvocations.length !== 0) throw new CheckFailed(text("check.authTooDeep"));
}

export interface XoxnoBuildDeps {
  rpc: Pick<stellarRpc.Server, "simulateTransaction">;
  xoxno: XoxnoConversionDeps;
}

/**
 * Builds and simulates the swap on LumenWipe's own RPC. `delivers` is what the simulation says the
 * account receives. Null when the swap cannot run now, whatever the reason.
 */
export async function buildXoxnoConversion(
  quote: { routeXdr: string; amountIn: string },
  router: string,
  from: string,
  network: Network,
  sequence: string,
  inclusionFee: bigint,
  deps: XoxnoBuildDeps
): Promise<{ xdr: string; delivers: bigint } | null> {
  try {
    const call = new xdr.InvokeContractArgs({
      contractAddress: new Address(router).toScAddress(),
      functionName: XOXNO_SWAP_FUNCTION,
      args: [
        new Address(from).toScVal(),
        nativeToScVal(BigInt(quote.amountIn), { type: "i128" }),
        xdr.ScVal.scvBytes(Buffer.from(quote.routeXdr, "base64")),
      ],
    });
    const built = await assembleSwap(call, from, network, sequence, inclusionFee, {
      rpc: deps.rpc,
      now: deps.xoxno.now,
    });
    if (!built?.returned) return null;
    return { xdr: built.xdr, delivers: scValToBigInt(built.returned) };
  } catch {
    return null;
  }
}

/**
 * Whether a XOXNO quote can be offered in a plan: its swap, simulated for this account on
 * LumenWipe's own RPC, runs, delivers at least the minimum, and has the shape the build round
 * accepts. XOXNO quotes from a snapshot of the pools, which can trail the ledger.
 */
export async function confirmXoxnoSwap(
  quote: TokenConversionQuote,
  account: string,
  network: Network,
  sequence: string,
  allowed: { router: string[] },
  deps: XoxnoBuildDeps
): Promise<boolean> {
  const router = allowed.router[0];
  if (!router) return false;
  const built = await buildXoxnoConversion(
    { routeXdr: (quote.raw as XoxnoRawQuote).routeXdr, amountIn: quote.amountIn },
    router,
    account,
    network,
    sequence,
    BigInt(BASE_FEE_STROOPS),
    deps
  );
  if (!built || built.delivers < BigInt(quote.minAmountOut)) return false;
  try {
    assertXoxnoConversionShape(new Transaction(built.xdr, NETWORK_PASSPHRASES[network]), {
      token: quote.token,
      account,
      xlm: xlmContractId(network),
      amountIn: BigInt(quote.amountIn),
      minOut: BigInt(quote.minAmountOut),
      allowed,
      sequence,
      nowSeconds: Math.floor(deps.xoxno.now() / 1000),
    });
    return true;
  } catch {
    return false;
  }
}
