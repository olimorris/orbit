// Which task starts next: after tasks, priorities, shared paths and free workers.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { overlaps } from "../src/tasks/engine.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { defaultMerge } from "../src/merge/gate.ts";
import { halt, lift } from "../src/halt/state.ts";
import { decidePermission, tokensOf } from "../src/acp/session.ts";
import { setUpQueue, tmp, repoWith, until, fakeForge, harness, gate } from "./fixtures/queue.ts";

setUpQueue();

// Approving past failed checks commits before the PR.

test("opening a PR past failed checks commits the worker's changes first", async () => {
  const repo = await repoWith();
  const h = harness(
    repo,
    {},
    { workflow: { done: { checks: ["! test -f T1.txt"], criteria: [], docsToKeepCurrent: [] } } },
  );
  const t = await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  await until(() => h.cards.some((c) => c.id.includes("-review-")));
  const saved = (await h.store.load(t.id))!;
  expect(saved.note).toContain("Checks still fail");
  expect(saved.rounds).toBe(2);
  expect(await $`git rev-list --count main..${saved.branch}`.cwd(repo).text()).toBe("0\n");
  await h.engine.decide(h.cards.find((c) => c.id.includes("-review-"))!.id, "approve");
  await until(() => h.status(t.id) === "done");
  expect(await $`git show ${saved.branch}:T1.txt`.cwd(repo).text()).toBe("x\n");
});

// A task built on another opens against the base branch once the parent merged.

async function parentAndChild(parentMerged: boolean) {
  const repo = await repoWith(true);
  const f = fakeForge();
  const h = harness(repo, {}, { forge: f.forge });
  await h.engine.createTask({ title: "Parent", brief: "a", owned: ["T1.txt"] });
  await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-")));
  // The PR waits on the user (maxRisk none). They leave it open, so T1 is done.
  await h.engine.decide(h.cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "reject");
  const t1 = (await h.store.load("T1"))!;
  if (parentMerged) {
    // GitHub squash-merges it: main gets T1's work as a new commit, and the branch goes.
    await $`git merge -q --squash ${t1.branch} && git commit -qm "feat: parent" && git push -q origin main`
      .cwd(repo)
      .quiet();
    f.merged.add(t1.pr!);
  }
  await h.engine.createTask({ title: "Child", brief: "b", owned: ["T2.txt"], after: ["T1"] });
  await until(() => h.cards.some((c) => c.id.startsWith("T2-")));
  return { repo, f, h, t1 };
}

test("a task built on a merged parent opens its PR against main, with only its own commit", async () => {
  const { repo, f, h } = await parentAndChild(true);
  const t2 = (await h.store.load("T2"))!;
  expect(t2.status).not.toBe("blocked");
  expect(f.opened.find((o) => o.branch === t2.branch)?.base).toBe("main");
  expect(t2.prBase).toBe("main");
  await $`git fetch -q origin main`.cwd(repo).quiet();
  expect((await $`git rev-list origin/main..${t2.branch}`.cwd(repo).text()).trim().split("\n").length).toBe(1);
  expect(await $`git show ${t2.branch}:T1.txt`.cwd(repo).text()).toBe("x\n");
});

test("a task built on a parent whose PR is still open stacks on the parent's branch", async () => {
  const { f, h, t1 } = await parentAndChild(false);
  const t2 = (await h.store.load("T2"))!;
  expect(f.opened.find((o) => o.branch === t2.branch)?.base).toBe(t1.branch);
});

// Only building and reviewing hold a slot and paths.

test("a task waiting on CI at merge gives its paths to the next task", async () => {
  const repo = await repoWith(true);
  const f = fakeForge({ pending: true });
  const h = harness(
    repo,
    {},
    {
      forge: f.forge,
      workflow: { merge: { ...defaultMerge, maxRisk: "low" } },
      checkWait: { total: 60_000, every: 25 },
    },
  );
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt", "x"] });
  await until(() => h.tasks.get("T1")?.stage === "merge");
  await h.engine.createTask({ title: "b", brief: "b", owned: ["T2.txt", "x"] });
  await until(() => h.tasks.get("T2")?.stage === "merge");
  expect(h.tasks.get("T1")).toMatchObject({ stage: "merge", status: "working" });
});

