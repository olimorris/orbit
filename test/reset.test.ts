import { expect, test } from "bun:test";
import { $ } from "bun";
import { pidFile } from "../src/reload.ts";
import { prune, prunePlan } from "../src/commands/prune.ts";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, isEmpty, reset, resetPlan, runningOrbit } from "../src/commands/reset.ts";

const cli = join(import.meta.dir, "../src/cli.ts");

/** A repo after a run: a task worktree on its branch, task state, the run's files and knowledge notes. */
async function usedRepo() {
  const repo = mkdtempSync(join(tmpdir(), "orbit-reset-"));
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && git add . && git commit -qm init`.cwd(repo).quiet();
  await $`git worktree add -q -b orbit/t1-add-a .orbit/state/worktrees/T1`.cwd(repo).quiet();
  await $`git branch orbit/t2-old && git branch keep-me && git branch orbit/tweaks`.cwd(repo).quiet();
  const state = join(repo, ".orbit/state");
  mkdirSync(join(state, "tasks/T1"), { recursive: true });
  mkdirSync(join(state, "knowledge"), { recursive: true });
  for (const f of ["tasks/T1/task.json", "orchestrator.json", "log.jsonl", "merges.jsonl", "budget.json", "idle-wake.json", "knowledge/note.md"]) writeFileSync(join(state, f), "{}");
  writeFileSync(join(repo, "ROADMAP.md"), "# plan");
  return repo;
}

test("reset lists what it removes, removes it, and keeps knowledge and the roadmap", async () => {
  const repo = await usedRepo();
  const plan = await resetPlan(repo);
  expect(plan.worktrees.map((w) => w.split("/").pop())).toEqual(["T1"]);
  expect(plan.branches.sort()).toEqual(["orbit/t1-add-a", "orbit/t2-old"]);
  expect(plan.branches).not.toContain("orbit/tweaks");
  expect(plan.branches).not.toContain("keep-me");
  expect(plan.files).toEqual([".orbit/state/tasks", ".orbit/state/worktrees", ".orbit/state/orchestrator.json", ".orbit/state/log.jsonl", ".orbit/state/merges.jsonl", ".orbit/state/budget.json", ".orbit/state/idle-wake.json"]);
  expect(describe(repo, plan).join("\n")).toContain(".orbit/state/budget.json");
  expect(describe(repo, plan).join("\n")).toContain("local branch orbit/t2-old");
  await reset(repo, plan);
  expect(isEmpty(await resetPlan(repo))).toBe(true);
  expect(existsSync(join(repo, ".orbit/state/knowledge/note.md"))).toBe(true);
  expect(existsSync(join(repo, "ROADMAP.md"))).toBe(true);
  expect(await $`git branch --list keep-me`.cwd(repo).text()).toContain("keep-me");
  expect(await $`git branch --list orbit/tweaks`.cwd(repo).text()).toContain("orbit/tweaks");
  expect(await $`git worktree list`.cwd(repo).text()).not.toContain("worktrees/T1");
});

test("reset refuses while an Orbit runs in the repo", async () => {
  const repo = await usedRepo();
  const other = Bun.spawn(["sleep", "30"]);
  try {
    writeFileSync(join(repo, ".orbit/state/orbit.pid"), String(other.pid));
    await expect(reset(repo, await resetPlan(repo))).rejects.toThrow(`Orbit is running in this repo (pid ${other.pid})`);
    expect(existsSync(join(repo, ".orbit/state/tasks"))).toBe(true);
  } finally { other.kill(); }
});

test("orbit reset asks first: with no terminal and no --yes it removes nothing", async () => {
  const repo = await usedRepo();
  const r = await $`bun ${cli} reset < /dev/null`.cwd(repo).quiet().nothrow();
  expect(r.exitCode).toBe(1);
  expect(r.stdout.toString()).toContain("orbit reset removes:");
  expect(r.stderr.toString()).toContain("orbit reset --yes");
  expect(existsSync(join(repo, ".orbit/state/tasks"))).toBe(true);
  const yes = await $`bun ${cli} reset --yes`.cwd(repo).quiet().nothrow();
  expect(yes.exitCode).toBe(0);
  expect(existsSync(join(repo, ".orbit/state/tasks"))).toBe(false);
});

test("a leftover pid file after a crash, dead or garbled, doesn't stop reset or prune", async () => {
  const dead = Bun.spawn(["true"]);
  await dead.exited;
  for (const content of [String(dead.pid), "not a pid"]) {
    const repo = await usedRepo();
    writeFileSync(pidFile(repo), content);
    expect(runningOrbit(repo)).toBeUndefined();
    const bare = mkdtempSync(join(tmpdir(), "orbit-reset-"));
    await $`git init -q -b main`.cwd(bare).quiet();
    mkdirSync(join(bare, ".orbit/state"), { recursive: true });
    writeFileSync(pidFile(bare), content);
    expect(runningOrbit(bare)).toBeUndefined();
    await expect(prune(bare, await prunePlan(bare, 30))).resolves.toBeDefined();
    await expect(reset(repo, await resetPlan(repo))).resolves.toBeDefined();
  }
});
