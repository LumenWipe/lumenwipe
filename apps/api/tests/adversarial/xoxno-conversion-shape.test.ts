/**
 * Adversarial coverage of the XOXNO `execute_strategy` shape check. Every case starts from the one
 * real transaction the fixture holds, built from a live quote for a real mainnet holder, and
 * changes one thing in it.
 */
import { expect, test } from "bun:test";
import {
  Account,
  Address,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import {
  assertXoxnoConversionShape,
  type ExpectedXoxnoConversion,
} from "@/lib/close-api/xoxno-conversion-round";
import { xlmContractId } from "@/lib/soroswap/conversion-quotes";
import { readXoxnoRoute } from "@/lib/xoxno/route";
import { ONE_SWAP, encodeRoute } from "../support/xoxno-route";
import fixture from "../fixtures/xoxno-execute-strategy-sample.json";

const ROUTER = "CCVENFSVCBYDHVOACFZXMNNYVOZ3LKXPZYU5LUI4N7KTXOKRVYD7F3TR";
const XLM = xlmContractId("mainnet");
const OTHER_ACCOUNT = Keypair.random().publicKey();
const OTHER_CONTRACT = Address.contract(Buffer.alloc(32, 9)).toString();
const POOL = Address.contract(Buffer.alloc(32, 7)).toString();
const AMOUNT = BigInt(fixture.quote.amountIn);
const ROUTE = Buffer.from(fixture.quote.routeXdr, "base64");
const MIN_OUT = readXoxnoRoute(ROUTE)!.minOut;
const NOW = fixture.capturedAt;

const expected = (over: Partial<ExpectedXoxnoConversion> = {}): ExpectedXoxnoConversion => ({
  token: fixture.token,
  account: fixture.account,
  xlm: XLM,
  amountIn: AMOUNT,
  minOut: MIN_OUT,
  allowed: { router: [ROUTER] },
  sequence: fixture.sequence,
  nowSeconds: NOW,
  ...over,
});

const address = (value: string): xdr.ScVal => new Address(value).toScVal();
const i128 = (value: bigint): xdr.ScVal => nativeToScVal(value, { type: "i128" });
const swapArgs = (sender = fixture.account, amount = AMOUNT, route: Uint8Array = ROUTE) => [
  address(sender),
  i128(amount),
  xdr.ScVal.scvBytes(route),
];
const PAY_IN = {
  contract: fixture.token,
  fn: "transfer",
  args: [address(fixture.account), address(ROUTER), i128(AMOUNT)],
};

interface Call {
  contract: string;
  fn: string;
  args: xdr.ScVal[];
}

function node(call: Call, below: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(call.contract).toScAddress(),
        functionName: call.fn,
        args: call.args,
      })
    ),
    subInvocations: below,
  });
}

interface Edit {
  contract?: string;
  fn?: string;
  args?: xdr.ScVal[];
  /** The authorization's root call, when it is not the swap itself. */
  root?: Partial<Call>;
  below?: xdr.SorobanAuthorizedInvocation[];
  entries?: 0 | 1 | 2;
  copies?: number;
  source?: string;
  fee?: string;
  maxTime?: number;
}

function swap(edit: Edit = {}): Transaction {
  const call: Call = {
    contract: edit.contract ?? ROUTER,
    fn: edit.fn ?? "execute_strategy",
    args: edit.args ?? swapArgs(),
  };
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: node({ ...call, ...edit.root }, edit.below ?? [node(PAY_IN)]),
  });
  const builder = new TransactionBuilder(new Account(fixture.account, fixture.sequence), {
    fee: edit.fee ?? "50000",
    networkPassphrase: Networks.PUBLIC,
  }).setTimebounds(0, edit.maxTime ?? NOW + 300);
  for (let i = 0; i < (edit.copies ?? 1); i++) {
    builder.addOperation(
      Operation.invokeContractFunction({
        contract: call.contract,
        function: call.fn,
        args: call.args,
        auth: Array.from({ length: edit.entries ?? 1 }, () => entry),
        source: edit.source,
      })
    );
  }
  return builder.build();
}

const refuses = (edit: Edit, reason: string, over: Partial<ExpectedXoxnoConversion> = {}) =>
  expect(() => assertXoxnoConversionShape(swap(edit), expected(over))).toThrow(reason);

