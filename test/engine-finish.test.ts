// How a task ends: its worktree, branches, PR and temp folder are cleaned up.
import { expect, onTestFinished, spyOn, test } from "bun:test";
import { $ } from "bun";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { TaskQueue } from "../src/tasks/queue.ts";
import { type Task } from "../src/tasks/store.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import * as git from "../src/tasks/git.ts";
import * as sync from "../src/merge/sync.ts";
import type { Forge } from "../src/merge/forge.ts";
import { specMarkdown } from "./fixtures/stage.ts";
import { githubOrigin } from "./fixtures/origin.ts";
import { setUpEngine, until, offline, tempRepo, fakeAgents, harness, logged, ownFile } from "./fixtures/engine.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

setUpEngine();

test("dropping a blocked task says so and queues news for the orchestrator", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts"], verdict: "changes" }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  await h.engine.decide(h.cards[1]!.id, "reject");
  expect(h.notices).toContain("Stopped T1.");
  expect(h.updates.at(-1)).toBe("The user stopped T1 at review.");
  // Only the review stop woke the orchestrator. Your stop is queued news.
  expect(h.woke.map((w) => w.task)).toEqual(["T1"]);
});

test("sweep removes worktrees of tasks that finished earlier, and keeps their branches", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await $`git worktree add -b orbit/t9 .orbit/state/worktrees/T9`.cwd(repo).quiet();
  await h.store.save({
    id: "T9",
    title: "old",
    stage: "merge",
    status: "done",
    owned: [],
    worktree: join(repo, ".orbit/state/worktrees/T9"),
    branch: "orbit/t9",
  });
  await h.engine.sweep();
  // The worktree's own path, since the temp repo's random name can hold "T9" too.
  expect(await $`git worktree list`.cwd(repo).text()).not.toContain("worktrees/T9");
  expect(await $`git branch --list orbit/t9`.cwd(repo).text()).toContain("orbit/t9");
});

test("a finished task's dirty worktree is kept and logged, with no notice", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  const worktree = join(repo, ".orbit/state/worktrees/T9");
  await $`git worktree add -b orbit/t9 .orbit/state/worktrees/T9`.cwd(repo).quiet();
  await Bun.write(join(worktree, "left.txt"), "x");
  await h.store.save({
    id: "T9",
    title: "old",
    stage: "merge",
    status: "done",
    owned: [],
    worktree,
    branch: "orbit/t9",
  });
  const file = join(repo, "log.jsonl");
  initLog(repo, {}, file);
  try {
    await h.engine.sweep();
  } finally {
    stopLog();
  }
  expect(existsSync(worktree)).toBe(true);
  expect(h.notices).toEqual([]);
  const kept = (await Bun.file(file).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .find((l) => l.event === "worktree_kept");
  expect(kept).toMatchObject({ src: "engine", task: "T9", worktree });
});

type MergeHooks = { merged(t: Task, base: string, sha: string): Promise<void>; done(t: Task): Promise<void> };
const mergeHooks = (h: ReturnType<typeof harness>) => (h.engine as unknown as { mergeWork(): MergeHooks }).mergeWork();

async function finishedTask(
  repo: string,
  h: ReturnType<typeof harness>,
  n: number,
  status: Task["status"],
  dirty = false,
) {
  const worktree = join(repo, `.orbit/state/worktrees/T${n}`);
  await $`git worktree add -b orbit/t${n} ${worktree}`.cwd(repo).quiet();
  if (dirty) await Bun.write(join(worktree, "left.txt"), "x");
  const task: Task = { id: `T${n}`, title: "old", stage: "merge", status, owned: [], worktree, branch: `orbit/t${n}` };
  await h.store.save(task);
  return task;
}
const branches = async (repo: string) => (await $`git branch --list ${"orbit/t*"}`.cwd(repo).text()).trim();