test("a blocked task never holds the queue", async () => {
  const repo = await repoWith();
  const h = harness(
    repo,
    {
      work: async ({ task }) => {
        if (task === "T1") throw new Error("worker crashed");
      },
    },
    { workers: 1 },
  );
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt", "x"] });
  await until(() => h.status("T1") === "blocked");
  await h.engine.createTask({ title: "b", brief: "b", owned: ["T2.txt", "x"] });
  await until(() => h.status("T2") === "done");
});

// prioritise puts a queued task first.

test("a prioritised task starts before other ready tasks, and keeps its place after a restart", async () => {
  const repo = await repoWith();
  const t1 = gate();
  const h = harness(repo, { hold: { T1: t1.p } }, { workers: 1 });
  // T1 takes the one worker first. Its spec could otherwise finish after T2's, and T2 would run and finish unqueued.
  // "working" alone isn't enough: a task is also "working" while its spec is drafted.
  await h.engine.createTask({ title: "t1", brief: "b", owned: ["T1.txt"] });
  await until(() => h.tasks.get("T1")?.stage === "build" && h.status("T1") === "working");
  for (const n of [2, 3]) await h.engine.createTask({ title: "t" + n, brief: "b", owned: [`T${n}.txt`] });
  await until(() => h.status("T2") === "queued" && h.status("T3") === "queued");
  await h.engine.prioritise("T3");
  expect((await h.store.load("T3"))!.priority).toBeGreaterThan(0);
  // A fresh engine reads the same task files, as after a restart.
  const again = harness(repo, {}, { workers: 1 });
  expect((await again.store.load("T3"))!.priority).toBeGreaterThan(0);
  t1.open();
  await until(() => h.status("T2") === "done" && h.status("T3") === "done");
  const order = h.seen.filter((s) => s.role === "worker").map((s) => s.task);
  expect(order).toEqual(["T1", "T3", "T2"]);
});

test("a priority set while the queue is being read isn't lost", async () => {
  const repo = await repoWith();
  const t1 = gate();
  const h = harness(repo, { hold: { T1: t1.p } }, { workers: 1 });
  await h.engine.createTask({ title: "t1", brief: "b", owned: ["T1.txt"] });
  await until(() => h.tasks.get("T1")?.stage === "build" && h.status("T1") === "working");
  // The queue has read T2 and is about to save its "Waiting for" note on that copy.
  const read = gate();
  const list = h.store.list.bind(h.store);
  let reading = false;
  h.store.list = async () => {
    const all = await list();
    if (all.some((t) => t.id === "T2" && t.status === "queued" && !t.note)) {
      reading = true;
      await read.p;
    }
    return all;
  };
  await h.engine.createTask({ title: "t2", brief: "b", owned: ["T2.txt"] });
  await until(() => reading);
  const done = h.engine.prioritise("T2");
  await Bun.sleep(100);
  read.open();
  await done;
  const saved = (await h.store.load("T2"))!;
  expect(saved.priority).toBeGreaterThan(0);
  expect(saved.note).toContain("Waiting for a free worker");
  t1.open();
  await until(() => h.status("T2") === "done");
});

test("a task prioritised while the queue is under way is saved at once, and one the queue starts meanwhile stays working", async () => {
  const repo = await repoWith();
  const t1 = gate(),
    read = gate(),
    chosen = gate();
  const h = harness(repo, { hold: { T1: t1.p } }, { workers: 2 });
  // The queue has read T1, and hasn't started it yet.
  const list = h.store.list.bind(h.store);
  let reading = false;
  h.store.list = async () => {
    const all = await list();
    if (!reading && all.some((t) => t.id === "T1" && t.status === "queued")) {
      reading = true;
      await read.p;
    }
    return all;
  };
  await h.engine.createTask({ title: "t1", brief: "b", owned: ["T1.txt"] });
  await until(() => reading);
  await h.store.save({ id: "T2", title: "t2", stage: "build", status: "blocked", owned: ["T2.txt"] });
  const other = h.engine.prioritise("T2");
  await until(() => !!h.store.current("T2")!.priority);
  // This one read T1 while it was queued, and saves once it's working.
  const event = h.store.event.bind(h.store);
  let choosing = false;
  h.store.event = async (id, e) => {
    if (id === "T1" && e.type === "choice") {
      choosing = true;
      await chosen.p;
    }
    await event(id, e);
  };
  const done = h.engine.prioritise("T1");
  await until(() => choosing);
  read.open();
  await until(() => h.store.current("T1")!.status === "working");
  chosen.open();
  await Promise.all([done, other]);
  expect(h.store.current("T1")).toMatchObject({ stage: "build", status: "working", priority: expect.any(Number) });
  t1.open();
  await until(() => h.status("T1") === "done");
});

