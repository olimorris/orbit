import { $ } from "bun";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pidFile, runningServe } from "../reload.ts";

/**
 * orbit reset: a clean start for this repo. It removes every task worktree, the local task branches (orbit/t<n>-...), the tasks
 * and the run's files. It keeps the knowledge notes, ROADMAP.md and the config. It never touches the remote.
 */

/** The run's own state files, beside the tasks folder. */
const RUN_FILES = [
  "orchestrator.json",
  "log.jsonl",
  "merges.jsonl",
  "budget.json",
  "orchestrator-queue.json",
  "idle-wake.json",
  "main-watch.json",
  "next-task-id",
];

/** Orbit's task branches: orbit/t<n>-<slug>. A user branch like orbit/tweaks is not one. */
export const TASK_BRANCH = /^orbit\/t\d+-/;

/** The pid of an Orbit (TUI or serve) running in this repo, other than this process. */
export function runningOrbit(repo: string): number | undefined {
  const serve = runningServe(repo);
  if (serve !== undefined && serve !== process.pid) return serve;
  try {
    const pid = Number(readFileSync(pidFile(repo), "utf8"));
    if (!pid || pid === process.pid) return undefined;
    process.kill(pid, 0);
    return pid;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM" ? -1 : undefined;
  }
}

export type ResetPlan = { worktrees: string[]; branches: string[]; files: string[] };

/** What reset would remove. */
export async function resetPlan(repo: string): Promise<ResetPlan> {
  const list = await $`git worktree list --porcelain`.cwd(repo).quiet().nothrow().text();
  const worktrees = list
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice(9))
    .filter((p) => p.includes("/.orbit/state/worktrees/"));
  const branches = (
    await $`git branch --list ${"orbit/t*"} --format=${"%(refname:short)"}`.cwd(repo).quiet().nothrow().text()
  )
    .split("\n")
    .map((b) => b.trim())
    .filter((b) => TASK_BRANCH.test(b));
  const state = join(repo, ".orbit/state");
  const files = ["tasks", "worktrees", ...RUN_FILES]
    .filter((f) => existsSync(join(state, f)))
    .map((f) => ".orbit/state/" + f);
  return { worktrees, branches, files };
}

export const isEmpty = (p: ResetPlan) => !p.worktrees.length && !p.branches.length && !p.files.length;

/** Lines that say what reset removes and keeps, for the confirmation. */
export function describe(repo: string, p: ResetPlan): string[] {
  const rel = (s: string) => (s.startsWith(repo + "/") ? s.slice(repo.length + 1) : s);
  return [
    "orbit reset removes:",
    ...p.worktrees.map((w) => "  worktree " + rel(w)),
    ...p.branches.map((b) => "  local branch " + b),
    ...p.files.map((f) => "  " + f),
    "It keeps .orbit/state/knowledge/, ROADMAP.md, .orbit/*.json and .yaml, and everything on the remote.",
  ];
}

/** Removes what the plan lists. Returns a line per step. Refuses while an Orbit runs in the repo. */
export async function reset(repo: string, p: ResetPlan): Promise<string[]> {
  const other = runningOrbit(repo);
  if (other !== undefined)
    throw new Error(`Orbit is running in this repo (pid ${other}). Quit it, or run orbit stop, then reset.`);
  const out: string[] = [];
  for (const w of p.worktrees) {
    const r = await $`git worktree remove --force ${w}`.cwd(repo).quiet().nothrow();
    out.push(
      r.exitCode === 0 ? `Removed worktree ${w}` : `Couldn't remove worktree ${w}: ${r.stderr.toString().trim()}`,
    );
  }
  await $`git worktree prune`.cwd(repo).quiet().nothrow();
  for (const b of p.branches) {
    const r = await $`git branch -D ${b}`.cwd(repo).quiet().nothrow();
    out.push(r.exitCode === 0 ? `Deleted branch ${b}` : `Couldn't delete branch ${b}: ${r.stderr.toString().trim()}`);
  }
  for (const f of p.files) {
    rmSync(join(repo, f), { recursive: true, force: true });
    out.push("Deleted " + f);
  }
  return out;
}
