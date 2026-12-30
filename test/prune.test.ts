import { expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { autoPrune, describe, prune, prunePlan } from "../src/commands/prune.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { pruneTasksAfterDays } from "../src/config/workflow.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

const cli = join(import.meta.dir, "../src/cli.ts");
const OLD = 40;

const age = (repo: string, id: string, days: number) => {
  const when = (Date.now() - days * 86_400_000) / 1000;
  utimesSync(join(repo, ".orbit/state/tasks", id, "task.json"), when, when);
};

async function repoWith(tasks: (Partial<Task> & { id: string; age?: number })[]) {
  const repo = tempDir("orbit-prune-");
  await initRepo(repo);
  const store = new TaskStore(repo);
  for (const { age: days = OLD, ...t } of tasks) {
    await store.save({ title: "Title " + t.id, stage: "build", status: "done", owned: [], ...t } as Task);
    age(repo, t.id, days);
  }
  return { repo, store };
}

test("prune plans only old done and dropped tasks, with their worktree and branch", async () => {
  const { repo, store } = await repoWith([
    { id: "T2", status: "dropped" },
    { id: "T3", status: "working" },
    { id: "T4", age: 1 },
  ]);
  const wt = join(repo, ".orbit/state/worktrees/T1");
  await $`git worktree add -q -b orbit/t1-a ${wt}`.cwd(repo).quiet();
  await store.save({
    id: "T1",
    title: "Title T1",
    stage: "build",
    status: "done",
    owned: [],
    branch: "orbit/t1-a",
    worktree: wt,
  } as Task);
  age(repo, "T1", OLD);
  const plan = await prunePlan(repo, 30);
  expect(plan.tasks.map((t) => t.id).sort()).toEqual(["T1", "T2"]);
  expect(plan.worktrees).toEqual([wt]);
  expect(plan.branches).toEqual(["orbit/t1-a"]);
  expect(describe(repo, plan).join("\n")).toContain("task T1 Title T1");
  await prune(repo, plan);
  expect(existsSync(join(repo, ".orbit/state/tasks/T1"))).toBe(false);
  expect(existsSync(join(repo, ".orbit/state/tasks/T2"))).toBe(false);
  expect(existsSync(wt)).toBe(false);
  expect(await $`git branch --list orbit/t1-a`.cwd(repo).text()).toBe("");
  expect(existsSync(join(repo, ".orbit/state/tasks/T3"))).toBe(true);
  expect(existsSync(join(repo, ".orbit/state/tasks/T4"))).toBe(true);
});

test("a task an unfinished task builds on is not pruned", async () => {
  const { repo } = await repoWith([
    { id: "T1" },
    { id: "T2", status: "queued", after: ["T1"], age: 1 },
    { id: "T3", status: "dropped" },
  ]);
  expect((await prunePlan(repo, 30)).tasks.map((t) => t.id)).toEqual(["T3"]);
  expect(await autoPrune(repo, 30)).toBe(1);
  expect(existsSync(join(repo, ".orbit/state/tasks/T1"))).toBe(true);
});

test("prune and auto-prune skip a task with an open warning", async () => {
  const { repo, store } = await repoWith([{ id: "T1" }]);
  store.saveWarning("T1", "`a.ts` is in a stash.");
  expect((await prunePlan(repo, 30)).tasks).toEqual([]);
  expect(await autoPrune(repo, 30)).toBe(0);
  store.saveWarning("T1", undefined);
  expect(await autoPrune(repo, 30)).toBe(1);
});

test("prune of a merged task whose branch is already gone removes the task and worktree with no branch line", async () => {
  const { repo, store } = await repoWith([]);
  const wt = join(repo, ".orbit/state/worktrees/T1");
  // What a merge leaves: the branch deleted, so the task names one that no longer exists.
  await $`git worktree add -q --detach ${wt}`.cwd(repo).quiet();
  await store.save({
    id: "T1",
    title: "Title T1",
    stage: "merge",
    status: "done",
    owned: [],
    branch: "orbit/t1-a",
    worktree: wt,
  } as Task);
  age(repo, "T1", OLD);
  const plan = await prunePlan(repo, 30);
  expect(plan.branches).toEqual([]);
  const out = await prune(repo, plan);
  expect(out.join("\n")).not.toContain("branch");
  expect(out).toContain("Deleted task T1");
  expect(existsSync(wt)).toBe(false);
  expect(existsSync(join(repo, ".orbit/state/tasks/T1"))).toBe(false);
});

test("autoPrune with 0 days removes nothing", async () => {
  const { repo } = await repoWith([{ id: "T1" }]);
  expect(await autoPrune(repo, 0)).toBe(0);
  expect(existsSync(join(repo, ".orbit/state/tasks/T1"))).toBe(true);
});

test("pruned IDs are never reused", async () => {
  const { repo, store } = await repoWith([{ id: "T1" }, { id: "T2" }]);
  expect(await autoPrune(repo, 30)).toBe(2);
  expect(await store.nextId()).toBe("T3");
  expect(await new TaskStore(repo).nextId()).toBe("T4");
});

test("pruneTasksAfterDays reads the personal config: default 30, 0 is off, junk is unset", () => {
  const home = (v: unknown) => {
    const h = tempDir("orbit-home-");
    mkdirSync(join(h, ".config/orbit"), { recursive: true });
    writeFileSync(
      join(h, ".config/orbit/config.json"),
      JSON.stringify(v === undefined ? {} : { pruneTasksAfterDays: v }),
    );
    return h;
  };
  expect(pruneTasksAfterDays(home(undefined))).toBe(30);
  expect(pruneTasksAfterDays(home(7))).toBe(7);
  expect(pruneTasksAfterDays(home(0))).toBe(0);
  expect(pruneTasksAfterDays(home(-1))).toBe(30);
  expect(pruneTasksAfterDays(home(1.5))).toBe(30);
  expect(pruneTasksAfterDays(home("9"))).toBe(30);
});

test("orbit prune: no terminal and no --yes removes nothing; --yes removes; nothing says so", async () => {
  const { repo } = await repoWith([{ id: "T1" }]);
  const ask = await $`bun ${cli} prune < /dev/null`.cwd(repo).quiet().nothrow();
  expect(ask.exitCode).toBe(1);
  expect(ask.stdout.toString()).toContain("task T1 Title T1");
  expect(ask.stderr.toString()).toContain("orbit prune --yes");
  expect(existsSync(join(repo, ".orbit/state/tasks/T1"))).toBe(true);
  const yes = await $`bun ${cli} prune --yes`.cwd(repo).quiet().nothrow();
  expect(yes.exitCode).toBe(0);
  expect(existsSync(join(repo, ".orbit/state/tasks/T1"))).toBe(false);
  const none = await $`bun ${cli} prune --yes`.cwd(repo).quiet().nothrow();
  expect(none.exitCode).toBe(0);
  expect(none.stdout.toString()).toContain("Nothing to prune");
});

test("orbit prune --days sets the age", async () => {
  const { repo } = await repoWith([{ id: "T1", age: 10 }]);
  // An empty HOME, so your own pruneTasksAfterDays can't change the default this checks.
  const env = { ...process.env, HOME: tempDir("orbit-home-") };
  expect((await $`bun ${cli} prune --yes`.cwd(repo).env(env).quiet().nothrow()).stdout.toString()).toContain(
    "Nothing to prune",
  );
  await $`bun ${cli} prune --days 5 --yes`.cwd(repo).quiet();
  expect(existsSync(join(repo, ".orbit/state/tasks/T1"))).toBe(false);
});

test("orbit prune refuses while Orbit runs in the repo", async () => {
  const { repo } = await repoWith([{ id: "T1" }]);
  const other = Bun.spawn(["sleep", "30"]);
  try {
    writeFileSync(join(repo, ".orbit/state/orbit.pid"), String(other.pid));
    const r = await $`bun ${cli} prune --yes`.cwd(repo).quiet().nothrow();
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain(`Orbit is running in this repo (pid ${other.pid})`);
    expect(existsSync(join(repo, ".orbit/state/tasks/T1"))).toBe(true);
  } finally {
    other.kill();
  }
});