test("the queue's note doesn't land on a task that left the queue after it was read", async () => {
  const repo = await repoWith();
  const t1 = gate(),
    read = gate();
  const h = harness(repo, { hold: { T1: t1.p } }, { workers: 1 });
  await h.engine.createTask({ title: "t1", brief: "b", owned: ["T1.txt"] });
  await until(() => h.tasks.get("T1")?.stage === "build" && h.status("T1") === "working");
  await h.store.save({ id: "T2", title: "t2", stage: "build", status: "queued", owned: ["T2.txt"] });
  const list = h.store.list.bind(h.store);
  let reading = false;
  h.store.list = async () => {
    const all = await list();
    if (!reading) {
      reading = true;
      await read.p;
    }
    return all;
  };
  const pumped = h.engine.pump();
  await until(() => reading);
  await h.engine.moves.block((await h.store.load("T2"))!, "No disk");
  read.open();
  await pumped;
  expect(h.store.current("T2")).toMatchObject({ status: "blocked", note: "No disk" });
  t1.open();
  await until(() => h.status("T1") === "done");
});

test("a task behind a prioritised one doesn't take the paths it's waiting for", async () => {
  const repo = await repoWith();
  const t1 = gate();
  const h = harness(repo, { hold: { T1: t1.p } }, { workers: 3 });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt", "a"] });
  await until(() => h.tasks.get("T1")?.stage === "build" && h.status("T1") === "working");
  // T2 needs a (held by T1) and b. T3 needs only b.
  await h.engine.createTask({ title: "b", brief: "b", owned: ["T2.txt", "a", "b"] });
  await until(() => h.status("T2") === "queued");
  await h.engine.prioritise("T2");
  await h.engine.createTask({ title: "c", brief: "c", owned: ["T3.txt", "b"] });
  await until(() => h.tasks.get("T3")?.note?.includes("first in line") ?? false);
  t1.open();
  await until(() => ["T1", "T2", "T3"].every((id) => h.status(id) === "done"));
  const order = h.seen.filter((s) => s.role === "worker").map((s) => s.task);
  expect(order.indexOf("T2")).toBeLessThan(order.indexOf("T3"));
});

test("a task prioritised while its spec is drafted starts before other ready tasks", async () => {
  const repo = await repoWith();
  const t1 = gate();
  const spec = gate();
  let drafting = false;
  const h = harness(
    repo,
    {
      hold: { T1: t1.p },
      drafting: (task) => {
        if (task === "T3") {
          drafting = true;
          return spec.p;
        }
      },
    },
    { workers: 1 },
  );
  await h.engine.createTask({ title: "t1", brief: "b", owned: ["T1.txt"] });
  await until(() => h.tasks.get("T1")?.stage === "build" && h.status("T1") === "working");
  await h.engine.createTask({ title: "t2", brief: "b", owned: ["T2.txt"] });
  await until(() => h.status("T2") === "queued");
  await h.engine.createTask({ title: "t3", brief: "b", owned: ["T3.txt"] });
  await until(() => drafting);
  await h.engine.prioritise("T3");
  const { stage, priority } = (await h.store.load("T3"))!;
  expect(stage).toBe("spec");
  expect(priority).toBeGreaterThan(0);
  spec.open();
  await until(() => h.status("T3") === "queued");
  expect((await h.store.load("T3"))!.priority).toBe(priority);
  t1.open();
  await until(() => h.status("T2") === "done" && h.status("T3") === "done");
  const order = h.seen.filter((s) => s.role === "worker").map((s) => s.task);
  expect(order).toEqual(["T1", "T3", "T2"]);
});