test("sweep removes the worktrees of a dropped task and of one that merged in an earlier run, and keeps both branches", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  const dropped = await finishedTask(repo, h, 8, "dropped");
  const merged = await finishedTask(repo, h, 9, "done");
  await h.store.save({ ...merged, pr: "https://example.test/pull/9" });
  await h.engine.sweep();
  expect(existsSync(dropped.worktree ?? "")).toBe(false);
  expect(existsSync(merged.worktree ?? "")).toBe(false);
  const left = await branches(repo);
  expect(left).toContain("orbit/t8");
  expect(left).toContain("orbit/t9");
});

test("a merged task's local branch is deleted once its worktree is gone, and the task stays done", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  const task = await finishedTask(repo, h, 9, "done");
  await mergeHooks(h).merged(task, "main", "abc");
  expect(existsSync(task.worktree ?? "")).toBe(false);
  expect(await branches(repo)).toBe("");
  expect((await h.store.load("T9"))?.status).toBe("done");
});

test("a merged task whose branch can't be deleted logs branch_kept, sends no notice and stays done", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  // Uncommitted work keeps the worktree, so git won't delete its branch.
  const task = await finishedTask(repo, h, 9, "done", true);
  const file = join(repo, "log.jsonl");
  initLog(repo, {}, file);
  try {
    await mergeHooks(h).merged(task, "main", "abc");
  } finally {
    stopLog();
  }
  expect(await branches(repo)).toContain("orbit/t9");
  expect(h.notices.filter((n) => n.includes("branch"))).toEqual([]);
  expect((await h.store.load("T9"))?.status).toBe("done");
  const kept = (await Bun.file(file).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .find((l) => l.event === "branch_kept");
  expect(kept).toMatchObject({ src: "engine", task: "T9", branch: "orbit/t9" });
});

/** A bare origin that has orbit/t9 and orbit/shots, and a tracking ref here for each, plus one for a branch already gone. */
async function withOrigin(repo: string) {
  const remote = tempDir("orbit-origin-");
  await $`git branch -f orbit/shots HEAD && git clone -q --bare ${repo} ${remote} && git remote add origin ${remote} && git branch -D orbit/shots`
    .cwd(repo)
    .quiet();
  for (const b of ["orbit/t9", "orbit/shots", "orbit/stale"])
    await $`git update-ref ${"refs/remotes/origin/" + b} HEAD`.cwd(repo).quiet();
  return { remote, drop: () => $`git update-ref -d refs/heads/orbit/t9`.cwd(remote).quiet() };
}
const tracking = async (repo: string) =>
  (await $`git for-each-ref --format=%\(refname:lstrip=2\) refs/remotes`.cwd(repo).text()).trim().split("\n");
const hasTracking = (repo: string) => existsSync(join(repo, ".git/refs/remotes/origin/orbit/t9"));
const goneWaits = (h: ReturnType<typeof harness>, waits: number[]) => {
  (h.engine as unknown as { limits: { goneWaits: number[] } }).limits.goneWaits = waits;
};
/** Merges T9 with the log on, and returns the line that says why its origin/ entry was kept. */
async function mergedKeeping(repo: string, h: ReturnType<typeof harness>, task: Task) {
  const file = join(repo, "log.jsonl");
  initLog(repo, {}, file);
  try {
    await mergeHooks(h).merged(task, "main", "abc");
    // The entry is dropped in the background, so the merge can end before this is logged.
    await until(() => {
      flushLog();
      return readFileSync(file, "utf8").includes('"tracking_ref_kept"');
    });
  } finally {
    stopLog();
  }
  return (await Bun.file(file).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .find((l) => l.event === "tracking_ref_kept");
}

test("a merged task's origin/ entry goes once its branch is gone from origin, and no other one does", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  // Uncommitted work keeps the worktree and local branch. The origin/ entry goes all the same.
  const task = await finishedTask(repo, h, 9, "done", true);
  await (await withOrigin(repo)).drop();
  const config = await $`git config --local --list`.cwd(repo).text();
  await mergeHooks(h).merged(task, "main", "abc");
  await until(() => !hasTracking(repo));
  // The merge's own update of main fetches origin/main.
  expect(await tracking(repo)).toEqual(["origin/main", "origin/orbit/shots", "origin/orbit/stale"]);
  expect(await branches(repo)).toContain("orbit/t9");
  expect(await $`git config --local --list`.cwd(repo).text()).toBe(config);
});

