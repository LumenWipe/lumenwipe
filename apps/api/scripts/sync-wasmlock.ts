/**
 * Compares the mainnet entries of the contract registry with the wasmlock lockfile and prints what
 * differs. The registry is the hand-verified source of truth and this script never writes it; the
 * lockfile follows the registry.
 *
 *   bun run wasmlock:sync            # print the difference, exit 1 when there is one
 *   bun run wasmlock:sync --write    # fix it with `wasmlock add` / `wasmlock update` over public RPC
 *   bun run wasmlock:sync --write --rpc <url>
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { entriesForNetwork, type ContractRegistryEntry } from "@/lib/contract-registry";

export const LOCKFILE_PATH = fileURLToPath(new URL("../src/config/wasmlock.json", import.meta.url));
export const WASMLOCK_BIN =
  [
    new URL("../node_modules/.bin/wasmlock", import.meta.url),
    new URL("../../../node_modules/.bin/wasmlock", import.meta.url),
  ]
    .map((url) => fileURLToPath(url))
    .find((path) => existsSync(path)) ??
  fileURLToPath(new URL("../node_modules/.bin/wasmlock", import.meta.url));

export const AQUARIUS_PENDING_RULE = "aquarius-timelock";
export const SYNC_COMMAND = "bun run wasmlock:sync";

export interface LockfileContract {
  id: string;
  label?: string;
  wasmHash: string;
  pending?: string[];
}

export interface Lockfile {
  network: string;
  contracts: LockfileContract[];
}

export interface Difference {
  kind: "missing" | "extra" | "hash" | "label" | "pending";
  address: string;
  detail: string;
}

export function expectedLabel(entry: ContractRegistryEntry): string {
  return `${entry.protocol}-${entry.kind}`;
}

export function expectedPending(entry: ContractRegistryEntry): string[] {
  return entry.protocol === "aquarius" && entry.kind === "router" ? [AQUARIUS_PENDING_RULE] : [];
}

export function compareLockfile(
  entries: readonly ContractRegistryEntry[],
  lockfile: Lockfile
): Difference[] {
  const differences: Difference[] = [];
  const pinned = new Map(lockfile.contracts.map((contract) => [contract.id, contract]));
  const known = new Set(entries.map((entry) => entry.address));

  for (const entry of entries) {
    const contract = pinned.get(entry.address);
    if (!contract) {
      differences.push({
        kind: "missing",
        address: entry.address,
        detail: `${expectedLabel(entry)} is in the registry and not in the lockfile`,
      });
      continue;
    }
    if (contract.wasmHash !== entry.wasmHash) {
      differences.push({
        kind: "hash",
        address: entry.address,
        detail: `${expectedLabel(entry)} wasmHash: registry ${entry.wasmHash}, lockfile ${contract.wasmHash}`,
      });
    }
    if (contract.label !== expectedLabel(entry)) {
      differences.push({
        kind: "label",
        address: entry.address,
        detail: `label: expected "${expectedLabel(entry)}", lockfile has ${JSON.stringify(contract.label)}`,
      });
    }
    const want = expectedPending(entry);
    const have = contract.pending ?? [];
    if (want.length !== have.length || want.some((rule, i) => rule !== have[i])) {
      differences.push({
        kind: "pending",
        address: entry.address,
        detail: `${expectedLabel(entry)} pending rules: expected [${want.join(", ")}], lockfile has [${have.join(", ")}]`,
      });
    }
  }
  for (const contract of lockfile.contracts) {
    if (!known.has(contract.id)) {
      differences.push({
        kind: "extra",
        address: contract.id,
        detail: `${contract.label ?? "unlabelled"} is in the lockfile and not in the registry`,
      });
    }
  }
  return differences;
}

export function readLockfile(path: string = LOCKFILE_PATH): Lockfile {
  if (!existsSync(path)) return { network: "mainnet", contracts: [] };
  return JSON.parse(readFileSync(path, "utf8")) as Lockfile;
}

export function describeDifferences(differences: readonly Difference[]): string {
  return differences.map((d) => `  ${d.kind.padEnd(7)} ${d.address}  ${d.detail}`).join("\n");
}

export interface WritePlan {
  /** `add` pins several contracts in one run, `update` re-pins one whose hash moved. */
  command: "add" | "update";
  force: boolean;
  pending: string[];
  /** The contracts of the run, with the label to write for each. */
  contracts: { address: string; label: string }[];
}

