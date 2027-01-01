import { $ } from "bun";
import { log } from "../log.ts";
import { openPr } from "../tasks/git.ts";
import type { Check } from "./gate.ts";

/** What a PR looks like on GitHub right now. */
/** mergeable is GitHub's word: MERGEABLE, CONFLICTING, or UNKNOWN while it works it out. */
export type PrView = {
  state: string;
  sha?: string;
  base?: string;
  mergeable?: string;
  checks: Check[];
  /** The commit a merged PR made on its base. */
  mergeCommit?: string;
};

/** What the one request for every waiting PR says of a PR. sha is its head commit. checks is missing when they couldn't be read. */
export type PrState = { state: string; sha?: string; checks?: Check[] };

/**
 * One comment in an unresolved review thread. author is the login as GitHub's REST API writes it, so a bot's ends in
 * `[bot]` and a user account can't pass for one. line is missing on a comment about a whole file.
 */
export type ThreadComment = { author: string; path?: string; line?: number; body: string };

/** The PR a named workflow runs on. fork: its head is in another repo, so its code is a stranger's. */
export type PrInfo = { number: number; url: string; title: string; sha: string; base: string; fork: boolean };

/** A PR that was merged. mergedAt is in ms. head is the branch it came from. */
export type MergedPull = { number: number; mergedAt: number; head: string; labels: string[] };

/** A check on a branch's commit. workflowRun: the GitHub Actions run it's part of. Missing on a check from anywhere else. */
export type BranchCheck = Check & { workflowRun?: string };

/**
 * What came of asking for a rerun. still-running: GitHub reruns a workflow's failed jobs only once the whole run has
 * ended, so ask again later.
 */
export type WorkflowRerun = { result: "started" } | { result: "still-running" } | { result: "refused"; why: string };

/** Orbit's only way to open, ready, merge and comment on a PR. Agents never get here: their sessions can't merge or push. */
export type Forge = {
  /** Pushes the branch and opens a draft PR. Returns its URL. */
  open(cwd: string, branch: string, title: string, body: string, base?: string): Promise<string>;
  view(cwd: string, pr: string): Promise<PrView | undefined>;
  /**
   * The state of each of these PRs by its URL, such as MERGED, with its head commit and checks, all asked in one call.
   * Undefined when the states can't be read. Checks that can't be read never hide a state.
   * A forge without it notices a PR merged on GitHub only once its base has moved.
   */
  states?(cwd: string, prs: string[]): Promise<Map<string, PrState> | undefined>;
  /**
   * Every PR merged into this branch after `since`, in ms, whoever merged it. Undefined when any of them can't be read.
   * A forge without it can't run a saved prompt after merged PRs.
   */
  mergedPulls?(cwd: string, base: string, since: number): Promise<MergedPull[] | undefined>;
  /** Reads a PR by number or URL, for `orbit run`. Undefined when it can't be read. A forge without it can't run a workflow. */
  info?(cwd: string, pr: string): Promise<PrInfo | undefined>;
  /** Adds one comment to a PR. Returns why it failed, or undefined once posted. A forge without it can't post. */
  comment?(cwd: string, pr: string, body: string): Promise<string | undefined>;
  /** Replaces the PR's body. Returns why it failed, or undefined once changed. A forge without it leaves an open PR's body as it was. */
  describe?(cwd: string, pr: string, body: string): Promise<string | undefined>;
  /** The PR's current body, as edited since it opened. Undefined when it can't be read. A forge without it can't update just the screenshots. */
  body?(cwd: string, pr: string): Promise<string | undefined>;
  /** The checks GitHub requires on a branch. Undefined when they can't be read. */
  required(cwd: string, base: string): Promise<string[] | undefined>;
  /** Whether the repo allows squash merges. Undefined when it can't be read. A forge without it can't be asked. */
  squashAllowed?(cwd: string): Promise<boolean | undefined>;
  /**
   * Marks a draft PR ready for review. Returns why it failed, or undefined once it's ready, also when it wasn't a draft.
   * A forge without it leaves a held PR as a draft.
   */
  ready?(cwd: string, pr: string): Promise<string | undefined>;
  /** Takes the PR out of draft and merges it, only if its head is still `sha`. Returns why it failed, or undefined once merged. */
  merge(cwd: string, pr: string, sha: string): Promise<string | undefined>;
  /**
   * Reruns the named failed checks on the PR's head. Returns why it couldn't (a check that isn't a GitHub Actions run, say),
   * or undefined once they're running again. A forge without it can't rerun.
   */
  rerun?(cwd: string, pr: string, checks: string[]): Promise<string | undefined>;
  /** Reruns the failed jobs of these GitHub Actions runs, for failed checks on a commit with no open PR. A forge without it can't rerun them. */
  rerunWorkflows?(cwd: string, workflowRuns: string[]): Promise<WorkflowRerun>;
  /** The output of the named failed checks, trimmed, or undefined when it can't be read. A forge without it can't send a check back. */
  failures?(cwd: string, pr: string, checks: string[]): Promise<string | undefined>;
  /**
   * The state of every check on the latest commit of a branch, with that commit's sha. Undefined when it can't be read.
   * A forge without it can't tell a broken main from a broken PR.
   */
  branchChecks?(cwd: string, branch: string): Promise<{ sha: string; checks: BranchCheck[] } | undefined>;
  /**
   * Every comment in the PR's unresolved review threads, whoever wrote it. Undefined when any of them can't be read. A
   * forge without it can't send a review bot's comments back.
   */
  unresolved?(cwd: string, pr: string): Promise<ThreadComment[] | undefined>;
  /** Closes the PR and deletes its branch on the remote. The local branch stays. Returns what failed, or undefined. */
  close(cwd: string, pr: string, branch: string): Promise<string | undefined>;
};

