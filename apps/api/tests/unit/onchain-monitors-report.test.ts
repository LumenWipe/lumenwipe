import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCKFILE_PATHS } from "../../scripts/sync-wasmlock";

// Runs the report job's issue step from .github/workflows/onchain-monitors.yml as written, with
// a stub `gh`, to prove which check outcomes open an alert and which read as clean.

const WORKFLOW = new URL("../../../../.github/workflows/onchain-monitors.yml", import.meta.url);

interface Step {
  id?: string;
  name?: string;
  run?: string;
}
interface Job {
  if?: string;
  permissions?: Record<string, string>;
  needs?: string | string[];
  outputs?: Record<string, string>;
  steps: (Step & { env?: Record<string, string> })[];
}
const source = readFileSync(WORKFLOW, "utf8");
const workflow = Bun.YAML.parse(source) as {
  on: { workflow_dispatch: { inputs: Record<string, Record<string, unknown>> } };
  jobs: { cadence: Job; registry: Job; "service-accounts": Job; report: Job };
};
const cadenceScript = workflow.jobs.cadence.steps.find((s) => s.id === "decide")?.run;
if (!cadenceScript) throw new Error("the cadence job has no `decide` step");
const compareScript = workflow.jobs.registry.steps.find((s) => s.id === "compare")?.run;
if (!compareScript) throw new Error("the registry job has no `compare` step");
const script = workflow.jobs.report.steps.find((s) => s.id === "issue")?.run;
if (!script) throw new Error("the report job has no `issue` step");
const alertScript = workflow.jobs.report.steps.find(
  (s) => s.name === "Alert the maintainers' channel"
)?.run;
if (!alertScript) throw new Error("the report job has no alert step");
const heartbeatStep = workflow.jobs.report.steps.find(
  (s) => s.name === "Ping the hourly heartbeat"
);
if (!heartbeatStep?.run) throw new Error("the report job has no heartbeat step");

