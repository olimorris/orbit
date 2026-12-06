#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * Resets the manual-test repo to a clean start. It only touches local state: worktrees, .ratchet/state, the local
 * branches Ratchet made (ratchet/<id>-<title>, see src/tasks/git.ts) and the two config files. It never pushes,
 * deletes a remote branch or closes a PR.
 */
export const DEFAULT_DIR = "/Users/Oli/Code/Try/ratchet-test";
const ROOT = resolve(import.meta.dir, "..");

async function git(cwd: string, ...args: string[]) {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out: out.trim(), err: err.trim(), code };
}

export async function scaffold(dir: string, fixture = "full"): Promise<string[]> {
  const lines: string[] = [];
  const say = (s: string) => lines.push(s);
  const from = join(ROOT, "scripts/fixtures", fixture);
  if (!existsSync(join(from, "workflow.yaml")) || !existsSync(join(from, "config.json"))) throw new Error(`No fixture "${fixture}". Expected scripts/fixtures/${fixture}/workflow.yaml and config.json.`);
  if (!existsSync(join(dir, ".git"))) throw new Error(`${dir} isn't a git repo. Create it first, or set RATCHET_TEST_DIR.`);
  if (resolve(dir) === ROOT) throw new Error("That's Ratchet's own repo. Point RATCHET_TEST_DIR at the test repo.");
  say(`Resetting ${dir} with fixture "${fixture}"`);

  // Worktrees first, so their branches are free to delete.
  const wts = (await git(dir, "worktree", "list", "--porcelain")).out.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9)).filter((p) => p.includes("/.ratchet/state/worktrees/"));
  for (const p of wts) { const r = await git(dir, "worktree", "remove", "--force", p); say(r.code === 0 ? `removed worktree ${p}` : `couldn't remove worktree ${p}: ${r.err}`); }
  await rm(join(dir, ".ratchet/state"), { recursive: true, force: true });
  say("deleted .ratchet/state");
  await git(dir, "worktree", "prune");
  say("pruned worktrees");

  const co = await git(dir, "checkout", "main");
  say(co.code === 0 ? "checked out main" : `couldn't check out main: ${co.err}`);
  const branches = (await git(dir, "branch", "--list", "ratchet/*", "--format=%(refname:short)")).out.split("\n").filter(Boolean);
  for (const b of branches) { const r = await git(dir, "branch", "-D", b); say(r.code === 0 ? `deleted branch ${b}` : `couldn't delete ${b}: ${r.err}`); }
  if (!branches.length) say("no ratchet/* branches");
  const pull = await git(dir, "pull", "--ff-only");
  say(pull.code === 0 ? `pulled main (${pull.out.split("\n").pop()})` : `pull skipped: ${pull.err.split("\n")[0] || "failed"}`);

  await mkdir(join(dir, ".ratchet"), { recursive: true });
  for (const f of ["workflow.yaml", "config.json"]) { await cp(join(from, f), join(dir, ".ratchet", f)); say(`wrote .ratchet/${f}`); }
  say("Remote untouched: nothing pushed, no remote branches or PRs changed.");
  return lines;
}

if (import.meta.main) {
  try {
    console.log((await scaffold(process.env.RATCHET_TEST_DIR || DEFAULT_DIR, Bun.argv[2] ?? "full")).join("\n"));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
