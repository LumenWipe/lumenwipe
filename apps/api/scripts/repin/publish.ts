/**
 * Opens the pull requests prepare.ts wrote, one per network, through the GitHub API. It runs in a
 * job that holds a write token, so it imports only node builtins and needs no install. It never
 * approves or merges, and never rewrites a branch that holds a person's commit.
 *
 *   GH_TOKEN=... REPO=owner/name BASE_SHA=... bun apps/api/scripts/repin/publish.ts <dir>
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  branchPrefix,
  parseProposal,
  proposalFiles,
  REPIN_NETWORKS,
  type Proposal,
} from "./proposal";

const BASE_BRANCH = "main";
const LABELS = ["bug", "area:api", "security"];
const ASSIGNEES = ["salazarsebas", "miguelnietoa"];

export interface GitHub {
  request<T>(method: string, path: string, body?: unknown): Promise<T>;
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export function gitHub(token: string, api = "https://api.github.com"): GitHub {
  return {
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
      const response = await fetch(`${api}${path}`, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      if (!response.ok) {
        throw new GitHubError(
          response.status,
          `${method} ${path.split("?")[0]}: ${response.status} ${text.slice(0, 200)}`
        );
      }
      return (text ? JSON.parse(text) : null) as T;
    },
  };
}

interface PullRequest {
  number: number;
  state: string;
  html_url: string;
  user: { login: string } | null;
  head: { ref: string; repo: { full_name: string } | null };
}

type Files = { path: string; contents: Buffer }[];

/** Points the branch at one new commit on top of the base. The branch moves last, in one step. */
async function writeBranch(
  github: GitHub,
  repo: string,
  baseSha: string,
  proposal: Proposal,
  files: Files
): Promise<void> {
  const base = await github.request<{ tree: { sha: string } }>(
    "GET",
    `/repos/${repo}/git/commits/${baseSha}`
  );
  const tree = [];
  for (const file of files) {
    const blob = await github.request<{ sha: string }>("POST", `/repos/${repo}/git/blobs`, {
      content: file.contents.toString("base64"),
      encoding: "base64",
    });
    tree.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha });
  }
  const { sha: treeSha } = await github.request<{ sha: string }>(
    "POST",
    `/repos/${repo}/git/trees`,
    { base_tree: base.tree.sha, tree }
  );
  // No author is given: GitHub then signs the commit as the App.
  const { sha } = await github.request<{ sha: string }>("POST", `/repos/${repo}/git/commits`, {
    message: proposal.title,
    tree: treeSha,
    parents: [baseSha],
  });
  try {
    await github.request("POST", `/repos/${repo}/git/refs`, {
      ref: `refs/heads/${proposal.branch}`,
      sha,
    });
  } catch (error) {
    // The branch exists: a run that stopped before opening its pull request, or a refresh.
    if (!(error instanceof GitHubError) || error.status !== 422) throw error;
    await github.request("PATCH", `/repos/${repo}/git/refs/heads/${proposal.branch}`, {
      sha,
      force: true,
    });
  }
}

/** True when every commit of the pull request was written by the account that opened it. */
async function onlyItsOwnCommits(github: GitHub, repo: string, pr: PullRequest): Promise<boolean> {
  const commits = await github.request<{ author: { login: string } | null }[]>(
    "GET",
    `/repos/${repo}/pulls/${pr.number}/commits?per_page=100`
  );
  return Boolean(pr.user) && commits.every((c) => c.author?.login === pr.user?.login);
}

/** Closes this App's older proposals for the network, unless a person added a commit to one. */
async function closeSuperseded(
  github: GitHub,
  repo: string,
  proposal: Proposal,
  opened: PullRequest
): Promise<void> {
  const open = await github.request<PullRequest[]>(
    "GET",
    `/repos/${repo}/pulls?state=open&base=${BASE_BRANCH}&per_page=100`
  );
  for (const older of open) {
    if (older.number === opened.number || older.head.repo?.full_name !== repo) continue;
    if (!older.head.ref.startsWith(branchPrefix(proposal.network))) continue;
    if (!opened.user || older.user?.login !== opened.user.login) continue;
    if (!(await onlyItsOwnCommits(github, repo, older))) {
      console.log(`::notice::#${older.number} has a person's commits; left open`);
      continue;
    }
    await github.request("POST", `/repos/${repo}/issues/${older.number}/comments`, {
      body: `The code changed again. Replaced by #${opened.number}.`,
    });
    await github.request("PATCH", `/repos/${repo}/pulls/${older.number}`, { state: "closed" });
    await github.request("DELETE", `/repos/${repo}/git/refs/heads/${older.head.ref}`);
    console.log(`closed #${older.number}, replaced by #${opened.number}`);
  }
}

