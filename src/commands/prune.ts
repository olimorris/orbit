import { $ } from "bun";
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { TaskStore, type Task } from "../tasks/store.ts";
import { runningOrbit } from "./reset.ts";

/**
 * orbit prune: removes old done and dropped tasks, with the worktree and local branch each recorded.
 * Never touches PRs, the remote, ROADMAP.md, knowledge notes or the log.
 */

export const DEFAULT_PRUNE_DAYS = 30;
const DAY = 86_400_000;

export type PrunePlan = { tasks: { id: string; title: string }[]; worktrees: string[]; branches: string[] };

export const isEmpty = (p: PrunePlan) => !p.tasks.length;

/** Done and dropped tasks whose task.json is older than `days`, with no open warning, and that no unfinished task lists in `after`. */
export async function prunePlan(repo: string, days: number, now = Date.now()): Promise<PrunePlan> {
  const store = new TaskStore(repo);
  const all = await store.list();
  const finished = (t: Task) => t.status === "done" || t.status === "dropped";
  const needed = new Set(all.filter((t) => !finished(t)).flatMap((t) => t.after ?? []));
  const old = all.filter((t) => {
    if (!finished(t) || needed.has(t.id) || store.warning(t.id) !== undefined) return false;
    try {
      return now - statSync(join(store.dir(t.id), "task.json")).mtimeMs > days * DAY;
    } catch {
      return false;
    }
  });
  const worktrees: string[] = [];
  const branches: string[] = [];
  if (old.length) {
    const have = new Set(
      (await $`git branch --list ${"orbit/t*"} --format=${"%(refname:short)"}`.cwd(repo).quiet().nothrow().text())
        .split("\n")
        .map((b) => b.trim())
        .filter(Boolean),
    );
    for (const t of old) {
      if (t.worktree && existsSync(t.worktree)) worktrees.push(t.worktree);
      if (t.branch && have.has(t.branch)) branches.push(t.branch);
    }
  }
  return { tasks: old.map((t) => ({ id: t.id, title: t.title })), worktrees, branches };
}

/** Lines that say what prune removes, for the confirmation. */
export function describe(repo: string, p: PrunePlan): string[] {
  const rel = (s: string) => (s.startsWith(repo + "/") ? s.slice(repo.length + 1) : s);
  return [
    "orbit prune removes:",
    ...p.tasks.map((t) => `  task ${t.id} ${t.title}`),
    ...p.worktrees.map((w) => "  worktree " + rel(w)),
    ...p.branches.map((b) => "  local branch " + b),
    "It keeps PRs, the remote, ROADMAP.md, .orbit/state/knowledge/ and the log.",
  ];
}

/** Removes what the plan lists. Returns a line per step. */
export async function runPrune(repo: string, p: PrunePlan): Promise<string[]> {
  const out: string[] = [];
  const store = new TaskStore(repo);
  // Save the ID counter first, so no pruned ID comes back.
  await store.lastId();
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
  for (const t of p.tasks) {
    rmSync(store.dir(t.id), { recursive: true, force: true });
    out.push(`Deleted task ${t.id}`);
  }
  return out;
}

/** orbit prune: refuses while Orbit runs in the repo. */
export async function prune(repo: string, p: PrunePlan): Promise<string[]> {
  const other = runningOrbit(repo);
  if (other !== undefined)
    throw new Error(`Orbit is running in this repo (pid ${other}). Quit it, or run orbit stop, then prune.`);
  return runPrune(repo, p);
}

/** The start-up prune: no prompt, off at 0. Returns how many tasks it removed. */
export async function autoPrune(repo: string, days: number): Promise<number> {
  if (days <= 0) return 0;
  const p = await prunePlan(repo, days);
  if (isEmpty(p)) return 0;
  await runPrune(repo, p);
  return p.tasks.length;
}
