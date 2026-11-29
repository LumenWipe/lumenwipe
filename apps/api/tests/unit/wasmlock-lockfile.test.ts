import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { entriesForNetwork } from "@/lib/contract-registry";
import {
  AQUARIUS_PENDING_RULE,
  LOCKFILE_PATH,
  SYNC_COMMAND,
  WASMLOCK_BIN,
  addFileContents,
  compareLockfile,
  describeDifferences,
  expectedLabel,
  planWrites,
  readLockfile,
  type Lockfile,
} from "../../scripts/sync-wasmlock";

const registry = entriesForNetwork("mainnet");
const lockfile = readLockfile();

function report(differences: ReturnType<typeof compareLockfile>): string {
  return `the wasmlock lockfile and the contract registry disagree:\n${describeDifferences(differences)}\nRun \`${SYNC_COMMAND}\` to see the difference and \`${SYNC_COMMAND} --write\` to update the lockfile.`;
}

describe("wasmlock lockfile follows the mainnet contract registry", () => {
  test("is a mainnet lockfile", () => {
    expect(lockfile.network).toBe("mainnet");
  });

  test("pins exactly the registry's mainnet addresses", () => {
    const differences = compareLockfile(registry, lockfile).filter(
      (d) => d.kind === "missing" || d.kind === "extra"
    );
    if (differences.length > 0) throw new Error(report(differences));
    expect(new Set(lockfile.contracts.map((c) => c.id)).size).toBe(registry.length);
  });

  test("pins the registry's wasmHash for every contract", () => {
    const differences = compareLockfile(registry, lockfile).filter((d) => d.kind === "hash");
    if (differences.length > 0) throw new Error(report(differences));
  });

  test("labels every contract <protocol>-<kind>", () => {
    const differences = compareLockfile(registry, lockfile).filter((d) => d.kind === "label");
    if (differences.length > 0) throw new Error(report(differences));
  });

  test("gives the Aquarius router the timelock rule and no other contract a rule", () => {
    const differences = compareLockfile(registry, lockfile).filter((d) => d.kind === "pending");
    if (differences.length > 0) throw new Error(report(differences));
    const router = lockfile.contracts.find((c) => c.label === "aquarius-router");
    expect(router?.pending).toEqual([AQUARIUS_PENDING_RULE]);
  });

  test("is in the canonical form: one snapshots table and no inline interface snapshot", () => {
    const raw = JSON.parse(readFileSync(LOCKFILE_PATH, "utf8")) as {
      snapshots?: Record<string, unknown>;
      contracts: { id: string; interface: { digest: string; snapshot?: unknown } }[];
    };
    const hint = `Delete the file and run \`${SYNC_COMMAND} --write\`; the tool writes the canonical form.`;
    if (!raw.snapshots || Object.keys(raw.snapshots).length === 0) {
      throw new Error(`the lockfile has no top-level snapshots table. ${hint}`);
    }
    const inline = raw.contracts.filter((c) => "snapshot" in c.interface).map((c) => c.id);
    if (inline.length > 0) {
      throw new Error(
        `these contracts carry an inline interface snapshot: ${inline.join(", ")}. ${hint}`
      );
    }
    for (const contract of raw.contracts) {
      expect(raw.snapshots[contract.interface.digest]).toBeDefined();
    }
  });

  test("passes `wasmlock validate` offline", () => {
    const result = Bun.spawnSync([WASMLOCK_BIN, "validate", LOCKFILE_PATH], { timeout: 15_000 });
    const output = `${result.stdout.toString()}${result.stderr.toString()}`;
    if (result.exitCode !== 0) {
      throw new Error(
        `wasmlock validate failed (${result.exitCode}): ${output}\nRun \`${SYNC_COMMAND}\`.`
      );
    }
    expect(output).toContain(`${registry.length} contract(s) on mainnet`);
  }, 20_000);
});

