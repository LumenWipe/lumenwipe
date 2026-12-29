import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { validateContractRegistry } from "@/lib/contract-registry";
import {
  addChangelogEntry,
  proposalText,
  repinRegistry,
  splitReport,
  type ReportContract,
} from "../../scripts/repin/prepare";
import {
  parseProposal,
  proposalBranch,
  proposalFiles,
  type Proposal,
} from "../../scripts/repin/proposal";
import { GitHubError, publish, readProposal, type GitHub } from "../../scripts/repin/publish";

const ROOT = new URL("../../../../", import.meta.url);
const registryText = readFileSync(
  new URL("apps/api/src/config/contract-registry.json", ROOT),
  "utf8"
);
const registry = validateContractRegistry(JSON.parse(registryText));
const NEW_HASH = "ab".repeat(32);
const OTHER_HASH = "cd".repeat(32);
const DATE = "2027-01-02";

const router = registry.entries.find(
  (e) => e.network === "mainnet" && e.protocol === "aquarius" && e.kind === "router"
)!;
const testnetPool = registry.entries.find((e) => e.network === "testnet" && e.executableOwner)!;

function repinOf(entry: typeof router) {
  return {
    address: entry.address,
    from: entry.wasmHash!,
    to: NEW_HASH,
    external: Boolean(entry.executableOwner),
  };
}

function contract(overrides: Partial<ReportContract> = {}): ReportContract {
  return {
    id: router.address,
    label: "aquarius-router",
    outcome: "updated",
    reasons: [],
    live: { reach: { kind: "wasm" }, wasmHash: NEW_HASH },
    before: { reach: { kind: "wasm" }, wasmHash: router.wasmHash! },
    after: { reach: { kind: "wasm" }, wasmHash: NEW_HASH },
    flagged: false,
    ...overrides,
  };
}

describe("splitReport", () => {
  test("a new hash reached the same way is a re-pin", () => {
    const { repins, leftOut, unread } = splitReport({
      ledger: 1,
      contracts: [contract(), contract({ outcome: "unchanged", after: null })],
    });
    expect(repins).toEqual([repinOf(router)]);
    expect(leftOut).toEqual([]);
    expect(unread).toEqual([]);
  });

  test("a contract that could not be read is never a re-pin", () => {
    const { repins, unread } = splitReport({
      ledger: 1,
      contracts: [contract({ outcome: "not-updated", after: null })],
    });
    expect(repins).toEqual([]);
    expect(unread).toEqual([router.address]);
  });

  test.each([
    ["owner", { kind: "external", owner: "COTHER", tag: "a" }],
    ["tag", { kind: "external", owner: "COWNER", tag: "b" }],
    ["kind", { kind: "wasm" }],
  ])("a changed %s is left to a person even when wasmlock re-pinned it", (_what, reach) => {
    const { repins, leftOut } = splitReport({
      ledger: 1,
      contracts: [
        contract({
          before: { reach: { kind: "external", owner: "COWNER", tag: "a" }, wasmHash: "0" },
          live: { reach, wasmHash: NEW_HASH },
          after: { reach, wasmHash: NEW_HASH },
        }),
      ],
    });
    expect(repins).toEqual([]);
    expect(leftOut).toHaveLength(1);
  });
});