export async function publish(
  github: GitHub,
  repo: string,
  baseSha: string,
  proposal: Proposal,
  files: Files
): Promise<string | null> {
  const owner = repo.split("/")[0];
  const existing = await github.request<PullRequest[]>(
    "GET",
    `/repos/${repo}/pulls?state=all&head=${owner}:${proposal.branch}&per_page=1`
  );
  if (existing[0]) {
    const { number, state } = existing[0];
    // Closed: a person decided about these hashes. Open: already proposed, and rewritten only when
    // another merge left it in conflict (the two networks share the registry and the changelog).
    if (state === "open") {
      const pr = await github.request<PullRequest & { mergeable: boolean | null }>(
        "GET",
        `/repos/${repo}/pulls/${number}`
      );
      if (pr.mergeable === false && (await onlyItsOwnCommits(github, repo, pr))) {
        await writeBranch(github, repo, baseSha, proposal, files);
        console.log(`${proposal.network}: #${number} rebuilt on the current ${BASE_BRANCH}`);
        return pr.html_url;
      }
    }
    console.log(`${proposal.network}: #${number} is ${state}; nothing new`);
    return null;
  }
  await writeBranch(github, repo, baseSha, proposal, files);
  const opened = await github.request<PullRequest>("POST", `/repos/${repo}/pulls`, {
    title: proposal.title,
    head: proposal.branch,
    base: BASE_BRANCH,
    body: proposal.body,
  });
  console.log(`${proposal.network}: opened ${opened.html_url}`);
  // The pull request is what matters; a label or an older proposal is not worth failing over.
  const extras: [string, () => Promise<unknown>][] = [
    [
      "labels",
      () =>
        github.request("POST", `/repos/${repo}/issues/${opened.number}/labels`, { labels: LABELS }),
    ],
    [
      "assignees",
      () =>
        github.request("POST", `/repos/${repo}/issues/${opened.number}/assignees`, {
          assignees: ASSIGNEES,
        }),
    ],
    ["older proposals", () => closeSuperseded(github, repo, proposal, opened)],
  ];
  for (const [what, run] of extras) {
    await run().catch((error: unknown) =>
      console.log(`::warning::#${opened.number} ${what}: ${(error as Error).message}`)
    );
  }
  return opened.html_url;
}

/** Reads one network's proposal, or null when the preparing job wrote none. */
export function readProposal(
  dir: string,
  network: (typeof REPIN_NETWORKS)[number]
): { proposal: Proposal; files: Files } | null {
  const path = join(dir, network, "proposal.json");
  if (!existsSync(path)) return null;
  const proposal = parseProposal(JSON.parse(readFileSync(path, "utf8")));
  if (proposal.network !== network) throw new Error(`${network}: the proposal is for another one`);
  // Only the files a proposal may change are read; anything else in the artifact is ignored.
  const files = proposalFiles(network).map((file) => ({
    path: file,
    contents: readFileSync(join(dir, network, "files", file)),
  }));
  return { proposal, files };
}

async function main(dir: string | undefined): Promise<number> {
  const { GH_TOKEN, REPO, BASE_SHA } = process.env;
  if (!dir || !GH_TOKEN || !REPO || !BASE_SHA) {
    console.error("usage: GH_TOKEN, REPO and BASE_SHA set, and the proposals' directory");
    return 2;
  }
  const github = gitHub(GH_TOKEN);
  let code = 0;
  for (const network of REPIN_NETWORKS) {
    try {
      const found = readProposal(dir, network);
      if (found) await publish(github, REPO, BASE_SHA, found.proposal, found.files);
      else console.log(`${network}: no proposal`);
    } catch (error) {
      console.log(`::error::${network}: ${(error as Error).message}`);
      code = 1;
    }
  }
  return code;
}

if (import.meta.main) process.exit(await main(process.argv[2]));