test("a branch still on origin at the first check is checked again, and its origin/ entry goes once it has gone", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  const task = await finishedTask(repo, h, 9, "done");
  const origin = await withOrigin(repo);
  goneWaits(h, Array(500).fill(20));
  const asked = spyOn(git, "remoteHead");
  onTestFinished(() => asked.mockRestore());
  await mergeHooks(h).merged(task, "main", "abc");
  await until(() => asked.mock.calls.length > 1);
  expect(hasTracking(repo)).toBe(true);
  await origin.drop();
  await until(() => !hasTracking(repo));
});

test("a merged task's origin/ entry stays while its branch is on origin, or origin can't be reached", async () => {
  for (const [why, reachable] of [
    ["still on origin", true],
    ["couldn't ask origin", false],
  ] as const) {
    const repo = await tempRepo();
    const h = harness(repo, fakeAgents({ write: [] }));
    const task = await finishedTask(repo, h, 9, "done");
    const origin = await withOrigin(repo);
    if (!reachable) await $`rm -rf ${origin.remote}`.quiet();
    goneWaits(h, [1, 1]);
    expect(await mergedKeeping(repo, h, task)).toMatchObject({ task: "T9", why, branch: "orbit/t9" });
    expect(hasTracking(repo)).toBe(true);
    expect((await h.store.load("T9"))?.status).toBe("done");
  }
});

test("an origin/ entry that can't be removed is logged, sends no notice and leaves the task done", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  const task = await finishedTask(repo, h, 9, "done");
  await (await withOrigin(repo)).drop();
  await Bun.write(join(repo, ".git/refs/remotes/origin/orbit/t9.lock"), "");
  expect(await mergedKeeping(repo, h, task)).toMatchObject({ task: "T9", branch: "orbit/t9" });
  expect(h.notices.filter((n) => n.includes("orbit/t9"))).toEqual([]);
  expect((await h.store.load("T9"))?.status).toBe("done");
});

test("checking for a merged branch holds up neither the merge nor a reload, and quitting ends it", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  const task = await finishedTask(repo, h, 9, "done");
  const origin = await withOrigin(repo);
  goneWaits(h, [500, 500]);
  const asked = spyOn(git, "remoteHead");
  onTestFinished(() => asked.mockRestore());
  await mergeHooks(h).merged(task, "main", "abc");
  await h.engine.reload.drain();
  await until(() => asked.mock.calls.length === 1);
  // The branch goes only once the first check has its answer.
  await asked.mock.results[0]!.value;
  h.engine.reload.close();
  await origin.drop();
  await Bun.sleep(800);
  expect(asked.mock.calls.length).toBe(1);
  expect(hasTracking(repo)).toBe(true);
});

test("a done task left open for the user, and a dropped task, keep their local branch", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  // "Leave open" ends the task through work.done, not work.merged.
  await mergeHooks(h).done(await finishedTask(repo, h, 8, "done"));
  const dropped = await finishedTask(repo, h, 7, "dropped");
  await (h.engine as unknown as { cleanUp(t: Task): Promise<void> }).cleanUp(dropped);
  expect(existsSync(dropped.worktree ?? "")).toBe(false);
  const left = await branches(repo);
  expect(left).toContain("orbit/t8");
  expect(left).toContain("orbit/t7");
});