test("prioritise refuses a task that's finished or unknown", async () => {
  const repo = await repoWith();
  const h = harness(repo, {});
  await expect(h.engine.prioritise("T9")).rejects.toThrow("no task T9");
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt"] });
  await until(() => h.status("T1") === "done");
  await expect(h.engine.prioritise("T1")).rejects.toThrow("already done");
});

// workers.startOverlappingTasks: a worker that would sit idle takes a task that shares paths with a running one.

const workersOf = (h: ReturnType<typeof harness>) => h.seen.filter((s) => s.role === "worker").map((s) => s.task);
const building = (h: ReturnType<typeof harness>, id: string) => until(() => workersOf(h).includes(id));
const queuedUp = (h: ReturnType<typeof harness>, ...ids: string[]) =>
  until(() => ids.every((id) => h.status(id) === "queued" && !!h.tasks.get(id)?.note));

test("with startOverlappingTasks, a free worker takes a task that shares paths with a running one, and nobody is asked", async () => {
  const repo = await repoWith();
  const t1 = gate();
  const h = harness(repo, { hold: { T1: t1.p } }, { startOverlappingTasks: true });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt", "x"] });
  await building(h, "T1");
  await h.engine.createTask({ title: "b", brief: "b", owned: ["T2.txt", "x"] });
  await building(h, "T2");
  expect(h.tasks.get("T1")).toMatchObject({ stage: "build", status: "working" });
  expect(h.cards).toEqual([]);
  expect(h.notes.filter((n) => n.includes("Waiting for"))).toEqual([]);
  t1.open();
  await until(() => h.status("T1") === "done" && h.status("T2") === "done");
});

test("with startOverlappingTasks, a task that shares no paths takes the one free worker before a prioritised one that does", async () => {
  const repo = await repoWith();
  const [t1, t2, t4] = [gate(), gate(), gate()];
  const h = harness(repo, { hold: { T1: t1.p, T2: t2.p, T4: t4.p } }, { workers: 2, startOverlappingTasks: true });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt", "x"] });
  await h.engine.createTask({ title: "b", brief: "b", owned: ["T2.txt"] });
  await until(() => ["T1", "T2"].every((id) => workersOf(h).includes(id)));
  await h.engine.createTask({ title: "c", brief: "c", owned: ["T3.txt", "x"] });
  await queuedUp(h, "T3");
  await h.engine.createTask({ title: "d", brief: "d", owned: ["T4.txt"] });
  await queuedUp(h, "T4");
  await h.engine.prioritise("T3");
  t2.open();
  await building(h, "T4");
  expect(workersOf(h)).not.toContain("T3");
  await until(() => h.status("T2") === "done");
  expect((await h.store.load("T3"))!).toMatchObject({
    status: "queued",
    note: "Waiting for a free worker. 2 are busy.",
  });
  // T1 still holds x when T4's worker comes free.
  t4.open();
  await building(h, "T3");
  expect(h.status("T1")).toBe("working");
  t1.open();
  await until(() => ["T1", "T3", "T4"].every((id) => h.status(id) === "done"));
  expect(h.notes.filter((n) => n.includes("same paths"))).toEqual([]);
});

test("with startOverlappingTasks, the prioritised one of two tasks that share paths gets the next free worker", async () => {
  const repo = await repoWith();
  const [t1, t2, t4] = [gate(), gate(), gate()];
  const h = harness(repo, { hold: { T1: t1.p, T2: t2.p, T4: t4.p } }, { workers: 2, startOverlappingTasks: true });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt", "x"] });
  await h.engine.createTask({ title: "b", brief: "b", owned: ["T2.txt"] });
  await until(() => ["T1", "T2"].every((id) => workersOf(h).includes(id)));
  for (const n of [3, 4]) {
    await h.engine.createTask({ title: "t" + n, brief: "b", owned: [`T${n}.txt`, "x"] });
    await queuedUp(h, "T" + n);
  }
  await h.engine.prioritise("T4");
  t2.open();
  await building(h, "T4");
  expect(workersOf(h)).not.toContain("T3");
  expect(h.status("T1")).toBe("working");
  t1.open();
  t4.open();
  await until(() => ["T1", "T3", "T4"].every((id) => h.status(id) === "done"));
});