/**
 * Whether a failed merge says the PR conflicts with its base. Other "not mergeable" answers, such as a branch policy,
 * don't count: a rebase wouldn't help them.
 */
export const isConflict = (error: string) => /cannot be cleanly created|merge conflicts?\b/i.test(error);

type Rollup = {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
};
const PASSED = ["SUCCESS", "NEUTRAL", "SKIPPED"];

/** gh mixes GitHub Actions check runs with the older commit statuses, and they spell their results differently. */
export function checksOf(rollup: Rollup[] = []): Check[] {
  return rollup.map((c) => {
    const name = c.name || c.context || "an unnamed check";
    if (c.__typename === "StatusContext")
      return {
        name,
        state: c.state === "SUCCESS" ? "pass" : c.state === "PENDING" || c.state === "EXPECTED" ? "pending" : "fail",
      };
    if (c.status !== "COMPLETED") return { name, state: "pending" };
    return { name, state: PASSED.includes(c.conclusion ?? "") ? "pass" : "fail" };
  });
}

async function gh(cwd: string, args: string[], stdin = "") {
  const r = await $`gh ${args} < ${Buffer.from(stdin)}`.cwd(cwd).quiet().nothrow();
  log("git", "cmd", { cmd: "gh " + args.slice(0, 3).join(" "), cwd, exit: r.exitCode });
  return r;
}