/** A task with a real worktree and branch, blocked, then given a PR in the given state. */
async function taskWithPr(state: string, closeError?: string) {
  const repo = await tempRepo();
  const calls: string[] = [];
  const thread: string[] = [];
  const forge: Forge = {
    ...offline,
    view: async () => {
      calls.push("view");
      return { state, checks: [] };
    },
    close: async (_cwd, pr, branch) => {
      calls.push(`close ${pr} ${branch}`);
      return closeError;
    },
  };
  const h = harness(repo, fakeAgents({ write: ["src/a.ts"], verdict: "changes" }), 3, undefined, {}, forge, thread);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  const task = (await h.store.load("T1"))!;
  await h.store.save({ ...task, pr: "https://example.test/pr/1" });
  return { ...h, repo, calls, thread, branch: task.branch!, worktree: task.worktree! };
}

const drops: [string, (h: Awaited<ReturnType<typeof taskWithPr>>) => Promise<unknown>][] = [
  ["drop_task", (h) => h.engine.dropTask("T1", "Not needed")],
  ["a spec reject", (h) => h.engine.decide("T1-spec-x", "reject")],
  ["a blocked reject", (h) => h.engine.decide("T1-blocked-x", "reject")],
  ["a review stop", (h) => h.engine.decide("T1-review-x", "reject")],
];

for (const [name, drop] of drops) {
  test(`${name} closes the task's open PR and keeps the local branch`, async () => {
    const h = await taskWithPr("OPEN");
    await drop(h);
    expect(h.calls).toEqual(["view", `close https://example.test/pr/1 ${h.branch}`]);
    expect((await h.store.load("T1"))?.status).toBe("dropped");
    expect(await $`git branch --list ${h.branch}`.cwd(h.repo).text()).toContain(h.branch);
    expect(h.thread.some((l) => l.includes("Dropped, but"))).toBe(false);
  });
}

test("dropping a task whose PR is merged or closed leaves it alone", async () => {
  for (const state of ["MERGED", "CLOSED"]) {
    const h = await taskWithPr(state);
    await h.engine.dropTask("T1", "Not needed");
    expect(h.calls).toEqual(["view"]);
  }
  // Two builds and reviews.
});

test("a failed close still drops the task, and says so in its thread", async () => {
  const h = await taskWithPr("OPEN", "couldn't close the PR: no network");
  await h.engine.dropTask("T1", "Not needed");
  expect((await h.store.load("T1"))?.status).toBe("dropped");
  expect(h.thread.filter((l) => l.includes("Dropped, but"))).toEqual([
    "T1: Dropped, but Orbit couldn't close the PR: no network",
  ]);
  expect(existsSync(h.worktree)).toBe(false);
});

test("dropping a task with no PR makes no forge call", async () => {
  const calls: string[] = [];
  const forge: Forge = {
    ...offline,
    view: async () => {
      calls.push("view");
      return undefined;
    },
    close: async () => {
      calls.push("close");
      return undefined;
    },
  };
  const h = harness(await tempRepo(), fakeAgents({ write: [] }), 3, undefined, {}, forge);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.specCard("T1");
  await h.engine.dropTask("T1", "Not needed");
  expect(calls).toEqual([]);
});

/** T1 and T2 queued with one worker. The queue has read both and waits for go to start T1. built: T1's build has ended. */
async function startingT1() {
  const repo = await tempRepo();
  const inner = fakeAgents({ write: ownFile });
  /** The task each session worked in, by its folder. */
  const sessions: string[] = [];
  const h = harness(
    repo,
    async (o) => {
      sessions.push(basename(o.cwd));
      return inner(o);
    },
    1,
  );
  for (const id of ["T1", "T2"]) {
    await h.store.save({ id, title: `Add ${id}`, stage: "build", status: "queued", owned: [`src/${id}.ts`] });
    await h.store.write(id, "spec.md", specMarkdown([`src/${id}.ts`], "x"));
  }
  const read = Promise.withResolvers<void>(),
    go = Promise.withResolvers<void>(),
    built = Promise.withResolvers<void>();
  const list = h.store.list.bind(h.store);
  h.store.list = async () => {
    h.store.list = list;
    const all = await list();
    read.resolve();
    await go.promise;
    return all;
  };
  const build = h.engine.build.bind(h.engine);
  h.engine.build = async (task, ...rest) => {
    await build(task, ...rest);
    if (task.id === "T1") built.resolve();
  };
  void h.engine.pump();
  await read.promise;
  return { ...h, repo, sessions, go, built };
}