describe("compareLockfile", () => {
  const [first, second] = registry;
  const matching: Lockfile = {
    network: "mainnet",
    contracts: registry.map((entry) => ({
      id: entry.address,
      label: expectedLabel(entry),
      wasmHash: entry.wasmHash as string,
      ...(entry.protocol === "aquarius" && entry.kind === "router"
        ? { pending: [AQUARIUS_PENDING_RULE] }
        : {}),
    })),
  };

  test("reports nothing for a lockfile that matches", () => {
    expect(compareLockfile(registry, matching)).toEqual([]);
  });

  test("reports a contract missing from the lockfile", () => {
    const partial = { ...matching, contracts: matching.contracts.slice(1) };
    expect(compareLockfile(registry, partial)).toMatchObject([
      { kind: "missing", address: first.address },
    ]);
  });

  test("reports a contract the registry does not have", () => {
    const extra = { ...matching, contracts: [...matching.contracts, { id: "CX", wasmHash: "0" }] };
    expect(compareLockfile(registry, extra)).toMatchObject([{ kind: "extra", address: "CX" }]);
  });

  test("reports a hash that differs", () => {
    const changed = {
      ...matching,
      contracts: matching.contracts.map((c) =>
        c.id === second.address ? { ...c, wasmHash: "f".repeat(64) } : c
      ),
    };
    expect(compareLockfile(registry, changed)).toMatchObject([
      { kind: "hash", address: second.address },
    ]);
  });

  test("reports a label that differs", () => {
    const changed = {
      ...matching,
      contracts: matching.contracts.map((c) =>
        c.id === first.address ? { ...c, label: "renamed" } : c
      ),
    };
    expect(compareLockfile(registry, changed)).toMatchObject([
      { kind: "label", address: first.address },
    ]);
  });

  test("reports a router without its pending rule and a rule on another contract", () => {
    const changed = {
      ...matching,
      contracts: matching.contracts.map((c) => {
        if (c.label === "aquarius-router") return { ...c, pending: undefined };
        if (c.id === first.address) return { ...c, pending: [AQUARIUS_PENDING_RULE] };
        return c;
      }),
    };
    const kinds = compareLockfile(registry, changed).map((d) => d.kind);
    expect(kinds).toEqual(["pending", "pending"]);
  });
});

describe("planWrites", () => {
  const aquarius = registry.find((e) => e.protocol === "aquarius" && e.kind === "router");
  const others = registry.filter((e) => e !== aquarius);
  const missing = (address: string) => ({ kind: "missing" as const, address, detail: "" });

  test("pins every missing contract without a rule in one run", () => {
    const plans = planWrites(
      others.map((e) => missing(e.address)),
      registry
    );
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ command: "add", force: false, pending: [] });
    expect(plans[0].contracts).toHaveLength(others.length);
  });

  test("pins the Aquarius router in its own run with its rule", () => {
    const plans = planWrites([missing(others[0].address), missing(aquarius!.address)], registry);
    expect(plans.map((p) => [p.pending, p.contracts.length])).toEqual([
      [[], 1],
      [[AQUARIUS_PENDING_RULE], 1],
    ]);
  });

  test("replaces a wrong label with force and re-pins a moved hash with update", () => {
    const plans = planWrites(
      [
        { kind: "label", address: others[0].address, detail: "" },
        { kind: "hash", address: others[1].address, detail: "" },
        { kind: "hash", address: aquarius!.address, detail: "" },
      ],
      registry
    );
    expect(plans.map((p) => [p.command, p.force, p.pending.length])).toEqual([
      ["add", true, 0],
      ["add", true, 1],
      ["update", false, 0],
    ]);
  });

  test("plans one write per contract and skips an address the registry lacks", () => {
    const plans = planWrites(
      [
        missing(others[0].address),
        { kind: "label", address: others[0].address, detail: "" },
        missing("CX"),
      ],
      registry
    );
    expect(plans.flatMap((p) => p.contracts)).toHaveLength(1);
  });

  test("writes one `<address> <label>` line per contract", () => {
    expect(
      addFileContents([
        { address: "CA", label: "p-k" },
        { address: "CB", label: "q-j" },
      ])
    ).toBe("CA p-k\nCB q-j\n");
  });
});
