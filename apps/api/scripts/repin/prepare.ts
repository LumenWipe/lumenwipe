/**
 * Prepares a re-pin of every registered contract whose code hash changed on the ledger: the
 * registry entry, the wasmlock lockfile and the changelog, plus the pull request's text. It reads
 * public RPC and writes files; it holds no token and opens nothing (publish.ts does that).
 *
 *   bun run wasmlock:repin                          # both networks, edits the working tree
 *   bun run wasmlock:repin --network testnet
 *   bun run wasmlock:repin --out <dir>              # also writes one proposal per network there
 *
 * Exit codes: 0 done (nothing changed, or every change prepared), 1 something was left out.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Network } from "@/config/networks";
import { validateContractRegistry, type ContractRegistryEntry } from "@/lib/contract-registry";
import { compareLockfile, parseNetworks, WASMLOCK_BIN, type Lockfile } from "../sync-wasmlock";
import {
  CHANGELOG_FILE,
  LOCKFILE_FILES,
  proposalBranch,
  proposalFiles,
  REGISTRY_FILE,
  type Proposal,
} from "./proposal";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const ATTEMPTS = 4;
const RETRY_MS = 5_000;
/** GitHub refuses a description over 65,536 characters. */
const MAX_REPORT_LENGTH = 55_000;

interface Reach {
  kind: string;
  owner?: string;
  tag?: string;
}
export interface ReportContract {
  id: string;
  label?: string;
  outcome: string;
  reasons: string[];
  live: { reach: Reach; wasmHash?: string } | null;
  before: { reach: Reach; wasmHash: string };
  after: { reach: Reach; wasmHash: string } | null;
  flagged: boolean;
}
export interface Report {
  ledger: number;
  contracts: ReportContract[];
}

export interface Repin {
  address: string;
  from: string;
  to: string;
  external: boolean;
}

function sameReach(a: Reach, b: Reach): boolean {
  return a.kind === b.kind && a.owner === b.owner && a.tag === b.tag;
}

/**
 * Splits the contracts of a report that are not unchanged into the ones a re-pin can follow and
 * the ones it cannot. Only a new hash reached the same way is a re-pin: a new owner or tag changes
 * who decides the code, and that needs a person before it is even proposed.
 */
export function splitReport(report: Report): {
  repins: Repin[];
  leftOut: string[];
  /** Contracts wasmlock could not read or re-pin. */
  unread: string[];
} {
  const repins: Repin[] = [];
  const leftOut: string[] = [];
  const unread: string[] = [];
  for (const contract of report.contracts) {
    if (contract.outcome === "unchanged") continue;
    const name = `\`${contract.id}\` (${contract.label ?? "unlabelled"})`;
    if (contract.live && !sameReach(contract.live.reach, contract.before.reach)) {
      leftOut.push(`${name}: the way it reaches its code changed, so a person must re-pin it`);
    } else if (contract.outcome !== "updated" || !contract.after) {
      unread.push(contract.id);
    } else {
      repins.push({
        address: contract.id,
        from: contract.before.wasmHash,
        to: contract.after.wasmHash,
        external: contract.after.reach.kind === "external",
      });
    }
  }
  return { repins, leftOut, unread };
}

/** Replaces one string field inside one entry's text, so nothing else in the file moves. */
function replaceField(block: string, field: string, value: string): string {
  const pattern = new RegExp(`^(\\s*"${field}": )"(?:[^"\\\\]|\\\\.)*"`, "m");
  if (!pattern.test(block)) return block;
  return block.replace(pattern, (_match, key: string) => `${key}${JSON.stringify(value)}`);
}

/** The registry's text with each contract re-pinned. Every other byte stays as it was. */
export function repinRegistry(
  text: string,
  repins: readonly Repin[],
  { date, ledger }: { date: string; ledger: number }
): string {
  let out = text.replace(/^(\s*"version": )"[^"]*"/m, `$1"${date}"`);
  for (const repin of repins) {
    const at = out.indexOf(`"address": "${repin.address}"`);
    if (at < 0) throw new Error(`${repin.address} is not in the registry`);
    const start = out.lastIndexOf("\n    {", at);
    const end = out.indexOf("\n    }", at);
    let block = out.slice(start, end);
    if (!block.includes(`"wasmHash": "${repin.from}"`)) {
      throw new Error(`${repin.address} is not pinned to ${repin.from} in the registry`);
    }
    block = replaceField(block, "wasmHash", repin.to);
    // The announced code either is the one just pinned or was replaced by another.
    block = block.replace(/^\s*"announced(?:WasmHash|VerifiedBy)": "(?:[^"\\]|\\.)*",\n/gm, "");
    block = replaceField(
      block,
      "verifiedBy",
      `${date}: wasmlock update over public RPC read the live code at ledger ${ledger}` +
        `${repin.external ? ", through the same owner and tag" : ""}; ` +
        "old and new interfaces compared in the re-pin's pull request"
    );
    block = replaceField(block, "verifiedAt", date);
    out = out.slice(0, start) + block + out.slice(end);
  }
  validateContractRegistry(JSON.parse(out));
  return out;
}