test("a task dropped just as the queue starts it gets no worktree, branch, session or card", async () => {
  const h = await startingT1();
  await h.engine.dropTask("T1", "Not needed");
  h.go.resolve();
  await h.built.promise;
  expect(existsSync(join(h.repo, ".orbit/state/worktrees/T1"))).toBe(false);
  expect(await $`git branch --list ${"orbit/t1*"}`.cwd(h.repo).text()).toBe("");
  expect(h.sessions).not.toContain("T1");
  expect(h.cards.filter((c) => c.taskId === "T1")).toEqual([]);
  expect((await h.store.load("T1"))?.status).toBe("dropped");
  await h.reach("T2", "done");
});

test("a task dropped just as the queue starts it gives its worker slot to the next one", async () => {
  const h = await startingT1();
  // Only the drop's save, so no clean-up of its own can free the slot or move the queue on.
  await h.engine.moves.change((await h.store.load("T1"))!, { status: "dropped" });
  h.go.resolve();
  await h.built.promise;
  expect((h.engine as unknown as { taskQueue: TaskQueue }).taskQueue.hasSlot("T1")).toBe(false);
  await h.reach("T2", "done");
  expect(h.sessions).not.toContain("T1");
  expect((await h.store.load("T1"))?.status).toBe("dropped");
});

// What Orbit skips or works around is said where you'll see it, not just logged.

test("a failed fetch is said in the chat: once when the task starts, and once when its rebase is skipped", async () => {
  const repo = await tempRepo();
  await githubOrigin(repo, join(repo, "nowhere"));
  // Set at clone time, so the default branch is still known with origin out of reach.
  await $`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main`.cwd(repo).quiet();
  const forge: Forge = { ...offline, open: async () => "https://example.test/pr/1" };
  const h = harness(repo, fakeAgents({ write: ["src/a.ts"] }), 3, undefined, { advance: "auto" }, forge);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => h.notices.some((n) => n.includes("draft PR opened")));
  const started = h.notices.filter((n) => n.includes("started from your local"));
  expect(started).toEqual([
    expect.stringContaining("T1 started from your local main, because fetching origin/main failed."),
  ]);
  expect(h.notices.filter((n) => n.includes("rebased onto"))).toEqual([
    expect.stringContaining("T1's branch wasn't rebased onto origin/main"),
  ]);
});

test("a task in a repo with no remote starts from local HEAD without a notice", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: ["src/a.ts"] }), 3, undefined, { advance: "auto" });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => h.notices.some((n) => n.includes("T1 is done")));
  expect(h.notices.some((n) => n.includes("started from") || n.includes("rebased"))).toBe(false);
});

test("each reason local main wasn't updated after a merge is said once, and up to date is silent", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  const task: Task = { id: "T1", title: "a", stage: "merge", status: "done", owned: [] };
  const merged = () =>
    (h.engine as unknown as { postMerge(t: Task, base: string, sha: string): Promise<boolean> }).postMerge(
      task,
      "main",
      "abc",
    );
  const spy = spyOn(sync, "syncBase");
  try {
    const reasons: [sync.SkipReason, string][] = [
      ["fetch failed", "fetching origin/main failed"],
      ["other branch", "you're on another branch"],
      ["diverged", "commits origin doesn't"],
      ["merge failed", "couldn't apply the update"],
      ["no remote", "no origin remote"],
    ];
    for (const [skipped, says] of reasons) {
      h.notices.length = 0;
      spy.mockResolvedValue({ moved: false, skipped });
      await merged();
      expect(h.notices).toEqual([expect.stringContaining(says)]);
      expect(h.notices[0]).toContain("T1 merged, but local main wasn't updated");
      expect(h.notices[0]).toContain("git pull");
    }
    h.notices.length = 0;
    spy.mockResolvedValue({ moved: false });
    await merged();
    expect(h.notices).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});

