import type { Network } from "@lumenwipe/types";
import { servedContractRegistry } from "@/lib/contract-registry";

/**
 * The code hash the shipped registry pins for a contract. Tests that need "the live code of a
 * registered contract" read it from here, so a re-pin after an upstream upgrade does not fail them.
 */
export function registryHash(network: Network, address: string): string {
  const entry = servedContractRegistry().entries.find(
    (e) => e.network === network && e.address === address
  );
  if (!entry?.wasmHash) throw new Error(`${address} has no pinned hash on ${network}`);
  return entry.wasmHash;
}