describe("repinRegistry", () => {
  const edited = repinRegistry(
    registryText,
    [repinOf(router), { ...repinOf(testnetPool), to: OTHER_HASH }],
    {
      date: DATE,
      ledger: 77,
    }
  );

  test("changes the hash, the evidence and the date of those entries, and nothing else", () => {
    const after = JSON.parse(edited);
    const before = JSON.parse(registryText);
    expect(after.version).toBe(DATE);
    for (const target of [router, testnetPool]) {
      const entry = after.entries.find((e: { address: string }) => e.address === target.address);
      expect(entry).toMatchObject({
        wasmHash: target === router ? NEW_HASH : OTHER_HASH,
        verifiedAt: DATE,
      });
      expect(entry.verifiedBy).toContain("ledger 77");
      expect(entry.verifiedBy.includes("same owner and tag")).toBe(target === testnetPool);
      const original = before.entries.find(
        (e: { address: string }) => e.address === target.address
      );
      // Announced code never outlives a re-pin: it is the code just pinned, or it was replaced.
      expect(entry).not.toHaveProperty("announcedWasmHash");
      expect(entry).not.toHaveProperty("announcedVerifiedBy");
      delete original.announcedWasmHash;
      delete original.announcedVerifiedBy;
      Object.assign(entry, {
        wasmHash: original.wasmHash,
        verifiedBy: original.verifiedBy,
        verifiedAt: original.verifiedAt,
      });
    }
    expect({ ...after, version: before.version }).toEqual(before);
    // The file's own formatting survives: one version line, then three lines per entry.
    const dropped = [router.announcedWasmHash, router.announcedVerifiedBy]
      .filter((value) => value !== undefined)
      .map((value) => JSON.stringify(value));
    const lines = registryText
      .split("\n")
      .filter((line) => !dropped.some((value) => line.includes(value)));
    const moved = edited.split("\n").filter((line, i) => line !== lines[i]);
    expect(moved).toHaveLength(7);
  });

  test("every shipped entry with a hash can be re-pinned on its own", () => {
    for (const entry of registry.entries.filter((e) => e.wasmHash)) {
      const others = registry.entries.filter((e) => e.wasmHash === entry.wasmHash);
      const text = repinRegistry(registryText, others.map(repinOf), { date: DATE, ledger: 1 });
      const changed = JSON.parse(text).entries.filter(
        (e: { wasmHash: string }) => e.wasmHash === NEW_HASH
      );
      expect(changed).toHaveLength(others.length);
    }
  });

  test("moves the announced code to the pinned one, which the validator would refuse twice", () => {
    const [entry] = validateContractRegistry(JSON.parse(registryText)).entries.filter(
      (e) => e.announcedWasmHash
    );
    if (!entry) return;
    const text = repinRegistry(
      registryText,
      [{ ...repinOf(entry), to: entry.announcedWasmHash! }],
      { date: DATE, ledger: 1 }
    );
    const after = validateContractRegistry(JSON.parse(text)).entries.find(
      (e) => e.address === entry.address
    )!;
    expect(after.wasmHash).toBe(entry.announcedWasmHash!);
    expect(after.announcedWasmHash).toBeUndefined();
  });

  test("refuses a contract that is not registered or is pinned to another hash", () => {
    const at = { date: DATE, ledger: 1 };
    expect(() => repinRegistry(registryText, [{ ...repinOf(router), address: "C0" }], at)).toThrow(
      "not in the registry"
    );
    expect(() =>
      repinRegistry(registryText, [{ ...repinOf(router), from: "0".repeat(64) }], at)
    ).toThrow("is not pinned to");
  });
});

