import { $ } from "bun";
import { log } from "../log.ts";
import { openPr, type CommitFormat } from "../tasks/git.ts";
import type { Check } from "./gate.ts";

/** What a PR looks like on GitHub right now. */
/** mergeable is GitHub's word: MERGEABLE, CONFLICTING, or UNKNOWN while it works it out. */
export type PrView = { state: string; sha?: string; base?: string; mergeable?: string; checks: Check[] };

/** Ratchet's only way to open, ready and merge a PR. Agents never get here: their sessions can't merge or push. */
export type Forge = {
  /** Pushes the branch and opens a draft PR. Returns its URL. */
  open(cwd: string, branch: string, title: string, body: string, base?: string, commits?: CommitFormat): Promise<string>;
  view(cwd: string, pr: string): Promise<PrView | undefined>;
  /** The checks GitHub requires on a branch. Undefined when they can't be read. */
  required(cwd: string, base: string): Promise<string[] | undefined>;
  /** Takes the PR out of draft and merges it, only if its head is still `sha`. Returns why it failed, or undefined once merged. */
  merge(cwd: string, pr: string, sha: string): Promise<string | undefined>;
  /** Closes the PR and deletes its branch on the remote. The local branch stays. Returns what failed, or undefined. */
  close(cwd: string, pr: string, branch: string): Promise<string | undefined>;
};

/**
 * Whether a failed merge says the PR conflicts with its base. Other "not mergeable" answers, such as a branch policy,
 * don't count: a rebase wouldn't help them.
 */
export const isConflict = (error: string) => /cannot be cleanly created|merge conflicts?\b/i.test(error);

type Rollup = { __typename?: string; name?: string; context?: string; status?: string; conclusion?: string; state?: string };
const PASSED = ["SUCCESS", "NEUTRAL", "SKIPPED"];

/** gh mixes GitHub Actions check runs with the older commit statuses, and they spell their results differently. */
export function checksOf(rollup: Rollup[] = []): Check[] {
  return rollup.map((c) => {
    const name = c.name || c.context || "an unnamed check";
    if (c.__typename === "StatusContext") return { name, state: c.state === "SUCCESS" ? "pass" : c.state === "PENDING" || c.state === "EXPECTED" ? "pending" : "fail" };
    if (c.status !== "COMPLETED") return { name, state: "pending" };
    return { name, state: PASSED.includes(c.conclusion ?? "") ? "pass" : "fail" };
  });
}

async function gh(cwd: string, args: string[]) {
  const r = await $`gh ${args}`.cwd(cwd).quiet().nothrow();
  log("git", "cmd", { cmd: "gh " + args.slice(0, 3).join(" "), cwd, exit: r.exitCode });
  return r;
}

async function ghJson(cwd: string, args: string[]): Promise<any> {
  const r = await gh(cwd, args);
  try { return r.exitCode === 0 ? JSON.parse(r.stdout.toString()) : undefined; } catch { return undefined; }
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
  const names = (checks: unknown) => (Array.isArray(checks) && checks.every((c) => typeof c?.context === "string") ? checks.map((c) => c.context as string) : undefined);
  const fromRules = rules.filter((r) => r?.type === "required_status_checks").map((r) => names(r.parameters?.required_status_checks));
  if (fromRules.some((l) => !l)) return undefined;
  const prot = branch.protection;
  const fromProtection = branch.protected === false || prot?.enabled === false ? [] : names(prot?.required_status_checks?.checks);
  return fromProtection && [...new Set([...fromRules.flat() as string[], ...fromProtection])];
}

async function mergeMethod(cwd: string): Promise<"squash" | "merge" | "rebase"> {
  const a = await ghJson(cwd, ["repo", "view", "--json", "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"]);
  return a?.squashMergeAllowed ? "squash" : a?.mergeCommitAllowed ? "merge" : a?.rebaseMergeAllowed ? "rebase" : "squash";
}

export const ghForge: Forge = {
  open: openPr,
  async view(cwd, pr) {
    const v = await ghJson(cwd, ["pr", "view", pr, "--json", "state,headRefOid,baseRefName,mergeable,statusCheckRollup"]);
    return v && { state: v.state, sha: v.headRefOid, base: v.baseRefName, mergeable: v.mergeable, checks: checksOf(v.statusCheckRollup) };
  },
  required: requiredChecks,
  async merge(cwd, pr, sha) {
    const ready = await gh(cwd, ["pr", "ready", pr]);
    if (ready.exitCode !== 0 && !/not a draft|already/i.test(ready.stderr.toString())) return ready.stderr.toString().trim().split("\n")[0] || "gh pr ready failed";
    // A push after the checks ran would otherwise merge code nobody checked.
    const r = await gh(cwd, ["pr", "merge", pr, `--${await mergeMethod(cwd)}`, "--match-head-commit", sha]);
    return r.exitCode === 0 ? undefined : (r.stderr.toString() || r.stdout.toString()).trim().split("\n")[0] || `gh pr merge exited with ${r.exitCode}`;
  },
  async close(cwd, pr, branch) {
    // Not `gh pr close --delete-branch`, which deletes the local branch too.
    const closed = await gh(cwd, ["pr", "close", pr]);
    if (closed.exitCode !== 0) return "couldn't close the PR: " + (closed.stderr.toString().trim().split("\n")[0] || `gh pr close exited with ${closed.exitCode}`);
    const r = await gh(cwd, ["api", "-X", "DELETE", `repos/{owner}/{repo}/git/refs/heads/${branch}`]);
    const error = r.stderr.toString().trim();
    // GitHub may have deleted it already.
    if (r.exitCode === 0 || /reference does not exist/i.test(error)) return undefined;
    return `couldn't delete the remote branch ${branch}: ` + (error.split("\n")[0] || `gh api exited with ${r.exitCode}`);
  },
};