test("with startOverlappingTasks, a task still waits for its after tasks, halt and the budget", async () => {
  const repo = await repoWith();
  const t1 = gate();
  const budget = { totalTokens: 1_000_000 };
  const h = harness(repo, { hold: { T1: t1.p } }, { startOverlappingTasks: true, budget });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt", "x"] });
  await building(h, "T1");
  await h.engine.createTask({ title: "b", brief: "b", owned: ["T2.txt", "x"], after: ["T1"] });
  await queuedUp(h, "T2");
  expect(h.tasks.get("T2")!.note).toBe("Waiting for T1 to finish.");
  await h.store.save({ id: "T3", title: "c", stage: "build", status: "queued", owned: ["T3.txt", "x"] });
  halt(repo);
  expect(await h.engine.pump("T3")).toBe(false);
  expect(h.tasks.get("T3")!.note).toContain("orbit halt is on");
  lift(repo);
  budget.totalTokens = 0;
  expect(await h.engine.pump("T3")).toBe(false);
  expect(h.tasks.get("T3")!.note).toBe("Waiting: the run's token budget is spent.");
  budget.totalTokens = 1_000_000;
  expect(await h.engine.pump("T3")).toBe(true);
  await building(h, "T3");
  expect(workersOf(h)).toEqual(["T1", "T3"]);
  t1.open();
  await until(() => ["T1", "T2", "T3"].every((id) => h.status(id) === "done"));
});

test("two tasks that change the same file at once: the later one's worker resolves the conflict, and the checks run again before its PR", async () => {
  const repo = await repoWith(true);
  const [t1, t2] = [gate(), gate()];
  const ran = join(await tmp(), "checks.log");
  const f = fakeForge();
  // What the checks had seen when each PR opened.
  const atOpen: string[] = [];
  const open = f.forge.open.bind(f.forge);
  f.forge.open = async (...args) => {
    atOpen.push(await Bun.file(ran).text());
    return open(...args);
  };
  const h = harness(
    repo,
    {
      hold: { T1: t1.p, T2: t2.p },
      work: async ({ task, prompt, cwd }) => {
        await Bun.write(
          join(cwd, "README.md"),
          prompt.includes("Orbit is rebasing") ? "one\ntwo\n" : task === "T1" ? "one\n" : "two\n",
        );
      },
    },
    {
      startOverlappingTasks: true,
      forge: f.forge,
      workflow: {
        done: { checks: [`(tr '\\n' ' ' < README.md; echo) >> ${ran}`], criteria: [], docsToKeepCurrent: [] },
      },
    },
  );
  await h.engine.createTask({ title: "One", brief: "a", owned: ["README.md"] });
  await h.engine.createTask({ title: "Two", brief: "b", owned: ["README.md"] });
  // Both workers are held mid-turn, so both being there means they build at once.
  await until(() => ["T1", "T2"].every((id) => workersOf(h).includes(id)));
  t1.open();
  await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-")));
  await $`git merge -q --squash ${(await h.store.load("T1"))!.branch} && git commit -qm "feat: one" && git push -q origin main`
    .cwd(repo)
    .quiet();
  t2.open();
  await until(() => h.cards.some((c) => c.id.startsWith("T2-")));
  const saved = (await h.store.load("T2"))!;
  expect(saved.status).not.toBe("blocked");
  const prompts = h.seen.filter((s) => s.role === "worker" && s.task === "T2").flatMap((s) => s.prompts);
  expect(prompts.filter((p) => p.includes("conflict markers: README.md")).length).toBe(1);
  expect(await $`git show ${saved.branch}:README.md`.cwd(repo).text()).toBe("one\ntwo\n");
  expect(f.opened.map((o) => o.branch)).toEqual([(await h.store.load("T1"))!.branch!, saved.branch!]);
  // T2's checks ran on its own work, then on the resolved file, before its PR opened.
  expect(
    atOpen[1]!
      .trim()
      .split("\n")
      .map((l) => l.trim()),
  ).toEqual(["one", "two", "one two"]);
});

// Review rounds.