function describeEntry(entry: ContractRegistryEntry): string {
  return `the ${entry.protocol} ${entry.version} ${entry.kind} (\`${entry.address}\`)`;
}

/** Adds the entry to the Unreleased section, under Changed. */
export function addChangelogEntry(
  text: string,
  network: Network,
  entries: readonly ContractRegistryEntry[],
  date: string
): string {
  const heading = "## [Unreleased]\n";
  const at = text.indexOf(heading);
  if (at < 0) throw new Error("the changelog has no Unreleased section");
  const from = at + heading.length;
  const next = text.indexOf("\n## [", from);
  const section = text.slice(from, next < 0 ? undefined : next);
  const other = network === "mainnet" ? "Testnet" : "Mainnet";
  const entry =
    `- The bundled contract registry (version \`${date}\`) re-pins these ${network} contracts to the code\n` +
    `  they run since an upstream upgrade found on ${date}. The previous codes are no longer recognized for\n` +
    `  them. ${other} is unchanged.\n` +
    entries.map((e) => `  - ${describeEntry(e)}\n`).join("");
  const changed = "\n### Changed\n\n";
  const updated = section.includes(changed)
    ? section.replace(changed, () => `${changed}${entry}\n`)
    : `${section.trimEnd()}${section.trim() ? "\n" : ""}${changed}${entry}`;
  return text.slice(0, from) + updated + (next < 0 ? "" : text.slice(next));
}