/** partial: reads the answer even when gh failed. gh exits non-zero on a GraphQL answer with any errors, and still prints its data. */
async function ghJson(cwd: string, args: string[], partial = false): Promise<any> {
  const r = await gh(cwd, args);
  try {
    return r.exitCode === 0 || partial ? JSON.parse(r.stdout.toString()) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Contexts a branch's rulesets and protection require, or undefined when either can't be read, say because the token
 * lacks permission or the repo's plan doesn't offer them.
 */
async function requiredChecks(cwd: string, base: string): Promise<string[] | undefined> {
  const b = encodeURIComponent(base);
  const rules = await ghJson(cwd, ["api", `repos/{owner}/{repo}/rules/branches/${b}?per_page=100`]);
  const branch = await ghJson(cwd, ["api", `repos/{owner}/{repo}/branches/${b}`]);
  if (!Array.isArray(rules) || rules.length >= 100 || !branch) return undefined;
  const names = (checks: unknown) =>
    Array.isArray(checks) && checks.every((c) => typeof c?.context === "string")
      ? checks.map((c) => c.context as string)
      : undefined;
  const fromRules = rules
    .filter((r) => r?.type === "required_status_checks")
    .map((r) => names(r.parameters?.required_status_checks));
  if (fromRules.some((l) => !l)) return undefined;
  const prot = branch.protection;
  const fromProtection =
    branch.protected === false || prot?.enabled === false ? [] : names(prot?.required_status_checks?.checks);
  return fromProtection && [...new Set([...(fromRules.flat() as string[]), ...fromProtection])];
}

async function mergeMethod(cwd: string): Promise<"squash" | "merge" | "rebase"> {
  const a = await ghJson(cwd, ["repo", "view", "--json", "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"]);
  return a?.squashMergeAllowed
    ? "squash"
    : a?.mergeCommitAllowed
      ? "merge"
      : a?.rebaseMergeAllowed
        ? "rebase"
        : "squash";
}

/** Takes the PR out of draft. One that isn't a draft counts as done. */
async function markReady(cwd: string, pr: string): Promise<string | undefined> {
  const r = await gh(cwd, ["pr", "ready", pr]);
  const error = r.stderr.toString().trim();
  if (r.exitCode === 0 || /not a draft|already/i.test(error)) return undefined;
  return error.split("\n")[0] || "gh pr ready failed";
}

const LOG_LIMIT = 6000;
const runOf = (url?: string) => url?.match(/\/actions\/runs\/(\d+)/)?.[1];

/** The workflow run of each named failed check, or the name of one that has none (not a GitHub Actions check). */
async function runsOf(cwd: string, pr: string, names: string[]): Promise<{ runs: string[] } | { missing: string }> {
  const v = await ghJson(cwd, ["pr", "view", pr, "--json", "statusCheckRollup"]);
  const rollup: (Rollup & { detailsUrl?: string })[] = v?.statusCheckRollup ?? [];
  const runs = new Set<string>();
  for (const n of names) {
    const run = rollup
      .filter((c) => (c.name || c.context) === n && c.__typename !== "StatusContext")
      .map((c) => runOf(c.detailsUrl))
      .find(Boolean);
    if (!run) return { missing: n };
    runs.add(run);
  }
  return { runs: [...runs] };
}

/** Reruns the failed jobs of one workflow run. Returns why it couldn't, or undefined once they're running again. */
async function rerunFailedJobs(cwd: string, run: string): Promise<string | undefined> {
  const r = await gh(cwd, ["run", "rerun", run, "--failed"]);
  if (r.exitCode === 0) return undefined;
  const error = r.stderr.toString().trim().split("\n")[0] || `gh run rerun exited with ${r.exitCode}`;
  return `couldn't rerun run ${run}: ${error}`;
}

async function rerunWorkflows(cwd: string, workflowRuns: string[]): Promise<WorkflowRerun> {
  // Every run is asked about first, so none is rerun while another has to wait.
  for (const run of workflowRuns) {
    const status = (await ghJson(cwd, ["api", `repos/{owner}/{repo}/actions/runs/${run}`]))?.status;
    // One that waits for someone's approval may never end, and a status that can't be read may never be. Trying the
    // rerun settles both: GitHub starts it or refuses.
    const mayRerun = !status || status === "completed" || status === "waiting";
    if (!mayRerun) return { result: "still-running" };
  }
  for (const run of workflowRuns) {
    const why = await rerunFailedJobs(cwd, run);
    if (why) return { result: "refused", why };
  }
  return { result: "started" };
}

const THREADS = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewThreads(first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { isResolved path line originalLine comments(first: 100) { pageInfo { hasNextPage } nodes { body author { __typename login } } } }
  } } }
}`;

/** GraphQL gives a bot's login without the `[bot]` REST adds, and says it's a Bot. */
const restLogin = (a?: { __typename?: string; login?: string }) =>
  !a?.login ? "" : a.__typename === "Bot" && !a.login.endsWith("[bot]") ? `${a.login}[bot]` : a.login;

/** The unresolved threads' comments. Only GraphQL says which threads are resolved. Part of an answer counts as none. */
async function unresolvedComments(cwd: string, pr: string): Promise<ThreadComment[] | undefined> {
  const number = pr.match(/(?:^|\/pull\/)(\d+)(?:[/?#].*)?$/)?.[1];
  if (!number) return undefined;
  const out: ThreadComment[] = [];
  for (let after: string | undefined; ; ) {
    const r = await ghJson(cwd, [
      "api",
      "graphql",
      "-F",
      "owner={owner}",
      "-F",
      "repo={repo}",
      "-F",
      `number=${number}`,
      ...(after ? ["-f", `after=${after}`] : []),
      "-f",
      `query=${THREADS}`,
    ]);
    const threads = r?.data?.repository?.pullRequest?.reviewThreads;
    if (r?.errors?.length || !Array.isArray(threads?.nodes)) return undefined;
    for (const t of threads.nodes) {
      if (t?.isResolved === true) continue;
      if (!Array.isArray(t?.comments?.nodes) || t.comments.pageInfo?.hasNextPage) return undefined;
      const line = t.line ?? t.originalLine;
      for (const c of t.comments.nodes)
        out.push({
          author: restLogin(c?.author),
          ...(t.path ? { path: t.path } : {}),
          ...(line ? { line } : {}),
          body: String(c?.body ?? ""),
        });
    }
    if (!threads.pageInfo?.hasNextPage) return out;
    // Without a new cursor the same page would come back for ever.
    if (!threads.pageInfo.endCursor || threads.pageInfo.endCursor === after) return undefined;
    after = threads.pageInfo.endCursor;
  }
}

const MERGED = `query($owner: String!, $repo: String!, $base: String!, $after: String) {
  repository(owner: $owner, name: $repo) { pullRequests(states: MERGED, baseRefName: $base, first: 100, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
    pageInfo { hasNextPage endCursor }
    nodes { number mergedAt updatedAt headRefName labels(first: 100) { nodes { name } } }
  } }
}`;

/** One PR of a page, or undefined when part of it is missing. */
function mergedPull(node: any): (MergedPull & { updatedAt: number }) | undefined {
  const mergedAt = Date.parse(node?.mergedAt);
  const updatedAt = Date.parse(node?.updatedAt);
  const labels = node?.labels?.nodes?.map((label: any) => label?.name);
  const isWhole =
    Number.isInteger(node?.number) &&
    !Number.isNaN(mergedAt) &&
    !Number.isNaN(updatedAt) &&
    typeof node.headRefName === "string" &&
    Array.isArray(labels) &&
    labels.every((label) => typeof label === "string");
  return isWhole ? { number: node.number, mergedAt, updatedAt, head: node.headRefName, labels } : undefined;
}

/**
 * GitHub can't sort by when a PR merged, and its search stops at 1,000 results and can lag. A merge updates the PR, so the
 * newest updated come first and the pages end at the first PR last updated before `since`.
 */
async function mergedPulls(cwd: string, base: string, since: number): Promise<MergedPull[] | undefined> {
  // By number, as one updated between two pages can be on both.
  const merged = new Map<number, MergedPull>();
  for (let after: string | undefined; ; ) {
    const r = await ghJson(cwd, [
      "api",
      "graphql",
      "-F",
      "owner={owner}",
      "-F",
      "repo={repo}",
      "-f",
      `base=${base}`,
      ...(after ? ["-f", `after=${after}`] : []),
      "-f",
      `query=${MERGED}`,
    ]);
    const page = r?.data?.repository?.pullRequests;
    if (r?.errors?.length || !Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== "boolean")
      return undefined;
    for (const node of page.nodes) {
      const pull = mergedPull(node);
      if (!pull) return undefined;
      const { updatedAt, ...rest } = pull;
      if (updatedAt < since) return [...merged.values()];
      if (rest.mergedAt > since) merged.set(rest.number, rest);
    }
    if (!page.pageInfo.hasNextPage) return [...merged.values()];
    // Without a new cursor the same page would come back for ever.
    if (!page.pageInfo.endCursor || page.pageInfo.endCursor === after) return undefined;
    after = page.pageInfo.endCursor;
  }
}

/** What the state request asks of each PR. The checks are asked as `gh pr view` asks for them, so checksOf reads both. */
const STATE = `state headRefOid commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage } nodes { __typename ... on CheckRun { name status conclusion } ... on StatusContext { context state } } } } } } }`;

/** The checks on a PR's head in a state answer. Undefined when they couldn't be read, or not all of them. failed: the answer has an error about this PR. */
function stateChecks(pr: any, failed: boolean): Check[] | undefined {
  // The error can be on one field, such as a check's conclusion, and a check without it would read as failed.
  if (failed) return undefined;
  const commit = pr.commits?.nodes?.[0]?.commit;
  if (!commit || commit.oid !== pr.headRefOid) return undefined;
  // With no error, no rollup means no checks.
  if (!commit.statusCheckRollup) return [];
  const { nodes, pageInfo } = commit.statusCheckRollup.contexts ?? {};
  if (!Array.isArray(nodes) || nodes.some((n) => !n) || pageInfo?.hasNextPage) return undefined;
  return checksOf(nodes);
}

export const ghForge: Forge = {
  unresolved: unresolvedComments,
  mergedPulls,
  async rerun(cwd, pr, names) {
    const found = await runsOf(cwd, pr, names);
    if ("missing" in found) return `check ${found.missing} isn't a GitHub Actions run, so Orbit can't rerun it`;
    for (const run of found.runs) {
      const error = await rerunFailedJobs(cwd, run);
      if (error) return error;
    }
    // GitHub takes a moment to show the new run. Until it does, the gate would read the old failure.
    for (let i = 0; i < 15; i++) {
      await Bun.sleep(2000);
      const v = await ghForge.view(cwd, pr);
      if (v && !v.checks.some((c) => names.includes(c.name) && c.state === "fail")) break;
    }
    return undefined;
  },
  rerunWorkflows,
  async failures(cwd, pr, names) {
    const found = await runsOf(cwd, pr, names);
    if ("missing" in found) return undefined;
    const out: string[] = [];
    for (const run of found.runs) {
      const r = await gh(cwd, ["run", "view", run, "--log-failed"]);
      if (r.exitCode === 0) out.push(r.stdout.toString().trim());
    }
    const text = out.filter(Boolean).join("\n\n");
    // The end of a log is where the failure is.
    return text ? (text.length > LOG_LIMIT ? "...\n" + text.slice(-LOG_LIMIT) : text) : undefined;
  },
  async branchChecks(cwd, branch) {
    const b = encodeURIComponent(branch);
    const status = await ghJson(cwd, ["api", `repos/{owner}/{repo}/commits/${b}/status?per_page=100`]);
    const sha = status?.sha;
    if (typeof sha !== "string") return undefined;
    const runs = await ghJson(cwd, ["api", `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100`]);
    if (!Array.isArray(runs?.check_runs) || !Array.isArray(status.statuses)) return undefined;
    const checkRuns = runs.check_runs.map((c: any): BranchCheck => {
      const [check] = checksOf([
        {
          name: c.name,
          status: String(c.status).toUpperCase(),
          conclusion: String(c.conclusion ?? "").toUpperCase(),
        },
      ]);
      const workflowRun = runOf(c.details_url) ?? runOf(c.html_url);
      return { ...check!, ...(workflowRun ? { workflowRun } : {}) };
    });
    const statuses = checksOf(
      status.statuses.map((c: any) => ({
        __typename: "StatusContext",
        context: c.context,
        state: String(c.state).toUpperCase(),
      })),
    );
    return { sha, checks: [...checkRuns, ...statuses] };
  },
  open: openPr,
  async view(cwd, pr) {
    const v = await ghJson(cwd, [
      "pr",
      "view",
      pr,
      "--json",
      "state,headRefOid,baseRefName,mergeable,statusCheckRollup,mergeCommit",
    ]);
    return (
      v && {
        state: v.state,
        sha: v.headRefOid,
        base: v.baseRefName,
        mergeable: v.mergeable,
        checks: checksOf(v.statusCheckRollup),
        ...(v.mergeCommit?.oid ? { mergeCommit: v.mergeCommit.oid } : {}),
      }
    );
  },
  async states(cwd, prs) {
    const each = (f: (i: number) => string) => prs.map((_, i) => f(i));
    const query = `query(${each((i) => `$u${i}: URI!`).join(", ")}) { ${each((i) => `p${i}: resource(url: $u${i}) { ... on PullRequest { ${STATE} } }`).join(" ")} }`;
    // Without the PR's host, gh asks its default one, which may not be this repo's GitHub Enterprise.
    const host = URL.parse(prs[0] ?? "")?.host;
    const v = await ghJson(
      cwd,
      [
        "api",
        "graphql",
        ...(host ? ["--hostname", host] : []),
        "-f",
        `query=${query}`,
        ...prs.flatMap((pr, i) => ["-f", `u${i}=${pr}`]),
      ],
      true,
    );
    if (!v?.data) return undefined;
    const errors: any[] = Array.isArray(v.errors) ? v.errors : [];
    return new Map(
      prs.flatMap((pr, i): [string, PrState][] => {
        const p = v.data[`p${i}`];
        if (!p?.state) return [];
        // An error that names no PR may be about any of them.
        const checks = stateChecks(
          p,
          errors.some((e) => !e?.path?.length || e.path[0] === `p${i}`),
        );
        return [
          [pr, { state: p.state, ...(p.headRefOid ? { sha: p.headRefOid } : {}), ...(checks ? { checks } : {}) }],
        ];
      }),
    );
  },
  async info(cwd, pr) {
    const v = await ghJson(cwd, [
      "pr",
      "view",
      pr,
      "--json",
      "number,url,title,headRefOid,baseRefName,isCrossRepository",
    ]);
    // A fork flag that's missing counts as a fork, so its code is never run by mistake.
    return (
      v && {
        number: v.number,
        url: v.url,
        title: v.title,
        sha: v.headRefOid,
        base: v.baseRefName,
        fork: v.isCrossRepository !== false,
      }
    );
  },
  required: requiredChecks,
  async squashAllowed(cwd) {
    const a = await ghJson(cwd, ["repo", "view", "--json", "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"]);
    return typeof a?.squashMergeAllowed === "boolean" ? a.squashMergeAllowed : undefined;
  },
  async comment(cwd, pr, body) {
    // On stdin, so no body is read as a flag or is too long for a command line.
    const r = await gh(cwd, ["pr", "comment", pr, "--body-file", "-"], body);
    return r.exitCode === 0
      ? undefined
      : r.stderr.toString().trim().split("\n")[0] || `gh pr comment exited with ${r.exitCode}`;
  },
  async body(cwd, pr) {
    const v = await ghJson(cwd, ["pr", "view", pr, "--json", "body"]);
    return typeof v?.body === "string" ? v.body : undefined;
  },
  async describe(cwd, pr, body) {
    const r = await gh(cwd, ["pr", "edit", pr, "--body-file", "-"], body);
    return r.exitCode === 0
      ? undefined
      : r.stderr.toString().trim().split("\n")[0] || `gh pr edit exited with ${r.exitCode}`;
  },
  ready: markReady,
  async merge(cwd, pr, sha) {
    const error = await markReady(cwd, pr);
    if (error) return error;
    // A push after the checks ran would otherwise merge code nobody checked.
    const r = await gh(cwd, ["pr", "merge", pr, `--${await mergeMethod(cwd)}`, "--match-head-commit", sha]);
    return r.exitCode === 0
      ? undefined
      : (r.stderr.toString() || r.stdout.toString()).trim().split("\n")[0] || `gh pr merge exited with ${r.exitCode}`;
  },
  async close(cwd, pr, branch) {
    // Not `gh pr close --delete-branch`, which deletes the local branch too.
    const closed = await gh(cwd, ["pr", "close", pr]);
    if (closed.exitCode !== 0)
      return (
        "couldn't close the PR: " +
        (closed.stderr.toString().trim().split("\n")[0] || `gh pr close exited with ${closed.exitCode}`)
      );
    const r = await gh(cwd, ["api", "-X", "DELETE", `repos/{owner}/{repo}/git/refs/heads/${branch}`]);
    const error = r.stderr.toString().trim();
    // GitHub may have deleted it already.
    if (r.exitCode === 0 || /reference does not exist/i.test(error)) return undefined;
    return (
      `couldn't delete the remote branch ${branch}: ` + (error.split("\n")[0] || `gh api exited with ${r.exitCode}`)
    );
  },
};
