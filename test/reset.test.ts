import { expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, isEmpty, reset, resetPlan } from "../src/commands/reset.ts";

const cli = join(import.meta.dir, "../src/cli.ts");

/** A repo after a run: a task worktree on its branch, task state, the run's files and knowledge notes. */
async function usedRepo() {
  const repo = mkdtempSync(join(tmpdir(), "ratchet-reset-"));
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && git add . && git commit -qm init`.cwd(repo).quiet();
  await $`git worktree add -q -b ratchet/t1-add-a .ratchet/state/worktrees/T1`.cwd(repo).quiet();
  await $`git branch ratchet/t2-old && git branch keep-me`.cwd(repo).quiet();
  const state = join(repo, ".ratchet/state");
  mkdirSync(join(state, "tasks/T1"), { recursive: true });
  mkdirSync(join(state, "knowledge"), { recursive: true });
  for (const f of ["tasks/T1/task.json", "orchestrator.json", "log.jsonl", "merges.jsonl", "budget.json", "knowledge/note.md"]) writeFileSync(join(state, f), "{}");
  writeFileSync(join(repo, "ROADMAP.md"), "# plan");
  return repo;
}

test("reset lists what it removes, removes it, and keeps knowledge and the roadmap", async () => {
  const repo = await usedRepo();
  const plan = await resetPlan(repo);
  expect(plan.worktrees.map((w) => w.split("/").pop())).toEqual(["T1"]);
  expect(plan.branches.sort()).toEqual(["ratchet/t1-add-a", "ratchet/t2-old"]);
  expect(plan.files).toEqual([".ratchet/state/tasks", ".ratchet/state/worktrees", ".ratchet/state/orchestrator.json", ".ratchet/state/log.jsonl", ".ratchet/state/merges.jsonl", ".ratchet/state/budget.json"]);
  expect(describe(repo, plan).join("\n")).toContain(".ratchet/state/budget.json");
  expect(describe(repo, plan).join("\n")).toContain("local branch ratchet/t2-old");
  await reset(repo, plan);
  expect(isEmpty(await resetPlan(repo))).toBe(true);
  expect(existsSync(join(repo, ".ratchet/state/knowledge/note.md"))).toBe(true);
  expect(existsSync(join(repo, "ROADMAP.md"))).toBe(true);
  expect(await $`git branch --list keep-me`.cwd(repo).text()).toContain("keep-me");
  expect(await $`git worktree list`.cwd(repo).text()).not.toContain("worktrees/T1");
});

test("reset refuses while a Ratchet runs in the repo", async () => {
  const repo = await usedRepo();
  const other = Bun.spawn(["sleep", "30"]);
  try {
    writeFileSync(join(repo, ".ratchet/state/ratchet.pid"), String(other.pid));
    await expect(reset(repo, await resetPlan(repo))).rejects.toThrow(`Ratchet is running in this repo (pid ${other.pid})`);
    expect(existsSync(join(repo, ".ratchet/state/tasks"))).toBe(true);
  } finally { other.kill(); }
});

test("ratchet reset asks first: with no terminal and no --yes it removes nothing", async () => {
  const repo = await usedRepo();
  const r = await $`bun ${cli} reset < /dev/null`.cwd(repo).quiet().nothrow();
  expect(r.exitCode).toBe(1);
  expect(r.stdout.toString()).toContain("ratchet reset removes:");
  expect(r.stderr.toString()).toContain("ratchet reset --yes");
  expect(existsSync(join(repo, ".ratchet/state/tasks"))).toBe(true);
  const yes = await $`bun ${cli} reset --yes`.cwd(repo).quiet().nothrow();
  expect(yes.exitCode).toBe(0);
  expect(existsSync(join(repo, ".ratchet/state/tasks"))).toBe(false);
});
