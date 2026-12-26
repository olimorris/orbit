import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { $ } from "bun";
import { realpathSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, overlaps, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { defaultWorkflow, loadWorkflow, type Workflow } from "../src/config/workflow.ts";
import { defaultMerge } from "../src/merge/gate.ts";
import type { Forge, PrView } from "../src/merge/forge.ts";
import { halt, lift } from "../src/halt/state.ts";
import { initLog, stopLog } from "../src/log.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { decidePermission, tokensOf } from "../src/acp/session.ts";
import { callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { githubOrigin, skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { quickGit } from "./repo.ts";

skipOriginCheck();
quickGit();

setDefaultTimeout(60_000);

const servers: { stop(): void }[] = [];
afterAll(() => { for (const s of servers) s.stop(); });

const tmp = () => mkdtemp(join(tmpdir(), "orbit-queue-"));

/** A repo with one commit. With remote, it has a bare origin with main pushed, so rebases have a base to fetch. */
async function repoWith(remote = false) {
  const dir = await tmp();
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && printf 'spec\n' > GLOSSARY.md && git add . && git commit -qm init`.cwd(dir).quiet();
  if (remote) {
    const origin = await tmp();
    await $`git init -q --bare -b main`.cwd(origin).quiet();
    await githubOrigin(dir, origin);
    await $`git push -q origin main`.cwd(dir).quiet();
  }
  return dir;
}

/** Waits for a condition, polling, so a busy machine only makes it slower. */
const until = async (f: () => boolean | Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await f())) { if (Date.now() > end) throw new Error("timed out waiting"); await Bun.sleep(20); }
};

const taskOf = (prompt: string) => prompt.match(/# Task (T\d+)/)?.[1];

type Seen = { role: "worker" | "reviewer"; task?: string; prompts: string[] };
type Plan = {
  /** What a worker does with a prompt: edits files in its worktree. Orbit commits them. */
  work?: (o: { task: string; prompt: string; cwd: string }) => Promise<void>;
  verdict?: (task: string, n: number) => "approve" | "changes";
  /** The summary a worker hands in with a prompt. */
  summary?: (prompt: string) => string;
  /** A worker's first turn waits on this, by task. */
  hold?: Record<string, Promise<void>>;
  /** Called when a spec agent is prompted. It hands in once this resolves. */
  drafting?: (task: string) => Promise<void> | undefined;
};

/** Fake agents that hand in over MCP and record every session and prompt. */
function agentsFor(plan: Plan, seen: Seen[]): StartAgent {
  return async (o) => {
    const me: Seen = { role: o.instructions?.includes("You are a reviewer") ? "reviewer" : "worker", task: o.task, prompts: [] };
    const spec = o.instructions?.includes("You are a spec agent");
    if (!spec) seen.push(me);
    let n = 0;
    return {
      async prompt(text: string) {
        if (spec) { await plan.drafting?.(o.task!); await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text)) }); o.onEvent({ kind: "done", stopReason: "end_turn" }); return; }
        me.prompts.push(text);
        const task = o.task!;
        if (me.role === "reviewer") {
          await callTool(o, "submit_verdict", verdictArgs(plan.verdict?.(task, n++) ?? "approve"));
        } else {
          if (me.prompts.length === 1) await plan.hold?.[task];
          await (plan.work ?? (async ({ task, cwd }) => { await Bun.write(join(cwd, `${task}.txt`), "x\n"); }))({ task, prompt: text, cwd: o.cwd });
          await callTool(o, "submit_build", { summary: plan.summary?.(text) ?? "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
}

/** A forge that opens PRs by branch and says each PR is open, unless the test marked it merged. Checks can be pending. */
function fakeForge(o: { pending?: boolean; view?: (pr: string) => Promise<Partial<PrView>> } = {}) {
  const opened: { branch: string; base?: string }[] = [];
  const merged = new Set<string>();
  const mergedByUs: string[] = [];
  const forge: Forge = {
    async open(_cwd, branch, _title, _body, base) { opened.push({ branch, base }); return `https://example.test/pr/${branch}`; },
    async view(_cwd, pr): Promise<PrView> {
      return { state: merged.has(pr) ? "MERGED" : "OPEN", sha: "abc", base: "main", checks: o.pending ? [{ name: "ci", state: "pending" }] : [], ...(await o.view?.(pr)) };
    },
    async required() { return []; },
    async merge(_cwd, pr) { mergedByUs.push(pr); return undefined; },
    async close() { return undefined; },
  };
  return { forge, opened, merged, mergedByUs };
}

function harness(repo: string, plan: Plan, o: { workers?: number; sharePaths?: boolean; budget?: { run?: number }; workflow?: Partial<Workflow>; forge?: Forge; checkWait?: { total: number; every: number } } = {}) {
  const seen: Seen[] = [];
  const cards: Card[] = [];
  const notices: { text: string; tone?: string }[] = [];
  /** Every note a task was shown with, in order. */
  const notes: string[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const workflow: Workflow = { ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" }, ...o.workflow };
  const engine = new Engine(repo, withStages(workflow), store, agentsFor(plan, seen),
    { task: (t) => { tasks.set(t.id, t); if (t.note) notes.push(`${t.id}: ${t.note}`); }, card: (c) => cards.push(c), feed: () => {}, notice: (text, tone) => notices.push({ text, tone }) },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: o.workers ?? 3, sharePaths: o.sharePaths, budget: o.budget, checkWait: o.checkWait ?? { total: 0, every: 1 } }, o.forge ?? fakeForge().forge);
  servers.push(serveMcp(engine, store));
  const status = (id: string) => tasks.get(id)?.status;
  return { engine, store, seen, cards, notices, notes, tasks, status };
}

const gate = () => { let open!: () => void; const p = new Promise<void>((r) => (open = r)); return { p, open }; };

// 1. Approving past failed checks commits before the PR.

test("opening a PR past failed checks commits the worker's changes first", async () => {
  const repo = await repoWith();
  const h = harness(repo, {}, { workflow: { done: { checks: ["! test -f T1.txt"], criteria: [], docs: [] } } });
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

// 2. A task built on another opens against the base branch once the parent merged.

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
    await $`git merge -q --squash ${t1.branch} && git commit -qm "feat: parent" && git push -q origin main`.cwd(repo).quiet();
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

// 3. Only building and reviewing hold a slot and paths.

test("a task waiting on CI at merge gives its paths to the next task", async () => {
  const repo = await repoWith(true);
  const f = fakeForge({ pending: true });
  const h = harness(repo, {}, { forge: f.forge, workflow: { merge: { ...defaultMerge, maxRisk: "low" } }, checkWait: { total: 60_000, every: 25 } });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt", "x"] });
  await until(() => h.tasks.get("T1")?.stage === "merge");
  await h.engine.createTask({ title: "b", brief: "b", owned: ["T2.txt", "x"] });
  await until(() => h.tasks.get("T2")?.stage === "merge");
  expect(h.tasks.get("T1")).toMatchObject({ stage: "merge", status: "working" });
});

test("a blocked task never holds the queue", async () => {
  const repo = await repoWith();
  const h = harness(repo, { work: async ({ task }) => { if (task === "T1") throw new Error("worker crashed"); } }, { workers: 1 });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt", "x"] });
  await until(() => h.status("T1") === "blocked");
  await h.engine.createTask({ title: "b", brief: "b", owned: ["T2.txt", "x"] });
  await until(() => h.status("T2") === "done");
});

// 4. prioritise puts a queued task first.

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
    if (all.some((t) => t.id === "T2" && t.status === "queued" && !t.note)) { reading = true; await read.p; }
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
  const h = harness(repo, {
    hold: { T1: t1.p },
    drafting: (task) => { if (task === "T3") { drafting = true; return spec.p; } },
  }, { workers: 1 });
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

// workers.sharePaths: a worker that would sit idle takes a task that shares paths with a running one.

const workersOf = (h: ReturnType<typeof harness>) => h.seen.filter((s) => s.role === "worker").map((s) => s.task);
const building = (h: ReturnType<typeof harness>, id: string) => until(() => workersOf(h).includes(id));
const queuedUp = (h: ReturnType<typeof harness>, ...ids: string[]) => until(() => ids.every((id) => h.status(id) === "queued" && !!h.tasks.get(id)?.note));

test("with sharePaths, a free worker takes a task that shares paths with a running one, and nobody is asked", async () => {
  const repo = await repoWith();
  const t1 = gate();
  const h = harness(repo, { hold: { T1: t1.p } }, { sharePaths: true });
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

test("with sharePaths, a task that shares no paths takes the one free worker before a prioritised one that does", async () => {
  const repo = await repoWith();
  const [t1, t2, t4] = [gate(), gate(), gate()];
  const h = harness(repo, { hold: { T1: t1.p, T2: t2.p, T4: t4.p } }, { workers: 2, sharePaths: true });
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
  expect((await h.store.load("T3"))!).toMatchObject({ status: "queued", note: "Waiting for a free worker. 2 are busy." });
  // T1 still holds x when T4's worker comes free.
  t4.open();
  await building(h, "T3");
  expect(h.status("T1")).toBe("working");
  t1.open();
  await until(() => ["T1", "T3", "T4"].every((id) => h.status(id) === "done"));
  expect(h.notes.filter((n) => n.includes("same paths"))).toEqual([]);
});

test("with sharePaths, the prioritised one of two tasks that share paths gets the next free worker", async () => {
  const repo = await repoWith();
  const [t1, t2, t4] = [gate(), gate(), gate()];
  const h = harness(repo, { hold: { T1: t1.p, T2: t2.p, T4: t4.p } }, { workers: 2, sharePaths: true });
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

test("with sharePaths, a task still waits for its after tasks, halt and the budget", async () => {
  const repo = await repoWith();
  const t1 = gate();
  const budget = { run: 1_000_000 };
  const h = harness(repo, { hold: { T1: t1.p } }, { sharePaths: true, budget });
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
  budget.run = 0;
  expect(await h.engine.pump("T3")).toBe(false);
  expect(h.tasks.get("T3")!.note).toBe("Waiting: the run's token budget is spent.");
  budget.run = 1_000_000;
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
  f.forge.open = async (...args) => { atOpen.push(await Bun.file(ran).text()); return open(...args); };
  const h = harness(repo, {
    hold: { T1: t1.p, T2: t2.p },
    work: async ({ task, prompt, cwd }) => {
      await Bun.write(join(cwd, "README.md"), prompt.includes("Orbit is rebasing") ? "one\ntwo\n" : task === "T1" ? "one\n" : "two\n");
    },
  }, { sharePaths: true, forge: f.forge, workflow: { done: { checks: [`(tr '\\n' ' ' < README.md; echo) >> ${ran}`], criteria: [], docs: [] } } });
  await h.engine.createTask({ title: "One", brief: "a", owned: ["README.md"] });
  await h.engine.createTask({ title: "Two", brief: "b", owned: ["README.md"] });
  // Both workers are held mid-turn, so both being there means they build at once.
  await until(() => ["T1", "T2"].every((id) => workersOf(h).includes(id)));
  t1.open();
  await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-")));
  await $`git merge -q --squash ${(await h.store.load("T1"))!.branch} && git commit -qm "feat: one" && git push -q origin main`.cwd(repo).quiet();
  t2.open();
  await until(() => h.cards.some((c) => c.id.startsWith("T2-")));
  const saved = (await h.store.load("T2"))!;
  expect(saved.status).not.toBe("blocked");
  const prompts = h.seen.filter((s) => s.role === "worker" && s.task === "T2").flatMap((s) => s.prompts);
  expect(prompts.filter((p) => p.includes("conflict markers: README.md")).length).toBe(1);
  expect(await $`git show ${saved.branch}:README.md`.cwd(repo).text()).toBe("one\ntwo\n");
  expect(f.opened.map((o) => o.branch)).toEqual([(await h.store.load("T1"))!.branch!, saved.branch!]);
  // T2's checks ran on its own work, then on the resolved file, before its PR opened.
  expect(atOpen[1]!.trim().split("\n").map((l) => l.trim())).toEqual(["one", "two", "one two"]);
});

// 7. Review rounds.

test("a re-review resumes each reviewer's session and sends only what changed", async () => {
  const repo = await repoWith();
  let round = 0;
  const h = harness(repo, {
    verdict: (_t, n) => (n === 0 ? "changes" : "approve"),
    work: async ({ cwd }) => { await Bun.write(join(cwd, "T1.txt"), `round ${round++}\n`); },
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
  expect(tokensOf({ totalTokens: 1100, inputTokens: 100, outputTokens: 500, cachedReadTokens: 400, cachedWriteTokens: 100, thoughtTokens: 300 })).toEqual({ input: 100, output: 500, cacheRead: 400, cacheWrite: 100 });
  // An agent whose total counts thinking on top of output.
  expect(tokensOf({ totalTokens: 1400, inputTokens: 100, outputTokens: 500, cachedReadTokens: 400, cachedWriteTokens: 100, thoughtTokens: 300 })).toEqual({ input: 100, output: 800, cacheRead: 400, cacheWrite: 100 });
});

test("a refused command declines rather than cancelling the turn", () => {
  const options = [{ kind: "allow_once", optionId: "allow_once" }, { kind: "reject_once", optionId: "cancel" }, { kind: "reject_once", optionId: "decline" }];
  const d = decidePermission({ title: "Run command?", subject: { type: "command", command: "bun test" }, options }, true);
  expect(d.outcome).toEqual({ outcome: "selected", optionId: "decline" });
  for (const tool of ["ask_user", "close_question"]) expect(decidePermission({ title: `mcp__orbit__${tool}`, subject: { type: "tool_call", toolCall: { kind: "other" } }, options }, true)).toEqual(decidePermission({ title: "Read", subject: { type: "tool_call", toolCall: { kind: "read" } }, options }, true));
  const only = decidePermission({ title: "Edit", subject: { type: "tool_call", toolCall: { kind: "edit" } }, options: options.slice(0, 2) }, true);
  expect(only.outcome).toEqual({ outcome: "selected", optionId: "cancel" });
});

// 8. Shared docs.

test("tasks that share only GLOSSARY.md run at once", () => {
  expect(overlaps(["src/a.ts", "GLOSSARY.md"], ["src/b.ts", "GLOSSARY.md"], defaultWorkflow.shared)).toBe(false);
  expect(overlaps(["src/a.ts", "GLOSSARY.md"], ["src/a.ts"], ["GLOSSARY.md"])).toBe(true);
  expect(overlaps(["src/a.ts", "docs/GLOSSARY.md"], ["src/b.ts", "docs/GLOSSARY.md"], ["docs/GLOSSARY.md"])).toBe(false);
  expect(overlaps(["GLOSSARY.md"], ["GLOSSARY.md"])).toBe(true);
});

test("every task owns done.docs, and two tasks sharing only one run at once", async () => {
  const repo = await repoWith();
  const hold = gate();
  const h = harness(repo, { hold: { T1: hold.p, T2: hold.p } }, { workflow: { done: { checks: [], criteria: [], docs: ["README.md"] } } });
  const a = await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  const b = await h.engine.createTask({ title: "Add b", brief: "b", owned: ["T2.txt", "./README.md"] });
  expect(a.owned).toEqual(["T1.txt", "README.md"]);
  expect(b.owned).toEqual(["T2.txt", "./README.md"]);
  // Both workers are held mid-turn, so both being there means neither waited for the other.
  await until(() => ["T1", "T2"].every((id) => h.seen.some((s) => s.task === id && s.role === "worker")));
  hold.open();
  await until(() => h.status("T1") !== "working" && h.status("T2") !== "working");
});

type Conflict = { onMain?: Record<string, string>; fix?: Record<string, string>; checks?: string[]; seed?: Record<string, string>; owned?: string[]; land?: (repo: string) => Promise<void>; during?: (cwd: string) => Promise<void>; worker?: Workflow["implement"] };

/** T1 and T2 build at once. T1 lands on main first, so T2's rebase meets it. resolve and fix are what T2's worker writes. */
async function docsConflict(files: { t1: Record<string, string>; t2: Record<string, string> }, resolve: Record<string, string>, o: Conflict = {}) {
  const repo = await repoWith(true);
  for (const [p, text] of Object.entries(o.seed ?? {})) await Bun.write(join(repo, p), text);
  if (o.seed) await $`git commit -qam seed && git push -q origin main`.cwd(repo).quiet();
  const t2 = gate();
  const f = fakeForge();
  const h = harness(repo, {
    hold: { T2: t2.p },
    work: async ({ task, prompt, cwd }) => {
      const edits = prompt.includes("Orbit is rebasing") ? resolve : prompt.includes("Orbit rebased") ? o.fix ?? {} : files[task === "T1" ? "t1" : "t2"];
      for (const [p, text] of Object.entries(edits)) await Bun.write(join(cwd, p), text);
      if (prompt.includes("Orbit is rebasing")) await o.during?.(cwd);
    },
  }, { forge: f.forge, workflow: { done: { checks: o.checks ?? [], criteria: [], docs: [] }, ...(o.worker ? { implement: o.worker } : {}) } });
  await h.engine.createTask({ title: "One", brief: "a", owned: [...Object.keys(files.t1)] });
  await h.engine.createTask({ title: "Two", brief: "b", owned: o.owned ?? [...Object.keys(files.t2)] });
  // Both own GLOSSARY.md, and both build at once.
  await until(() => h.status("T1") === "working" && h.status("T2") === "working");
  await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-"))).catch((e) => { throw new Error(`${e.message}: ${JSON.stringify([...h.tasks.values()].map((t) => [t.id, t.stage, t.status, t.note]))}`); });
  const t1 = (await h.store.load("T1"))!;
  await $`git merge -q --squash ${t1.branch} && git commit -qm "feat: one"`.cwd(repo).quiet();
  // Someone else's change lands on main too.
  for (const [p, text] of Object.entries(o.onMain ?? {})) await Bun.write(join(repo, p), text);
  if (o.onMain) await $`git commit -qam "fix: elsewhere"`.cwd(repo).quiet();
  await o.land?.(repo);
  await $`git push -q origin main`.cwd(repo).quiet();
  t2.open();
  await until(() => h.cards.some((c) => c.id.startsWith("T2-")));
  return { repo, h, f };
}

test("a rebase that conflicts only in GLOSSARY.md goes to the worker, and the PR opens", async () => {
  const { repo, h, f } = await docsConflict(
    { t1: { "GLOSSARY.md": "spec\none\n", "a.txt": "a\n" }, t2: { "GLOSSARY.md": "spec\ntwo\n", "b.txt": "b\n" } },
    { "GLOSSARY.md": "spec\none\ntwo\n" },
  );
  const t2 = (await h.store.load("T2"))!;
  expect(t2.status).not.toBe("blocked");
  expect(f.opened.find((o) => o.branch === t2.branch)?.base).toBe("main");
  expect(await $`git show ${t2.branch}:GLOSSARY.md`.cwd(repo).text()).toBe("spec\none\ntwo\n");
  const worker = h.seen.find((s) => s.role === "worker" && s.task === "T2")!;
  expect(worker.prompts.at(-1)).toContain("conflict markers: GLOSSARY.md");
});

const code = { t1: { "a.txt": "a\n" }, t2: { "README.md": "two\n" } };
const onMain = { "README.md": "main\n" };
const markers = "<<<<<<< HEAD\nmain\n=======\ntwo\n>>>>>>> two\n";
const workerPrompts = (h: ReturnType<typeof harness>) => h.seen.filter((s) => s.role === "worker" && s.task === "T2").flatMap((s) => s.prompts);

test("a rebase that conflicts in code goes to the worker, and the PR opens with the resolved file", async () => {
  const { repo, h, f } = await docsConflict(code, { "README.md": "main\ntwo\n" }, { onMain });
  const t2 = (await h.store.load("T2"))!;
  expect(t2.status).not.toBe("blocked");
  expect(t2.sentBack ?? 0).toBe(0);
  expect(f.opened.find((o) => o.branch === t2.branch)?.base).toBe("main");
  expect(await $`git show ${t2.branch}:README.md`.cwd(repo).text()).toBe("main\ntwo\n");
  const prompt = workerPrompts(h).at(-1)!;
  expect(prompt).toContain("rebasing your branch onto origin/main");
  expect(prompt).toContain("conflict markers: README.md");
  expect(prompt).toContain("keep the intent of both sides");
  expect(prompt).toContain("Edit the files only");
  expect(prompt).toContain("Never run `git rebase`, `git merge`, `git reset` or `git checkout`");
  expect(prompt).toContain("submit_build");
});

test("checks that fail after the rebase get a worker fix turn, then the PR opens", async () => {
  const { repo, h, f } = await docsConflict(code, { "README.md": "broken\n" }, { onMain, fix: { "README.md": "fixed\n" }, checks: ["! grep broken README.md"] });
  const t2 = (await h.store.load("T2"))!;
  expect(workerPrompts(h).at(-1)).toContain("`! grep broken README.md` failed");
  expect(f.opened.some((o) => o.branch === t2.branch)).toBe(true);
  expect(await $`git show ${t2.branch}:README.md`.cwd(repo).text()).toBe("fixed\n");
  expect(t2.sentBack ?? 0).toBe(0);
  expect(t2.rounds ?? 0).toBe(0);
});

test("checks still failing after the fix rounds block the task at merge, and a retry runs them again", async () => {
  const { h, f } = await docsConflict(code, { "README.md": "broken\n" }, { onMain, checks: ["! grep broken README.md"] });
  const t2 = (await h.store.load("T2"))!;
  expect(t2).toMatchObject({ stage: "merge", status: "blocked" });
  expect(t2.note).toContain("`! grep broken README.md` failed");
  expect(workerPrompts(h).filter((p) => p.includes("its checks now fail")).length).toBe(2);
  const cards = () => h.cards.filter((c) => c.id.startsWith("T2-blocked-"));
  await h.engine.decide(cards()[0]!.id, "approve");
  await until(() => workerPrompts(h).filter((p) => p.includes("its checks now fail")).length === 4 && h.status("T2") === "blocked");
  expect(cards().length).toBeGreaterThan(0);
  expect(f.opened.some((o) => o.branch === t2.branch)).toBe(false);
  expect((await h.store.load("T2"))!.sentBack ?? 0).toBe(0);
});

test("leftover markers block the task with the branch as it was, and a send-back's note reaches the worker", async () => {
  const resolve = { "README.md": markers };
  const { repo, h, f } = await docsConflict(code, resolve, { onMain });
  const t2 = (await h.store.load("T2"))!;
  expect(t2.status).toBe("blocked");
  expect(t2.note).toContain("conflict markers in README.md");
  expect(await $`git status --porcelain`.cwd(t2.worktree!).text()).toBe("");
  expect(await $`git show ${t2.branch}:README.md`.cwd(repo).text()).toBe("two\n");
  resolve["README.md"] = "both\n";
  await h.engine.sendBack("T2", "Keep both lines.");
  await until(() => f.opened.some((o) => o.branch === t2.branch));
  expect(workerPrompts(h).some((p) => p.includes("## From the orchestrator\nKeep both lines."))).toBe(true);
  expect((await h.store.load("T2"))!.sentBack).toBe(1);
});

for (const agent of ["claude", "codex"] as const) {
  test(`a ${agent} worker that ends the rebase blocks the task with a plain note`, async () => {
    const { h, f } = await docsConflict(code, { "README.md": "main\ntwo\n" }, {
      onMain,
      worker: { agent },
      during: async (cwd) => { await $`git rebase --abort`.cwd(cwd).quiet(); },
    });
    const t2 = (await h.store.load("T2"))!;
    expect(t2).toMatchObject({ stage: "merge", status: "blocked" });
    expect(t2.note).toContain("The worker ended the rebase");
    expect(t2.note).not.toContain("no rebase in progress");
    expect(await $`git status --porcelain`.cwd(t2.worktree!).text()).toBe("");
    expect(f.opened.some((o) => o.branch === t2.branch)).toBe(false);
  });
}

test("an aborted rebase leaves none of the worker's new files behind", async () => {
  const resolve: Record<string, string> = { "README.md": markers, "extra.txt": "left over\n" };
  const { repo, h, f } = await docsConflict(code, resolve, { onMain, owned: ["README.md", "extra.txt"] });
  const t2 = (await h.store.load("T2"))!;
  expect(t2.status).toBe("blocked");
  expect(await Bun.file(join(t2.worktree!, "extra.txt")).exists()).toBe(false);
  delete resolve["extra.txt"];
  resolve["README.md"] = "both\n";
  await h.engine.sendBack("T2", "Again.");
  await until(() => f.opened.some((o) => o.branch === t2.branch));
  expect((await $`git ls-tree --name-only ${t2.branch}`.cwd(repo).text()).split("\n")).not.toContain("extra.txt");
});

test("a conflicted file outside the owned paths isn't reverted", async () => {
  // Main renames the file T2 changed and edits the same line, so the conflict lands on a path T2 doesn't own.
  const lines = (first: string) => [first, "b", "c", "d", "e", "f", "g", "h", ""].join("\n");
  const { repo, h, f } = await docsConflict({ t1: code.t1, t2: { "README.md": lines("two") } }, { "GUIDE.md": lines("main two") }, {
    seed: { "README.md": lines("a") },
    land: async (repo) => {
      await $`git mv README.md GUIDE.md`.cwd(repo).quiet();
      await Bun.write(join(repo, "GUIDE.md"), lines("main"));
      await $`git commit -qam "refactor: rename"`.cwd(repo).quiet();
    },
  });
  const t2 = (await h.store.load("T2"))!;
  expect(workerPrompts(h).at(-1)).toContain("conflict markers: GUIDE.md");
  expect(workerPrompts(h).at(-1)).toContain("you may also edit: GUIDE.md");
  expect(f.opened.some((o) => o.branch === t2.branch)).toBe(true);
  expect(await $`git show ${t2.branch}:GUIDE.md`.cwd(repo).text()).toBe(lines("main two"));
});

// review.maxReviews caps the reviews. Past the last one, the worker fixes once and the PR waits for you.

for (const changes of [true, false]) {
  test(`with maxReviews 1, one fix round that ${changes ? "changes a file" : "changes nothing"}, then the PR opens for you`, async () => {
    const repo = await repoWith(true);
    const fixing = (prompt: string) => prompt.includes("The reviewers asked for changes");
    const h = harness(repo, {
      verdict: () => "changes",
      work: async ({ task, prompt, cwd }) => { await Bun.write(join(cwd, `${task}.txt`), changes && fixing(prompt) ? "y\n" : "x\n"); },
      summary: (prompt) => (fixing(prompt) ? "The finding is wrong, because reasons." : "Built it."),
    }, { workflow: { maxReviews: 1 } });
    const t = await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
    await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-")));
    const reviewers = h.seen.filter((s) => s.role === "reviewer");
    expect(reviewers.length).toBe(2);
    for (const r of reviewers) expect(r.prompts.length).toBe(1);
    expect(h.seen.filter((s) => s.role === "worker").flatMap((s) => s.prompts).length).toBe(2);
    const saved = (await h.store.load(t.id))!;
    expect(saved.reviews).toBe(1);
    expect(saved.overruled).toContain("maxReviews is 1");
    expect(saved.overruled).toContain(changes ? "the worker made changes without another review" : "the worker kept the code");
    expect(saved.overruled).not.toContain("fixed");
    // The worker's summary is in the thread, so the reason doesn't quote it.
    expect(saved.overruled).not.toContain("It said:");
    expect(saved.overruled).not.toContain("The finding is wrong, because reasons.");
    expect(saved.note).toContain("maxReviews is 1");
    expect(saved.note).not.toContain("a reviewer was overruled");
  });
}

// A merge updates the local base branch, and reloads Orbit when that changed its own source.

for (const [file, reloads] of [["src/a.ts", true], ["docs/a.md", false]] as const) {
  test(`a merge that changes ${file} updates local main and ${reloads ? "reloads" : "doesn't reload"}`, async () => {
    const repo = await repoWith(true);
    await $`mkdir src`.cwd(repo).quiet();
    const origin = (await $`git remote get-url origin`.cwd(repo).text()).trim();
    const f = fakeForge();
    // The gate needs a required check that passed.
    f.forge.view = async () => ({ state: "OPEN", sha: "abc", base: "main", checks: [{ name: "ci", state: "pass" }] });
    f.forge.required = async () => ["ci"];
    // The fake merge lands the file on origin's main, as GitHub's squash merge would.
    f.forge.merge = async () => {
      const other = await tmp();
      await $`git clone -q ${origin} ${other}`.quiet();
      await Bun.write(join(other, file), "x\n");
      await $`git config user.email t@t && git config user.name t && git add . && git commit -qm landed && git push -q origin main`.cwd(other).quiet();
      return undefined;
    };
    const store = new TaskStore(repo);
    const seen: Seen[] = [];
    const second = gate();
    const notices: string[] = [];
    const tasks = new Map<string, Task>();
    let reloaded = 0;
    const workflow: Workflow = { ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" }, merge: { ...defaultMerge, maxRisk: "low" } };
    const engine: Engine = new Engine(repo, withStages(workflow), store, agentsFor({ hold: { T1: second.p } }, seen),
      { task: (t) => tasks.set(t.id, t), card: () => {}, feed: () => {}, notice: (n) => notices.push(n), reload: () => { reloaded++; void engine.drain(); } },
      { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
      { workers: 1, checkWait: { total: 0, every: 1 } }, f.forge, join(repo, "src"));
    servers.push(serveMcp(engine, store));
    const t = await engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
    // T2 waits for T1, so only T1's cleanup can let it start.
    await engine.createTask({ title: "Add b", brief: "b", owned: ["T2.txt"], after: [t.id] });
    await until(() => tasks.get("T2")?.status === "queued");
    second.open();
    await until(() => tasks.get(t.id)?.status === "done" && !tasks.get(t.id)?.worktree);
    // With a reload, T2 is left for the new Orbit. Without one, it starts.
    if (reloads) await engine.drain();
    else await until(() => seen.some((s) => s.task === "T2"));
    expect(seen.some((s) => s.task === "T2")).toBe(!reloads);
    expect(notices).toContain("Updated local main to origin.");
    expect(await $`git rev-parse HEAD`.cwd(repo).text()).toBe(await $`git rev-parse refs/heads/main`.cwd(origin).text());
    expect(reloaded).toBe(reloads ? 1 : 0);
  });
}

// /reload: drain, park, and the next Orbit carries the task on.

test("a reload during the last review doesn't claim a fix round that never ran", async () => {
  const repo = await repoWith(true);
  let drained: Promise<void> | undefined;
  let verdicts = 0;
  // The reload starts once both reviewers are judging, so the round finishes and counts.
  const h: ReturnType<typeof harness> = harness(repo, { verdict: () => { if (++verdicts === 2) drained = h.engine.drain(); return "changes"; } }, { workflow: { maxReviews: 1 } });
  await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  await until(() => !!drained);
  await drained;
  await h.engine.park();
  h.engine.closeAll();

  const next = harness(repo, {}, { workflow: { maxReviews: 1 } });
  await next.engine.resume();
  await until(() => next.cards.some((c) => c.id.startsWith("T1-merge-")));
  const saved = (await next.store.load("T1"))!;
  expect(saved.overruled).toContain("maxReviews is 1");
  expect(saved.overruled).toContain("no record of a fix round");
  expect(saved.overruled).not.toContain("Done.");
  expect(saved.reviews).toBe(1);
});

for (const verdict of ["approve", "changes"] as const) {
  test(`a review queued before any verdict still runs with maxReviews 1, and its '${verdict}' decides`, async () => {
    const repo = await repoWith(true);
    const held = gate();
    const h = harness(repo, { hold: { T1: held.p } }, { workflow: { maxReviews: 1 } });
    await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
    await until(() => h.seen.some((s) => s.role === "worker" && s.prompts.length === 1));
    // The task enters review while draining, so no reviewer starts.
    const drained = h.engine.drain();
    held.open();
    await drained;
    await h.engine.park();
    h.engine.closeAll();
    expect(h.seen.some((s) => s.role === "reviewer")).toBe(false);
    const parked = (await h.store.load("T1"))!;
    expect(parked).toMatchObject({ stage: "review", step: "review" });
    expect(parked.reviews ?? 0).toBe(0);

    const next = harness(repo, { verdict: () => verdict }, { workflow: { maxReviews: 1 } });
    await next.engine.resume();
    await until(() => next.cards.some((c) => c.id.startsWith("T1-merge-")));
    expect(next.seen.some((s) => s.role === "reviewer")).toBe(true);
    const saved = (await next.store.load("T1"))!;
    expect(saved.reviews).toBe(1);
    if (verdict === "approve") expect(saved.overruled).toBeUndefined();
    else expect(saved.overruled).toContain("the worker");
  });
}

test("a reload waits for the running turn, starts nothing new, and the next Orbit carries the task on", async () => {
  const repo = await repoWith(true);
  const held = gate();
  const h = harness(repo, { hold: { T1: held.p } }, { workers: 1 });
  await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  // Its turn runs once it has a prompt. A drain between the session and the prompt would stop T1 before its turn.
  await until(() => h.seen.some((s) => s.task === "T1" && s.role === "worker" && s.prompts.length === 1));
  await h.engine.createTask({ title: "Add b", brief: "b", owned: ["T2.txt"] });
  await until(() => h.status("T2") === "queued");
  let drained = false;
  const d = h.engine.drain().then(() => (drained = true));
  // Drain is on and waiting: Orbit is draining, and T1's held turn is still open.
  await until(() => h.engine.reload.draining && h.status("T1") === "working");
  expect(drained).toBe(false);
  held.open();
  await d;
  // T1's build turn finished. Its review never started, and T2 never started.
  expect(h.seen.some((s) => s.role === "reviewer")).toBe(false);
  expect(h.seen.some((s) => s.task === "T2")).toBe(false);
  await h.engine.park();
  h.engine.closeAll();
  const t1 = (await h.store.load("T1"))!;
  expect(t1).toMatchObject({ status: "working", parked: true, step: "review" });
  expect((await h.store.load("T2"))!.status).toBe("queued");

  // The new Orbit: T1 goes on to review and its PR, with no retry from you, and T2 runs too.
  const next = harness(repo, {});
  await next.engine.resume();
  await until(() => next.cards.some((c) => c.id.startsWith("T1-merge-")) && next.cards.some((c) => c.id.startsWith("T2-merge-")));
  expect(next.seen.some((s) => s.role === "reviewer" && s.task === "T1")).toBe(true);
  // T1's build isn't done again.
  expect(next.seen.some((s) => s.role === "worker" && s.task === "T1")).toBe(false);
  expect((await next.store.load("T1"))!.parked).toBeUndefined();
});

// Hooks: your own commands on Orbit's events.

const lines = async (file: string) => ((await Bun.file(file).exists()) ? (await Bun.file(file).text()).trim().split("\n") : []);
/** A command that notes the event and its variables, one line per run. */
const record = (file: string) => `echo "$ORBIT_EVENT|$ORBIT_TASK|$ORBIT_PR|$ORBIT_BASE|$ORBIT_SHA|$ORBIT_NOTE" >> ${file}`;

test("loadWorkflow reads hooks as a command or a list, and tells an unset postMerge from an empty one", async () => {
  const repo = await tmp();
  const load = async (yaml: string) => {
    await Bun.write(join(repo, ".orbit/workflow.yaml"), yaml);
    return (await loadWorkflow(repo)).hooks;
  };
  expect(await load("hooks:\n  postMerge: ./deploy.sh\n  taskDone:\n    - a\n    - b\n  taskBlocked: c\n"))
    .toEqual({ postMerge: ["./deploy.sh"], taskDone: ["a", "b"], taskBlocked: ["c"] });
  expect((await load("hooks:\n  postMerge: []\n")).postMerge).toEqual([]);
  expect((await load("done:\n  checks: []\n")).postMerge).toBeUndefined();
  expect(await load("hooks:\n  postMerge: 3\n  taskDone: [a, 1]\n  taskBlocked: { run: c }\n"))
    .toEqual({ postMerge: undefined, taskDone: undefined, taskBlocked: undefined });
});

for (const empty of [false, true]) {
  test(`a merge with postMerge ${empty ? "set to []" : "commands"} replaces the local base update`, async () => {
    const repo = await repoWith(true);
    const out = join(await tmp(), "out");
    const origin = (await $`git remote get-url origin`.cwd(repo).text()).trim();
    const before = await $`git rev-parse HEAD`.cwd(repo).text();
    const f = fakeForge();
    f.forge.merge = async () => {
      const other = await tmp();
      await $`git clone -q ${origin} ${other}`.quiet();
      await $`git config user.email t@t && git config user.name t && git commit -qm landed --allow-empty && git push -q origin main`.cwd(other).quiet();
      return undefined;
    };
    const postMerge = empty ? [] : [record(out), `pwd -P >> ${out}`];
    const h = harness(repo, {}, { forge: f.forge, workflow: { hooks: { postMerge, taskDone: [record(out)] } } });
    await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
    await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-")));
    await h.engine.decide(h.cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "approve");
    await until(async () => h.status("T1") === "done" && !h.tasks.get("T1")?.worktree && (await lines(out)).length === (empty ? 1 : 3));
    const pr = h.tasks.get("T1")!.pr!;
    const done = `taskDone|T1|${pr}|||Merged by Orbit, as you approved.`;
    expect(await lines(out)).toEqual(empty ? [done] : [`postMerge|T1|${pr}|main|abc|Merged by Orbit, as you approved.`, realpathSync(repo), done]);
    expect(await $`git rev-parse HEAD`.cwd(repo).text()).toBe(before);
    expect(h.notices.some((n) => n.text.startsWith("Updated local"))).toBe(false);
  });
}

test("a PR left open runs taskDone, and a merge you didn't ask Orbit for runs no postMerge", async () => {
  const repo = await repoWith(true);
  const out = join(await tmp(), "out");
  const h = harness(repo, {}, { workflow: { hooks: { postMerge: [record(out)], taskDone: [record(out)] } } });
  await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-")));
  await h.engine.decide(h.cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "reject");
  await h.engine.hooksIdle();
  expect((await lines(out)).map((l) => l.split("|").slice(0, 2).join("|"))).toEqual(["taskDone|T1"]);
});

test("a failing hook leaves the task done, runs the rest, and reports the end of its output", async () => {
  const repo = await repoWith();
  const out = join(await tmp(), "out");
  const logFile = join(await tmp(), "log.jsonl");
  initLog(repo, {}, logFile);
  const bad = "seq 1 12; echo oops >&2; exit 3";
  const h = harness(repo, {}, { workflow: { hooks: { taskDone: [bad, record(out)] } } });
  await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  await until(async () => (await lines(out)).length === 1);
  stopLog();
  expect((await h.store.load("T1"))!.status).toBe("done");
  expect(h.notices.filter((n) => n.tone === "bad")).toEqual([
    { tone: "bad", text: `The taskDone hook failed: ${bad}\nExit code 3.\n4\n5\n6\n7\n8\n9\n10\n11\n12\noops` },
  ]);
  const logged = (await lines(logFile)).map((l) => JSON.parse(l)).find((e) => e.event === "hook_failed");
  expect(logged).toMatchObject({ task: "T1", hook: "taskDone", command: bad, code: 3 });
  expect(logged.output).toContain("oops");
});

test("taskBlocked runs when a block is announced, not when an unchanged one is restored", async () => {
  const repo = await repoWith();
  const out = join(await tmp(), "out");
  const h = harness(repo, { work: async () => { throw new Error("boom"); } }, { workflow: { hooks: { taskBlocked: [record(out)] } } });
  await h.engine.createTask({ title: "Add a", brief: "a", owned: ["T1.txt"] });
  await until(async () => (await lines(out)).length === 1);
  const task = (await h.store.load("T1"))!;
  expect((await lines(out))[0]).toBe(`taskBlocked|T1||||${task.note}`);
  await h.engine.decide(h.cards.find((c) => c.id.startsWith("T1-blocked-"))!.id, "approve");
  // The retry works again before it blocks, so it's announced again. Restoring the same note directly isn't.
  await until(async () => (await lines(out)).length === 2);
  const again = (await h.store.load("T1"))!;
  await (h.engine as any).blocked(again, again.note);
  await h.engine.hooksIdle();
  expect(await lines(out)).toHaveLength(2);
});

// 9. A merge carries on with what it was doing.

/** A task whose PR is open and held for you. */
async function heldPr(repo: string, plan: Plan, forge: Forge, owned: string) {
  const h = harness(repo, plan, { forge });
  await h.engine.createTask({ title: "One", brief: "a", owned: [owned] });
  await until(() => h.cards.some((c) => c.id.startsWith("T1-merge-")));
  return h;
}

test("a parked merge whose PR conflicts is rebased by the worker, pushed, and gated", async () => {
  const repo = await repoWith(true);
  const plan: Plan = { work: async ({ prompt, cwd }) => { await Bun.write(join(cwd, "README.md"), prompt.includes("Orbit is rebasing") ? "both\n" : "one\n"); } };
  const h = await heldPr(repo, plan, fakeForge().forge, "README.md");
  const t1 = (await h.store.load("T1"))!;
  h.engine.closeAll();
  await h.store.save({ ...t1, stage: "merge", status: "working", parked: true });
  await $`echo main > README.md && git commit -qam elsewhere && git push -q origin main`.cwd(repo).quiet();

  // The fake open never pushes, so the PR conflicts until Orbit pushes the rebased branch.
  const pushed = async () => (await $`git ls-remote --heads origin ${t1.branch}`.cwd(repo).text()) !== "";
  const f = fakeForge({ view: async () => ({ mergeable: (await pushed()) ? "MERGEABLE" : "CONFLICTING" }) });
  const next = harness(repo, plan, { forge: f.forge });
  await next.engine.resume();
  await until(() => next.cards.some((c) => c.id.startsWith("T1-merge-")));
  expect(next.seen.flatMap((s) => s.prompts).join()).toContain("conflict markers: README.md");
  expect(await $`git show origin/${t1.branch}:README.md`.cwd(repo).text()).toBe("both\n");
  expect(f.opened).toEqual([]);
  expect((await next.store.load("T1"))!.status).toBe("needs-you");
});

test("a PR waiting on checks doesn't delay another that's ready to merge", async () => {
  const repo = await repoWith(true);
  const f = fakeForge({ view: async (pr) => ({ checks: [{ name: "ci", state: pr.includes("/t1-") ? "pending" : "pass" }] }) });
  const h = harness(repo, {}, { forge: f.forge, workflow: { merge: { ...defaultMerge, maxRisk: "high", required: ["ci"] } }, checkWait: { total: 60_000, every: 25 } });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["T1.txt"] });
  await until(() => h.tasks.get("T1")?.stage === "merge" && !!h.tasks.get("T1")?.pr);
  await h.engine.createTask({ title: "b", brief: "b", owned: ["T2.txt"] });
  await until(() => h.status("T2") === "done");
  expect(f.mergedByUs).toHaveLength(1);
  expect(h.tasks.get("T1")).toMatchObject({ stage: "merge", status: "working" });
  h.engine.closeAll();
});

test("an approved PR that a reload parked is merged as you approved, with no second gate", async () => {
  const repo = await repoWith(true);
  let stuck = false;
  const h = await heldPr(repo, {}, fakeForge({ view: async () => (stuck ? new Promise<never>(() => {}) : {}) }).forge, "T1.txt");
  stuck = true;
  await h.engine.decide(h.cards.find((c) => c.id.startsWith("T1-merge-"))!.id, "approve");
  await until(async () => !!(await h.store.load("T1"))!.approved);
  await h.engine.park();
  h.engine.closeAll();

  const f = fakeForge();
  const next = harness(repo, {}, { forge: f.forge });
  await next.engine.resume();
  await until(() => next.status("T1") === "done");
  expect(f.mergedByUs).toHaveLength(1);
  expect((await next.store.load("T1"))!.note).toBe("Merged by Orbit, as you approved.");
});
