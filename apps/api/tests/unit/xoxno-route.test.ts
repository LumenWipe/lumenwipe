import { expect, test } from "bun:test";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { xlmContractId } from "@/lib/soroswap/conversion-quotes";
import { readXoxnoRoute } from "@/lib/xoxno/route";
import { ONE_SWAP, encodeRoute } from "../support/xoxno-route";
import fixture from "../fixtures/xoxno-execute-strategy-sample.json";

const TOKEN = Address.contract(Buffer.alloc(32, 2)).toString();
const XLM = xlmContractId("mainnet");
const POOL = Address.contract(Buffer.alloc(32, 7)).toString();
const assets = [TOKEN, XLM, POOL];

/** `ONE_SWAP` with the byte at each given position replaced. */
const ops = (over: Record<number, number>): number[] =>
  ONE_SWAP.map((byte, index) => over[index] ?? byte);

test("a real route names its two tokens and its minimum", () => {
  expect(readXoxnoRoute(Buffer.from(fixture.quote.routeXdr, "base64"))).toMatchObject({
    tokenIn: fixture.token,
    tokenOut: XLM,
  });
});

test("a one-swap route reads back what was encoded", () => {
  expect(readXoxnoRoute(encodeRoute({ amounts: [5n], assets }))).toEqual({
    tokenIn: TOKEN,
    tokenOut: XLM,
    minOut: 5n,
  });
});

test("every other instruction list is refused", () => {
  const cases: Record<string, number[]> = {
    "fixed output": ops({ 0: 2 }),
    "a referral": ops({ 7: 1 }),
    "a referral in the high byte": ops({ 4: 1 }),
    "no operations": [...ops({ 8: 0 }).slice(0, 10)],
    "a missing operation": ops({ 8: 2 }),
    "a missing weight": ops({ 9: 1 }),
    "a trailing byte": [...ONE_SWAP, 0],
    "a truncated header": ONE_SWAP.slice(0, 9),
    "a pool share burn": ops({ 10: 5 }),
    "a pool share mint": ops({ 10: 6 }),
    "an unknown operation": ops({ 10: 8 }),
    "a token in that is not listed": ops({ 1: 3 }),
    "a token out that is not listed": ops({ 2: 3 }),
    "a minimum that is not listed": ops({ 3: 1 }),
    "a pool that is not listed": ops({ 12: 3 }),
    "the same token on both sides": ops({ 2: 0 }),
  };
  for (const [name, list] of Object.entries(cases)) {
    expect([name, readXoxnoRoute(encodeRoute({ assets, ops: list }))]).toEqual([name, null]);
  }
});

test("a minimum that is not positive, an account among the assets, other keys and junk are refused", () => {
  expect(readXoxnoRoute(encodeRoute({ amounts: [0n], assets }))).toBeNull();
  expect(readXoxnoRoute(encodeRoute({ amounts: [-1n], assets }))).toBeNull();
  const account = Keypair.random().publicKey();
  expect(readXoxnoRoute(encodeRoute({ assets: [...assets, account] }))).toBeNull();
  expect(readXoxnoRoute(encodeRoute({ assets, keys: ["amounts", "assets", "zops"] }))).toBeNull();
  expect(readXoxnoRoute(new Uint8Array())).toBeNull();
  expect(readXoxnoRoute(xdr.ScVal.scvU32(1).toXdr())).toBeNull();
  const real = encodeRoute({ assets });
  expect(readXoxnoRoute(Uint8Array.from([...real, 0, 0, 0, 0]))).toBeNull();
});
