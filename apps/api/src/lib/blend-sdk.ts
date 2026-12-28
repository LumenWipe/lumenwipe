import {
  PoolMetadata,
  PoolV1,
  PoolV2,
  Version,
  type Network as BlendNetwork,
} from "@blend-capital/blend-sdk";
import type { Network } from "@lumenwipe/types";
import type { rpc } from "@stellar/stellar-sdk";
import { RPC_READ_TIMEOUT_MS } from "@/config/constants";
import { NETWORK_PASSPHRASES } from "@/config/networks";
import { pinnedRpcProvider, readOverOwnConnection } from "@/lib/stellar/rpc";

/** What the exit adapter and the position enricher share about the Blend SDK: how it sees one of
 *  our networks (RPC auth headers included), how its reads take their turn, and how the registry's
 *  version strings map to it. */

export function blendSdkNetwork(network: Network): BlendNetwork {
  const { url, headers } = pinnedRpcProvider(network);
  // The SDK hands these to an RPC client, which takes a timeout. The SDK's own type leaves it out.
  const opts: rpc.Server.Options = {
    timeout: RPC_READ_TIMEOUT_MS,
    ...(Object.keys(headers).length > 0 && { headers }),
  };
  return { rpc: url, passphrase: NETWORK_PASSPHRASES[network], opts };
}

/** One read through the SDK, which makes its `calls` requests over a connection of its own. */
export function readWithBlendSdk<T>(
  network: Network,
  read: (sdkNetwork: BlendNetwork) => Promise<T>,
  calls = 1
): Promise<T> {
  return readOverOwnConnection(network, calls, () => read(blendSdkNetwork(network)));
}

/** A pool's metadata and then its reserves: what the SDK's `load` does, one paced call at a time. */
export async function loadBlendPool(
  network: Network,
  version: Version,
  poolId: string
): Promise<PoolV1 | PoolV2> {
  const metadata = await readWithBlendSdk(network, (sdk) => PoolMetadata.load(sdk, poolId));
  const pool = version === Version.V1 ? PoolV1 : PoolV2;
  return readWithBlendSdk(network, (sdk) => pool.loadWithMetadata(sdk, poolId, metadata));
}

/** Null for a version the SDK has no client for. */
export function blendSdkVersion(registryVersion: string): Version | null {
  const normalized = registryVersion.trim().toLowerCase();
  if (normalized === "v1") return Version.V1;
  if (normalized === "v2") return Version.V2;
  return null;
}