test("the real transaction, and the same one written by hand, are accepted", () => {
  const real = TransactionBuilder.fromXDR(fixture.xdr, Networks.PUBLIC) as Transaction;
  expect(() => assertXoxnoConversionShape(real, expected())).not.toThrow();
  expect(() => assertXoxnoConversionShape(swap(), expected())).not.toThrow();
});

test("another contract, another function or other arguments are refused", () => {
  refuses({ contract: OTHER_CONTRACT }, "not a call on XOXNO's registered aggregator");
  refuses({ fn: "upgrade" }, "the call is upgrade, not execute_strategy");
  refuses({ args: swapArgs().slice(0, 2) }, "takes 3 arguments, found 2");
  refuses({ args: swapArgs(OTHER_ACCOUNT) }, "does not pay this account");
  refuses({ args: swapArgs(undefined, AMOUNT - 1n) }, "not the live balance");
  refuses({ args: swapArgs(undefined, AMOUNT + 1n) }, "not the live balance");
});

test("a route below the floor by one stroop, or between other tokens, is refused", () => {
  refuses({}, "below your floor", { minOut: MIN_OUT + 1n });
  const routed = (assets: string[], ops?: number[]) => ({
    args: swapArgs(undefined, undefined, encodeRoute({ amounts: [MIN_OUT], assets, ops })),
  });
  expect(() =>
    assertXoxnoConversionShape(swap(routed([fixture.token, XLM, POOL])), expected())
  ).not.toThrow();
  refuses(routed([OTHER_CONTRACT, XLM, POOL]), "does not go from this token to XLM");
  refuses(routed([fixture.token, OTHER_CONTRACT, POOL]), "does not go from this token to XLM");
  const referral = ONE_SWAP.map((byte, index) => (index === 7 ? 1 : byte));
  refuses(routed([fixture.token, XLM, POOL], referral), "could not be read as a plain swap");
  refuses({ args: swapArgs(undefined, undefined, new Uint8Array([1])) }, "could not be read");
  const text = [...swapArgs().slice(0, 2), xdr.ScVal.scvString("route")];
  refuses({ args: text }, "could not be read as a plain swap");
});

test("the signature may authorize this swap and one payment of the balance to the aggregator, nothing else", () => {
  const payIn = (over: Partial<Call>) => ({ below: [node({ ...PAY_IN, ...over })] });
  const transfer = (from: string, to: string, amount: bigint) =>
    payIn({ args: [address(from), address(to), i128(amount)] });

  refuses({ entries: 0 }, "no authorization for the swap");
  refuses({ entries: 2 }, "other than this swap");
  refuses({ root: { fn: "transfer" } }, "other than this swap");
  refuses({ root: { args: swapArgs(undefined, 1n) } }, "other than this swap");
  refuses({ below: [] }, "other than this swap");
  refuses({ below: [node(PAY_IN), node(PAY_IN)] }, "other than this swap");
  refuses(payIn({ contract: OTHER_CONTRACT }), "which no swap needs");
  refuses(payIn({ fn: "approve" }), "would authorize approve on the token");
  refuses(transfer(OTHER_ACCOUNT, ROUTER, AMOUNT), "a balance other than this account's");
  refuses(transfer(fixture.account, OTHER_ACCOUNT, AMOUNT), "an address other than the router");
  refuses(transfer(fixture.account, OTHER_CONTRACT, AMOUNT), "an address other than the router");
  refuses(transfer(fixture.account, ROUTER, AMOUNT + 1n), "not the live balance");
  refuses({ below: [node(PAY_IN, [node(PAY_IN)])] }, "nests deeper than a swap");
});

test("the envelope is held to the rules every swap shares", () => {
  refuses({ copies: 2 }, "expected one operation, found 2");
  refuses({ source: OTHER_ACCOUNT }, "acts for another account");
  refuses({ fee: "10000001" }, "exceeds what a swap can need");
  refuses({ maxTime: 0 }, "never expires");
  refuses({ maxTime: NOW + 361 }, "longer than a close transaction may");
  refuses({}, "not this account's next transaction", { sequence: "1" });
  refuses({}, "not this account's", { account: OTHER_ACCOUNT });
});
