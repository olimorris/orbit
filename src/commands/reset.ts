import { $ } from "bun";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runningServe } from "./serve.ts";

/**
 * ratchet reset: a clean start for this repo. It removes every task worktree, the local ratchet/t* branches, the tasks
 * and the run's files. It keeps the knowledge notes, ROADMAP.md and the config. It never touches the remote.
 */

/** The run's own state files, beside the tasks folder. */
const RUN_FILES = ["orchestrator.json", "log.jsonl", "merges.jsonl", "budget.json"];

const pidFile = (repo: string) => join(repo, ".ratchet/state/ratchet.pid");

/** Marks this process as the Ratchet running in the repo, so reset can refuse. Cleared on exit. */
export function claimRepo(repo: string) {
  const file = pidFile(repo);
  try {
    mkdirSync(join(repo, ".ratchet/state"), { recursive: true });
    writeFileSync(file, String(process.pid));
  } catch { return () => {}; }
  const release = () => { try { if (readFileSync(file, "utf8") === String(process.pid)) rmSync(file); } catch {} };
  process.on("exit", release);
  return release;
}

/** The pid of a Ratchet (TUI or serve) running in this repo, other than this process. */
export function runningRatchet(repo: string): number | undefined {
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
  const worktrees = list.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9)).filter((p) => p.includes("/.ratchet/state/worktrees/"));
  const branches = (await $`git branch --list ${"ratchet/t*"} --format=${"%(refname:short)"}`.cwd(repo).quiet().nothrow().text()).split("\n").map((b) => b.trim()).filter(Boolean);
  const state = join(repo, ".ratchet/state");
  const files = ["tasks", "worktrees", ...RUN_FILES].filter((f) => existsSync(join(state, f))).map((f) => ".ratchet/state/" + f);
  return { worktrees, branches, files };
}

export const isEmpty = (p: ResetPlan) => !p.worktrees.length && !p.branches.length && !p.files.length;

/** Lines that say what reset removes and keeps, for the confirmation. */
export function describe(repo: string, p: ResetPlan): string[] {
  const rel = (s: string) => s.startsWith(repo + "/") ? s.slice(repo.length + 1) : s;
  return [
    "ratchet reset removes:",
    ...p.worktrees.map((w) => "  worktree " + rel(w)),
    ...p.branches.map((b) => "  local branch " + b),
    ...p.files.map((f) => "  " + f),
    "It keeps .ratchet/state/knowledge/, ROADMAP.md, .ratchet/*.json and .yaml, and everything on the remote.",
  ];
}

/** Removes what the plan lists. Returns a line per step. Refuses while a Ratchet runs in the repo. */
export async function reset(repo: string, p: ResetPlan): Promise<string[]> {
  const other = runningRatchet(repo);
  if (other !== undefined) throw new Error(`Ratchet is running in this repo (pid ${other}). Quit it, or run ratchet stop, then reset.`);
  const out: string[] = [];
  for (const w of p.worktrees) {
    const r = await $`git worktree remove --force ${w}`.cwd(repo).quiet().nothrow();
    out.push(r.exitCode === 0 ? `Removed worktree ${w}` : `Couldn't remove worktree ${w}: ${r.stderr.toString().trim()}`);
  }
  await $`git worktree prune`.cwd(repo).quiet().nothrow();
  for (const b of p.branches) {
    const r = await $`git branch -D ${b}`.cwd(repo).quiet().nothrow();
    out.push(r.exitCode === 0 ? `Deleted branch ${b}` : `Couldn't delete branch ${b}: ${r.stderr.toString().trim()}`);
  }
  for (const f of p.files) { rmSync(join(repo, f), { recursive: true, force: true }); out.push("Deleted " + f); }
  return out;
}