test("a dropped task whose worktree is kept says where it is, once", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.specCard("T1");
  const worktree = join(repo, ".orbit/state/worktrees/T1");
  await $`git worktree add -b orbit/t1 ${worktree}`.cwd(repo).quiet();
  await Bun.write(join(worktree, "left.txt"), "x");
  await h.store.save({ ...(await h.store.load("T1"))!, worktree, branch: "orbit/t1" });
  await h.engine.dropTask("T1", "Not needed");
  expect(h.notices.filter((n) => n.includes("Kept T1's worktree"))).toEqual([expect.stringContaining(worktree)]);
});

test("a task's temp folder is a short path under /tmp, set by the repo and the task", () => {
  expect(git.taskTmp("/a/repo", "T1")).toMatch(/^\/tmp\/orbit-[0-9a-f]{8}-T1$/);
  expect(git.taskTmp("/a/repo", "T1")).toBe(git.taskTmp("/a/repo", "T1"));
  expect(git.taskTmp("/b/repo", "T1")).not.toBe(git.taskTmp("/a/repo", "T1"));
});

test("every session of a task gets TMPDIR at its folder, and the folder is gone once the task is done", async () => {
  const repo = await tempRepo();
  const seen: { role?: string; tmp?: string; existed: boolean }[] = [];
  const inner = fakeAgents({ write: ["src/a.ts"] });
  const h = harness(repo, async (o) => {
    seen.push({ role: o.role, tmp: o.env?.TMPDIR, existed: !!o.env?.TMPDIR && existsSync(o.env.TMPDIR) });
    return inner(o);
  });
  await h.engine.createTask({ title: "Add a", brief: "Make src/a.ts", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "done");
  const dir = git.taskTmp(repo, "T1");
  onTestFinished(() => git.removeTaskTmp(repo, "T1"));
  expect(seen.length).toBeGreaterThan(2);
  for (const s of seen) expect(s).toMatchObject({ tmp: dir, existed: true });
  expect(existsSync(dir)).toBe(false);
});

test("a task's temp folder is for this user only", async () => {
  const repo = await tempRepo();
  onTestFinished(() => git.removeTaskTmp(repo, "T1"));
  expect(statSync(git.makeTaskTmp(repo, "T1")).mode & 0o777).toBe(0o700);
});

test("a dropped task's temp folder is deleted, even with no worktree", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  onTestFinished(() => git.removeTaskTmp(repo, "T1"));
  await h.specCard("T1");
  const dir = git.taskTmp(repo, "T1");
  expect(existsSync(dir)).toBe(true);
  await h.engine.dropTask("T1", "Not needed");
  expect(existsSync(dir)).toBe(false);
});

test("a temp folder that can't be deleted is logged, and the worktree still goes", async () => {
  const repo = await tempRepo();
  initLog(repo, {});
  onTestFinished(stopLog);
  const h = harness(repo, fakeAgents({ write: [] }));
  const dir = git.taskTmp(repo, "T1");
  await Bun.write(join(dir, "locked/file"), "x");
  await $`chmod 000 ${join(dir, "locked")}`;
  onTestFinished(async () => {
    // The failed delete leaves it renamed. Unlocked, the next delete takes it.
    await $`chmod -R u+rwx ${dir}.old-*`.nothrow().quiet();
    await git.removeTaskTmp(repo, "T1");
  });
  const { path: worktree } = await git.addWorktree(repo, "T1", "old");
  await h.store.save({ id: "T1", title: "old", stage: "merge", status: "done", owned: [], worktree });
  await h.engine.sweep();
  // The delete runs in the background, so the sweep can end before it fails and is logged.
  await pollUntil(async () => (await logged(repo, "tmp_kept")).length > 0);
  expect(await logged(repo, "tmp_kept")).toMatchObject([{ task: "T1" }]);
  expect(existsSync(worktree)).toBe(false);
  expect((await h.store.load("T1"))!.worktree).toBeUndefined();
});