const dir = mkdtempSync(join(tmpdir(), "monitors-report-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(
  join(dir, "gh"),
  [
    "#!/usr/bin/env bash",
    'echo "$*" >> "$GH_LOG"',
    'case "$1 $2" in',
    '  "issue list") printf "%s" "$GH_EXISTING" ;;',
    '  "issue create") echo "https://github.com/o/r/issues/9" ;;',
    "esac",
  ].join("\n")
);
chmodSync(join(dir, "gh"), 0o755);

interface Outcome {
  outputs: Record<string, string>;
  /** The whole output file, multi-line values included. */
  raw: string;
  calls: string[];
}

let run = 0;
async function report(env: Record<string, string>, existing = false): Promise<Outcome> {
  run++;
  const output = join(dir, `output-${run}`);
  const log = join(dir, `gh-${run}`);
  writeFileSync(output, "");
  writeFileSync(log, "");
  const proc = Bun.spawn(["bash", "-c", script as string], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      GITHUB_OUTPUT: output,
      GH_LOG: log,
      GH_EXISTING: existing
        ? JSON.stringify([{ number: 7, title: "An on-chain monitor is reporting a finding" }])
        : "[]",
      REPO: "o/r",
      RUN_URL: "https://github.com/o/r/actions/runs/1",
      HOURLY: "true",
      REGISTRY: "skipped",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await proc.exited).toBe(0);
  const raw = readFileSync(output, "utf8");
  const outputs: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return { outputs, raw, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

const CLEAN = { CONFIG: "success", KEYS: "success", BALANCES: "success", FORWARD: "success" };
const CHECKS = ["CONFIG", "KEYS", "BALANCES", "FORWARD"] as const;

describe("the on-chain monitors report", () => {
  test("an hourly run with every check clean opens nothing", async () => {
    const { outputs, calls } = await report(CLEAN);
    expect(outputs.alert).toBeUndefined();
    expect(calls.some((c) => c.startsWith("issue create"))).toBe(false);
  });

  test("a clean daily run closes the open issue and posts the recovery", async () => {
    const { outputs, calls } = await report({ ...CLEAN, REGISTRY: "success" }, true);
    expect(outputs.alert).toBe("recovered");
    expect(calls).toContain("issue close 7 --repo o/r --reason completed");
  });

  test.each(
    CHECKS.flatMap((check) =>
      ["failure", "skipped", "cancelled", ""].map((result) => [check, result] as const)
    )
  )("%s reporting %p is a finding, never clean", async (check, result) => {
    const { outputs, calls } = await report({ ...CLEAN, REGISTRY: "success", [check]: result });
    expect(outputs.alert).toBe("finding");
    expect(calls.some((c) => c.startsWith("issue create"))).toBe(true);
    expect(calls.some((c) => c.startsWith("issue close"))).toBe(false);
  });

  test("outputs a job that never started did not set are a finding", async () => {
    const { outputs } = await report({ REGISTRY: "success" });
    expect(outputs.alert).toBe("finding");
    expect(outputs.critical).toBe("no");
  });

  // One row per way a keys or forward step can end: its outcome, the status it wrote (none when
  // it crashed, timed out or never ran), and whether that pages everyone.
  test.each([
    ["KEYS", "failure", "finding", "yes"],
    ["FORWARD", "failure", "finding", "yes"],
    ["KEYS", "failure", "incomplete", "no"],
    ["FORWARD", "failure", "incomplete", "no"],
    ["KEYS", "failure", "", "no"],
    ["FORWARD", "failure", "", "no"],
    ["KEYS", "cancelled", "", "no"],
    ["FORWARD", "cancelled", "", "no"],
    ["KEYS", "skipped", "", "no"],
    ["FORWARD", "", "", "no"],
    ["BALANCES", "failure", "", "no"],
    ["CONFIG", "failure", "", "no"],
  ])("%s %p with status %p pages everyone: %s", async (check, result, status, critical) => {
    const { outputs } = await report({
      ...CLEAN,
      [check]: result,
      ...(status === "" ? {} : { [`${check}_STATUS`]: status }),
    });
    expect(outputs.alert).toBe("finding");
    expect(outputs.critical).toBe(critical);
  });

  test("a finding pages even when the other history check could not read everything", async () => {
    const { outputs } = await report({
      ...CLEAN,
      KEYS: "failure",
      KEYS_STATUS: "incomplete",
      FORWARD: "failure",
      FORWARD_STATUS: "finding",
    });
    expect(outputs.critical).toBe("yes");
  });

  test("the status lines say which failures are findings and which are incomplete reads", async () => {
    const { raw } = await report({
      ...CLEAN,
      KEYS: "failure",
      KEYS_STATUS: "finding",
      FORWARD: "cancelled",
    });
    expect(raw).toContain("- service keys have not signed anything: failure (finding)\n");
    expect(raw).toContain(
      "- no service account paid out beyond the forward and the drain: cancelled (incomplete)\n"
    );
    expect(raw).toContain("- service accounts are above their balance floor: success\n");
  });

  test("a failed step that wrote no status reads as incomplete, not clean or critical", async () => {
    const { outputs, raw } = await report({ ...CLEAN, KEYS: "failure", FORWARD: "failure" });
    expect(raw).toContain("- service keys have not signed anything: failure (incomplete)\n");
    expect(raw).toContain(
      "- no service account paid out beyond the forward and the drain: failure (incomplete)\n"
    );
    expect(outputs.alert).toBe("finding");
    expect(outputs.critical).toBe("no");
  });

  test("an hourly incomplete read on an open issue neither alerts nor comments again", async () => {
    const { outputs, calls } = await report(
      { ...CLEAN, KEYS: "failure", KEYS_STATUS: "incomplete" },
      true
    );
    expect(outputs.alert).toBeUndefined();
    expect(outputs.issue).toBe("7");
    expect(calls.some((c) => c.startsWith("issue comment"))).toBe(false);
    expect(calls.some((c) => c.startsWith("issue close"))).toBe(false);
  });

  test("a daily incomplete read on an open issue comments without alerting", async () => {
    const { outputs, calls } = await report(
      {
        ...CLEAN,
        REGISTRY: "success",
        HOURLY: "false",
        FORWARD: "failure",
        FORWARD_STATUS: "incomplete",
      },
      true
    );
    expect(outputs.alert).toBeUndefined();
    expect(calls.some((c) => c.startsWith("issue comment 7"))).toBe(true);
    expect(calls.some((c) => c.startsWith("issue close"))).toBe(false);
  });

  test("an hourly finding on an open issue alerts again", async () => {
    const { outputs } = await report({ ...CLEAN, KEYS: "failure", KEYS_STATUS: "finding" }, true);
    expect(outputs.alert).toBe("finding");
    expect(outputs.critical).toBe("yes");
  });

  test("a registry that skips or is cancelled is not a finding on its own", async () => {
    for (const registry of ["skipped", "cancelled"]) {
      const { outputs, calls } = await report({ ...CLEAN, REGISTRY: registry }, true);
      expect(outputs.alert).toBeUndefined();
      expect(calls.some((c) => c.startsWith("issue close"))).toBe(false);
    }
  });

  test("a clean hourly run that compared the registry closes the open issue", async () => {
    const { outputs, calls } = await report({ ...CLEAN, REGISTRY: "success" }, true);
    expect(outputs.alert).toBe("recovered");
    expect(calls).toContain("issue close 7 --repo o/r --reason completed");
  });

  test("a clean registry prints no status, even a stale one", async () => {
    const { raw } = await report({
      ...CLEAN,
      REGISTRY: "success",
      REGISTRY_STATUS: "incomplete",
      BALANCES: "failure",
    });
    expect(raw).toContain("- registry hashes still match mainnet and testnet: success\n");
  });

  // One row per way a failed registry comparison can end: the status it wrote (none when it
  // crashed or timed out) and the line the issue and the alert carry. None pages everyone.
  test.each([
    ["finding", "failure (finding)"],
    ["incomplete", "failure (incomplete)"],
    ["", "failure (incomplete)"],
  ])("a failed registry with status %p opens the issue once as %p", async (status, line) => {
    const env = {
      ...CLEAN,
      REGISTRY: "failure",
      ...(status === "" ? {} : { REGISTRY_STATUS: status }),
    };
    const opened = await report(env);
    expect(opened.outputs.alert).toBe("finding");
    expect(opened.outputs.critical).toBe("no");
    expect(opened.raw).toContain(`- registry hashes still match mainnet and testnet: ${line}\n`);
    expect(opened.calls.some((c) => c.startsWith("issue create"))).toBe(true);

    const hourly = await report(env, true);
    expect(hourly.outputs.alert).toBeUndefined();
    expect(hourly.outputs.issue).toBe("7");
    expect(hourly.calls.some((c) => c.startsWith("issue comment"))).toBe(false);
    expect(hourly.calls.some((c) => c.startsWith("issue close"))).toBe(false);

    const daily = await report({ ...env, HOURLY: "false" }, true);
    expect(daily.outputs.alert).toBeUndefined();
    expect(daily.calls.some((c) => c.startsWith("issue comment 7"))).toBe(true);
    expect(daily.calls.some((c) => c.startsWith("issue close"))).toBe(false);
  });

  test("a registry incomplete read does not mute a key finding in the same run", async () => {
    const { outputs } = await report(
      {
        ...CLEAN,
        REGISTRY: "failure",
        REGISTRY_STATUS: "incomplete",
        KEYS: "failure",
        KEYS_STATUS: "finding",
      },
      true
    );
    expect(outputs.alert).toBe("finding");
    expect(outputs.critical).toBe("yes");
  });

  test("the issue body says what a registry incomplete read is and when the issue closes", async () => {
    const { calls } = await report({ ...CLEAN, REGISTRY: "failure" });
    const create = calls.join("\n");
    expect(create).toContain("A registry incomplete read means the RPC did not answer");
    expect(create).toContain("closes itself on the next run in which every check");
  });
});

describe("the on-chain monitors schedule", () => {
  const crons = [...source.matchAll(/^\s*- cron: "([^"]+)"$/gm)].map((m) => m[1]);

  test("the two schedules cover every hour between them", () => {
    expect(crons).toEqual(["0 0-5,7-23 * * *", "0 6 * * *"]);
  });

  test("the registry comparison runs on every event", () => {
    expect(workflow.jobs.registry.if).toBeUndefined();
  });

  test("the comparison reads both networks' registry entries in one run", () => {
    expect(compareScript).toContain("tests/integration/mainnet-registry.integration.test.ts");
    expect(compareScript).toContain("tests/integration/testnet-registry.integration.test.ts");
  });

  test("the report reads the status the comparison step wrote", () => {
    expect(workflow.jobs.registry.outputs?.status).toBe("${{ steps.compare.outputs.status }}");
    expect(source).toContain("REGISTRY_STATUS: ${{ needs.registry.outputs.status }}");
  });
});

describe("the cadence job", () => {
  async function decide(env: Record<string, string>) {
    run++;
    const output = join(dir, `output-${run}`);
    writeFileSync(output, "");
    const proc = Bun.spawn(["bash", "-c", cadenceScript as string], {
      env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: output, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await proc.exited;
    return {
      code,
      stdout: await new Response(proc.stdout).text(),
      output: readFileSync(output, "utf8"),
    };
  }

  test.each([
    ["0 0-5,7-23 * * *", "true"],
    ["0 6 * * *", "false"],
  ])("the schedule %p means hourly=%s", async (SCHEDULE, hourly) => {
    const r = await decide({ EVENT_NAME: "schedule", SCHEDULE, CADENCE: "" });
    expect(r.code).toBe(0);
    expect(r.output).toBe(`hourly=${hourly}\n`);
  });

  test("a schedule it does not know is refused and named", async () => {
    const r = await decide({ EVENT_NAME: "schedule", SCHEDULE: "30 3 * * *", CADENCE: "" });
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("::error::Unknown schedule '30 3 * * *'");
    expect(r.output).toBe("");
  });

  test.each([
    ["hourly", "true"],
    ["daily", "false"],
    ["manual", "false"],
    ["", "false"],
  ])("a dispatch with cadence %p means hourly=%s", async (CADENCE, hourly) => {
    const r = await decide({ EVENT_NAME: "workflow_dispatch", SCHEDULE: "", CADENCE });
    expect(r.code).toBe(0);
    expect(r.output).toBe(`hourly=${hourly}\n`);
  });

  test.each(["HOURLY", "hourly ", "x", "true", "hourly\ndaily"])(
    "a dispatch with the unknown value %p is refused before any check",
    async (CADENCE) => {
      const r = await decide({ EVENT_NAME: "workflow_dispatch", SCHEDULE: "", CADENCE });
      expect(r.code).toBe(1);
      expect(r.stdout).toContain("::error::Unknown cadence input");
      expect(r.output).toBe("");
    }
  );

  test("a manual or daily dispatch comments on an open issue", async () => {
    const { calls } = await report({ ...CLEAN, KEYS: "failure", HOURLY: "false" }, true);
    expect(calls.filter((c) => c.startsWith("issue comment"))).toHaveLength(1);
  });

  test("an hourly dispatch on an open issue neither comments nor opens a second issue", async () => {
    const { calls } = await report({ ...CLEAN, KEYS: "failure", HOURLY: "true" }, true);
    expect(calls.some((c) => c.startsWith("issue comment"))).toBe(false);
    expect(calls.some((c) => c.startsWith("issue create"))).toBe(false);
  });
});

describe("the on-chain monitors workflow shape", () => {
  const input = workflow.on.workflow_dispatch.inputs.cadence;

  test("the cadence input is a choice of manual, hourly and daily, defaulting to manual", () => {
    expect(input?.type).toBe("choice");
    expect(input?.options).toEqual(["manual", "hourly", "daily"]);
    expect(input?.default).toBe("manual");
  });

  test("the event is read only through env, never inside a script", () => {
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps) expect(step.run ?? "").not.toContain("${{");
    }
    expect(workflow.jobs.cadence.steps[0]?.env).toEqual({
      EVENT_NAME: "${{ github.event_name }}",
      SCHEDULE: "${{ github.event.schedule }}",
      CADENCE: "${{ inputs.cadence }}",
    });
  });

  test("only the cadence job reads the event schedule", () => {
    expect(source.match(/github\.event\.schedule/g)).toHaveLength(1);
    expect(source).toContain("HOURLY: ${{ needs.cadence.outputs.hourly }}");
  });

  test("every check waits for the cadence, and a refused cadence reports nothing", () => {
    expect(workflow.jobs.registry.needs).toBe("cadence");
    expect(workflow.jobs["service-accounts"].needs).toBe("cadence");
    expect(workflow.jobs.report.needs).toEqual(["cadence", "registry", "service-accounts"]);
    expect(workflow.jobs.report.if).toBe("${{ always() && needs.cadence.result == 'success' }}");
  });
});

describe("the registry comparison step", () => {
  // Stubs for `bun`, `sleep` and `timeout`: each `bun` call takes the next scripted line, an exit
  // code and the status that run's tests write, so the step's own retry rule is what is proven.
  const binDir = mkdtempSync(join(tmpdir(), "monitors-compare-"));
  afterAll(() => rmSync(binDir, { recursive: true, force: true }));
  const stub = (name: string, lines: string[]): void => {
    writeFileSync(join(binDir, name), ["#!/usr/bin/env bash", ...lines].join("\n"));
    chmodSync(join(binDir, name), 0o755);
  };
  stub("bun", [
    'echo "bun $*" >> "$CALLS"',
    'line=$(head -n 1 "$RUNS")',
    'tail -n +2 "$RUNS" > "$RUNS.rest" && mv "$RUNS.rest" "$RUNS"',
    'if [ -n "${line#*:}" ]; then printf "%s" "${line#*:}" > "$REGISTRY_STATUS_FILE"; fi',
    'exit "${line%%:*}"',
  ]);
  stub("sleep", ['echo "sleep $*" >> "$CALLS"']);
  stub("timeout", ['echo "timeout $1" >> "$CALLS"', "shift", 'exec "$@"']);

  let attempt = 0;
  async function compare(
    runs: string[],
    prefix = ""
  ): Promise<{ code: number; status: string | undefined; calls: string[] }> {
    attempt++;
    const output = join(binDir, `output-${attempt}`);
    const calls = join(binDir, `calls-${attempt}`);
    const scripted = join(binDir, `runs-${attempt}`);
    writeFileSync(output, "");
    writeFileSync(calls, "");
    writeFileSync(scripted, runs.join("\n") + "\n");
    const proc = Bun.spawn(["bash", "-e", "-c", prefix + (compareScript as string)], {
      env: {
        PATH: `${binDir}:${process.env.PATH}`,
        GITHUB_OUTPUT: output,
        REGISTRY_STATUS_FILE: join(binDir, `status-${attempt}`),
        CALLS: calls,
        RUNS: scripted,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await proc.exited;
    const written = readFileSync(output, "utf8");
    return {
      code,
      status: written === "" ? undefined : written.trim(),
      calls: readFileSync(calls, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((c) => c.split(" ")[0] as string),
    };
  }

  test("a clean comparison runs once and writes no status", async () => {
    expect(await compare(["0:"])).toEqual({ code: 0, status: undefined, calls: ["bun"] });
  });

  test("an incomplete read then a clean run succeeds, with no stale status", async () => {
    expect(await compare(["1:incomplete", "0:"])).toEqual({
      code: 0,
      status: undefined,
      calls: ["bun", "sleep", "timeout", "bun"],
    });
  });

  test("an incomplete read twice fails as incomplete", async () => {
    expect(await compare(["1:incomplete", "1:incomplete"])).toEqual({
      code: 1,
      status: "status=incomplete",
      calls: ["bun", "sleep", "timeout", "bun"],
    });
  });

  test("a finding fails at once, with no second run", async () => {
    expect(await compare(["1:finding", "0:"])).toEqual({
      code: 1,
      status: "status=finding",
      calls: ["bun"],
    });
  });

  test("an incomplete read then a finding fails as the finding", async () => {
    const result = await compare(["1:incomplete", "1:finding"]);
    expect(result.code).toBe(1);
    expect(result.status).toBe("status=finding");
  });

  test("a second run that is killed leaves no status, not the first run's", async () => {
    const result = await compare(["1:incomplete", "124:"]);
    expect(result.code).toBe(124);
    expect(result.status).toBe("status=");
  });

  test("a failure that wrote no status is not retried", async () => {
    expect(await compare(["1:"])).toEqual({ code: 1, status: "status=", calls: ["bun"] });
  });

  test("an incomplete read after a slow first run is not retried", async () => {
    // The shell's own clock, moved past the limit that keeps both runs inside the job timeout.
    expect(await compare(["1:incomplete", "0:"], "SECONDS=120\n")).toEqual({
      code: 1,
      status: "status=incomplete",
      calls: ["bun"],
    });
  });
});

describe("the on-chain monitors alert", () => {
  // A stub `curl` that keeps the payload and answers like Discord.
  const curlDir = mkdtempSync(join(tmpdir(), "monitors-alert-"));
  afterAll(() => rmSync(curlDir, { recursive: true, force: true }));
  writeFileSync(
    join(curlDir, "curl"),
    ["#!/usr/bin/env bash", 'cat > "$CURL_BODY"', 'printf "${CURL_ANSWER:-204}"'].join("\n")
  );
  chmodSync(join(curlDir, "curl"), 0o755);

  async function alert(critical: string) {
    const body = join(curlDir, `body-${critical}`);
    const proc = Bun.spawn(["bash", "-c", alertScript as string], {
      env: {
        PATH: `${curlDir}:${process.env.PATH}`,
        CURL_BODY: body,
        WEBHOOK: "https://discord.invalid/hook",
        ALERT: "finding",
        CRITICAL: critical,
        STATUS: "- service keys have not signed anything: failure (incomplete)",
        ISSUE_URL: "https://github.com/o/r/issues/7",
        RUN_URL: "https://github.com/o/r/actions/runs/1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(0);
    return JSON.parse(readFileSync(body, "utf8")) as {
      content: string;
      allowed_mentions: { parse: string[] };
    };
  }

  test("a finding mentions everyone", async () => {
    const payload = await alert("yes");
    expect(payload.content.startsWith("@everyone ")).toBe(true);
    expect(payload.allowed_mentions.parse).toEqual(["everyone"]);
  });

  test("an incomplete read alerts without the mention", async () => {
    const payload = await alert("no");
    expect(payload.content).not.toContain("@everyone");
    expect(payload.allowed_mentions.parse).toEqual([]);
  });

  // The heartbeat runs only after this step succeeded, so an alert that reached nobody must fail
  // it: the missing ping is then the page.
  test.each([
    ["the webhook is unset", "", "204"],
    ["Discord refuses it", "https://discord.invalid/hook", "500"],
  ])("an alert fails its step when %s", async (_, webhook, answer) => {
    const proc = Bun.spawn(["bash", "-c", alertScript as string], {
      env: {
        PATH: `${curlDir}:${process.env.PATH}`,
        CURL_BODY: join(curlDir, "body-undelivered"),
        CURL_ANSWER: answer,
        WEBHOOK: webhook,
        ALERT: "finding",
        CRITICAL: "no",
        STATUS: "- service accounts are above their balance floor: failure",
        ISSUE_URL: "https://github.com/o/r/issues/7",
        RUN_URL: "https://github.com/o/r/actions/runs/1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(1);
    expect(await new Response(proc.stdout).text()).toContain("the alert was not delivered");
  });
});

describe("the wasmlock second opinion", () => {
  const steps = workflow.jobs.registry.steps as (Step & {
    uses?: string;
    if?: string;
    "continue-on-error"?: boolean;
    "timeout-minutes"?: number;
    with?: Record<string, unknown>;
    env?: Record<string, unknown>;
  })[];
  const wasmlockSteps = steps
    .map((step, index) => ({ step, index }))
    .filter(({ step }) => step.uses?.startsWith("LumenWipe/wasmlock@"));
  const compareIndex = steps.findIndex((s) => s.id === "compare");

  test("the registry job runs wasmlock once per network, after the comparison, whatever the comparison did", () => {
    expect(wasmlockSteps.map(({ step }) => step.with?.lockfile)).toEqual([
      "apps/api/src/config/wasmlock.json",
      "apps/api/src/config/wasmlock.testnet.json",
    ]);
    for (const { step, index } of wasmlockSteps) {
      expect(index).toBeGreaterThan(compareIndex);
      expect(step.if).toBe("${{ !cancelled() }}");
    }
  });

  test("each is pinned by a full commit, tagged with the CLI's version, and reads a lockfile the sync script writes", () => {
    const apiPackage = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8")
    ) as { devDependencies?: Record<string, string>; dependencies?: Record<string, string> };
    const cli = apiPackage.devDependencies?.wasmlock ?? apiPackage.dependencies?.wasmlock;
    expect(cli).toMatch(/^\d+\.\d+\.\d+$/);
    const pins = [
      ...source.matchAll(/uses: LumenWipe\/wasmlock@[0-9a-f]{40} # v(\d+\.\d+\.\d+)\n/g),
    ];
    expect(pins.map((pin) => pin[1])).toEqual(wasmlockSteps.map(() => cli ?? "missing"));
    for (const { step } of wasmlockSteps) {
      expect(step.uses).toMatch(/^LumenWipe\/wasmlock@[0-9a-f]{40}$/);
      expect(step.uses).toBe(wasmlockSteps[0]?.step.uses);
    }
    const synced = Object.values(LOCKFILE_PATHS).map((path) =>
      path.slice(path.indexOf("apps/api/"))
    );
    expect(wasmlockSteps.map(({ step }) => step.with?.lockfile).sort()).toEqual(synced.sort());
  });

  test("none can change the job: continue-on-error, a visible fail-on, bounded, and nothing reads it", () => {
    for (const { step } of wasmlockSteps) {
      expect(step["continue-on-error"]).toBe(true);
      expect(step.with?.["fail-on"]).toBe("drift,pending,incomplete");
      expect(step["timeout-minutes"]).toBeLessThanOrEqual(3);
      expect(step.with?.mode).toBeUndefined();
    }
    expect(workflow.jobs.registry.outputs).toEqual({
      status: "${{ steps.compare.outputs.status }}",
    });
    expect(source).not.toContain("steps.wasmlock");
    expect(source).not.toContain("needs.registry.outputs.wasmlock");
  });

  test("none has a secret, a token or a key: the job keeps contents read only", () => {
    for (const { step } of wasmlockSteps) {
      const body = JSON.stringify(step);
      expect(body).not.toContain("secrets.");
      expect(body).not.toContain("github.token");
      expect(Object.keys(step.with ?? {}).sort()).toEqual(["fail-on", "lockfile"]);
      expect(step.env).toBeUndefined();
    }
    expect(workflow.jobs.registry.permissions).toEqual({ contents: "read" });
  });

  test("the job timeout leaves room for every step, so a slow second opinion is not a failed comparison", () => {
    const job = workflow.jobs.registry as Job & { "timeout-minutes"?: number };
    const wasmlockMinutes = wasmlockSteps.reduce(
      (sum, { step }) => sum + (step["timeout-minutes"] ?? 0),
      0
    );
    expect(job["timeout-minutes"]).toBeGreaterThanOrEqual(10 + wasmlockMinutes);
  });
});

describe("the hourly heartbeat", () => {
  // A stub `curl` that logs its arguments and answers with a scripted code and exit status.
  const curlDir = mkdtempSync(join(tmpdir(), "monitors-heartbeat-"));
  afterAll(() => rmSync(curlDir, { recursive: true, force: true }));
  writeFileSync(
    join(curlDir, "curl"),
    [
      "#!/usr/bin/env bash",
      'echo "$*" >> "$CURL_LOG"',
      'printf "%s" "$CURL_CODE"',
      'exit "$CURL_EXIT"',
    ].join("\n")
  );
  chmodSync(join(curlDir, "curl"), 0o755);
  const URL_SECRET = "https://heartbeat.invalid/api/v1/heartbeat/not-a-real-token";

  let ping = 0;
  async function heartbeat(url: string, code = "200", exit = "0") {
    ping++;
    const log = join(curlDir, `calls-${ping}`);
    writeFileSync(log, "");
    const proc = Bun.spawn(["bash", "-c", heartbeatStep?.run as string], {
      env: {
        PATH: `${curlDir}:${process.env.PATH}`,
        CURL_LOG: log,
        CURL_CODE: code,
        CURL_EXIT: exit,
        HEARTBEAT_URL: url,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const status = await proc.exited;
    const out = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
    return { status, out, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
  }

  test("an unset secret skips the ping without failing", async () => {
    const r = await heartbeat("");
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.out).toContain("MONITORS_HEARTBEAT_URL is not set");
  });

  test.each(["200", "204"])("a %s answer is a delivered ping", async (code) => {
    const r = await heartbeat(URL_SECRET, code);
    expect(r.status).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.endsWith(URL_SECRET)).toBe(true);
    expect(r.out).not.toContain(URL_SECRET);
  });

  test.each([
    ["an HTTP error", "500", "0", "curl exit 0, HTTP 500"],
    ["a transport failure", "000", "28", "curl exit 28, HTTP 000"],
    ["no code at all", "", "6", "curl exit 6, HTTP none"],
  ])("%s fails the step and never prints the URL", async (_, code, exit, message) => {
    const r = await heartbeat(URL_SECRET, code, exit);
    expect(r.status).toBe(1);
    expect(r.out).toContain(`::error::The heartbeat ping failed (${message}).`);
    expect(r.out).not.toContain(URL_SECRET);
  });

  test("only an hourly run whose report succeeded so far pings, as the last step", () => {
    const steps = workflow.jobs.report.steps as (Step & { if?: string })[];
    expect(steps.at(-1)?.name).toBe("Ping the hourly heartbeat");
    expect(steps.at(-1)?.if).toBe("${{ success() && needs.cadence.outputs.hourly == 'true' }}");
  });

  test("the secret reaches that step only, through env, and the report gains no permission", () => {
    expect(source.match(/secrets\.MONITORS_HEARTBEAT_URL/g)).toHaveLength(1);
    expect(heartbeatStep.env).toEqual({ HEARTBEAT_URL: "${{ secrets.MONITORS_HEARTBEAT_URL }}" });
    expect(workflow.jobs.report.permissions).toEqual({ issues: "write" });
  });

  test("a slow runner does not time the cadence job out before it decides", () => {
    const job = workflow.jobs.cadence as Job & { "timeout-minutes"?: number };
    expect(job["timeout-minutes"]).toBeGreaterThanOrEqual(10);
  });
});
