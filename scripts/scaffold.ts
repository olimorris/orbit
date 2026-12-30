#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/**
 * Resets the manual-test repo to a clean start. It only touches local state: worktrees, .orbit/state, the local
 * branches Orbit made (orbit/<id>-<title>, see src/tasks/git.ts) and the two config files. It never pushes,
 * deletes a remote branch or closes a PR.
 */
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
  if (!existsSync(join(from, "workflow.yaml")) || !existsSync(join(from, "config.json")))
    throw new Error(`No fixture "${fixture}". Expected scripts/fixtures/${fixture}/workflow.yaml and config.json.`);
  if (!existsSync(join(dir, ".git")))
    throw new Error(`${dir} isn't a git repo. Create it first, or set ORBIT_TEST_DIR.`);
  if (resolve(dir) === ROOT) throw new Error("That's Orbit's own repo. Point ORBIT_TEST_DIR at the test repo.");
  say(`Resetting ${dir} with fixture "${fixture}"`);

  // Worktrees first, so their branches are free to delete.
  const wts = (await git(dir, "worktree", "list", "--porcelain")).out
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice(9))
    .filter((p) => p.includes("/.orbit/state/worktrees/"));
  for (const p of wts) {
    const r = await git(dir, "worktree", "remove", "--force", p);
    say(r.code === 0 ? `removed worktree ${p}` : `couldn't remove worktree ${p}: ${r.err}`);
  }
  await rm(join(dir, ".orbit/state"), { recursive: true, force: true });
  say("deleted .orbit/state");
  await git(dir, "worktree", "prune");
  say("pruned worktrees");

  const co = await git(dir, "checkout", "main");
  say(co.code === 0 ? "checked out main" : `couldn't check out main: ${co.err}`);
  const branches = (await git(dir, "branch", "--list", "orbit/*", "--format=%(refname:short)")).out
    .split("\n")
    .filter(Boolean);
  for (const b of branches) {
    const r = await git(dir, "branch", "-D", b);
    say(r.code === 0 ? `deleted branch ${b}` : `couldn't delete ${b}: ${r.err}`);
  }
  if (!branches.length) say("no orbit/* branches");
  const pull = await git(dir, "pull", "--ff-only");
  say(
    pull.code === 0
      ? `pulled main (${pull.out.split("\n").pop()})`
      : `pull skipped: ${pull.err.split("\n")[0] || "failed"}`,
  );

  await mkdir(join(dir, ".orbit"), { recursive: true });
  for (const f of ["workflow.yaml", "config.json"]) {
    await cp(join(from, f), join(dir, ".orbit", f));
    say(`wrote .orbit/${f}`);
  }
  say("Remote untouched: nothing pushed, no remote branches or PRs changed.");
  return lines;
}

/**
 * Builds a fresh test repo at `path` with a bare origin beside it (`<path>.origin.git`), for a live test inside a task's
 * temp folder. It has the fixture's config and one commit on main, pushed to that origin. It touches nothing else.
 */
export async function scaffoldNew(path: string, fixture = "full"): Promise<string[]> {
  const dir = resolve(path);
  const origin = `${dir}.origin.git`;
  const from = join(ROOT, "scripts/fixtures", fixture);
  if (!existsSync(join(from, "workflow.yaml")) || !existsSync(join(from, "config.json")))
    throw new Error(`No fixture "${fixture}". Expected scripts/fixtures/${fixture}/workflow.yaml and config.json.`);
  if (existsSync(dir) || existsSync(origin))
    throw new Error(`${existsSync(dir) ? dir : origin} already exists. Pick a new path.`);
  const run = async (cwd: string, ...args: string[]) => {
    const r = await git(cwd, ...args);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.err}`);
  };
  await mkdir(dirname(dir), { recursive: true });
  await mkdir(dir);
  await run(dirname(dir), "init", "-q", "--bare", "-b", "main", origin);
  await run(dir, "init", "-q", "-b", "main");
  await run(dir, "config", "user.email", "orbit@example.com");
  await run(dir, "config", "user.name", "Orbit test");
  await run(dir, "remote", "add", "origin", origin);
  await mkdir(join(dir, ".orbit"), { recursive: true });
  for (const f of ["workflow.yaml", "config.json"]) await cp(join(from, f), join(dir, ".orbit", f));
  await Bun.write(join(dir, "README.md"), "# Test repo\n");
  await Bun.write(join(dir, ".gitignore"), ".orbit/state/\n");
  await run(dir, "add", ".");
  await run(dir, "commit", "-q", "-m", "Initial commit");
  await run(dir, "push", "-q", "-u", "origin", "main");
  return [
    `Created ${dir} with fixture "${fixture}"`,
    `origin: ${origin}`,
    "Opening a PR still needs GitHub, so a live test stops there.",
  ];
}

if (import.meta.main) {
  try {
    const args = Bun.argv.slice(2);
    if (args[0] === "--new") {
      if (!args[1]) throw new Error("Usage: bun run scaffold --new <path> [fixture]");
      console.log((await scaffoldNew(args[1], args[2] ?? "full")).join("\n"));
    } else {
      const dir = process.env.ORBIT_TEST_DIR;
      if (!dir) throw new Error("Set ORBIT_TEST_DIR to a test repo, or use `bun run scaffold --new <dir>`.");
      console.log((await scaffold(dir, args[0] ?? "full")).join("\n"));
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
