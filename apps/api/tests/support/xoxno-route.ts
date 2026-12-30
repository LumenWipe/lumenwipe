import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

export interface RouteParts {
  amounts?: bigint[];
  assets: string[];
  /** Version, token in, token out, minimum, four referral bytes, op count, weight count, ... */
  ops?: number[];
  keys?: [string, string, string];
}

/** One swap (opcode 0, the whole input) from asset 0 to asset 1 through pool 2, minimum amounts[0]. */
export const ONE_SWAP: readonly number[] = [1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 1];

/** Encodes a XOXNO route the way the aggregator reads it. */
export function encodeRoute(parts: RouteParts): Uint8Array {
  const [amountsKey, assetsKey, opsKey] = parts.keys ?? ["amounts", "assets", "ops"];
  const entry = (key: string, val: xdr.ScVal): xdr.ScMapEntry =>
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
  return xdr.ScVal.scvMap([
    entry(
      amountsKey,
      xdr.ScVal.scvVec(
        (parts.amounts ?? [BigInt(1)]).map((a) => nativeToScVal(a, { type: "i128" }))
      )
    ),
    entry(assetsKey, xdr.ScVal.scvVec(parts.assets.map((a) => new Address(a).toScVal()))),
    entry(opsKey, xdr.ScVal.scvBytes(Uint8Array.from(parts.ops ?? ONE_SWAP))),
  ]).toXdr();
}