test("a re-review resumes each reviewer's session and sends only what changed", async () => {
  const repo = await repoWith();
  let round = 0;
  const h = harness(repo, {
    verdict: (_t, n) => (n === 0 ? "changes" : "approve"),
    work: async ({ cwd }) => {
      await Bun.write(join(cwd, "T1.txt"), `round ${round++}\n`);
    },
  });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt"] });
  await until(() => h.status("T1") === "done");
  const reviewers = h.seen.filter((s) => s.role === "reviewer");
  expect(reviewers.length).toBe(2);
  for (const r of reviewers) {
    expect(r.prompts.length).toBe(2);
    expect(r.prompts[0]).toContain("## Spec");
    expect(r.prompts[1]).toStartWith("The worker changed the branch since your last verdict.");
    expect(r.prompts[1]).not.toContain("## Spec");
    expect(r.prompts[1]).toContain("+round 1");
    expect(r.prompts[1]).not.toContain("+round 0");
  }
});

test("the review cap holds across send-backs, so a task can't loop", async () => {
  const repo = await repoWith(true);
  const h = harness(repo, { verdict: () => "changes" });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt"] });
  await until(() => h.status("T1") === "needs-you");
  const reviews = () => h.seen.filter((s) => s.role === "reviewer").reduce((n, s) => n + s.prompts.length, 0) / 2;
  // The default maxReviews is 3, and the fix rounds ran out with it.
  expect(reviews()).toBe(3);
  await h.engine.sendBack("T1", "Try again.");
  // The send-back gets one worker turn and no fourth review: the PR opens for you.
  await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-")));
  expect(reviews()).toBe(3);
  expect((await h.store.load("T1"))!).toMatchObject({ rounds: 2, sentBack: 1, reviews: 3 });
});

test("thought tokens aren't counted twice when output already includes them", () => {
  // Codex and Claude: totalTokens is input + output + cache, so thinking is inside output.
  expect(
    tokensOf({
      totalTokens: 1100,
      inputTokens: 100,
      outputTokens: 500,
      cachedReadTokens: 400,
      cachedWriteTokens: 100,
      thoughtTokens: 300,
    }),
  ).toEqual({ input: 100, output: 500, cacheRead: 400, cacheWrite: 100 });
  // An agent whose total counts thinking on top of output.
  expect(
    tokensOf({
      totalTokens: 1400,
      inputTokens: 100,
      outputTokens: 500,
      cachedReadTokens: 400,
      cachedWriteTokens: 100,
      thoughtTokens: 300,
    }),
  ).toEqual({ input: 100, output: 800, cacheRead: 400, cacheWrite: 100 });
});

test("a refused command declines rather than cancelling the turn", () => {
  const options = [
    { kind: "allow_once", optionId: "allow_once" },
    { kind: "reject_once", optionId: "cancel" },
    { kind: "reject_once", optionId: "decline" },
  ];
  const d = decidePermission(
    { title: "Run command?", subject: { type: "command", command: "bun test" }, options },
    true,
  );
  expect(d.outcome).toEqual({ outcome: "selected", optionId: "decline" });
  for (const tool of ["ask_user", "close_question"])
    expect(
      decidePermission(
        { title: `mcp__orbit__${tool}`, subject: { type: "tool_call", toolCall: { kind: "other" } }, options },
        true,
      ),
    ).toEqual(
      decidePermission({ title: "Read", subject: { type: "tool_call", toolCall: { kind: "read" } }, options }, true),
    );
  const only = decidePermission(
    { title: "Edit", subject: { type: "tool_call", toolCall: { kind: "edit" } }, options: options.slice(0, 2) },
    true,
  );
  expect(only.outcome).toEqual({ outcome: "selected", optionId: "cancel" });
});

// Shared docs.

test("tasks that share only GLOSSARY.md run at once", () => {
  expect(overlaps(["src/a.ts", "GLOSSARY.md"], ["src/b.ts", "GLOSSARY.md"], defaultWorkflow.sharedDocs)).toBe(false);
  expect(overlaps(["src/a.ts", "GLOSSARY.md"], ["src/a.ts"], ["GLOSSARY.md"])).toBe(true);
  expect(overlaps(["src/a.ts", "docs/GLOSSARY.md"], ["src/b.ts", "docs/GLOSSARY.md"], ["docs/GLOSSARY.md"])).toBe(
    false,
  );
  expect(overlaps(["GLOSSARY.md"], ["GLOSSARY.md"])).toBe(true);
});