export function proposalText(input: {
  network: Network;
  entries: readonly ContractRegistryEntry[];
  repins: readonly Repin[];
  leftOut: readonly string[];
  flagged: boolean;
  report: string;
}): Proposal {
  const { network, entries, repins, leftOut, flagged } = input;
  const protocols = [...new Set(entries.map((entry) => entry.protocol))].sort().join(" and ");
  // The CLI's own title would sit under ours; its sections start at level 2.
  let report = input.report.replace(/^# .*\n+/, "").trim();
  if (report.length > MAX_REPORT_LENGTH) {
    report = report.slice(0, report.lastIndexOf("\n", MAX_REPORT_LENGTH));
    // A cut inside a fenced block would swallow what follows it.
    if ((report.match(/^```/gm) ?? []).length % 2) report += "\n```";
    report += "\n\nThe report was cut here: run `bun run wasmlock:repin` for all of it.";
  }
  const body = [
    `The code of ${repins.length} registered ${network} contract(s) changed on the ledger. Exits through them halt until this is merged. This pull request was opened by the on-chain monitor: **a person reviews and merges it.**`,
    ...(flagged
      ? [
          "> [!WARNING]\n> The interface changed in a way that can break our calls. Check the adapter before merging.",
        ]
      : []),
    "## Before merging",
    [
      "- [ ] The upgrade comes from the protocol: its release notes, repository or an announcement",
      "- [ ] The interface changes below do not touch a function we call",
      "- [ ] The adapter still builds the same exit against the new code",
      "- [ ] The checks pass; they compare these hashes with the ledger again",
    ].join("\n"),
    "Closing this without merging means these hashes are not proposed again.",
    ...(leftOut.length
      ? [`## Not in this pull request\n\n${leftOut.map((line) => `- ${line}`).join("\n")}`]
      : []),
    report,
  ].join("\n\n");
  return {
    network,
    branch: proposalBranch(
      network,
      repins.map((repin) => ({ address: repin.address, wasmHash: repin.to }))
    ),
    title: `fix: re-pin the ${network} ${protocols} code after an upstream upgrade`,
    body: `${body}\n`,
  };
}

/** Runs `wasmlock update` on a fresh copy of the lockfile and returns what it wrote. */
function runUpdate(
  network: Network,
  addresses: readonly string[]
): { report: Report; markdown: string; lockfile: string } | null {
  const dir = mkdtempSync(join(tmpdir(), "wasmlock-repin-"));
  try {
    const lockfile = join(dir, "wasmlock.json");
    copyFileSync(join(REPO_ROOT, LOCKFILE_FILES[network]), lockfile);
    const result = spawnSync(
      WASMLOCK_BIN,
      [
        "update",
        ...addresses,
        "--network",
        network,
        "--lockfile",
        lockfile,
        "--report-dir",
        join(dir, "report"),
        "--format",
        "json",
      ],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] }
    );
    // 0: every changed contract was updated. 3: some could not be read; the report says which.
    if (result.status !== 0 && result.status !== 3) return null;
    const report = JSON.parse(result.stdout) as Report;
    const updated = report.contracts.some((contract) => contract.outcome === "updated");
    return {
      report,
      markdown: updated ? readFileSync(join(dir, "report", "report.md"), "utf8") : "",
      lockfile: readFileSync(lockfile, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Asks again while a contract could not be read: the provider's oldest ledger can move past the
 * one wasmlock starts its search from, and a public endpoint refuses requests under load.
 */
async function update(network: Network, addresses: readonly string[] = []) {
  let result: ReturnType<typeof runUpdate> = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    result = runUpdate(network, addresses) ?? result;
    if (result?.report.contracts.every((c) => c.outcome !== "not-updated")) break;
    if (attempt < ATTEMPTS) await Bun.sleep(RETRY_MS);
  }
  if (!result) throw new Error(`wasmlock could not read the ${network} contracts`);
  for (const contract of result.report.contracts) {
    if (contract.outcome === "not-updated") {
      // Quoted, so text from the provider cannot start a line and read as a workflow command.
      console.log(`${network} ${contract.id} not read: ${JSON.stringify(contract.reasons)}`);
    }
  }
  return result;
}

async function prepareNetwork(network: Network, out: string | undefined): Promise<number> {
  let result = await update(network);
  const { repins, leftOut, unread } = splitReport(result.report);
  // A partial proposal would replace a complete one already open. The next run reads them again.
  if (unread.length) {
    throw new Error(`${unread.length} changed contract(s) could not be read; nothing proposed`);
  }
  if (repins.length === 0) {
    console.log(`${network}: nothing to re-pin.`);
    for (const line of leftOut) console.log(`  left out: ${line}`);
    return leftOut.length ? 1 : 0;
  }
  // The lockfile must hold only what the registry will hold.
  const updated = result.report.contracts.filter((c) => c.outcome === "updated").length;
  if (updated !== repins.length) {
    result = await update(
      network,
      repins.map((repin) => repin.address)
    );
    const again = splitReport(result.report).repins;
    if (JSON.stringify(again) !== JSON.stringify(repins)) {
      throw new Error(`the ${network} contracts changed between two reads; run this again`);
    }
  }

  const date = new Date().toISOString().slice(0, 10);
  const registryPath = join(REPO_ROOT, REGISTRY_FILE);
  const registry = repinRegistry(readFileSync(registryPath, "utf8"), repins, {
    date,
    ledger: result.report.ledger,
  });
  const all = validateContractRegistry(JSON.parse(registry)).entries.filter(
    (entry) => entry.network === network
  );
  // Same rule the unit test holds the two files to, checked before anything is written.
  const differences = compareLockfile(all, JSON.parse(result.lockfile) as Lockfile);
  const known = new Set(repins.map((repin) => repin.address));
  if (differences.some((difference) => known.has(difference.address))) {
    throw new Error(`the ${network} lockfile and registry would disagree after the re-pin`);
  }
  const entries = all.filter((entry) => known.has(entry.address));
  const changelogPath = join(REPO_ROOT, CHANGELOG_FILE);
  const contents: Record<string, string> = {
    [REGISTRY_FILE]: registry,
    [LOCKFILE_FILES[network]]: result.lockfile,
    [CHANGELOG_FILE]: addChangelogEntry(
      readFileSync(changelogPath, "utf8"),
      network,
      entries,
      date
    ),
  };
  const proposal = proposalText({
    network,
    entries,
    repins,
    leftOut,
    flagged: result.report.contracts.some((contract) => contract.flagged),
    report: result.markdown,
  });

  // With --out the tree stays as it was, so each network's proposal starts from the same base.
  const base = out ? join(out, network) : REPO_ROOT;
  for (const file of proposalFiles(network)) {
    const path = out ? join(base, "files", file) : join(base, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents[file]!);
  }
  if (out) writeFileSync(join(base, "proposal.json"), JSON.stringify(proposal, null, 2));
  console.log(`${network}: ${repins.length} contract(s) re-pinned (${proposal.title}).`);
  for (const line of leftOut) console.log(`  left out: ${line}`);
  return leftOut.length ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const outIndex = argv.indexOf("--out");
  const out = outIndex >= 0 ? argv[outIndex + 1] : undefined;
  if (outIndex >= 0 && !out) {
    console.error("--out needs a directory");
    return 2;
  }
  let code = 0;
  for (const network of parseNetworks(argv)) {
    try {
      code = Math.max(code, await prepareNetwork(network, out));
    } catch (error) {
      // One network's failure must not hold back the other's proposal.
      console.error(`${network}: ${(error as Error).message}`);
      code = 1;
    }
  }
  return code;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