/**
 * Turns the differences into the fewest wasmlock runs. `--pending` and `--force` apply to every
 * contract of an `add` run, so contracts are grouped by the pending rules they need and by whether
 * they replace an existing entry. A hash that moved on a contract with no rule is re-pinned by
 * `update`, which keeps the entry's label and rules.
 */
export function planWrites(
  differences: readonly Difference[],
  entries: readonly ContractRegistryEntry[]
): WritePlan[] {
  const byAddress = new Map(entries.map((entry) => [entry.address, entry]));
  const handled = new Set<string>();
  const plans = new Map<string, WritePlan>();
  const updates: WritePlan[] = [];
  for (const difference of differences) {
    const entry = byAddress.get(difference.address);
    if (!entry || handled.has(difference.address)) continue;
    handled.add(difference.address);
    const pending = expectedPending(entry);
    const contract = { address: entry.address, label: expectedLabel(entry) };
    if (difference.kind === "hash" && pending.length === 0) {
      updates.push({ command: "update", force: false, pending, contracts: [contract] });
      continue;
    }
    const force = difference.kind !== "missing";
    const key = `${force}|${pending.join(",")}`;
    const plan = plans.get(key) ?? { command: "add", force, pending, contracts: [] };
    plan.contracts.push(contract);
    plans.set(key, plan);
  }
  return [...plans.values(), ...updates];
}

export function addFileContents(contracts: readonly { address: string; label: string }[]): string {
  return `${contracts.map((c) => `${c.address} ${c.label}`).join("\n")}\n`;
}

function runWasmlock(args: string[]): boolean {
  const result = spawnSync(WASMLOCK_BIN, args, { stdio: "inherit" });
  return result.status === 0;
}

function writeFixes(differences: readonly Difference[], rpc: string | undefined): void {
  const common = [
    "--network",
    "mainnet",
    "--lockfile",
    LOCKFILE_PATH,
    ...(rpc ? ["--rpc", rpc] : []),
  ];
  const dir = mkdtempSync(join(tmpdir(), "wasmlock-sync-"));
  try {
    for (const [index, plan] of planWrites(differences, entriesForNetwork("mainnet")).entries()) {
      if (plan.command === "update") {
        runWasmlock(["update", plan.contracts[0].address, ...common]);
        continue;
      }
      const file = join(dir, `add-${index}.txt`);
      writeFileSync(file, addFileContents(plan.contracts));
      runWasmlock([
        "add",
        "--from",
        file,
        ...common,
        ...(plan.pending.length ? ["--pending", plan.pending.join(",")] : []),
        ...(plan.force ? ["--force"] : []),
      ]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main(argv: string[]): number {
  const write = argv.includes("--write");
  const rpcIndex = argv.indexOf("--rpc");
  const rpc = rpcIndex >= 0 ? argv[rpcIndex + 1] : undefined;
  const entries = entriesForNetwork("mainnet");

  let differences = compareLockfile(entries, readLockfile());
  if (differences.length === 0) {
    console.log(
      `The lockfile matches the registry: ${entries.length} mainnet contracts, no difference.`
    );
    return 0;
  }
  console.log(`The lockfile differs from the registry in ${differences.length} place(s):`);
  console.log(describeDifferences(differences));
  if (!write) {
    console.log(
      `\nRun \`${SYNC_COMMAND} --write\` to update the lockfile. The registry is never written.`
    );
    return 1;
  }

  writeFixes(differences, rpc);
  differences = compareLockfile(entries, readLockfile());
  if (differences.length === 0) {
    console.log(`\nThe lockfile now matches the registry (${entries.length} mainnet contracts).`);
    return 0;
  }
  console.log(`\nStill different after writing (${differences.length}):`);
  console.log(describeDifferences(differences));
  if (differences.some((d) => d.kind === "extra")) {
    console.log(
      "wasmlock has no remove command: delete apps/api/src/config/wasmlock.json and run this again to rebuild it from the registry."
    );
  }
  if (differences.some((d) => d.kind === "hash")) {
    console.log(
      "A hash that still differs means the live code is not the code the registry records: verify the contract and re-pin the registry entry by hand first."
    );
  }
  return 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