const bothOwn = (path: string, sharedDocs: string[]) => overlaps([path], [path], sharedDocs);

test.each([
  ["docs/guide/*", "docs/guide/configuration.md"],
  ["docs/guide/*", "docs/guide/*"],
  ["docs/guide/*", "docs/guide/*.md"],
  ["./docs/guide/*", "./docs/guide/configuration.md"],
  ["docs/guide/**", "docs/guide/a/b.md"],
  ["docs/guide/**", "docs/guide/**"],
  ["docs/guide/**", "docs/guide"],
  ["docs/guide/**", "docs/guide/"],
  ["docs/guide/**", "docs/guide/a/**"],
  ["docs/guide/**", "docs/guide/**/*.md"],
  ["docs/guide/**", "docs/guide/*"],
])("with %s shared, two tasks that both own %s run at once", (shared, owned) => {
  expect(bothOwn(owned, [shared])).toBe(false);
});

test.each([
  ["docs/guide/*", "docs"],
  ["docs/guide/*", "docs/**"],
  ["docs/guide/**", "docs"],
  ["docs/guide/**", "docs/**"],
  ["docs/guide/*", "docs/guide"],
  ["docs/guide/*", "docs/guide/**"],
  ["docs/guide/*", "docs/guide/a/b.md"],
  ["docs/guide/*.md", "docs/guide/*"],
  ["docs/guide/**/*.md", "docs/guide/**"],
  // `docs/guide**` also matches docs/guides.md.
  ["docs/guide/**", "docs/guide**"],
  // `?` matches one character, and `*` any number.
  ["docs/guide/?.md", "docs/guide/*.md"],
  ["docs/?/*", "docs/*/*"],
  ["*", "."],
])("with %s shared, two tasks that both own %s still overlap", (shared, owned) => {
  expect(bothOwn(owned, [shared])).toBe(true);
});

const folderForms = ["docs/guide", "docs/guide/", "docs/guide/**"];

test.each(folderForms)("a folder owned as %s clashes with every form of itself and with what's in it", (owned) => {
  for (const other of [...folderForms, "docs/guide/a.ts", "docs/guide/b/**"]) {
    expect([other, overlaps([owned], [other])]).toEqual([other, true]);
    expect([other, overlaps([other], [owned])]).toEqual([other, true]);
  }
  expect(overlaps([owned], ["docs/guides/a.ts"])).toBe(false);
  expect(overlaps(["docs/guides/a.ts"], [owned])).toBe(false);
});

test.each(folderForms)("a shared folder covers one owned as %s, and a shared docs/guide/* doesn't", (owned) => {
  for (const shared of folderForms) expect([shared, bothOwn(owned, [shared])]).toEqual([shared, false]);
  expect(bothOwn(owned, ["docs/guide/*"])).toBe(true);
});

test("a shared pattern drops only the paths it covers", () => {
  const guide = "docs/guide/configuration.md";
  expect(overlaps(["src/a.ts", guide], ["src/b.ts", guide], ["docs/guide/*"])).toBe(false);
  expect(overlaps(["src/a.ts", guide], ["src/a.ts", guide], ["docs/guide/*"])).toBe(true);
});

test("every task owns done.docsToKeepCurrent, and two tasks sharing only one run at once", async () => {
  const repo = await repoWith();
  const hold = gate();
  const h = harness(
    repo,
    { hold: { T1: hold.p, T2: hold.p } },
    { workflow: { done: { checks: [], criteria: [], docsToKeepCurrent: ["README.md"] } } },
  );
  const a = await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  const b = await h.engine.createTask({ title: "Add b", brief: "b", owned: ["T2.txt", "./README.md"] });
  expect(a.owned).toEqual(["T1.txt", "README.md"]);
  expect(b.owned).toEqual(["T2.txt", "./README.md"]);
  // Both workers are held mid-turn, so both being there means neither waited for the other.
  await until(() => ["T1", "T2"].every((id) => h.seen.some((s) => s.task === id && s.role === "worker")));
  hold.open();
  await until(() => h.status("T1") !== "working" && h.status("T2") !== "working");
});
