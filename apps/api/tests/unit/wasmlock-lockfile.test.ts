import { describe, expect, test } from "bun:test";
import { entriesForNetwork } from "@/lib/contract-registry";
import {
  AQUARIUS_PENDING_RULE,
  LOCKFILE_PATH,
  SYNC_COMMAND,
  WASMLOCK_BIN,
  compareLockfile,
  describeDifferences,
  expectedLabel,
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
