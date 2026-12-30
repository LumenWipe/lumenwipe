import { Address, scValToBigInt, xdr } from "@stellar/stellar-sdk";

/**
 * Reads the route XOXNO's aggregator takes as one opaque `Bytes` argument (`swap_xdr` of
 * `execute_strategy`): the XDR of a map with the keys `amounts`, `assets` and `ops`, where `ops` is
 * a packed instruction list pointing into the other two. The layout is the contract's own
 * (`contracts/swap-aggregator` in XOXNO/rs-lending-xlm).
 *
 * `apps/web/lib/stellar/xoxno-route.ts` is the same reader for the browser;
 * `apps/web/tests/unit/xoxno-route.test.ts` fails when the two differ.
 */

export interface XoxnoRoute {
  /** The token the route spends. */
  tokenIn: string;
  /** The token the route buys. */
  tokenOut: string;
  /** The least of `tokenOut` the contract may deliver; it reverts below this. */
  minOut: bigint;
}

const HEADER_BYTES = 10;
const OP_BYTES = 5;
const WEIGHT_BYTES = 3;
const MAX_OPS = 48;
const MAX_WEIGHTS = 32;
/** Exact input. The other version fixes the output and would leave part of the balance behind. */
const EXACT_INPUT = 1;
/** The swap opcodes. The rest mint and burn pool shares, which no conversion needs. */
const SWAP_OPCODES: ReadonlySet<number> = new Set([0, 1, 2, 3, 4, 7]);

/** Null for anything but an exact-input route with no referral, made only of swaps. */
export function readXoxnoRoute(bytes: Uint8Array): XoxnoRoute | null {
  try {
    const root = xdr.ScVal.fromXdr(bytes);
    if (root.type !== "scvMap") return null;
    const entries = root.map ?? [];
    const keys = entries.map((e) => (e.key.type === "scvSymbol" ? e.key.sym.toString() : ""));
    if (keys.join() !== "amounts,assets,ops") return null;
    const [amountsVal, assetsVal, opsVal] = entries.map((e) => e.val) as [
      xdr.ScVal,
      xdr.ScVal,
      xdr.ScVal,
    ];
    if (amountsVal.type !== "scvVec" || assetsVal.type !== "scvVec") return null;
    if (opsVal.type !== "scvBytes") return null;

    const amounts: bigint[] = [];
    for (const amount of amountsVal.vec ?? []) {
      if (amount.type !== "scvI128") return null;
      amounts.push(scValToBigInt(amount));
    }
    const assets: string[] = [];
    for (const asset of assetsVal.vec ?? []) {
      if (asset.type !== "scvAddress" || asset.address.type !== "scAddressTypeContract") {
        return null;
      }
      assets.push(Address.fromScAddress(asset.address).toString());
    }

    const ops = opsVal.bytes.toBytes();
    if (ops.length < HEADER_BYTES) return null;
    const at = (index: number): number => ops[index]!;
    const opCount = at(8);
    const weightCount = at(9);
    if (at(0) !== EXACT_INPUT) return null;
    if (at(4) !== 0 || at(5) !== 0 || at(6) !== 0 || at(7) !== 0) return null;
    if (opCount < 1 || opCount > MAX_OPS || weightCount > MAX_WEIGHTS) return null;
    if (ops.length !== HEADER_BYTES + OP_BYTES * opCount + WEIGHT_BYTES * weightCount) return null;
    for (let i = 0; i < opCount; i++) {
      const start = HEADER_BYTES + OP_BYTES * i;
      if (!SWAP_OPCODES.has(at(start))) return null;
      for (const index of [at(start + 2), at(start + 3), at(start + 4)]) {
        if (index >= assets.length) return null;
      }
    }

    const tokenIn = assets[at(1)];
    const tokenOut = assets[at(2)];
    const minOut = amounts[at(3)];
    if (tokenIn === undefined || tokenOut === undefined || minOut === undefined) return null;
    if (tokenIn === tokenOut || minOut <= BigInt(0)) return null;
    return { tokenIn, tokenOut, minOut };
  } catch {
    return null;
  }
}