describe("addChangelogEntry", () => {
  const released = "\n## [1.0.0] - 2026-01-01\n\n### Changed\n\n- old\n";

  test("opens a Changed section when Unreleased is empty", () => {
    const out = addChangelogEntry(`# C\n\n## [Unreleased]\n${released}`, "mainnet", [router], DATE);
    expect(out).toStartWith("# C\n\n## [Unreleased]\n\n### Changed\n\n- The bundled contract");
    expect(out).toContain(router.address);
    expect(out).toContain("Testnet is unchanged.");
    expect(out).toEndWith(released);
  });

  test("goes first in a Changed section that exists, and leaves the released ones alone", () => {
    const text = `# C\n\n## [Unreleased]\n\n### Added\n\n- a\n\n### Changed\n\n- b\n${released}`;
    const out = addChangelogEntry(text, "testnet", [testnetPool], DATE);
    expect(out.indexOf("re-pins these testnet")).toBeLessThan(out.indexOf("- b\n"));
    expect(out.match(/### Changed/g)).toHaveLength(2);
    expect(out).toEndWith(released);
  });
});

function proposalOf(report = "# wasmlock update\n\n## Summary\n\nx", flagged = false): Proposal {
  return proposalText({
    network: "mainnet",
    entries: [router],
    repins: [repinOf(router)],
    leftOut: [],
    flagged,
    report,
  });
}

describe("the proposal", () => {
  test("is accepted by the publishing side as written", () => {
    const proposal = proposalOf();
    expect(parseProposal(JSON.parse(JSON.stringify(proposal)))).toEqual(proposal);
    expect(proposal.title).toBe("fix: re-pin the mainnet aquarius code after an upstream upgrade");
    expect(proposal.body).toContain("a person reviews and merges it");
    expect(proposal.body).not.toContain("[!WARNING]");
    expect(proposalOf(undefined, true).body).toContain("[!WARNING]");
  });

  test("keeps a very long report under GitHub's limit, with no open code block", () => {
    const { body } = proposalOf(`# t\n\n\`\`\`\n${"line of a diff\n".repeat(10_000)}`);
    expect(body.length).toBeLessThan(65_536);
    expect((body.match(/^```/gm) ?? []).length % 2).toBe(0);
    expect(body).toContain("The report was cut here");
  });

  test("has one branch per set of new hashes, whatever their order", () => {
    const a = { address: "CA", wasmHash: "1" };
    const b = { address: "CB", wasmHash: "2" };
    expect(proposalBranch("mainnet", [a, b])).toBe(proposalBranch("mainnet", [b, a]));
    expect(proposalBranch("mainnet", [a])).not.toBe(proposalBranch("mainnet", [a, b]));
    expect(proposalBranch("testnet", [a])).not.toBe(proposalBranch("mainnet", [a]));
  });

  test.each([
    ["branch", "main"],
    ["branch", "fix/repin-testnet-00000000"],
    ["branch", "fix/repin-mainnet-../../../x"],
    ["title", "fix: x\n\nCo-authored-by: y"],
    ["network", "futurenet"],
    ["body", ""],
  ])("with %s %p is refused", (field, value) => {
    expect(() => parseProposal({ ...proposalOf(), [field]: value })).toThrow("the proposal");
  });
});

const dir = mkdtempSync(join(tmpdir(), "repin-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("only the files a re-pin may change are read from the artifact", () => {
  for (const file of [...proposalFiles("mainnet"), ".github/workflows/ci.yml"]) {
    const path = join(dir, "mainnet", "files", file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "x");
  }
  writeFileSync(join(dir, "mainnet", "proposal.json"), JSON.stringify(proposalOf()));
  expect(readProposal(dir, "testnet")).toBeNull();
  expect(readProposal(dir, "mainnet")!.files.map((f) => f.path)).toEqual(proposalFiles("mainnet"));
});

describe("publish", () => {
  const REPO = "o/r";
  const BOT = { login: "repins[bot]" };
  const files = [{ path: "a", contents: Buffer.from("x") }];
  const proposal = proposalOf();
  const pull = (number: number, ref: string, extra: Record<string, unknown> = {}) => ({
    number,
    state: "open",
    html_url: `https://github.com/o/r/pull/${number}`,
    user: BOT,
    head: { ref, repo: { full_name: REPO } },
    ...extra,
  });

  function fake(answers: Record<string, unknown>) {
    const writes: string[] = [];
    const bodies: Record<string, unknown> = {};
    const github: GitHub = {
      async request<T>(method: string, path: string, body?: unknown): Promise<T> {
        const key = `${method} ${path.replace("/repos/o/r", "").split("?")[0]}`;
        const query = `${key}${path.includes("head=") ? " head" : ""}`;
        if (method !== "GET") {
          writes.push(key);
          bodies[key] = body;
        }
        const answer = answers[query];
        if (answer instanceof Error) throw answer;
        if (answer !== undefined) return answer as T;
        if (method === "GET" && key === "GET /pulls") return [] as T;
        const created: unknown = { sha: "s", tree: { sha: "t" }, ...pull(9, proposal.branch) };
        return created as T;
      },
    };
    return { github, writes, bodies };
  }
  const run = (github: GitHub) => publish(github, REPO, "base", proposal, files);

  test("commits the files on the base and opens the pull request", async () => {
    const { github, writes, bodies } = fake({});
    expect(await run(github)).toBe("https://github.com/o/r/pull/9");
    expect(writes).toEqual([
      "POST /git/blobs",
      "POST /git/trees",
      "POST /git/commits",
      "POST /git/refs",
      "POST /pulls",
      "POST /issues/9/labels",
      "POST /issues/9/assignees",
    ]);
    expect(bodies["POST /git/commits"]).toMatchObject({ parents: ["base"] });
    expect(bodies["POST /pulls"]).toMatchObject({ base: "main", head: proposal.branch });
  });

  test.each(["open", "closed"])(
    "writes nothing when these hashes have an %s one",
    async (state) => {
      const { github, writes } = fake({
        "GET /pulls head": [pull(3, proposal.branch, { state })],
        "GET /pulls/3": pull(3, proposal.branch, { mergeable: true }),
      });
      expect(await run(github)).toBeNull();
      expect(writes).toEqual([]);
    }
  );

  test("rebuilds its own pull request when another merge left it in conflict", async () => {
    const { github, writes } = fake({
      "GET /pulls head": [pull(3, proposal.branch)],
      "GET /pulls/3": pull(3, proposal.branch, { mergeable: false }),
      "GET /pulls/3/commits": [{ author: BOT }],
      "POST /git/refs": new GitHubError(422, "Reference already exists"),
    });
    await run(github);
    expect(writes.at(-1)).toBe(`PATCH /git/refs/heads/${proposal.branch}`);
    expect(writes).not.toContain("POST /pulls");
  });

  test("never rewrites a branch a person committed to", async () => {
    const { github, writes } = fake({
      "GET /pulls head": [pull(3, proposal.branch)],
      "GET /pulls/3": pull(3, proposal.branch, { mergeable: false }),
      "GET /pulls/3/commits": [{ author: BOT }, { author: { login: "person" } }],
    });
    expect(await run(github)).toBeNull();
    expect(writes).toEqual([]);
  });

  test("closes only its own older proposals of the network that nobody else touched", async () => {
    const { github, writes } = fake({
      "GET /pulls": [
        pull(4, "fix/repin-mainnet-00000004"),
        pull(5, "fix/repin-mainnet-00000005"),
        pull(6, "fix/repin-testnet-00000006"),
        pull(7, "fix/repin-mainnet-00000007", { user: { login: "person" } }),
      ],
      "GET /pulls/4/commits": [{ author: BOT }],
      "GET /pulls/5/commits": [{ author: { login: "person" } }],
    });
    await run(github);
    expect(writes.slice(7)).toEqual([
      "POST /issues/4/comments",
      "PATCH /pulls/4",
      "DELETE /git/refs/heads/fix/repin-mainnet-00000004",
    ]);
  });

  test("a refused label does not fail an opened pull request", async () => {
    const { github } = fake({ "POST /issues/9/labels": new GitHubError(403, "no") });
    expect(await run(github)).toBe("https://github.com/o/r/pull/9");
  });
});

describe("the monitor workflow", () => {
  interface Job {
    if: string;
    needs: string | string[];
    environment?: string;
    permissions: Record<string, string>;
    steps: { run?: string; uses?: string; env?: Record<string, string> }[];
  }
  const { jobs } = Bun.YAML.parse(
    readFileSync(new URL(".github/workflows/onchain-monitors.yml", ROOT), "utf8")
  ) as { jobs: Record<string, Job> };
  const prepare = jobs["repin-prepare"]!;
  const propose = jobs["repin-propose"]!;

  test("prepares only on a mismatch found on main, with no secret and no write access", () => {
    expect(prepare.if).toContain("needs.registry.outputs.status == 'finding'");
    expect(prepare.if).toContain("github.ref == 'refs/heads/main'");
    expect(prepare.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(prepare)).not.toContain("secrets.");
  });

  test("the job with the token installs nothing, and the alert does not wait for it", () => {
    expect(propose.environment).toBe("registry-repins");
    expect(propose.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(JSON.stringify(propose)).not.toContain("secrets.");
    expect(propose.if).toContain("github.ref == 'refs/heads/main'");
    expect(propose.steps.some((s) => /\b(install|bun run)\b/.test(s.run ?? ""))).toBe(false);
    expect([jobs.report!.needs].flat().some((need) => need.startsWith("repin"))).toBe(false);
  });

  test("the publishing scripts import only node builtins and each other", () => {
    for (const file of ["publish.ts", "proposal.ts"]) {
      const source = readFileSync(new URL(`apps/api/scripts/repin/${file}`, ROOT), "utf8");
      for (const [, from] of source.matchAll(/from "([^"]+)"/g)) {
        expect(from === "./proposal" || from!.startsWith("node:")).toBe(true);
      }
    }
  });
});