test("sweep deletes temp folders left by finished tasks", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  const dir = git.taskTmp(repo, "T9");
  onTestFinished(() => git.removeTaskTmp(repo, "T9"));
  await Bun.write(join(dir, "scratch.txt"), "x");
  await h.store.save({ id: "T9", title: "old", stage: "merge", status: "done", owned: [] });
  await h.engine.sweep();
  expect(existsSync(dir)).toBe(false);
});

/** A finished task whose worktree is dirty, swept by one Orbit after another. tries: how often git was asked to remove it. */
async function keptWorktree() {
  const repo = await tempRepo();
  const remove = spyOn(git, "removeWorktree");
  onTestFinished(() => remove.mockRestore());
  const task = await finishedTask(repo, harness(repo, fakeAgents({ write: [] })), 9, "done", true);
  const sweep = () => harness(repo, fakeAgents({ write: [] })).engine.sweep();
  return { repo, worktree: task.worktree!, sweep, tries: () => remove.mock.calls.length };
}

test("a worktree kept for its uncommitted changes isn't tried again while they're the same, and task.json is left alone", async () => {
  const k = await keptWorktree();
  const taskFile = join(k.repo, ".orbit/state/tasks/T9/task.json");
  const saved = statSync(taskFile).mtimeMs;
  expect(await k.sweep()).toEqual({ removed: 0, kept: 1 });
  expect(await k.sweep()).toEqual({ removed: 0, kept: 1 });
  expect(k.tries()).toBe(1);
  expect(existsSync(join(k.repo, ".orbit/state/tasks/T9/worktree-kept"))).toBe(true);
  expect(statSync(taskFile).mtimeMs).toBe(saved);
  // The same file with something else in it is a different change, but it's still not committed.
  await Bun.write(join(k.worktree, "left.txt"), "y");
  expect(await k.sweep()).toEqual({ removed: 0, kept: 1 });
  expect(k.tries()).toBe(2);
  expect(await Bun.file(join(k.worktree, "left.txt")).text()).toBe("y");
});

for (const [how, settle] of [
  ["deleted", (w: string) => $`rm left.txt`.cwd(w).quiet()],
  ["committed", (w: string) => $`git add -A && git commit -qm left`.cwd(w).quiet()],
] as const)
  test(`a kept worktree goes on the next start once its changes are ${how}`, async () => {
    const k = await keptWorktree();
    await k.sweep();
    await settle(k.worktree);
    expect(await k.sweep()).toEqual({ removed: 1, kept: 0 });
    expect(existsSync(k.worktree)).toBe(false);
    expect(existsSync(join(k.repo, ".orbit/state/tasks/T9/worktree-kept"))).toBe(false);
  });

test("the clear-up starts no more removals once Orbit is reloading or stopping, and a reload doesn't wait for it", async () => {
  for (const end of ["handOver", "closeAll"] as const) {
    const repo = await tempRepo();
    const h = harness(repo, fakeAgents({ write: [] }));
    await finishedTask(repo, h, 8, "done");
    await finishedTask(repo, h, 9, "done");
    const gate = Promise.withResolvers<void>();
    const first = Promise.withResolvers<void>();
    const asked: string[] = [];
    const remove = spyOn(git, "removeWorktree").mockImplementation(async (_, path) => {
      asked.push(path);
      first.resolve();
      await gate.promise;
      return true;
    });
    const sweeping = h.engine.sweep();
    await first.promise;
    await h.engine[end]();
    gate.resolve();
    await sweeping;
    remove.mockRestore();
    expect(asked).toHaveLength(1);
  }
});

test("the clear-up removes outside the queue that adding a worktree waits in", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await finishedTask(repo, h, 9, "done");
  const remove = spyOn(git, "removeWorktree");
  await h.engine.sweep();
  expect(remove.mock.calls.map((c) => c[2])).toEqual([{ aside: true }]);
  remove.mockRestore();
});
