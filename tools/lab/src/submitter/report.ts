import { percentile } from "../stats";
import type { FeeSplit } from "./fees";
import type { SubmitterReport } from "./run";

const p50 = (values: readonly bigint[]): string => {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const rank = Math.max(1, Math.ceil(0.5 * sorted.length));
  return sorted.length === 0 ? "-" : String(sorted[rank - 1]);
};

const fee = (f: FeeSplit | null): string =>
  f ? `${f.total} (${f.inclusion} / ${f.resource} / ${f.rent})` : "-";

function sampleTable(report: SubmitterReport): string {
  const groups = new Map<string, FeeSplit[]>();
  for (const s of report.samples) {
    const key = `${s.call} | ${s.callClass}`;
    groups.set(key, [...(groups.get(key) ?? []), s.fee]);
  }
  const rows = [
    "| Call | Class | n | Inclusion p50 | Resource p50 | Rent p50 | Total p50 | Total max |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const [key, fees] of groups) {
    const max = fees.reduce((m, f) => (f.total > m ? f.total : m), 0n);
    rows.push(
      `| ${key} | ${fees.length} | ${p50(fees.map((f) => f.inclusion))} | ${p50(fees.map((f) => f.resource))} | ${p50(fees.map((f) => f.rent))} | ${p50(fees.map((f) => f.total))} | ${max} |`
    );
  }
  return rows.join("\n");
}

function contentionTable(report: SubmitterReport): string {
  const rows = [
    "| Mode | Calls | Landed first try | Rejected at submission | Retries | Wall ms | Latency p50 ms | Latency max ms | Fees charged |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const c of report.contention) {
    const rejected =
      Object.entries(c.rejections)
        .map(([code, n]) => `${code} x${n}`)
        .join(", ") || "none";
    rows.push(
      `| ${c.mode} | ${c.calls} | ${c.landedFirstTry} | ${rejected} | ${c.retries} | ${c.wallMs} | ${percentile(c.latenciesMs, 50) ?? "-"} | ${c.latenciesMs.length ? Math.max(...c.latenciesMs) : "-"} | ${c.feeTotal} |`
    );
  }
  return rows.join("\n");
}

function refusalTable(report: SubmitterReport): string {
  const rows = [
    "| Scenario | Expected gate | Refused at gate | Submitter balance change | Reason |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const r of report.refusals) {
    rows.push(
      `| ${r.scenario} | ${r.expectedGate} | ${r.refusedAtGate ?? "not refused"} | ${r.balanceDelta} | ${r.message} |`
    );
  }
  return rows.join("\n");
}

function raceTable(report: SubmitterReport): string {
  const rows = [
    "| Race | Attempt | Submission | Outcome | Fee charged (inclusion / resource / rent) | Transaction |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const race of report.races) {
    race.attempts.forEach((a, i) => {
      rows.push(
        `| ${race.race} | ${i + 1} | ${a.sendStatus} | ${a.code ?? a.status} | ${fee(a.fee)} | ${a.hash ?? "-"} |`
      );
    });
  }
  const notes = report.races.map((r) => `- ${r.race}: ${r.note}`);
  return [...rows, "", ...notes].join("\n");
}

export function renderSubmitterReport(report: SubmitterReport): string {
  const header = Object.entries(report.meta)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");
  const cleanup = report.cleanup;
  return [
    "# Fee-paying submitter for contract-account calls (testnet)",
    "",
    header,
    "",
    "Fees are in stroops, read from each transaction's result and meta. Resource excludes rent.",
    "",
    "## Fee per call class",
    "",
    sampleTable(report),
    "",
    "## Sequence contention",
    "",
    contentionTable(report),
    "",
    "## Refusals",
    "",
    refusalTable(report),
    "",
    "## Races",
    "",
    raceTable(report),
    "",
    "## End of run",
    "",
    `- stopped by: ${report.stoppedBy ?? "the last phase finished"}`,
    `- smart account balances swept back: ${cleanup.swept.length}`,
    `- channel accounts merged back: ${cleanup.merged.length}`,
    `- not swept or merged: ${cleanup.failed.length === 0 ? "none" : cleanup.failed.map((f) => `${f.address} (${f.reason})`).join("; ")}`,
    "",
  ].join("\n");
}

export function submitterJson(report: SubmitterReport): string {
  return `${JSON.stringify(report, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`;
}
