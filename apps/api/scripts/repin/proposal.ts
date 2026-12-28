/**
 * What the job that prepares a re-pin hands to the job that opens the pull request. This module
 * imports only node builtins: the publishing job holds a write token and installs no dependency.
 */
import { createHash } from "node:crypto";

export type RepinNetwork = "mainnet" | "testnet";
export const REPIN_NETWORKS: readonly RepinNetwork[] = ["mainnet", "testnet"];

export const REGISTRY_FILE = "apps/api/src/config/contract-registry.json";
export const CHANGELOG_FILE = "packages/verify/CHANGELOG.md";
export const LOCKFILE_FILES: Record<RepinNetwork, string> = {
  mainnet: "apps/api/src/config/wasmlock.json",
  testnet: "apps/api/src/config/wasmlock.testnet.json",
};

/** The only files a proposal may change. */
export function proposalFiles(network: RepinNetwork): string[] {
  return [REGISTRY_FILE, LOCKFILE_FILES[network], CHANGELOG_FILE];
}

export interface Proposal {
  network: RepinNetwork;
  branch: string;
  title: string;
  body: string;
}

export function branchPrefix(network: RepinNetwork): string {
  return `fix/repin-${network}-`;
}

/** One branch per network and set of new hashes, so the same upgrade is never proposed twice. */
export function proposalBranch(
  network: RepinNetwork,
  pins: readonly { address: string; wasmHash: string }[]
): string {
  const key = pins
    .map((pin) => `${pin.address}:${pin.wasmHash}`)
    .sort()
    .join("\n");
  return `${branchPrefix(network)}${createHash("sha256").update(key).digest("hex").slice(0, 8)}`;
}

function isRepinNetwork(value: unknown): value is RepinNetwork {
  return REPIN_NETWORKS.includes(value as RepinNetwork);
}

/** Refuses anything the preparing job would not have written. */
export function parseProposal(raw: unknown): Proposal {
  const value = (raw ?? {}) as Record<string, unknown>;
  if (!isRepinNetwork(value.network)) throw new Error("the proposal names no known network");
  const { network, branch, title, body } = value;
  const suffix =
    typeof branch === "string" && branch.startsWith(branchPrefix(network))
      ? branch.slice(branchPrefix(network).length)
      : "";
  if (!/^[0-9a-f]{8}$/.test(suffix)) throw new Error("the proposal's branch name is not valid");
  if (typeof title !== "string" || !/^fix: [a-z0-9 -]{1,100}$/.test(title)) {
    throw new Error("the proposal's title is not valid");
  }
  if (typeof body !== "string" || body.length === 0 || body.length > 65_536) {
    throw new Error("the proposal's body is not valid");
  }
  return { network, branch: branch as string, title, body };
}
