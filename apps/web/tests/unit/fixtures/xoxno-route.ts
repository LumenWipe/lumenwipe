import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

/** The bytes of a XOXNO route: one swap from asset 0 to asset 1 through the pool at 2. */
export function encodeXoxnoRoute(minOut: bigint, assets: string[]): Uint8Array {
  const entry = (key: string, val: xdr.ScVal): xdr.ScMapEntry =>
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
  return xdr.ScVal.scvMap([
    entry("amounts", xdr.ScVal.scvVec([nativeToScVal(minOut, { type: "i128" })])),
    entry("assets", xdr.ScVal.scvVec(assets.map((a) => new Address(a).toScVal()))),
    entry(
      "ops",
      xdr.ScVal.scvBytes(Uint8Array.from([1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 1]))
    ),
  ]).toXdr();
}
