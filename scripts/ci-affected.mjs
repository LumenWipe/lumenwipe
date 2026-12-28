/**
 * Whether a pull request can change the result of a CI suite that tests one app
 * (.github/workflows/ci.yml: the accessibility specs, Lighthouse, the playground's checks).
 *
 *   node scripts/ci-affected.mjs <web|playground>
 *
 * Writes run=true or run=false to $GITHUB_OUTPUT and prints why. It reads the merge commit that
 * actions/checkout leaves on a pull_request event with fetch-depth 2. Anything it cannot tell runs.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { shouldBuild, WATCHED } from "./vercel-ignore.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

/** What decides how CI runs, whatever the app is built from. */
const CI = [".github/", "scripts/"];

/**
 * What an app's suites read beyond what it is built from. The playground's snippet test compiles
 * against the source of @lumenwipe/verify, whose types come from here and leave no trace in its
 * bundle (apps/playground/tests/unit/sdk-snippet.test.ts checks that nothing is missing).
 */
const TESTS_READ = { playground: ["apps/web/types/"] };

/**
 * @param {string} app
 * @param {readonly string[]} files
 * @returns {{ run: boolean, reason: string }}
 */
export function affected(app, files) {
  if (!WATCHED[app]) return { run: true, reason: `there is no app ${app}` };
  if (files.length === 0) return { run: true, reason: "the comparison returned no files" };
  const dirs = [...CI, ...(TESTS_READ[app] ?? [])];
  const cause = files.find(
    (file) => dirs.some((dir) => file.startsWith(dir)) || shouldBuild(app, [file])
  );
  return cause === undefined
    ? { run: false, reason: "this pull request changes nothing it depends on" }
    : { run: true, reason: `this pull request changes ${JSON.stringify(cause)}` };
}

/**
 * The files a merge commit changes against its first parent, the base branch. A moved file counts
 * at both paths.
 *
 * @param {(...args: string[]) => string} git
 * @returns {string[]}
 */
export function mergedFiles(git) {
  git("rev-parse", "--verify", "--quiet", "HEAD^2");
  return git("diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD")
    .split("\0")
    .filter(Boolean);
}

/**
 * @param {string} app
 * @param {(...args: string[]) => string} git
 * @returns {{ run: boolean, reason: string }}
 */
export function decideForPullRequest(app, git) {
  let files;
  try {
    files = mergedFiles(git);
  } catch {
    return { run: true, reason: "what this pull request changes could not be read" };
  }
  return affected(app, files);
}

// The Playwright container runs as root on a workspace another user owns, which git refuses unless
// the path is named as safe.
function runGit(...args) {
  return execFileSync("git", ["-c", `safe.directory=${ROOT}`, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = process.argv[2];
  const { run, reason } = decideForPullRequest(app, runGit);
  const line = `${run ? "Running" : "Skipping"} the ${app} suite: ${reason}.`;
  console.log(line);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  }
}
