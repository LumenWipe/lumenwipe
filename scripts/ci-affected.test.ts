import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { YAML } from "bun";
import { affected, decideForPullRequest, mergedFiles } from "./ci-affected.mjs";
import { WATCHED } from "./vercel-ignore.mjs";

const runs = (app: string, ...files: string[]): boolean => affected(app, files).run;

describe("which suites a change can affect", () => {
  test.each([
    ["apps/api/src/lib/stellar/account-state.ts", false, false],
    ["apps/api/tests/unit/account-state.test.ts", false, false],
    ["docs/architecture.md", false, false],
    ["README.md", false, false],
    ["tools/lab/src/index.ts", false, false],
    ["apps/web/components/plan/PlanView.tsx", true, false],
    ["apps/web/tests/e2e/a11y/routes.spec.ts", true, false],
    ["apps/web/types/account.ts", true, true],
    ["apps/web/lib/stellar/verify.ts", true, true],
    ["apps/api/src/config/exchange-registry.json", true, true],
    ["packages/sdk/src/client.ts", true, true],
    ["bun.lock", true, true],
    ["apps/playground/lib/demolish.ts", false, true],
    ["packages/verify/src/index.ts", false, true],
    [".github/workflows/ci.yml", true, true],
    [".github/actions/release-binary/action.yml", true, true],
    ["scripts/ci-affected.mjs", true, true],
    ["scripts/vercel-ignore.mjs", true, true],
  ])("%s: web %p, playground %p", (file, web, playground) => {
    expect(runs("web", file)).toBe(web);
    expect(runs("playground", file)).toBe(playground);
    expect(runs("web", "docs/architecture.md", file)).toBe(web);
  });

  test("covers everything a preview is built from", () => {
    for (const [app, watched] of Object.entries(WATCHED)) {
      for (const entry of watched) {
        expect(runs(app, entry.endsWith("/") ? `${entry}any.file` : entry)).toBe(true);
      }
    }
  });

  test("runs on an empty change and for an unknown app", () => {
    expect(runs("web")).toBe(true);
    expect(runs("nope", "docs/architecture.md")).toBe(true);
  });
});

describe("reading what a pull request changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-affected-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function git(...args: string[]): string {
    const identity = ["-c", "user.name=ci", "-c", "user.email=ci@example.invalid"];
    const result = Bun.spawnSync(["git", ...identity, ...args], {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? "",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  }

  function write(file: string, text: string): void {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }

  function commit(message: string): void {
    git("add", "-A");
    git("commit", "-q", "-m", message);
  }

  /** A pull request over `main`, merged the way GitHub merges it for the pull_request event. */
  function pullRequest(change: () => void): void {
    git("checkout", "-q", "-B", "topic", "main");
    change();
    commit("topic");
    git("checkout", "-q", "--detach", "main");
    git("merge", "-q", "--no-ff", "-m", "merge", "topic");
  }

  git("init", "-q", "-b", "main");
  write("apps/web/lib/a.ts", "export const a = 'a file with enough text to be seen as moved';\n");
  write("apps/api/src/b.ts", "export const b = 1;\n");
  commit("base");

  test("lists what the merge brings in, not what main gained since", () => {
    git("checkout", "-q", "-B", "topic", "main");
    write("apps/api/src/c.ts", "export const c = 1;\n");
    commit("topic");
    git("checkout", "-q", "main");
    write("apps/web/lib/later.ts", "export const later = 1;\n");
    commit("main moved on");
    git("checkout", "-q", "--detach", "main");
    git("merge", "-q", "--no-ff", "-m", "merge", "topic");
    expect(mergedFiles(git)).toEqual(["apps/api/src/c.ts"]);
    expect(decideForPullRequest("web", git).run).toBe(false);
  });

  test("counts a moved file at both paths", () => {
    pullRequest(() => {
      mkdirSync(join(dir, "apps/api/src/lib"), { recursive: true });
      git("mv", "apps/web/lib/a.ts", "apps/api/src/lib/a.ts");
    });
    expect(mergedFiles(git).sort()).toEqual(["apps/api/src/lib/a.ts", "apps/web/lib/a.ts"]);
    expect(decideForPullRequest("web", git).run).toBe(true);
  });

  test("reads a name git would quote", () => {
    pullRequest(() => write("apps/web/content/qué.mdx", "x\n"));
    expect(mergedFiles(git)).toEqual(["apps/web/content/qué.mdx"]);
    expect(decideForPullRequest("web", git).run).toBe(true);
  });

  test("runs on a commit that is not a merge, and when git fails", () => {
    git("checkout", "-q", "--detach", "main");
    expect(decideForPullRequest("web", git).run).toBe(true);
    const broken = (): string => {
      throw new Error("bad object");
    };
    expect(decideForPullRequest("web", broken).run).toBe(true);
  });
});

describe("the jobs that skip", () => {
  type Step = { id?: string; name?: string; uses?: string; run?: string; if?: string };
  type Job = {
    if?: string;
    strategy?: { matrix?: { shard?: number[] } };
    steps: (Step & { with?: Record<string, unknown> })[];
  };
  const ci = YAML.parse(
    readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ci.yml"), "utf8")
  ) as { jobs: Record<string, Job> };
  const CONDITION = "steps.affected.outputs.run != 'false'";
  const gated = Object.entries(ci.jobs).filter(([, job]) =>
    job.steps.some((step) => step.id === "affected")
  );

  test("are the ones that test one app", () => {
    expect(gated.map(([name]) => name).sort()).toEqual([
      "a11y",
      "check",
      "lighthouse",
      "playground-a11y",
      "web-vercel-build",
    ]);
  });

  test.each(gated)("%s asks right after the checkout, on a pull request only", (name, job) => {
    const [checkout, gate] = job.steps;
    expect(checkout?.uses).toStartWith("actions/checkout@");
    expect(checkout?.with?.["fetch-depth"]).toBe(2);
    expect(gate?.id).toBe("affected");
    expect(gate?.run).toMatch(/^node scripts\/ci-affected\.mjs (web|playground)$/);
    expect(job.if ?? gate?.if).toContain("github.event_name == 'pull_request'");
    if (name === "check") expect(gate?.if).toContain("matrix.name == 'playground'");
  });

  // The check job is a matrix whose other rows never skip, so only the steps the playground's row
  // runs carry the condition there.
  test.each(gated.filter(([name]) => name !== "check"))(
    "%s runs nothing past the question without its answer",
    (_, job) => {
      const never = ["failure()", "steps.lighthouse.outcome == 'success'"];
      for (const step of job.steps.slice(2)) {
        expect(
          [CONDITION, ...never].some((part) => step.if?.includes(part)),
          step.name
        ).toBe(true);
      }
    }
  );

  test("the web accessibility specs are divided with none left out", () => {
    const { strategy, steps } = ci.jobs.a11y!;
    const matrix = strategy?.matrix ?? {};
    expect(Object.keys(matrix)).toEqual(["shard"]);
    expect(matrix.shard).toEqual(Array.from(matrix.shard ?? [], (_, i) => i + 1));
    expect(steps.filter((step) => step.run?.includes("playwright test"))).toEqual([
      expect.objectContaining({
        run: expect.stringContaining("--shard=${{ matrix.shard }}/${{ strategy.job-total }}"),
      }),
    ]);
  });

  test("the playground's row skips its install and its checks", () => {
    const named = (name: string): Step | undefined =>
      ci.jobs.check?.steps.find((step) => step.name === name);
    for (const name of ["Set up Bun", "Install dependencies", "Run checks"]) {
      expect(named(name)?.if).toBe(CONDITION);
    }
  });
});
