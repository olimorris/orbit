#!/usr/bin/env bun
import { isTestFile } from "../test/full-run-stop.ts";

/**
 * Runs the test files this branch adds or changes, and no others. Orbit runs it as this repo's check on a task, and
 * GitHub runs every test before a merge. It only reads from git, as a task's sandbox can't write to .git.
 */
function git(cwd: string, ...args: string[]) {
  const p = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return { ok: p.exitCode === 0, out: p.stdout.toString(), err: p.stderr.toString().trim() };
}

function fail(why: string): never {
  console.error(`Can't tell which tests changed: ${why}`);
  process.exit(1);
}

const top = git(process.cwd(), "rev-parse", "--show-toplevel");
if (!top.ok) fail(top.err);
const root = top.out.replace(/\n$/, "");

const main = ["refs/remotes/origin/main", "refs/heads/main"].find(
  (ref) => git(root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`).ok,
);
if (!main) fail("there's no origin/main or main branch to compare with.");
const base = git(root, "merge-base", "HEAD", main);
if (!base.ok) fail(base.err || `this branch shares no commit with ${main}.`);

// The files on disk against the commit the branch left main at, so work that isn't committed counts.
const changed = git(root, "diff", "--name-only", "-z", "--no-renames", "--diff-filter=d", base.out.trim(), "--");
if (!changed.ok) fail(changed.err);
const untracked = git(root, "ls-files", "--others", "--exclude-standard", "-z");
if (!untracked.ok) fail(untracked.err);

const files = [...new Set((changed.out + untracked.out).split("\0"))].filter(isTestFile).sort();
if (!files.length) {
  console.log("No test files added or changed on this branch.");
  process.exit(0);
}
// The leading ./ makes Bun read each one as a path. Without it, a name also picks every file it's a part of.
const run = Bun.spawnSync([process.execPath, "test", "--parallel", ...files.map((f) => `./${f}`)], {
  cwd: root,
  stdio: ["inherit", "inherit", "inherit"],
});
process.exit(run.exitCode ?? 1);
