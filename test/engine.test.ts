import { GuardError, killAgents, startAgent, toolCallWaitMs, type SessionOptions } from "../src/acp/session.ts";
import { RUN_CHECKS_WAIT_MS } from "../src/tasks/checks.ts";
import { afterAll, expect, onTestFinished, setDefaultTimeout, spyOn, test } from "bun:test";
import { halt, lift } from "../src/halt/state.ts";
import { $ } from "bun";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, MAX_ROUNDS, type Card, type LiveSession, type StageSessionOptions, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, lifecycleOf, spent, type Task, type TaskStatus } from "../src/tasks/store.ts";
import { defaultSpecTemplate, defaultWorkflow, loadSpecTemplate, loadWorkflow, type Workflow } from "../src/config/workflow.ts";
import { combine } from "../src/tasks/review.ts";
import type { Stage as LifecycleStage } from "../src/config/lifecycle.ts";
import type { StageEvent } from "../src/tasks/stages.ts";
import { createModel, recordReply } from "../src/tui/model.ts";
import { movedAt } from "../src/tui/dock.ts";
import { threadItems } from "../src/tui/thread.tsx";
import { serveMcp } from "../src/mcp/server.ts";
import { initLog, stopLog } from "../src/log.ts";
import * as git from "../src/tasks/git.ts";
import * as sync from "../src/merge/sync.ts";
import { UsageLimitError } from "../src/acp/limits.ts";
import type { Forge } from "../src/merge/forge.ts";
import { briefOf, callTool, ownedFrom, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { githubOrigin, skipOriginCheck } from "./fixtures/origin.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { pluginShelf, skillMd } from "./fixtures/plugins.ts";

// A task's life runs many git commands, which can be slow on a busy machine. Tests wait on conditions, not fixed sleeps.
setDefaultTimeout(30_000);

// These tests' repos have no remote, so nothing can reach GitHub.
const originCheck = skipOriginCheck();

/** Polls f every 25ms until it holds, for up to 10 seconds, then asserts it. */
// Generous: a whole build and review can pass 10 seconds on a busy machine.
const until = async (f: () => boolean, ms = 25_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await Bun.sleep(25); expect(f()).toBe(true); };

/** A forge that refuses every call, so no test here pushes, calls gh or reaches GitHub. */
const offline: Forge = {
  open: async () => { throw new Error("The tests' forge is offline."); },
  view: async () => { throw new Error("The tests' forge is offline."); },
  required: async () => { throw new Error("The tests' forge is offline."); },
  merge: async () => { throw new Error("The tests' forge is offline."); },
  close: async () => { throw new Error("The tests' forge is offline."); },
};

/** Wraps agents to count prompts that have ended, by returning or throwing, so a test can wait for a turn to end. */
/** Counts the turns that have ended, and those that have started when given started. */
function counted(agents: StartAgent, ended: { n: number }, started?: { n: number }): StartAgent {
  return async (o) => {
    const s = await agents(o);
    return { ...s, prompt: (text: string) => { if (started) started.n++; return s.prompt(text).finally(() => { ended.n++; }); } };
  };
}

/** Stage agents hand in their work over Orbit's MCP server, so every engine here serves one. */
const servers: { stop(): void }[] = [];
afterAll(() => { for (const s of servers) s.stop(); });
const serve = (engine: Engine, store: TaskStore) => { const s = serveMcp(engine, store); servers.push(s); return s; };

async function tempRepo() {
  const dir = await mkdtemp(join(tmpdir(), "orbit-"));
  await $`git init -q -b main && git config user.email t@t && git config user.name t && echo hi > README.md && git add . && git commit -qm init`.cwd(dir);
  return dir;
}

/** Workers write the given files and leave them for Orbit to commit. Reviewers hand in the given verdict. Every stage agent hands in through its MCP tool. */
type Fake = { write: string[] | ((prompt: string) => string[]); verdict?: "approve" | "changes"; limited?: boolean; slow?: number; tokens?: number; peak?: { now: number; max: number } };
function fakeAgents(opts: Fake): StartAgent {
  return async (o) => {
    let owned: string[] | undefined;
    return {
      async prompt(text: string) {
        if (o.instructions?.includes("You are a spec agent")) {
          // A task with no rough owned paths, such as a main-fix task, gets them from its spec agent.
          owned ??= ownedFrom(text).filter(Boolean);
          if (!owned.length) owned = ["src/a.ts"];
          await callTool(o, "submit_spec", { markdown: specMarkdown(owned, "SPEC DRAFT\n" + briefOf(text)) });
          o.onEvent({ kind: "done", stopReason: "end_turn" });
          return;
        }
        if (opts.tokens) o.onEvent({ kind: "tokens", input: opts.tokens, output: 10, cacheRead: 5000, cacheWrite: 1000 });
        if (o.instructions?.includes("You are a reviewer")) {
          await callTool(o, "submit_verdict", verdictArgs(opts.verdict));
        } else if (opts.limited) {
          throw new UsageLimitError("claude", "You've hit your 5-hour limit · resets 12:40pm");
        } else {
          if (opts.peak) { opts.peak.now++; opts.peak.max = Math.max(opts.peak.max, opts.peak.now); }
          if (opts.slow) await Bun.sleep(opts.slow);
          if (opts.peak) opts.peak.now--;
          const files = typeof opts.write === "function" ? opts.write(text) : opts.write;
          for (const f of files) await $`mkdir -p ${join(o.cwd, f, "..")} && echo x >> ${join(o.cwd, f)}`;
          await callTool(o, "submit_build", { summary: "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
}

function harness(repo: string, agents: StartAgent, workers = 3, budget?: { task?: number; run?: number }, spec: Partial<typeof defaultWorkflow.spec> = {}, forge: Forge = offline, thread: string[] = [], workflow: Partial<Workflow> = {}, retryWaits?: number[]) {
  const cards: Card[] = [];
  /** What the orchestrator dealt with, as "<task> <text>". */
  const answered: string[] = [];
  const notices: string[] = [];
  const updates: string[] = [];
  /** The news that woke the orchestrator, with the task it was about. */
  const woke: { task?: string; text: string }[] = [];
  const briefs: string[] = [];
  /** What stage agents put in threads. */
  const reports: { taskId: string; event: StageEvent }[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const engine = new Engine(repo, withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, ...spec }, ...workflow }), store, agents,
    { report: (taskId, event) => reports.push({ taskId, event }), task: (t) => tasks.set(t.id, t), card: (c) => cards.push(c), brief: (id, text) => briefs.push(id + ": " + text), feed: () => {}, thread: (id, text) => thread.push(id + ": " + text), notice: (n) => notices.push(n), answered: (id, t) => answered.push(id + " " + t), update: (u, wake, task) => { updates.push((wake ? "[wake] " : "") + u); if (wake) woke.push({ task, text: u }); } },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" }, { workers, budget, retryWaits }, forge);
  /** The ID of the newest spec message for a task, once the spec agent has drafted it. */
  const specCard = async (taskId: string) => {
    const find = () => cards.findLast((c) => c.taskId === taskId && c.id.includes("-spec-"))?.id;
    await until(() => find() !== undefined);
    return find()!;
  };
  /** Waits for the task's first saved state with this status, the current one included. */
  const reach = (id: string, status: TaskStatus) => engine.moves.next(id, (t) => t.status === status);
  serve(engine, store);
  return { engine, store, cards, notices, tasks, updates, woke, briefs, reports, answered, specCard, reach };
}

function stepHarness(repo: string, workflow: Partial<typeof defaultWorkflow>, prompts: { model?: string; text: string }[], tasks = new Map<string, Task>(), thread: string[] = [], adr?: string, instructions: string[] = []) {
  const agents: StartAgent = async (o) => (instructions.push(o.instructions ?? ""), {
    async prompt(text: string) {
      if (o.instructions?.includes("You are a spec agent")) { await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text), "SPEC DRAFT") }); o.onEvent({ kind: "done", stopReason: "end_turn" }); return; }
      prompts.push({ model: o.model, text });
      if (o.instructions?.includes("You are a reviewer")) await callTool(o, "submit_verdict", verdictArgs());
      else if (o.instructions?.includes("researching")) await callTool(o, "submit_report", { report: "RESEARCH NOTES" });
      else if (o.instructions?.includes("designing")) await callTool(o, "submit_report", { report: "DESIGN PLAN" });
      else { await $`echo x >> a.txt`.cwd(o.cwd); await callTool(o, "submit_build", { summary: "Done." }); }
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {}, close() {},
  });
  const store = new TaskStore(repo);
  const engine = new Engine(repo, withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" }, ...workflow }), store, agents,
    { task: (t) => tasks.set(t.id, t), card: () => {}, feed: () => {}, thread: (id, text) => thread.push(id + ": " + text), notice: () => {} }, { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent", adr }, undefined, offline);
  serve(engine, store);
  return { engine, store, tasks, reach: (id: string, status: TaskStatus) => engine.moves.next(id, (t) => t.status === status) };
}

test("research and design run first, each with its own model, and hand their results on", async () => {
  const repo = await tempRepo();
  const prompts: { model?: string; text: string }[] = [];
  const h = stepHarness(repo, { research: { agent: "claude", model: "haiku", checks: [] }, design: { agent: "claude", model: "opus", checks: [] }, implement: { agent: "claude", model: "sonnet" } }, prompts);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => prompts.some((p) => p.text.includes("DESIGN PLAN")));
  expect(prompts.map((p) => p.model).slice(0, 3)).toEqual(["haiku", "opus", "sonnet"]);
  expect(await h.store.read(t.id, "research.md")).toBe("RESEARCH NOTES");
  expect(await h.store.read(t.id, "design.md")).toBe("DESIGN PLAN");
  expect(prompts[1]!.text).toContain("RESEARCH NOTES");
  expect(prompts[2]!.text).toContain("DESIGN PLAN");
});

test("a stage session's real model name lands on the task, per seat, only when it has one", async () => {
  const base = fakeAgents({ write: ["a.txt"] });
  const opt = (value: string, name: string) => [{ id: "model", current: value, values: [value], choices: [{ value, name }] }];
  // Spec agent and worker name their model. The first reviewer names none.
  const agents: StartAgent = async (o) => {
    const s = await base(o);
    const options = o.instructions?.includes("You are a reviewer") ? undefined : opt("m", "Sonnet 5.5");
    return { ...s, options };
  };
  const tasks = new Map<string, Task>();
  const h = stepHarness(await tempRepo(), {}, [], tasks);
  const e = new Engine(h.engine["repo"], h.engine["workflow"], h.store, agents, { task: (t) => tasks.set(t.id, t), card: () => {}, feed: () => {}, thread: () => {}, notice: () => {} }, { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" }, undefined, offline);
  serve(e, h.store);
  const t = await e.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => tasks.get(t.id)?.live?.worker !== undefined);
  expect(tasks.get(t.id)!.live!.worker).toEqual({ agent: "claude", name: "sonnet-5.5" });
  await until(() => tasks.get(t.id)?.stage === "review" || tasks.get(t.id)?.status !== "working");
  expect(Object.keys(tasks.get(t.id)!.live!).some((k) => k.includes("claude"))).toBe(false);
});

/** The instructions every agent of one task started with, through its reviews. */
async function instructionsWith(adr?: string) {
  const instructions: string[] = [];
  const h = stepHarness(await tempRepo(), { design: { agent: "claude", checks: [] } }, [], undefined, undefined, adr, instructions);
  await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  const reviewers = () => instructions.filter((i) => i.startsWith("You are a reviewer"));
  await until(() => reviewers().length === 2);
  return {
    spec: instructions.find((i) => i.startsWith("You are a spec agent"))!,
    design: instructions.find((i) => i.includes("designing"))!,
    reviewers: reviewers(),
  };
}

test("with adr set, the spec, design and review agents are told where the ADRs are", async () => {
  const got = await instructionsWith("docs/adr/");
  for (const i of [got.spec, got.design, ...got.reviewers]) {
    expect(i).toContain("keeps its ADRs in `docs/adr/`");
    expect(i).toContain("Read the ADRs that bear on the task before you go against one.");
  }
  expect(got.spec).toContain("put `docs/adr/` in the owned paths and add an acceptance criterion");
  expect(got.design).toContain("your design includes the new ADR");
  for (const i of got.reviewers) expect(i).toContain("adds no new one in `docs/adr/`, ask for changes");
});

test("with adr unset, the spec, design and review prompts say nothing about ADRs", async () => {
  const got = await instructionsWith();
  expect(got.spec).toBe("You are a spec agent");
  expect(got.design).toEndWith("call report_blocked with { reason } instead.");
  expect(got.design).not.toContain("ADR");
  expect(got.reviewers).toEqual(["You are a reviewer", "You are a reviewer"]);
});

test("the loader reads research and design, and leaves them off when absent", async () => {
  const repo = await tempRepo();
  expect((await loadWorkflow(repo)).research).toBeUndefined();
  await Bun.write(join(repo, ".orbit/workflow.yaml"), "stages:\n  build:\n    research:\n      model: haiku\n      checks: ['true']\n    implement:\n      model: sonnet\n");
  const w = await loadWorkflow(repo);
  expect(w.research).toMatchObject({ model: "haiku", checks: ["true"] });
  expect(w.design).toBeUndefined();
});

test("a task keeps the stages it started with when workflow.yaml changes", async () => {
  const repo = await tempRepo();
  const yaml = join(repo, ".orbit/workflow.yaml");
  const names = (t?: Task) => t?.lifecycle?.map((s) => s.name);
  await Bun.write(yaml, "stages:\n  build:\n    research: {}\n");
  const before = await loadWorkflow(repo);
  const old = stepHarness(repo, before, []);
  const a = await old.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await old.reach(a.id, "needs-you");
  const saved = (await old.store.load(a.id))!.lifecycle;
  expect(saved?.map((s) => s.name)).toEqual(["spec", "research", "build", "review", "merge"]);

  await Bun.write(yaml, "stages:\n  build:\n    design: {}\n");
  const after = await loadWorkflow(repo);
  const next = stepHarness(repo, after, []);
  const b = await next.engine.createTask({ title: "Add b", brief: "Make b", owned: ["b.txt"] });
  await next.reach(b.id, "needs-you");
  expect(names((await next.store.load(b.id))!)).toEqual(["spec", "design", "build", "review", "merge"]);
  const kept = (await next.store.load(a.id))!;
  expect(kept.lifecycle).toEqual(saved);
  expect(lifecycleOf(kept, after)).toEqual(saved!);
  // A task saved before the list was kept takes the current one.
  expect(lifecycleOf({}, after)).toBe(after.lifecycle);
});

test("steps not in workflow.yaml are skipped", async () => {
  const repo = await tempRepo();
  const prompts: { model?: string; text: string }[] = [];
  const h = stepHarness(repo, { implement: { agent: "claude", model: "sonnet" } }, prompts);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => prompts.length > 0);
  expect(prompts[0]!.model).toBe("sonnet");
  expect(await h.store.read(t.id, "research.md")).toBeUndefined();
});

test("a failing step check gives the step another round, then blocks the task", async () => {
  const repo = await tempRepo();
  const prompts: { model?: string; text: string }[] = [];
  const h = stepHarness(repo, { research: { agent: "claude", model: "haiku", checks: ["false"] } }, prompts);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.reach(t.id, "blocked");
  expect((await h.store.load(t.id))?.status).toBe("blocked");
  expect(prompts.filter((p) => p.model === "haiku").length).toBe(3);
});

/** Like fakeAgents, but the spec agent submits the given spec. */
const specSays = (spec: string, opts: Fake): StartAgent => async (o) => {
  const real = await fakeAgents(opts)(o);
  return { ...real, async prompt(text: string) {
    if (o.instructions?.includes("You are a spec agent")) { await callTool(o, "submit_spec", { markdown: spec }); o.onEvent({ kind: "done", stopReason: "end_turn" }); return; }
    return real.prompt(text);
  } };
};

test("a new task's brief is the first thing in its thread", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  expect(h.briefs).toEqual([t.id + ": Make a"]);
  await h.specCard(t.id);
});

for (const advance of ["approve", "auto"] as const) {
  test(`with advance: ${advance}, a spec draft that passed its checks goes in the thread with its owned paths and checks`, async () => {
    const repo = await tempRepo();
    const h = harness(repo, specSays(specMarkdown(["src/a.ts", "test/"]), { write: ["src/a.ts"] }), 3, undefined, { advance });
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await until(() => h.reports.some((r) => r.event.kind === "result" && r.event.role === "spec"));
    const specs = h.reports.filter((r) => r.event.kind === "result" && r.event.role === "spec");
    expect(specs.length).toBe(1);
    expect(specs[0]!.taskId).toBe("T1");
    expect(specs[0]!.event).toMatchObject({ kind: "result", stage: "spec", role: "spec", owned: ["src/a.ts", "test"], checks: defaultWorkflow.done.checks });
    expect((specs[0]!.event as { text: string }).text).toContain("## Owned paths");
  });
}

test("with advance: delegate, a spec waits for you as with approve", async () => {
  const h = harness(await tempRepo(), specSays(specMarkdown(["src/a.ts"]), { write: ["src/a.ts"] }), 3, undefined, { advance: "delegate" });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => h.cards.length > 0);
  expect((await h.store.load("T1"))?.stage).toBe("spec");
});

test("a spec draft that fails its checks never reaches the thread", async () => {
  const repo = await tempRepo();
  const h = harness(repo, specSays(specMarkdown(["src/a.ts"]), { write: [] }), 3, undefined, { advance: "approve", checks: ["false"] });
  const t = await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.reach(t.id, "blocked");
  expect(h.reports.filter((r) => r.event.kind === "result")).toEqual([]);
});

test("the approved spec's owned paths replace the brief's, and show in the message", async () => {
  const repo = await tempRepo();
  const h = harness(repo, specSays(specMarkdown(["src/a.ts", "test/"]), { write: ["src/a.ts"] }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.specCard("T1");
  await h.reach("T1", "needs-you");
  expect(h.tasks.get("T1")?.owned).toEqual(["src/a.ts", "test"]);
  expect((await h.store.load("T1"))?.owned).toEqual(["src/a.ts", "test"]);
  expect(h.cards.at(-1)?.summary).toContain("src/a.ts, test");
  expect(h.notices.some((n) => n.includes("no \"Owned paths\""))).toBe(false);
});

test("a spec with no owned paths is refused with the reason, and the agent's retry becomes the draft", async () => {
  const repo = await tempRepo();
  const answers: string[] = [];
  const agents: StartAgent = async (o) => ({
    async prompt() {
      answers.push((await callTool(o, "submit_spec", { markdown: "# Add a\n\nNo section." })).text);
      answers.push((await callTool(o, "submit_spec", { markdown: specMarkdown(["src/a.ts"], "Second try") })).text);
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {}, close() {},
  });
  const h = harness(repo, agents);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.specCard("T1");
  await h.reach("T1", "needs-you");
  expect(answers[0]).toContain('"Owned paths" needs at least one path in backticks');
  expect(answers[0]).toContain('"What to build"');
  expect(answers[1]).toContain("Received");
  expect(await h.store.read("T1", "spec.md")).toContain("Second try");
  expect(h.tasks.get("T1")?.owned).toEqual(["src/a.ts"]);
});

test("a task waits for spec approval, builds, passes review and tries to open a PR", async () => {
  const repo = await tempRepo();
  // No remote, so the merge stage never pushes. The forge is offline too, so nothing here reaches GitHub.
  expect((await $`git remote`.cwd(repo).text()).trim()).toBe("");
  const h = harness(repo, fakeAgents({ write: ["src/a.ts"] }));
  const t = await h.engine.createTask({ title: "Add a", brief: "Make src/a.ts", owned: ["src"] });
  expect(t.id).toBe("T1");
  expect(h.tasks.get("T1")?.status).toBe("working");
  const first = await h.specCard("T1");
  expect(first).toMatch(/^T1-spec-/);
  expect(h.cards[0]?.from).toBe("Spec agent");
  expect(h.cards[0]?.summary).toContain("SPEC DRAFT");
  expect(await h.store.read("T1", "spec.md")).toContain("Make src/a.ts");
  await h.reach("T1", "needs-you");

  await h.engine.decide(first, "approve");
  await until(() => h.tasks.get("T1")?.stage === "merge" && h.tasks.get("T1")?.status === "done");
  expect(h.tasks.get("T1")?.note).toContain("No remote, so no PR");
  expect(existsSync(join(repo, "docs/ROADMAP.md"))).toBe(false);
  expect(h.notices).toContain("Approved T1's spec. A worker is starting.");
  await until(() => h.tasks.get("T1")?.worktree === undefined);
  expect(await $`git worktree list`.cwd(repo).text()).not.toContain("worktrees/T1");
  expect(h.updates.join()).toContain("T1 passed review. The repo has no remote, so the work is on branch orbit/t1-add-a");
  expect(await $`git log --oneline ${h.tasks.get("T1")!.branch!}`.cwd(repo).text()).toContain("feat: add a");
  // The commit the review judged is saved with the task, so the merge stage can list what came after it.
  expect((await h.store.load("T1"))!.reviewedHead).toBe((await $`git rev-parse ${h.tasks.get("T1")!.branch!}`.cwd(repo).text()).trim());
  expect(await Bun.file(join(repo, ".git/info/exclude")).text()).toContain(".orbit/state/");
});

test("an edit outside owned paths goes back to the worker, then to you", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts", "docs/b.md"] }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  // Put back and told once, then the second time it stops for you.
  expect(h.tasks.get("T1")?.status).toBe("blocked");
  expect(h.tasks.get("T1")?.note).toContain("outside its owned paths twice");
  expect(h.cards[1]!.summary).toContain("docs/b.md");
});

for (const agent of ["claude", "codex"] as const) {
  test(`owned.alsoEditable keeps a ${agent} worker's edit to a matching file, owns that exact file and says so`, async () => {
    const repo = await tempRepo();
    const thread: string[] = [];
    const workflow = { owned: { alsoEditable: ["test/**"] }, implement: { agent } };
    const h = harness(repo, fakeAgents({ write: ["src/a.ts", "test/b.test.ts"] }), 3, undefined, {}, offline, thread, workflow);
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await h.engine.decide(await h.specCard("T1"), "approve");
    await until(() => h.tasks.get("T1")?.status === "done");
    // Not put back, and no second turn or block.
    expect(h.tasks.get("T1")?.status).not.toBe("blocked");
    expect(h.tasks.get("T1")?.owned).toEqual(["src", "test/b.test.ts"]);
    expect(await $`git show orbit/t1-add-a:test/b.test.ts`.cwd(repo).text()).toBe("x\n");
    const lines = thread.filter((l) => l.includes("owned.alsoEditable"));
    expect(lines).toEqual(["T1: Orbit added test/b.test.ts to the task's owned paths: they match owned.alsoEditable."]);
    expect(await h.store.read("T1", "events.jsonl")).toContain('"type":"also_editable"');
  });
}

test("owned.alsoEditable keeps a matching file the worker changes while resolving a rebase conflict", async () => {
  const repo = await tempRepo();
  // A clone stands in for GitHub, so main can move there during the build.
  const origin = await mkdtemp(join(tmpdir(), "orbit-origin-"));
  await $`git clone -q ${repo} ${origin}`.quiet();
  await $`git config user.email t@t && git config user.name t`.cwd(origin).quiet();
  await githubOrigin(repo, origin);
  const agents = fakeAgents({ write: (prompt) => (prompt.includes("Orbit is rebasing") ? ["test/b.test.ts", "docs/c.md"] : ["README.md"]) });
  const conflicting: StartAgent = async (o) => {
    const s = await agents(o);
    return { ...s, prompt: async (text: string) => {
      if (text.includes("Orbit is rebasing")) await Bun.write(join(o.cwd, "README.md"), "both\n");
      else if (o.instructions?.includes("You are a worker")) await $`echo main > README.md && git commit -qam main`.cwd(origin).quiet();
      return s.prompt(text);
    } };
  };
  const thread: string[] = [];
  const forge: Forge = { ...offline, open: async () => "https://example.test/pr/1" };
  const h = harness(repo, conflicting, 3, undefined, { advance: "auto" }, forge, thread, { owned: { alsoEditable: ["test/**"] } });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["README.md"] });
  await until(() => h.notices.some((n) => n.includes("draft PR opened")));
  expect(h.tasks.get("T1")?.owned).toEqual(["README.md", "test/b.test.ts"]);
  expect(await $`git show orbit/t1-add-a:test/b.test.ts`.cwd(repo).text()).toBe("x\n");
  expect((await $`git ls-tree -r --name-only orbit/t1-add-a`.cwd(repo).text()).split("\n")).not.toContain("docs/c.md");
  expect(thread.filter((l) => l.includes("owned.alsoEditable"))).toEqual(["T1: Orbit added test/b.test.ts to the task's owned paths: they match owned.alsoEditable."]);
  expect(await h.store.read("T1", "events.jsonl")).toContain('"type":"also_editable"');
});

test("at default settings a worker may change an existing test outside its owned paths", async () => {
  const repo = await tempRepo();
  const thread: string[] = [];
  const h = harness(repo, fakeAgents({ write: ["src/a.ts", "tests/interactions/test_a.lua"] }), 3, undefined, {}, offline, thread);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(h.tasks.get("T1")?.owned).toEqual(["src", "tests/interactions/test_a.lua"]);
  expect(thread.filter((l) => l.includes("owned.alsoEditable"))).toEqual(["T1: Orbit added tests/interactions/test_a.lua to the task's owned paths: they match owned.alsoEditable."]);
});

test("with owned.alsoEditable empty a test outside the owned paths is put back", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts", "test/b.test.ts"] }), 3, undefined, {}, offline, [], { owned: { alsoEditable: [] } });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  expect(h.tasks.get("T1")?.status).toBe("blocked");
  expect(h.tasks.get("T1")?.owned).toEqual(["src"]);
});

test("owned.alsoEditable leaves a file that matches nothing to be put back", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts", "docs/b.md"] }), 3, undefined, {}, offline, [], { owned: { alsoEditable: ["test/**"] } });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  expect(h.tasks.get("T1")?.status).toBe("blocked");
  expect(h.tasks.get("T1")?.owned).toEqual(["src"]);
});

test("reviewers that want changes send the task back, then it comes to you", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts"], verdict: "changes" }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  expect(h.cards[1]!.stage).toBe("review");
  expect(h.cards[1]!.actions).toEqual(["open PR anyway", "stop"]);
  // A card with no third choice ignores it.
  await h.engine.decide(h.cards[1]!.id, "again");
  expect(h.tasks.get("T1")?.status).toBe("needs-you");
});

test("a task's note goes when it moves, so \"open PR anyway\" leaves no review note behind", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts"], verdict: "changes" }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  expect(h.tasks.get("T1")?.note).toBeTruthy();
  const seen: (string | undefined)[] = [];
  const stop = setInterval(() => { const t = h.tasks.get("T1"); if (t?.stage === "merge") seen.push(t.note); }, 1);
  await h.engine.decide(h.cards[1]!.id, "approve");
  await h.reach("T1", "done");
  clearInterval(stop);
  expect(h.tasks.get("T1")?.note).not.toMatch(/review/i);
  expect(seen.every((n) => !n || !/review|changes/i.test(n))).toBe(true);
});

test("a task passes when every reviewer approves, at the highest risk any gave", () => {
  const ok = { reviewer: "r", verdict: "approve" as const, risk: "medium" as const, summary: "s", findings: [] };
  expect(combine([ok, { ...ok, risk: "low" }])).toEqual({ pass: true, risk: "medium" });
  expect(combine([ok, { ...ok, verdict: "changes" }]).pass).toBe(false);
  expect(combine([]).pass).toBe(false);
});

test("a repo with no commits refuses the task, so the orchestrator can tell you", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orbit-"));
  await $`git init -q`.cwd(dir);
  const h = harness(dir, fakeAgents({ write: [] }));
  await expect(h.engine.createTask({ title: "x", brief: "x", owned: ["src"] })).rejects.toThrow("no commits");
});

test("a repo without a GitHub origin refuses the task, in the chat too", async () => {
  await originCheck.real(async () => {
    const repo = await tempRepo();
    const h = harness(repo, fakeAgents({ write: [] }));
    for (const [setUp, wording] of [["true", "no remote named origin"], ["git remote add origin https://gitlab.com/o/r.git", "isn't on GitHub"]] as const) {
      await $`sh -c ${setUp}`.cwd(repo).quiet();
      const found = (await git.originProblem(repo))!;
      const message = `${found.problem} ${found.fix}`;
      expect(message).toContain(wording);
      await expect(h.engine.createTask({ title: "x", brief: "x", owned: ["src"] })).rejects.toThrow(message);
      expect(h.notices.at(-1)).toBe(message);
    }
    expect(await h.store.load("T1")).toBeUndefined();
    expect(h.tasks.size).toBe(0);
  });
});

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
  await h.store.save({ id: "T9", title: "old", stage: "merge", status: "done", owned: [], worktree: join(repo, ".orbit/state/worktrees/T9"), branch: "orbit/t9" });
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
  await h.store.save({ id: "T9", title: "old", stage: "merge", status: "done", owned: [], worktree, branch: "orbit/t9" });
  const file = join(repo, "log.jsonl");
  initLog(repo, {}, file);
  try { await h.engine.sweep(); } finally { stopLog(); }
  expect(existsSync(worktree)).toBe(true);
  expect(h.notices).toEqual([]);
  const kept = (await Bun.file(file).text()).trim().split("\n").map((l) => JSON.parse(l)).find((l) => l.event === "worktree_kept");
  expect(kept).toMatchObject({ src: "engine", task: "T9", worktree });
});

type MergeHooks = { merged(t: Task, base: string, sha: string): Promise<void>; done(t: Task): Promise<void> };
const mergeHooks = (h: ReturnType<typeof harness>) => (h.engine as unknown as { mergeWork(): MergeHooks }).mergeWork();

async function finishedTask(repo: string, h: ReturnType<typeof harness>, n: number, status: Task["status"], dirty = false) {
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
  try { await mergeHooks(h).merged(task, "main", "abc"); } finally { stopLog(); }
  expect(await branches(repo)).toContain("orbit/t9");
  expect(h.notices.filter((n) => n.includes("branch"))).toEqual([]);
  expect((await h.store.load("T9"))?.status).toBe("done");
  const kept = (await Bun.file(file).text()).trim().split("\n").map((l) => JSON.parse(l)).find((l) => l.event === "branch_kept");
  expect(kept).toMatchObject({ src: "engine", task: "T9", branch: "orbit/t9" });
});

/** A bare origin that has orbit/t9 and orbit/shots, and a tracking ref here for each, plus one for a branch already gone. */
async function withOrigin(repo: string) {
  const remote = `${repo}.origin.git`;
  await $`git branch -f orbit/shots HEAD && git clone -q --bare ${repo} ${remote} && git remote add origin ${remote} && git branch -D orbit/shots`.cwd(repo).quiet();
  for (const b of ["orbit/t9", "orbit/shots", "orbit/stale"]) await $`git update-ref ${"refs/remotes/origin/" + b} HEAD`.cwd(repo).quiet();
  return { remote, drop: () => $`git update-ref -d refs/heads/orbit/t9`.cwd(remote).quiet() };
}
const tracking = async (repo: string) => (await $`git for-each-ref --format=%\(refname:lstrip=2\) refs/remotes`.cwd(repo).text()).trim().split("\n");
const hasTracking = (repo: string) => existsSync(join(repo, ".git/refs/remotes/origin/orbit/t9"));
const goneWaits = (h: ReturnType<typeof harness>, waits: number[]) => { (h.engine as unknown as { limits: { goneWaits: number[] } }).limits.goneWaits = waits; };
/** Merges T9 with the log on, and returns the line that says why its origin/ entry was kept. */
async function mergedKeeping(repo: string, h: ReturnType<typeof harness>, task: Task) {
  const file = join(repo, "log.jsonl");
  initLog(repo, {}, file);
  try {
    await mergeHooks(h).merged(task, "main", "abc");
    await until(() => existsSync(file) && readFileSync(file, "utf8").includes('"tracking_ref_kept"'));
  } finally { stopLog(); }
  return (await Bun.file(file).text()).trim().split("\n").map((l) => JSON.parse(l)).find((l) => l.event === "tracking_ref_kept");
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
  for (const [why, reachable] of [["still on origin", true], ["couldn't ask origin", false]] as const) {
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

test("a task carried on after a reload is queued again, with no notice", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "first", stage: "build", status: "blocked", owned: [] });
  await h.store.save({ id: "T2", title: "next", stage: "build", status: "working", parked: true, owned: [], after: ["T1"] });
  await h.engine.resume();
  expect(await h.store.load("T2")).toMatchObject({ stage: "build", status: "queued" });
  expect(h.notices.filter((n) => n.includes("T2"))).toEqual([]);
});

test("a worker that hits the usage limit waits for its reset and says why", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [], limited: true }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  expect(await waiting(h)).toMatchObject({ stage: "build", status: "queued", note: expect.stringMatching(/^Claude is out of quota until .*\d\d:\d\d$/) });
  await until(() => !!h.cards.at(-1)?.title.includes("out of quota"));
});

test("a quota stop blocks the task as a usage limit, naming the agent, with no reminder", async () => {
  let turns = 0;
  const base = fakeAgents({ write: [] });
  const agents: StartAgent = async (o) => o.role !== "implement" ? base(o) : { async prompt() { turns++; throw new UsageLimitError("codex", "Quota exceeded. Check your plan and billing details."); }, async cancel() {}, close() {} };
  const h = harness(await tempRepo(), agents);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "blocked");
  expect(h.tasks.get("T1")?.note).toBe("Codex usage limit: Quota exceeded. Check your plan and billing details.");
  expect(turns).toBe(1);
});

const TIMED = "You've hit your 5-hour limit · resets 12:40pm", UNTIMED = "You've hit your 5-hour limit";
/** Resolves once the task waits for a usage limit to reset. */
const waiting = (h: ReturnType<typeof harness>) => h.engine.moves.next("T1", (t) => !!t.limited);
/** Reviewers on claude are out of usage. The fallback, codex, hands in a verdict unless it's out too, with no reset time. */
function limitedReviewers(spareLimited = false, limit = TIMED) {
  const base = fakeAgents({ write: ["src/a.ts"] });
  const opened: { agent?: string; model?: string; access?: string; prompt: string }[] = [];
  const agents: StartAgent = async (o) => {
    const real = await base(o);
    if (o.role !== "review") return real;
    return { ...real, async prompt(text: string) {
      opened.push({ agent: o.agent, model: o.model, access: o.access, prompt: text });
      if (o.agent === "claude") throw new UsageLimitError("claude", limit);
      if (spareLimited) throw new UsageLimitError("codex", "Quota exceeded.");
      return real.prompt(text);
    } };
  };
  return { agents, opened };
}
const withFallback = { reviewers: [{ agent: "claude" as const, model: "opus" }], reviewFallback: { agent: "codex" as const } };

test("a reviewer on its usage limit is handed to the fallback, whose verdict counts as its own", async () => {
  const { agents, opened } = limitedReviewers();
  const thread: string[] = [];
  const h = harness(await tempRepo(), agents, 3, undefined, {}, offline, thread, withFallback);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(opened.map((o) => o.agent)).toEqual(["claude", "codex"]);
  expect(opened[1]).toMatchObject({ access: "read-only", prompt: opened[0]!.prompt });
  expect(thread).toContain("T1: Review by claude/opus: usage limit, handed to codex");
  expect(JSON.parse((await h.store.read("T1", "review.json"))!)).toMatchObject([{ reviewer: "claude/opus", verdict: "approve" }]);
});

/** The reason a task blocks once its reviewer and the fallback have both failed. */
const bothFailed = (reviewer: string, spare: string, name = "claude/opus", fallback = "codex") => `Reviewer ${name} and its fallback ${fallback} both failed, so the task wasn't judged.\n\n- ${reviewer}\n- ${spare}\n\nA retry starts with ${name}. If an agent or model is wrong (the model may not exist), type /model in its thread to give it another.`;

for (const [spare, limit] of [[true, TIMED], [true, UNTIMED], [false, TIMED], [false, UNTIMED]] as const) {
  const ends = limit === TIMED ? "waits for the reset" : "blocks the task, as no limit has a time";
  test(`a reviewer on its usage limit with ${spare ? "a limited fallback" : "no fallback"} ${ends}`, async () => {
    const { agents, opened } = limitedReviewers(true, limit);
    const h = harness(await tempRepo(), agents, 3, undefined, {}, offline, [], spare ? withFallback : { reviewers: withFallback.reviewers });
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await h.engine.decide(await h.specCard("T1"), "approve");
    if (limit === TIMED) expect((await waiting(h)).note).toStartWith("Claude is out of quota until ");
    else expect((await h.reach("T1", "blocked")).note).toBe(spare ? bothFailed(`claude/opus hit its usage limit: ${UNTIMED}`, "codex hit its usage limit: Quota exceeded.") : `Claude usage limit: ${UNTIMED}`);
    expect(opened.map((o) => o.agent)).toEqual(spare ? ["claude", "codex"] : ["claude"]);
  });
}

/** Reviewers on claude fail as their session starts, before any prompt. So does the fallback, codex, when spareLimited is set. */
function limitedStarts(error: () => Error = () => new UsageLimitError("claude", TIMED), spareLimited = false) {
  const base = fakeAgents({ write: ["src/a.ts"] });
  const started: (string | undefined)[] = [], prompted: (string | undefined)[] = [];
  const agents: StartAgent = async (o) => {
    if (o.role !== "review") return base(o);
    started.push(o.agent);
    if (o.agent === "claude") throw error();
    if (spareLimited) throw new UsageLimitError("codex", "Quota exceeded.");
    const real = await base(o);
    return { ...real, async prompt(text: string) { prompted.push(o.agent); return real.prompt(text); } };
  };
  return { agents, started, prompted };
}

// The supervisor passes a start's error on as plain text, so both forms count.
for (const [form, error] of [["", undefined], [", as the supervisor's plain text", () => new Error("Claude usage limit: You've hit your 5-hour limit")]] as const) test(`a reviewer that hits its usage limit while starting is handed to the fallback${form}`, async () => {
  const { agents, started, prompted } = limitedStarts(error);
  const thread: string[] = [];
  const h = harness(await tempRepo(), agents, 3, undefined, {}, offline, thread, withFallback);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "done");
  expect(started).toEqual(["claude", "codex"]);
  expect(prompted).toEqual(["codex"]);
  expect(thread.filter((l) => l.includes("usage limit"))).toEqual(["T1: Review by claude/opus: usage limit, handed to codex"]);
  expect(JSON.parse((await h.store.read("T1", "review.json"))!)).toMatchObject([{ reviewer: "claude/opus", verdict: "approve" }]);
});

for (const [spare, limit] of [[true, TIMED], [true, UNTIMED], [false, TIMED], [false, UNTIMED]] as const) {
  const ends = limit === TIMED ? "waits for the reset" : "blocks the task, as no limit has a time";
  test(`a reviewer that hits its usage limit while starting, with ${spare ? "a limited fallback" : "no fallback"}, ${ends}`, async () => {
    const { agents, started } = limitedStarts(() => new UsageLimitError("claude", limit), true);
    const h = harness(await tempRepo(), agents, 3, undefined, {}, offline, [], spare ? withFallback : { reviewers: withFallback.reviewers });
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await h.engine.decide(await h.specCard("T1"), "approve");
    if (limit === TIMED) expect((await waiting(h)).note).toStartWith("Claude is out of quota until ");
    else expect((await h.reach("T1", "blocked")).note).toBe(spare ? bothFailed(`claude/opus hit its usage limit: ${UNTIMED}`, "codex hit its usage limit: Quota exceeded.") : `Claude usage limit: ${UNTIMED}`);
    expect(started).toEqual(spare ? ["claude", "codex"] : ["claude"]);
  });
}

/** What a reviewer does with its nth session. start runs as the session starts, and turn in place of a verdict. Either can throw. */
type Seat = { start?: (n: number) => unknown; turn?: (o: StageSessionOptions, n: number) => unknown };
/**
 * A task on claude/opus with codex as the fallback. Each agent hands in a verdict unless its seat says otherwise. More
 * can set the workflow, the budget and how long an outside error waits.
 */
async function handing(seats: Record<string, Seat>, more: { workflow?: Partial<Workflow>; budget?: { task?: number }; waits?: number[]; autonomy?: "hands-off"; limits?: Record<string, { until: string }> } = {}) {
  const base = fakeAgents({ write: ["src/a.ts"] });
  const started: string[] = [], opened: { agent: string; access?: string; prompt: string }[] = [], thread: string[] = [];
  const agents: StartAgent = async (o: StageSessionOptions) => {
    const real = await base(o);
    if (o.role !== "review") return real;
    const agent = o.agent!, n = started.filter((a) => a === agent).length + 1;
    started.push(agent);
    await seats[agent]?.start?.(n);
    return { ...real, async prompt(text: string) {
      opened.push({ agent, access: o.access, prompt: text });
      if (seats[agent]?.turn) await seats[agent].turn(o, n); else await real.prompt(text);
    } };
  };
  const repo = await tempRepo();
  if (more.limits) await Bun.write(join(repo, ".orbit/state/limits.json"), JSON.stringify(more.limits));
  const h = harness(repo, agents, 3, more.budget, {}, offline, thread, { ...withFallback, ...more.workflow }, more.waits ?? [10, 10, 10]);
  if (more.autonomy) h.engine.autonomy = () => more.autonomy!;
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  const handed = () => thread.filter((l) => l.includes("handed to"));
  const waited = () => thread.filter((l) => l.includes("trying again"));
  return { ...h, repo, thread, started, opened, handed, waited, note: async () => (await h.store.load("T1"))?.note, saved: async () => JSON.parse((await h.store.read("T1", "review.json"))!) };
}
const fails = (error: () => Error) => () => { throw error(); };
const block = (o: StageSessionOptions) => callTool(o, "report_blocked", { reason: "I can't read\nthe diff" });

for (const [when, turn, why, prompts] of [
  ["ends with no verdict", () => {}, "The reviewer claude/opus ended its turn without calling submit_verdict, even after a reminder.", 4],
  ["errors", fails(() => new Error("read ECONNRESET\n  at socket")), "read ECONNRESET at socket", 2],
  ["reports it can't review", block, `It reported it can't review: "I can't read the diff"`, 2],
] as const) {
  test(`a reviewer that ${when} twice is handed to the fallback, whose verdict counts as its own`, async () => {
    const h = await handing({ claude: { turn } });
    await h.reach("T1", "done");
    expect(h.started).toEqual(["claude", "claude", "codex"]);
    expect(h.opened).toHaveLength(prompts + 1);
    expect(h.opened.at(-1)).toEqual({ agent: "codex", access: "read-only", prompt: h.opened[0]!.prompt });
    expect(h.handed()).toEqual([`T1: Review by claude/opus: failed twice, handed to codex: ${why}`]);
    expect(h.waited()).toEqual([]);
    expect(await h.saved()).toMatchObject([{ reviewer: "claude/opus", verdict: "approve" }]);
    const t = (await h.store.load("T1"))!;
    expect([t.reviews, t.rounds ?? 0, t.sentBack ?? 0]).toEqual([1, 0, 0]);
  });
}

test("with no fallback, a reviewer that fails twice blocks the task with the reason it always had", async () => {
  const h = await handing({ claude: { turn: fails(() => new Error("fetch failed")) } }, { workflow: { reviewFallback: undefined } });
  await h.reach("T1", "blocked");
  expect(h.started).toEqual(["claude", "claude"]);
  expect(await h.note()).toBe("Reviewer claude/opus failed twice, so the task wasn't judged. fetch failed Retry it. If its agent or model is wrong (the model may not exist), type /model in its thread to give it another.");
  expect(h.handed()).toEqual([]);
});

test("a failed guard check hands the review over at once, with no second try, wait or prompt to that session", async () => {
  // The text isn't the guard check's own, and names the network: only the error's type counts.
  const h = await handing({ claude: { start: fails(() => new GuardError("fetch failed")) } });
  await h.reach("T1", "done");
  expect(h.started).toEqual(["claude", "codex"]);
  expect(h.opened.map((o) => o.agent)).toEqual(["codex"]);
  expect(h.handed()).toEqual(["T1: Review by claude/opus: guard check failed, handed to codex: fetch failed"]);
  expect(h.waited()).toEqual([]);
});

test("with no fallback, a failed guard check blocks the task with its error", async () => {
  const h = await handing({ claude: { start: fails(() => new GuardError("no proof")) } }, { workflow: { reviewFallback: undefined } });
  await h.reach("T1", "blocked");
  expect(h.started).toEqual(["claude"]);
  expect(await h.note()).toBe("no proof");
});

test("a reviewer that can't start for another reason gets a second try, then goes to the fallback", async () => {
  // The words of a guard check, with no marker, as from an older supervisor.
  const h = await handing({ claude: { start: fails(() => new Error("The guard didn't block the test write.")) } });
  await h.reach("T1", "done");
  expect(h.started).toEqual(["claude", "claude", "codex"]);
  expect(h.opened.map((o) => o.agent)).toEqual(["codex"]);
  expect(h.handed()).toEqual(["T1: Review by claude/opus: failed twice, handed to codex: The guard didn't block the test write."]);
});

test("with no fallback, a reviewer that can't start blocks the task at once", async () => {
  const h = await handing({ claude: { start: fails(() => new Error("no such model")) } }, { workflow: { reviewFallback: undefined } });
  await h.reach("T1", "blocked");
  expect(h.started).toEqual(["claude"]);
  expect(await h.note()).toBe("no such model");
});

test("an outside error as a reviewer starts is waited out first, and goes to the fallback once the waits are used up", async () => {
  const h = await handing({ claude: { start: fails(() => new Error("fetch failed")) } });
  await h.reach("T1", "done");
  expect(h.waited()).toHaveLength(3);
  expect(h.started).toEqual(["claude", "claude", "claude", "claude", "codex"]);
  expect(h.handed()).toEqual(["T1: Review by claude/opus: failed twice, handed to codex: fetch failed"]);
});

test("an outside error as the fallback starts uses the waits that are left, then blocks with both reasons", async () => {
  const down = fails(() => new Error("fetch failed"));
  const h = await handing({ claude: { start: (n) => { if (n > 1) throw new Error("no such model"); down(); } }, codex: { start: down } });
  await h.reach("T1", "blocked");
  // One wait on claude, and the other two on codex.
  expect(h.waited()).toHaveLength(3);
  expect(h.started).toEqual(["claude", "claude", "claude", "codex", "codex", "codex"]);
  expect(h.handed()).toHaveLength(1);
  expect(await h.note()).toBe(bothFailed("claude/opus failed twice: no such model", "codex couldn't start: fetch failed"));
});

test("a usage limit is never one of the failed tries: it hands over as a limit, and the fallback still gets two", async () => {
  const h = await handing({
    claude: { turn: (_, n) => { throw n === 1 ? new Error("boom") : new UsageLimitError("claude", "You've hit your limit"); } },
    codex: { turn: (o, n) => { if (n === 1) throw new Error("bang"); return callTool(o, "submit_verdict", verdictArgs()); } },
  });
  await h.reach("T1", "done");
  expect(h.started).toEqual(["claude", "claude", "codex", "codex"]);
  expect(h.handed()).toEqual(["T1: Review by claude/opus: usage limit, handed to codex"]);
});

for (const [kind, seat, tries] of [["two failed tries", { turn: fails(() => new Error("boom")) }, 2], ["a failed guard check", { start: fails(() => new GuardError("no proof")) }, 1]] as const) {
  test(`after ${kind}, a usage limit that has reset doesn't bring the reviewer back`, async () => {
    // An old limit of the reviewer's, long over, as .orbit/state/limits.json keeps it.
    let judged = 0;
    const codex: Seat = { turn: (o) => callTool(o, "submit_verdict", verdictArgs(++judged === 1 ? "changes" : "approve")) };
    const h = await handing({ claude: seat, codex }, { limits: { "claude/opus": { until: "2026-01-01T00:00:00.000Z" } } });
    await h.reach("T1", "done");
    // The review after the fix stays with codex too, in its open session.
    expect(judged).toBe(2);
    expect(h.started).toEqual([...Array(tries).fill("claude"), "codex"]);
    expect(h.handed()).toHaveLength(1);
  });
}

for (const [kind, seat, tries, reviewer] of [
  ["two failed tries", { turn: fails(() => new Error("fetch failed")) }, 2, "claude/opus failed twice: fetch failed"],
  ["a failed guard check", { start: fails(() => new GuardError("no proof")) }, 1, "claude/opus failed its guard check: no proof"],
  ["a usage limit", { turn: fails(() => new UsageLimitError("claude", "You've hit your limit")) }, 1, "claude/opus hit its usage limit: You've hit your limit"],
] as const) {
  test(`after ${kind}, the fallback gets two tries, then the task blocks with both reasons and isn't retried`, async () => {
    const h = await handing({ claude: seat, codex: { turn: fails(() => new Error("Internal error: read ECONNRESET")) } });
    await h.reach("T1", "blocked");
    expect(h.started).toEqual([...Array(tries).fill("claude"), "codex", "codex"]);
    expect(await h.note()).toBe(bothFailed(reviewer, "codex failed twice: Internal error: read ECONNRESET"));
    expect(h.handed()).toHaveLength(1);
    expect(h.waited()).toEqual([]);
  });
}

test("a fallback that fails blocks the task, even when another reviewer's error would be waited out", async () => {
  const h = await handing({ claude: { turn: fails(() => new Error("boom")) }, codex: { turn: fails(() => new Error("bang")) }, antigravity: { start: fails(() => new Error("fetch failed")) } },
    { workflow: { reviewers: [{ agent: "antigravity" }, { agent: "claude", model: "opus" }] } });
  await h.reach("T1", "blocked");
  expect(await h.note()).toBe(bothFailed("claude/opus failed twice: boom", "codex failed twice: bang"));
  expect(h.waited()).toEqual([]);
});

for (const [what, error, orchestrators] of [["usage limit goes to you at once", () => new UsageLimitError("codex", "Quota exceeded."), false], ["other failure goes to the orchestrator first", () => new Error("bang"), true]] as const) {
  test(`at hands-off, a fallback's ${what}`, async () => {
    const h = await handing({ claude: { turn: fails(() => new Error("boom")) }, codex: { turn: fails(error) } }, { autonomy: "hands-off" });
    await until(() => h.tasks.get("T1")?.status === "blocked" && h.woke.some((w) => w.task === "T1"));
    expect(blockedCards(h.cards)).toHaveLength(orchestrators ? 0 : 1);
  });
}

test("later reviews stay on the fallback, a verdict of changes never hands over, and a retry after a block starts with the reviewer", async () => {
  let judged = 0;
  const h = await handing({
    claude: { turn: (o, n) => { if (n > 2) return callTool(o, "submit_verdict", verdictArgs("changes")); throw new Error("boom"); } },
    codex: { turn: (o) => { if (++judged > 1) throw new Error("bang"); return callTool(o, "submit_verdict", verdictArgs("changes")); } },
  });
  await h.reach("T1", "blocked");
  // Codex asked for changes. The next review went to it too, first in the session it had, then in a new one.
  expect(h.opened.map((o) => o.agent)).toEqual(["claude", "claude", "codex", "codex", "codex"]);
  expect(h.handed()).toHaveLength(1);
  expect(await h.note()).toBe(bothFailed("claude/opus failed twice: boom", "codex failed twice: bang"));
  expect((await h.store.load("T1"))!.reviews).toBe(1);
  await until(() => blockedCards(h.cards).length === 1);
  await h.engine.decide(blockedCards(h.cards)[0]!.id, "approve");
  await h.reach("T1", "needs-you");
  // Claude's changes are its own verdict each time, up to the cap.
  expect(new Set(h.opened.slice(5).map((o) => o.agent))).toEqual(new Set(["claude"]));
  expect(h.handed()).toHaveLength(1);
});

test("a failed reviewer waits only for the fallback's limit, and your retry then tries the reviewer twice, not for ever", async () => {
  const h = await handing({
    claude: { turn: fails(() => new Error("boom")) },
    codex: { turn: fails(() => new UsageLimitError("codex", "Individual quota reached. Resets in 3h.")) },
  }, { limits: { "claude/opus": { until: "2026-01-01T00:00:00.000Z" } } });
  expect((await waiting(h)).limited!.agent).toBe("codex");
  expect(h.started).toEqual(["claude", "claude", "codex"]);
  await until(() => blockedCards(h.cards).length === 1);
  await h.engine.decide(blockedCards(h.cards)[0]!.id, "approve");
  await until(() => h.started.length > 3);
  expect((await waiting(h)).limited!.agent).toBe("codex");
  // Codex is known to be out, so it isn't asked again.
  expect(h.started).toEqual(["claude", "claude", "codex", "claude", "claude"]);
  // Saved, so a reload during the wait still knows who has the review.
  expect(JSON.parse((await h.store.read("T1", "fallback.json"))!)).toEqual({ "claude/opus": { cause: "failed", error: "boom" } });
});

for (const stop of ["budget", "halt", "drop", "quit", "reload"] as const) {
  test(`a ${stop} in a reviewer's second try never hands over`, async () => {
    const hold = Promise.withResolvers<void>();
    let cut = false;
    const h = await handing({ claude: { turn: async (o, n) => {
      if (n === 1) throw new Error("boom");
      cut = true;
      if (stop === "budget") o.onEvent({ kind: "tokens", input: 5000, output: 10, cacheRead: 0, cacheWrite: 0 });
      else await hold.promise;
      throw new Error("The session was closed.");
    } } }, { budget: { task: 1000 } });
    await until(() => cut);
    if (stop === "halt") { halt(h.repo); h.engine.halt(); hold.resolve(); await h.reach("T1", "blocked"); expect((await h.store.load("T1"))?.halted).toBe(true); }
    else if (stop === "drop") { await h.engine.dropTask("T1", "no longer wanted"); hold.resolve(); }
    else if (stop === "quit") { h.engine.closeAll(); hold.resolve(); }
    else if (stop === "reload") { await h.engine.handOver(); hold.resolve(); }
    else { await h.reach("T1", "blocked"); expect(await h.note()).toContain("its budget is"); }
    await h.engine.reload.idle("flow");
    expect(h.started).toEqual(["claude", "claude"]);
    expect(h.handed()).toEqual([]);
    expect((await h.store.read("T1", "fallback.json")) ?? "{}").toBe("{}");
  });
}

test("a reviewer whose second try fails while Orbit waits to restart is handed over only once work carries on", async () => {
  const hold = Promise.withResolvers<void>();
  let second = false;
  const h = await handing({ claude: { turn: async (_, n) => { if (n === 2) { second = true; await hold.promise; } throw new Error("boom"); } } });
  await until(() => second);
  const drained = h.engine.reload.drain();
  hold.resolve();
  await drained;
  expect(h.started).toEqual(["claude", "claude"]);
  expect(h.handed()).toEqual([]);
});

const QUOTA = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h8m14s.";
/** An Antigravity reviewer in a real session, over the fake ACP v1 agent, with a fallback that approves. env picks what the agent does. */
function quotaReviewer(env: Record<string, string>) {
  onTestFinished(killAgents);
  const base = fakeAgents({ write: ["src/a.ts"] });
  const started: (string | undefined)[] = [];
  let prompts = 0;
  const agents: StartAgent = async (o) => {
    if (o.role !== "review") return base(o);
    started.push(o.agent);
    if (o.agent !== "antigravity") return base(o);
    const s = await startAgent({ ...o, env, command: ["bun", new URL("./fixtures/fake-agent-v1.ts", import.meta.url).pathname] });
    return { ...s, prompt: (text: string) => { prompts++; return s.prompt(text); } };
  };
  return { agents, started, prompts: () => prompts };
}
const agyReview = { reviewers: [{ agent: "antigravity" as const }] };
const runQuota = async (env: Record<string, string>, workflow: Partial<Workflow>, status: "done" | "waiting" | "blocked") => {
  const r = quotaReviewer(env);
  const thread: string[] = [];
  const h = harness(await tempRepo(), r.agents, 3, undefined, {}, offline, thread, workflow);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await (status === "waiting" ? waiting(h) : h.reach("T1", status));
  return { ...r, h, thread, task: h.tasks.get("T1")! };
};

for (const [when, env, prompts] of [
  ["ends its review with the quota message", { FAKE_SAYS: QUOTA }, 1],
  ["ends its review with the quota message after other text", { FAKE_SAYS: `I'll read the diff.\n${QUOTA}` }, 1],
  ["answers the guard check with the quota message", { FAKE_HOOK: "quota", FAKE_SAYS: QUOTA }, 0],
] as const) {
  test(`an Antigravity reviewer that ${when} is handed to the fallback straight away`, async () => {
    const r = await runQuota(env, { ...agyReview, reviewFallback: withFallback.reviewFallback }, "done");
    expect(r.started).toEqual(["antigravity", "codex"]);
    expect(r.prompts()).toBe(prompts);
    expect(r.thread.filter((l) => l.includes("usage limit"))).toEqual(["T1: Review by antigravity: usage limit, handed to codex"]);
    expect(r.thread.filter((l) => l.includes("guard"))).toEqual([]);
    expect(r.task.rounds ?? 0).toBe(0);
    expect(JSON.parse((await r.h.store.read("T1", "review.json"))!)).toMatchObject([{ reviewer: "antigravity", verdict: "approve" }]);
  });

  test(`with no fallback, an Antigravity reviewer that ${when} waits for the reset, and the guard isn't named`, async () => {
    const r = await runQuota(env, agyReview, "waiting");
    expect(r.task.note).toMatch(/^Antigravity is out of quota until (\w+ \d+ \w+ )?\d\d:\d\d$/);
    expect(JSON.stringify([r.h.cards, r.thread])).not.toContain("guard");
    expect(r.started).toEqual(["antigravity"]);
    expect(r.prompts()).toBe(prompts);
  });
}

test("an Antigravity reviewer that fails its guard check is handed to the fallback at once, and blocks the task with none", async () => {
  const why = "Orbit couldn't prove that Antigravity's guard hook is running, so it won't start the session: a write it should have refused went through.";
  const r = await runQuota({ FAKE_HOOK: "skip" }, { ...agyReview, reviewFallback: withFallback.reviewFallback }, "done");
  expect(r.started).toEqual(["antigravity", "codex"]);
  expect(r.prompts()).toBe(0);
  expect(r.thread.filter((l) => l.includes("handed to"))).toEqual([`T1: Review by antigravity: guard check failed, handed to codex: ${why}`]);
  const alone = await runQuota({ FAKE_HOOK: "skip" }, agyReview, "blocked");
  expect(alone.task.note).toBe(why);
  expect(alone.started).toEqual(["antigravity"]);
});

for (const [how, says] of [["mentions the quota message", `I checked that "quota reached" is matched: "${QUOTA}".`], ["ends with the quota message", QUOTA]] as const) {
  test(`an Antigravity review that hands in a verdict and ${how} is accepted`, async () => {
    const findings = ["src/a.ts:1 says quota reached"];
    const r = await runQuota({ FAKE_SUBMIT: JSON.stringify(verdictArgs("approve", { findings })), FAKE_SAYS: says }, { ...agyReview, reviewFallback: withFallback.reviewFallback }, "done");
    expect(r.started).toEqual(["antigravity"]);
    expect(r.prompts()).toBe(1);
    expect(JSON.parse((await r.h.store.read("T1", "review.json"))!)).toMatchObject([{ reviewer: "antigravity", verdict: "approve", findings }]);
  });
}

test("a handed-in step goes through when the reply mentions a limit", async () => {
  const base = fakeAgents({ write: ["src/a.ts"] });
  const agents: StartAgent = async (o) => {
    const s = await base(o);
    return { ...s, async prompt(text: string) { o.onEvent({ kind: "text", text: "You've hit your 5-hour limit · resets 12:40pm" }); await s.prompt(text); } };
  };
  const h = harness(await tempRepo(), agents);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "done");
});

test("with a task budget, an agent that reports no usage gets one notice across its turns", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: ["src/a.ts"] }), 3, { task: 1_000_000 });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "done");
  expect(h.notices.filter((n) => n.includes("no token usage"))).toEqual(["claude reports no token usage, so its tokens aren't counted and budgets can't stop it."]);
});

test("with no budget, or with usage reported, there's no notice about tokens", async () => {
  for (const [tokens, budget] of [[0, {}], [5, { task: 1_000_000 }]] as const) {
    const base = fakeAgents({ write: ["src/a.ts"] });
    const agents: StartAgent = async (o) => {
      const s = await base(o);
      return { ...s, async prompt(text: string) { if (tokens) o.onEvent({ kind: "tokens", input: tokens, output: 1, cacheRead: 0, cacheWrite: 0 }); await s.prompt(text); } };
    };
    const h = harness(await tempRepo(), agents, 3, budget);
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await h.engine.decide(await h.specCard("T1"), "approve");
    await h.reach("T1", "done");
    expect(h.notices.filter((n) => n.includes("no token usage"))).toEqual([]);
  }
});

test("resume carries an interrupted build on, and brings back waiting cards", async () => {
  const repo = await tempRepo();
  const thread: string[] = [];
  const h = harness(repo, fakeAgents({ write: ["src/a.ts"] }), 3, undefined, {}, offline, thread);
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "working", owned: ["src"] });
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "blocked", owned: ["src"], note: "No commits." });
  await h.store.save({ id: "T3", title: "c", stage: "spec", status: "needs-you", owned: ["src"] });
  await h.store.write("T3", "spec.md", "Build c");
  await h.store.save({ id: "T4", title: "d", stage: "merge", status: "done", owned: [] });
  await h.engine.resume();
  expect(thread).toContain("T1: Orbit closed while this was at build. It carried on from there.");
  expect(h.updates).toContain("Picked up from the last run: T1 carried on at build; T2 is blocked at build; T3 is needs-you at spec.");
  expect(h.cards.map((c) => c.taskId).sort()).toEqual(["T2", "T3"]);
  expect(h.cards.find((c) => c.taskId === "T3")?.id).toMatch(/^T3-spec-/);
  expect(h.updates.every((u) => !u.startsWith("[wake]"))).toBe(true);
  // With no remote, the carried-on build goes all the way to done.
  await h.reach("T1", "done");
});

test("resume runs an interrupted merge again", async () => {
  const repo = await tempRepo();
  const thread: string[] = [];
  const h = harness(repo, fakeAgents({ write: [] }), 3, undefined, {}, offline, thread);
  const wt = await git.addWorktree(repo, "T1", "a", []);
  await h.store.save({ id: "T1", title: "a", stage: "merge", status: "working", owned: ["src"], worktree: wt.path, branch: wt.branch, base: wt.base });
  await h.engine.resume();
  await h.reach("T1", "done");
  expect(thread).toContain("T1: Orbit closed while this was at merge. It carried on from there.");
  expect(h.cards).toEqual([]);
});

test("resume finishes a task at merge whose PR is already merged, and starts the task waiting on it", async () => {
  const repo = await tempRepo();
  const pr = "https://example.test/pr/1";
  const remote = await mkdtemp(join(tmpdir(), "orbit-remote-"));
  await $`git init -q --bare -b main`.cwd(remote).quiet();
  await githubOrigin(repo, remote);
  await $`git push -q origin main`.cwd(repo).quiet();
  const forge: Forge = { ...offline, view: async () => ({ state: "MERGED", sha: "abc", base: "main", checks: [] }) };
  const h = harness(repo, fakeAgents({ write: [] }), 3, undefined, {}, forge);
  const wt = await git.addWorktree(repo, "T1", "a", []);
  await h.store.save({ id: "T1", title: "a", stage: "merge", status: "working", owned: ["src"], worktree: wt.path, branch: wt.branch, base: wt.base, pr, prBase: "main" });
  await h.store.save({ id: "T2", title: "next", stage: "build", status: "working", parked: true, owned: [], after: ["T1"] });
  await h.engine.resume();
  await h.reach("T1", "done");
  expect(await h.store.load("T1")).toMatchObject({ status: "done", note: "The PR was merged outside Orbit." });
  await h.reach("T2", "queued");
});

test("a task shown after its PR's checks changed carries the newest ones", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }), 3, undefined, {}, offline);
  const task: Task = { id: "T1", title: "a", stage: "merge", status: "needs-you", owned: ["src"] };
  await h.store.save(task);
  const shown: Task["prChecks"][] = [];
  const show = h.engine["on"].task;
  h.engine["on"].task = (t) => { shown.push(t.prChecks); show(t); };
  // The checks are read between the save and the task being shown.
  const event = h.store.event.bind(h.store);
  h.store.event = async (id, e) => { h.store.patchPrChecks(id, (c) => { c.counts = { passed: 1, failed: 0, total: 1 }; }); await event(id, e); };
  await h.engine.moves.update(task, { note: "x" });
  expect(shown).toEqual([{ passed: 1, failed: 0, total: 1 }]);
});

test("resume checks the waiting PRs' states at once, and closes the card of a task it finishes", async () => {
  const repo = await tempRepo();
  const pr = "https://example.test/pr/1";
  let asked = 0;
  const forge: Forge = { ...offline, view: async () => ({ state: "MERGED", sha: "abc", base: "main", checks: [] }), states: async (_c, prs) => { asked++; return new Map(prs.map((p) => [p, { state: "MERGED" }])); } };
  const h = harness(repo, fakeAgents({ write: [] }), 3, undefined, {}, forge);
  await h.store.save({ id: "T1", title: "a", stage: "merge", status: "needs-you", owned: ["src"], pr, prBase: "main" });
  // Not before resume(), which restores the card from what it reads.
  await Bun.sleep(50);
  expect(asked).toBe(0);
  await h.engine.resume();
  // The interval is 15 seconds, so only the first check can finish it in time.
  await h.reach("T1", "done");
  expect(asked).toBe(1);
  expect(h.answered).toContain("T1 The PR was merged outside Orbit.");
  h.engine.closeAll();
});

/** fakeAgents, where the sessions of one role fail their first `times` prompts with an outside error. */
function failing(role: "spec" | "implement" | "review", times: number, o: { error?: string; prompts?: string[]; verdicts?: ("approve" | "changes")[]; after?: number } = {}): StartAgent {
  let seen = 0;
  const verdicts = o.verdicts ?? [];
  return async (s) => {
    const inner = await fakeAgents({ write: ["src/a.ts"], get verdict() { return s.role === "review" ? verdicts.shift() : undefined; } })(s);
    return {
      ...inner,
      async prompt(text: string) {
        if (s.role === role) {
          o.prompts?.push(text);
          const n = seen++ - (o.after ?? 0);
          if (n >= 0 && n < times) throw new Error(o.error ?? "Internal error");
        }
        await inner.prompt(text);
      },
    };
  };
}

/** A harness whose retries wait `wait` ms, with its task's spec approved. */
async function retrying(agents: StartAgent, wait = 10, forge: Forge = offline, repo?: string) {
  const thread: string[] = [];
  const at = repo ?? (await tempRepo());
  const h = harness(at, agents, 3, undefined, {}, forge, thread, { reviewers: [{ agent: "claude" }] }, [wait, wait, wait]);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  const lines = () => thread.filter((l) => l.includes("trying again"));
  return { ...h, repo: at, thread, lines };
}

const blockedCards = (cards: Card[]) => cards.filter((c) => c.id.includes("-blocked-"));

test("an outside error in build is tried again, with no block and no send-back or round", async () => {
  const dir = await tempRepo();
  // Under .orbit/state, so the log isn't a change the read-only spec agent gets blamed for.
  const file = join(dir, ".orbit/state/log.jsonl");
  initLog(dir, {});
  onTestFinished(stopLog);
  const h = await retrying(failing("implement", 1), 10, offline, dir);
  await h.reach("T1", "done");
  expect(h.lines()).toEqual(["T1: Agent error, trying again in 0.01s (1 of 3): Internal error"]);
  expect(blockedCards(h.cards)).toEqual([]);
  const t = (await h.store.load("T1"))!;
  expect([t.sentBack ?? 0, t.rounds ?? 0, t.reviews]).toEqual([0, 0, 1]);
  const events = (await Bun.file(file).text()).trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.event === "outside_retry");
  expect(events).toMatchObject([{ task: "T1", try: 1, message: "Internal error" }]);
});

test("an outside error in spec is tried again", async () => {
  const h = await retrying(failing("spec", 1));
  await h.reach("T1", "done");
  expect(h.lines()).toHaveLength(1);
});

test("an outside error as a reviewer starts is tried again at review", async () => {
  let failed = false;
  const inner = fakeAgents({ write: ["src/a.ts"] });
  const h = await retrying(async (s) => {
    if (s.role === "review" && !failed) { failed = true; throw new Error("fetch failed"); }
    return inner(s);
  });
  await h.reach("T1", "done");
  expect(h.lines()).toEqual(["T1: Network error, trying again in 0.01s (1 of 3): fetch failed"]);
  expect((await h.store.load("T1"))!.reviews).toBe(1);
});

test("an outside error in a fix round sends the findings again, and counts no extra round or review", async () => {
  const prompts: string[] = [];
  const h = await retrying(failing("implement", 1, { prompts, after: 1, verdicts: ["changes"] }));
  await h.reach("T1", "done");
  expect(prompts).toHaveLength(3);
  expect(prompts[2]).toContain("The reviewers asked for changes.");
  const t = (await h.store.load("T1"))!;
  expect([t.sentBack ?? 0, t.rounds, t.reviews]).toEqual([0, 1, 2]);
});

test("an outside error after a send-back keeps the note for the retry", async () => {
  const prompts: string[] = [];
  const inner = fakeAgents({ write: ["src/a.ts"] });
  const errors = ["boom", "Internal error"];
  const h = await retrying(async (s) => {
    const agent = await inner(s);
    return s.role !== "implement" ? agent : { ...agent, async prompt(text: string) {
      prompts.push(text);
      const error = errors.shift();
      if (error) throw new Error(error);
      await agent.prompt(text);
    } };
  });
  await h.reach("T1", "blocked");
  await h.engine.sendBack("T1", "MIND THE GAP");
  await h.reach("T1", "done");
  expect(prompts).toHaveLength(3);
  expect(prompts[2]).toContain("MIND THE GAP");
  expect((await h.store.load("T1"))!.sentBack).toBe(1);
});

test("a retried build is rebased onto what landed on main, as your retry is", async () => {
  const repo = await tempRepo();
  const remote = await mkdtemp(join(tmpdir(), "orbit-remote-"));
  await $`git init -q --bare -b main`.cwd(remote).quiet();
  await githubOrigin(repo, remote);
  await $`git push -q origin main`.cwd(repo).quiet();
  const inner = fakeAgents({ write: ["src/a.ts"] });
  let failed = false;
  let sawMain = false;
  const h = await retrying(async (s) => {
    const agent = await inner(s);
    return s.role !== "implement" ? agent : { ...agent, async prompt(text: string) {
      if (failed) { sawMain = existsSync(join(s.cwd, "other.txt")); return agent.prompt(text); }
      failed = true;
      await $`echo more > other.txt && git add other.txt && git commit -qm other && git push -q origin main`.cwd(repo).quiet();
      throw new Error("Internal error");
    } };
  }, 10, offline, repo);
  // The tests' forge can't open the PR, so the task stops there.
  await h.reach("T1", "blocked");
  expect(sawMain).toBe(true);
});

test("once the tries are used up the task blocks, and the note says how often it was tried", async () => {
  const h = await retrying(failing("implement", Infinity));
  await h.reach("T1", "blocked");
  expect(h.tasks.get("T1")?.note).toBe("Internal error\n\nOrbit tried again 3 times before blocking.");
  expect(h.lines()).toHaveLength(3);
  expect(h.lines()[2]).toContain("(3 of 3)");
  expect(blockedCards(h.cards)).toHaveLength(1);
  // Your retry starts the count again.
  await h.engine.decide(blockedCards(h.cards)[0]!.id, "approve");
  await until(() => h.lines().length === 6);
});

for (const stop of ["drop", "halt", "close"] as const) {
  test(`a ${stop} during the wait stops the retries`, async () => {
    const prompts: string[] = [];
    const h = await retrying(failing("implement", Infinity, { prompts }), 300);
    await until(() => h.lines().length === 1);
    if (stop === "drop") await h.engine.dropTask("T1", "no longer wanted");
    else if (stop === "halt") { halt(h.repo); h.engine.halt(); await h.reach("T1", "blocked"); }
    else h.engine.closeAll();
    // A positive signal first: the stop has taken effect. Then wait out the retry delay to see nothing starts.
    if (stop === "drop") await until(() => h.tasks.get("T1")?.status === "dropped");
    else if (stop === "halt") await until(() => h.tasks.get("T1")?.halted === true);
    else await until(() => h.engine.reload.closing);
    await Bun.sleep(600);
    expect(prompts).toHaveLength(1);
    expect((await h.store.load("T1"))!.status).toBe(stop === "drop" ? "dropped" : stop === "halt" ? "blocked" : "working");
    if (stop === "halt") expect((await h.store.load("T1"))!.halted).toBe(true);
    expect(blockedCards(h.cards)).toEqual([]);
  });
}

test("a PR that fails to open once is tried again, and the task doesn't block", async () => {
  const repo = await tempRepo();
  const remote = await mkdtemp(join(tmpdir(), "orbit-remote-"));
  await $`git init -q --bare -b main`.cwd(remote).quiet();
  await githubOrigin(repo, remote);
  await $`git push -q origin main`.cwd(repo).quiet();
  let opens = 0;
  const forge: Forge = {
    ...offline,
    open: async () => { if (++opens === 1) throw new Error("gh pr create failed: GraphQL: Something went wrong while executing your query"); return "https://example.test/pr/1"; },
    view: async () => ({ state: "OPEN", sha: "abc123", base: "main", checks: [] }),
    required: async () => [],
  };
  const h = await retrying(fakeAgents({ write: ["src/a.ts"] }), 10, forge, repo);
  await h.reach("T1", "needs-you");
  expect(opens).toBe(2);
  expect(h.lines()).toEqual(["T1: GitHub error, trying again in 0.01s (1 of 3): Couldn't open a PR. gh pr create failed: GraphQL: Something went wrong while executing your query"]);
  expect(blockedCards(h.cards)).toEqual([]);
  expect((await h.store.load("T1"))!.pr).toBe("https://example.test/pr/1");
});

/** Each worker writes src/<its task id>.ts, and nothing on later rounds. */
const ownFile = (text: string) => { const id = text.match(/# Task (T\d+)/)?.[1]; return id ? [`src/${id}.ts`] : []; };
const done = (h: ReturnType<typeof harness>, id: string) => h.tasks.get(id)?.status === "done";

test("independent tasks run in parallel, up to the worker limit", async () => {
  const repo = await tempRepo();
  const peak = { now: 0, max: 0 };
  const h = harness(repo, fakeAgents({ write: ownFile, slow: 800, peak }), 2);
  for (const n of ["1", "2", "3"]) await h.engine.createTask({ title: n, brief: n, owned: [`src/T${n}.ts`] });
  for (const id of ["T1", "T2", "T3"]) await h.engine.decide(await h.specCard(id), "approve");
  expect(h.tasks.get("T3")?.status).toBe("queued");
  expect(h.tasks.get("T3")?.note).toBe("Waiting for a free worker. 2 are busy.");
  await until(() => ["T1", "T2", "T3"].every((id) => done(h, id)));
  expect(peak.max).toBe(2);
});

test("tasks that own the same paths run one after the other", async () => {
  const repo = await tempRepo();
  const peak = { now: 0, max: 0 };
  const h = harness(repo, fakeAgents({ write: ownFile, slow: 100, peak }));
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src"] });
  await h.engine.createTask({ title: "b", brief: "b", owned: ["src/T2.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.engine.decide(await h.specCard("T2"), "approve");
  expect(h.tasks.get("T2")?.note).toBe("Waiting for T1, which owns some of the same paths.");
  await until(() => done(h, "T1") && done(h, "T2"));
  expect(peak.max).toBe(1);
});

test("a task that builds on another waits for it, then starts from its branch", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ownFile, slow: 50 }));
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/T1.ts"] });
  await h.engine.createTask({ title: "b", brief: "b", owned: ["src/T2.ts"], after: ["T1"] });
  await h.engine.decide(await h.specCard("T2"), "approve");
  expect(h.tasks.get("T2")?.note).toBe("Waiting for T1 to finish.");
  expect(h.notices.at(-1)).toBe("Approved T2's spec. It's queued: waiting for T1 to finish.");
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => done(h, "T2"));
  const t2 = h.tasks.get("T2")!;
  expect(await $`git show ${t2.branch}:src/T1.ts`.cwd(repo).nothrow().text()).toContain("x");
});

test("a task starts from main, not the branch of an after task whose PR merged", async () => {
  const repo = await tempRepo();
  const forge: Forge = { ...offline, view: async () => ({ state: "MERGED", sha: "abc", base: "main", checks: [] }) };
  const h = harness(repo, fakeAgents({ write: ownFile }), 3, undefined, {}, forge);
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/T1.ts"] });
  await h.engine.createTask({ title: "b", brief: "b", owned: ["src/T2.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.engine.decide(await h.specCard("T2"), "approve");
  // Cleanup saves the task again after it's done, so the PR is set once the worktree is gone.
  await until(() => ["T1", "T2"].every((id) => done(h, id) && !h.tasks.get(id)!.worktree));
  // T1's PR merged. T2's work is only on its branch. Neither is on this repo's main, so each shows where T3 started.
  await h.engine.moves.update((await h.store.load("T1"))!, { pr: "https://example.test/pr/1" });
  await h.engine.createTask({ title: "c", brief: "c", owned: ["src/T3.ts"], after: ["T1"] });
  await h.engine.decide(await h.specCard("T3"), "approve");
  await until(() => done(h, "T3"));
  const has = async (id: string, file: string) => (await $`git cat-file -e ${h.tasks.get(id)!.branch}:${file}`.cwd(repo).quiet().nothrow()).exitCode === 0;
  expect(await has("T3", "src/T1.ts")).toBe(false);

  // With a mix, only the unmerged after task's branch is used.
  await h.engine.createTask({ title: "d", brief: "d", owned: ["src/T4.ts"], after: ["T1", "T2"] });
  await h.engine.decide(await h.specCard("T4"), "approve");
  await until(() => done(h, "T4"));
  expect(await has("T4", "src/T1.ts")).toBe(false);
  expect(await has("T4", "src/T2.ts")).toBe(true);
});

test("a task whose dependency is dropped comes to you", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ownFile }));
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/T1.ts"] });
  await h.engine.createTask({ title: "b", brief: "b", owned: ["src/T2.ts"], after: ["T1"] });
  await h.engine.decide(await h.specCard("T2"), "approve");
  await h.engine.decide(await h.specCard("T1"), "reject");
  await h.reach("T2", "blocked");
  expect(h.tasks.get("T2")?.note).toContain("T1 was dropped");
});

test("create_task refuses a dependency that doesn't exist", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await expect(h.engine.createTask({ title: "b", brief: "b", owned: ["src"], after: ["T9"] })).rejects.toThrow("There's no task T9");
});

test("owned paths overlap when one contains the other", async () => {
  const { overlaps } = await import("../src/tasks/engine.ts");
  expect(overlaps(["src"], ["src/a.ts"])).toBe(true);
  expect(overlaps(["src/a.ts"], ["./src/a.ts"])).toBe(true);
  expect(overlaps(["src/a"], ["src/ab"])).toBe(false);
  expect(overlaps(["docs/"], ["src"])).toBe(false);
});

test("send_back gives a blocked task to its worker again with the note", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const base = fakeAgents({ write: ownFile });
  let fail = true;
  const agents: StartAgent = async (o) => {
    const s = await base(o);
    return { ...s, async prompt(text: string) { prompts.push(text); if (fail && !o.instructions?.includes("reviewer") && !o.instructions?.includes("spec agent")) { fail = false; throw new Error("boom"); } return s.prompt(text); } };
  };
  const h = harness(repo, agents);
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/T1.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "blocked");
  await h.engine.sendBack("T1", "Use tabs");
  await until(() => done(h, "T1"));
  expect(h.answered).toEqual(["T1 sent back: Use tabs"]);
  expect(prompts.some((p) => p.includes("Use tabs"))).toBe(true);
});

test("widened owned paths reach a new worker session, the old one closes, and an edit in them is committed", async () => {
  const repo = await tempRepo();
  const workers: { guard: string; closed: boolean; prompts: string[] }[] = [];
  const base = fakeAgents({ write: [] });
  const agents: StartAgent = async (o) => {
    if (!o.instructions?.includes("You are a worker")) return base(o);
    const w = { guard: JSON.stringify(o.owned), closed: false, prompts: [] as string[] };
    const first = workers.push(w) === 1;
    return {
      async prompt(text: string) {
        w.prompts.push(text);
        if (first) await callTool(o, "report_blocked", { reason: "I need src/b.ts" });
        else {
          await $`mkdir -p ${join(o.cwd, "src")} && echo x >> ${join(o.cwd, "src/a.ts")} && echo x >> ${join(o.cwd, "src/b.ts")}`;
          await callTool(o, "submit_build", { summary: "Done." });
        }
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() { w.closed = true; },
    };
  };
  const h = harness(repo, agents, 3, undefined, {}, offline, [], { owned: { alsoEditable: [] } });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/a.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "blocked");
  expect(workers[0]!.closed).toBe(false);
  await h.engine.addOwnedPaths("T1", ["src/b.ts"], "The change spans both");
  expect(workers[0]!.closed).toBe(true);
  await h.engine.sendBack("T1", "Carry on");
  await until(() => done(h, "T1"));
  expect(workers.length).toBe(2);
  expect(workers[1]!.guard).toContain('["src/a.ts","src/b.ts"]');
  expect(workers[1]!.prompts[0]).toContain("You own: src/a.ts, src/b.ts");
  expect(workers[1]!.prompts.length).toBe(1);
  const branch = h.tasks.get("T1")!.branch!;
  expect(await $`git show --name-only --format= ${branch}`.cwd(repo).text()).toContain("src/b.ts");
});

test("paths added after the spec reach the first review and the re-review, with their reasons", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  let blocked = false;
  const inner = fakeAgents({ write: ["src/a.ts"] });
  const agents: StartAgent = async (o) => {
    const reviewer = o.instructions?.includes("You are a reviewer");
    if (!reviewer && !o.instructions?.includes("You are a worker")) return inner(o);
    const session = await inner(o);
    return {
      ...session,
      async prompt(text: string) {
        if (reviewer) {
          prompts.push(text);
          await callTool(o, "submit_verdict", verdictArgs(prompts.length === 1 ? "changes" : "approve"));
        } else if (!blocked) {
          blocked = true;
          await callTool(o, "report_blocked", { reason: "I need more files" });
        } else return session.prompt(text);
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
    };
  };
  // One reviewer, so the second prompt is its re-review.
  const h = harness(repo, agents, 3, undefined, {}, offline, [], { reviewers: [{ agent: "claude" }] });
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/a.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "blocked");
  await h.engine.addOwnedPaths("T1", ["a.ts"], "R");
  await h.engine.addOwnedPaths("T1", ["b.ts"], "S");
  const spec = await h.store.read("T1", "spec.md");
  expect(spec).toContain("## Added owned paths\n");
  expect(spec).toContain("- `a.ts`\n  Reason: R\n- `b.ts`\n  Reason: S");
  await h.engine.addOwnedPaths("T1", ["a.ts", "src/a.ts"], "Again");
  expect(await h.store.read("T1", "spec.md")).toBe(spec!);
  await h.engine.sendBack("T1", "Carry on");
  await until(() => prompts.length === 2);
  expect(prompts[1]).toStartWith("The worker changed the branch since your last verdict.");
  for (const prompt of prompts) expect(prompt).toContain("## Added owned paths\nThe orchestrator added these to the task's owned paths. Don't count edits there as outside the spec.\n\n- `a.ts`\n  Reason: R\n- `b.ts`\n  Reason: S");
  await until(() => done(h, "T1"));
});

test("drop_task stops a task for good, even mid-build", async () => {
  const repo = await tempRepo();
  const ended = { n: 0 }, started = { n: 0 };
  const h = harness(repo, counted(fakeAgents({ write: ownFile, slow: 200 }), ended, started));
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/T1.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  // The worker's turn has started: "working" alone comes before its worktree and session, which a slow runner shows.
  await until(() => started.n >= 2);
  await h.engine.dropTask("T1", "Not needed");
  // The spec agent's turn and the worker's have ended. Once their flows end, nothing more can happen.
  await until(() => ended.n >= 2);
  await h.engine.reload.idle("flow");
  expect((await h.store.load("T1"))?.status).toBe("dropped");
  expect(h.cards.filter((c) => c.title.includes("blocked"))).toEqual([]);
});

test("a dropped task's item moves to Done in the roadmap file", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ownFile }));
  await h.engine.createTask({ title: "a", brief: "a", owned: ["src/T1.ts"] });
  await Bun.$`mkdir -p ${join(repo, "docs")}`;
  await Bun.write(join(repo, "docs/ROADMAP.md"), "# Roadmap\n\n## Plan\n\n- **T1 - a.** Do a.\n  - more\n- Other\n");
  await h.engine.dropTask("T1", "Not needed");
  const text = await Bun.file(join(repo, "docs/ROADMAP.md")).text();
  expect(text).toBe("# Roadmap\n\n## Plan\n\n- Other\n\n## Done\n\n- **T1 - a.** Dropped: The orchestrator dropped it: Not needed.\n");
});

test("a reply about a spec goes to its spec agent, and the revised draft is a new message with its own ID", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ownFile }));
  await h.engine.createTask({ title: "a", brief: "old brief", owned: ["src/T1.ts"] });
  const first = await h.specCard("T1");
  await h.reach("T1", "needs-you");
  expect(await h.engine.replySpec("T1", "Make it smaller")).toBe(true);
  await until(() => h.cards.filter((c) => c.taskId === "T1").length === 2);
  const [one, two] = h.cards;
  expect(two!.id).not.toBe(one!.id);
  expect(two!.title).toBe("T1 a - approve the revised spec");
  expect(two!.summary).toContain("Make it smaller");
  await h.reach("T1", "needs-you");
  await h.engine.decide(two!.id, "approve");
  expect(first).toBe(one!.id);
  // Past its spec, a reply isn't for the spec agent any more.
  expect(await h.engine.replySpec("T1", "x")).toBe(false);
});

for (const ends of ["hands in", "fails"]) {
  test(`a draft approved mid-revision stays approved when the revision ${ends}`, async () => {
    const repo = await tempRepo();
    const held = Promise.withResolvers<void>();
    let drafts = 0;
    const h = harness(repo, async (o) => ({
      async prompt() {
        const revision = ++drafts > 1;
        if (revision) {
          await held.promise;
          if (ends === "fails") throw new Error("The revision broke.");
        }
        await callTool(o, "submit_spec", { markdown: specMarkdown([revision ? "src/late.ts" : "src/a.ts"], revision ? "LATE REVISION" : "FIRST DRAFT") });
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {}, close() {},
    }), 0);
    await h.engine.createTask({ title: "a", brief: "b", owned: ["src/a.ts"] });
    const first = await h.specCard("T1");
    await h.reach("T1", "needs-you");
    expect(await h.engine.replySpec("T1", "Make it smaller")).toBe(true);
    await until(() => drafts === 2);
    await h.engine.decide(first, "approve");
    held.resolve();
    await until(() => !h.engine.reload.waitingFor.includes("T1"));
    expect(await h.store.load("T1")).toMatchObject({ stage: "build", status: "queued", owned: ["src/a.ts"] });
    expect(await h.store.read("T1", "spec.md")).toContain("FIRST DRAFT");
    expect(h.cards.map((c) => c.id)).toEqual([first]);
  });
}

test("a draft approved while the revision's checks run keeps its own spec.md", async () => {
  const repo = await tempRepo();
  const [checking, go] = [join(repo, ".git/checking"), join(repo, ".git/go")];
  let drafts = 0;
  // The check passes at once for the first draft, and holds the revision until the test lets it go.
  const check = `grep -q FIRST .orbit/state/tasks/T1/spec.md || { touch ${checking}; while [ ! -f ${go} ]; do sleep 0.05; done; }`;
  const h = harness(repo, async (o) => ({
    async prompt() {
      await callTool(o, "submit_spec", { markdown: specMarkdown(["src/a.ts"], ++drafts > 1 ? "LATE REVISION" : "FIRST DRAFT") });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {}, close() {},
  }), 0, undefined, { checks: [check] });
  await h.engine.createTask({ title: "a", brief: "b", owned: ["src/a.ts"] });
  const first = await h.specCard("T1");
  await h.reach("T1", "needs-you");
  await h.engine.replySpec("T1", "Make it smaller");
  await until(() => existsSync(checking));
  await h.engine.decide(first, "approve");
  await Bun.write(go, "");
  await until(() => !h.engine.reload.waitingFor.includes("T1"));
  expect(await h.store.read("T1", "spec.md")).toContain("FIRST DRAFT");
  expect(await h.store.load("T1")).toMatchObject({ stage: "build", status: "queued" });
  expect(h.cards.map((c) => c.id)).toEqual([first]);
});

/** Records each spec agent prompt, then runs the fake agents. */
function specPrompts(inner: StartAgent, into: string[]): StartAgent {
  return async (o) => {
    const s = await inner(o);
    return o.instructions?.includes("You are a spec agent") ? { ...s, prompt: (text: string) => (into.push(text), s.prompt(text)) } : s;
  };
}

test("a failing spec check gives the spec agent MAX_ROUNDS fix prompts, then blocks the task, and retry gives it fresh rounds", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const h = harness(repo, specPrompts(fakeAgents({ write: ownFile }), prompts), 3, undefined, { checks: ["echo SPEC-CHECK-OUTPUT; false"] });
  await h.engine.createTask({ title: "a", brief: "b", owned: ["src/T1.ts"] });
  await h.reach("T1", "blocked");
  expect(h.tasks.get("T1")?.stage).toBe("spec");
  expect(h.tasks.get("T1")?.note).toContain("spec's checks still fail");
  expect(prompts).toHaveLength(MAX_ROUNDS + 1);
  expect(prompts[1]).toContain("checks on your spec failed");
  expect(prompts[1]).toContain("SPEC-CHECK-OUTPUT");
  const blocked = h.cards.at(-1)!;
  expect(blocked.id).toMatch(/^T1-blocked-/);
  await h.engine.decide(blocked.id, "approve");
  await until(() => h.cards.filter((c) => c.id.startsWith("T1-blocked-")).length === 2);
  expect(h.tasks.get("T1")?.stage).toBe("spec");
  // Fresh rounds: the retry drafts MAX_ROUNDS + 1 more times, not once.
  expect(prompts).toHaveLength(2 * (MAX_ROUNDS + 1));
  expect(prompts.slice(MAX_ROUNDS + 1).filter((p) => p.includes("checks on your spec failed"))).toHaveLength(MAX_ROUNDS);
});

test("every card gets its own ID", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ownFile }));
  await h.engine.createTask({ title: "a", brief: "b", owned: ["src/T1.ts"] });
  await h.reach("T1", "needs-you");
  await h.engine.replySpec("T1", "again");
  await h.engine.replySpec("T1", "and again").catch(() => {});
  await until(() => h.cards.length >= 2);
  expect(new Set(h.cards.map((c) => c.id)).size).toBe(h.cards.length);
});

test("the spec template: the project's wins over the user's, else the built-in one", async () => {
  const repo = await tempRepo();
  const home = await mkdtemp(join(tmpdir(), "orbit-home-"));
  expect(await loadSpecTemplate(repo, home)).toBe(defaultSpecTemplate);
  expect(defaultSpecTemplate).toContain("Acceptance criteria");
  await Bun.write(join(home, ".config/orbit/spec.md"), "USER TEMPLATE");
  expect(await loadSpecTemplate(repo, home)).toBe("USER TEMPLATE");
  await Bun.write(join(repo, ".orbit/spec.md"), "PROJECT TEMPLATE");
  expect(await loadSpecTemplate(repo, home)).toBe("PROJECT TEMPLATE");
});

test("the loader reads the spec stage, defaulting to claude with no model", async () => {
  const repo = await tempRepo();
  expect((await loadWorkflow(repo)).spec).toMatchObject({ agent: "claude", model: undefined, checks: [] });
  await Bun.write(join(repo, ".orbit/workflow.yaml"), "stages:\n  spec:\n    agent: codex\n    model: gpt-6.2\n    checks: ['true']\n    instructions:\n      skills: [grill]\n");
  expect((await loadWorkflow(repo)).spec).toMatchObject({ agent: "codex", model: "gpt-6.2", checks: ["true"], advance: "approve", instructions: "Use these skills: grill." });
});

test("the spec agent gets the brief and the template, its model and instructions, and is read-only", async () => {
  const repo = await tempRepo();
  const seen: { model?: string; instructions?: string; text: string; owned?: unknown }[] = [];
  const agents: StartAgent = async (o) => ({
    async prompt(text: string) { seen.push({ model: o.model, instructions: o.instructions, text, owned: o.owned }); await callTool(o, "submit_spec", { markdown: specMarkdown(["src/a.ts"]) }); o.onEvent({ kind: "done", stopReason: "end_turn" }); },
    async cancel() {}, close() {},
  });
  const store = new TaskStore(repo);
  const engine = new Engine(repo, withStages({ ...defaultWorkflow, spec: { agent: "claude", model: "haiku", advance: "approve", instructions: "Be brief.", checks: [] } }), store, agents,
    { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} }, { worker: "", reviewer: "", spec: "You are a spec agent" });
  serve(engine, store);
  await engine.createTask({ title: "Add a", brief: "Because b", owned: ["src/a.ts"] });
  await until(() => seen.length > 0);
  expect(seen[0]!.model).toBe("haiku");
  expect(seen[0]!.instructions).toBe("You are a spec agent\n\nBe brief.");
  expect(seen[0]!.text).toContain("Because b");
  expect(seen[0]!.text).toContain("Acceptance criteria");
  expect(seen[0]!.text).toContain("submit_spec");
  expect(seen[0]!.text).not.toContain("Reply with the spec only");
  expect(seen[0]!.owned).toEqual([]);
});

test("HEAD moving in your checkout during a spec turn fails the step without blaming the spec agent", async () => {
  const repo = await tempRepo();
  const agents: StartAgent = async (o) => ({
    async prompt() {
      await $`git commit -q --allow-empty -m mine`.cwd(repo).quiet();
      await callTool(o, "submit_spec", { markdown: specMarkdown(["a.txt"]) });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {}, close() {},
  });
  const h = harness(repo, agents);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.reach(t.id, "blocked");
  const note = h.tasks.get(t.id)!.note!;
  expect(note).toContain("HEAD in your checkout moved from");
  expect(note).toContain("your own commit or pull, or a hook");
  expect(note).not.toContain("moved the branch");
});

test("Orbit's own update of your base branch doesn't fail a spec turn that a reload carries over", async () => {
  const repo = await tempRepo();
  const turn = Promise.withResolvers<void>();
  let o: StageSessionOptions | undefined;
  const session = { prompt: () => turn.promise, async cancel() {}, close() {}, setMeta(meta: LiveSession["meta"]) { o!.meta = meta; } };
  const old = harness(repo, async (options: StageSessionOptions) => { o = options; return session; });
  await old.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => !!old.store.state("T1").seats?.["spec agent"]?.turn);

  // Stands in for the fast-forward: HEAD moves in your checkout.
  const spy = spyOn(sync, "syncBase").mockImplementation(async () => {
    await $`git commit -q --allow-empty -m merged`.cwd(repo).quiet();
    return { moved: true, files: [], renames: [] };
  });
  try {
    await (old.engine as unknown as { postMerge(t: Task, base: string, sha: string): Promise<boolean> }).postMerge({ id: "T9", title: "b", stage: "merge", status: "done", owned: [] }, "main", "abc");
  } finally { spy.mockRestore(); }
  const head = (await $`git rev-parse HEAD`.cwd(repo).text()).trim();
  expect(await Bun.file(join(repo, ".orbit/state/synced.json")).json()).toEqual([head]);

  await old.engine.handOver();
  await old.engine.park();
  const next = harness(repo, fakeAgents({ write: [] }));
  const url = next.engine.stages.urlFor(o!.meta!.grant!.token);
  await next.engine.resume([{ meta: o!.meta!, attach: () => ({ session, turn: turn.promise }) }]);
  await callTool({ mcp: [{ name: "orbit", url }] }, "submit_spec", { markdown: specMarkdown(["a.txt"]) });
  turn.resolve();
  await next.specCard("T1");
  expect((await next.store.load("T1"))!.status).toBe("needs-you");
});

test("an unreadable record of Orbit's own moves still fails a spec turn whose HEAD moved", async () => {
  const repo = await tempRepo();
  await Bun.write(join(repo, ".orbit/state/synced.json"), "{not json");
  const agents: StartAgent = async (o) => ({
    async prompt() {
      await $`git commit -q --allow-empty -m mine`.cwd(repo).quiet();
      await callTool(o, "submit_spec", { markdown: specMarkdown(["a.txt"]) });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {}, close() {},
  });
  const h = harness(repo, agents);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.reach(t.id, "blocked");
  expect(h.tasks.get(t.id)!.note).toContain("HEAD in your checkout moved from");
});

test("tokens are recorded per step: input, cache writes and output count, cache reads are kept apart", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["a.txt"], tokens: 100 }), 3, {});
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  const saved = await h.store.load(t.id);
  expect(saved?.tokens?.build).toEqual({ input: 100, output: 10, cacheRead: 5000, cacheWrite: 1000 });
  expect(saved?.tokens?.review).toEqual({ input: 200, output: 20, cacheRead: 10000, cacheWrite: 2000 });
  expect(Object.keys(saved!.models!).sort()).toEqual(["build", "review", "spec"]);
  expect(spent(saved!)).toBe(3330);
});

test("saved orchestrator tokens count toward the run budget and Engine.usage()", async () => {
  const repo = await tempRepo();
  // The agent reports tokens, so only the saved orchestrator total can be what stops the task.
  const inner = fakeAgents({ write: ["a.txt"], tokens: 100 });
  const starts: string[] = [];
  const agents: StartAgent = async (o) => { if (!o.instructions?.includes("You are a spec agent")) starts.push(o.role ?? "?"); return inner(o); };
  const h = harness(repo, agents, 3, { run: 1000 });
  await h.store.addOrchestratorTokens({ input: 700, output: 200, cacheRead: 99_999, cacheWrite: 100 });
  expect((await h.engine.usage()).tokens).toBe(1000);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await until(() => h.notices.some((n) => n.includes("run's token budget")));
  // pump runs one pass at a time, so this resolves once the pass that refused to start the task is over.
  await h.engine.pump();
  expect(starts).toEqual([]);
  expect(h.tasks.get(t.id)?.status).toBe("queued");
  expect(h.tasks.get(t.id)?.note).toContain("run's token budget");
  expect(spent((await h.store.load(t.id))!)).toBe(0);
});

test("the run count starts from the budget reset's baseline, never below zero", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["a.txt"] }), 3, { run: 1000 });
  h.store.addOrchestratorTokens({ input: 1500, output: 0, cacheRead: 0 });
  h.store.saveBaseline(1200);
  expect((await h.engine.usage()).tokens).toBe(300);
  h.store.saveBaseline(9999);
  expect((await h.engine.usage()).tokens).toBe(0);
  await Bun.write(join(repo, ".orbit/state/budget.json"), "{ nope");
  expect((await h.engine.usage()).tokens).toBe(1500);
  // Over the budget in total, under it above the baseline: work starts.
  h.store.saveBaseline(1500);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  expect(h.notices.some((n) => n.includes("run's token budget"))).toBe(false);
});

test("a task that hits its token budget is blocked, with a message in the Inbox", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["a.txt"], tokens: 600 }), 3, { task: 500 });
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "blocked");
  expect(h.tasks.get(t.id)?.note).toContain("budget");
  expect(h.cards.at(-1)?.title).toContain("blocked");
  // Retrying without raising the budget blocks it again, before any new work. Nothing changed, so it isn't announced twice.
  const n = h.cards.length;
  const told = h.updates.length;
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  await h.reach(t.id, "blocked");
  await h.engine.pump();
  expect(h.cards.length).toBe(n);
  expect(h.updates.length).toBe(told);
  expect(h.tasks.get(t.id)?.status).toBe("blocked");
});

test("a retry after a budget block in review resumes at review without re-running implement", async () => {
  const repo = await tempRepo();
  const budget: { task?: number } = { task: 2500 };
  const inner = fakeAgents({ write: ["a.txt"], tokens: 600 });
  const started: string[] = [];
  const agents: StartAgent = async (o) => { started.push(o.role ?? "?"); return inner(o); };
  const h = harness(repo, agents, 3, budget);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "blocked");
  expect(h.tasks.get(t.id)).toMatchObject({ stage: "review", step: "review" });
  expect(started.filter((r) => r === "implement")).toHaveLength(1);
  budget.task = 100_000;
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  await h.reach(t.id, "done");
  expect(started.filter((r) => r === "implement")).toHaveLength(1);
});

test("a budget block in review waits for the other reviewer, so its late turn can't undo a retry", async () => {
  const repo = await tempRepo();
  const budget: { task?: number } = { task: 2500 };
  const inner = fakeAgents({ write: ["a.txt"], tokens: 600 });
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let reviewing = 0;
  const agents: StartAgent = async (o) => {
    const s = await inner(o);
    // The second reviewer is still mid-turn when the first one's turn spends the budget.
    return o.role === "review" && ++reviewing === 2 ? { ...s, prompt: async (text: string) => { await hold; await s.prompt(text); } } : s;
  };
  const h = harness(repo, agents, 3, budget);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await until(() => (h.tasks.get(t.id)?.tokens?.review?.input ?? 0) > 0);
  // The second reviewer has started, so the block is held back by it. The grace is for what must not happen.
  await until(() => reviewing === 2);
  await Bun.sleep(200);
  expect(h.tasks.get(t.id)?.status).toBe("working");
  release();
  await h.reach(t.id, "blocked");
  budget.task = 100_000;
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  await h.reach(t.id, "done");
});

test("a config that fails to parse keeps the last good budgets and posts one notice naming the file", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["a.txt"] }));
  const config = join(repo, ".orbit/config.json");
  await Bun.write(config, JSON.stringify({ budget: { run: 777 } }));
  expect((await h.engine.usage()).budget).toBe(777);
  await Bun.write(config, "{ budget: ");
  expect((await h.engine.usage()).budget).toBe(777);
  expect((await h.engine.usage()).budget).toBe(777);
  const posted = h.notices.filter((n) => n.includes(".orbit/config.json"));
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain("JSON");
  // Once it parses again, the file is picked up.
  await Bun.write(config, JSON.stringify({ budget: { run: 888 } }));
  expect((await h.engine.usage()).budget).toBe(888);
});

test("a run that hits its token budget starts no new work", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["a.txt"], tokens: 600 }), 3, { run: 500 });
  const a = await h.engine.createTask({ title: "A", brief: "a", owned: ["a"] });
  const b = await h.engine.createTask({ title: "B", brief: "b", owned: ["b"] });
  await h.engine.decide(await h.specCard(a.id), "approve");
  await until(() => (h.tasks.get(a.id)?.tokens?.build?.input ?? 0) > 0);
  await h.engine.decide(await h.specCard(b.id), "approve");
  await until(() => h.tasks.get(b.id)?.note?.includes("budget") === true);
  await h.engine.pump();
  expect(h.tasks.get(b.id)?.status).toBe("queued");
  expect(h.tasks.get(b.id)?.note).toContain("budget");
  expect(h.notices.some((n) => n.includes("token budget"))).toBe(true);
});

test("a spec prompt that fails while Orbit quits makes no draft and leaves the task working at spec", async () => {
  const repo = await tempRepo();
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let started = 0;
  const agents: StartAgent = async (o) => ({
    async prompt() { started++; o.onEvent({ kind: "text", text: "partial" }); await hold; throw new Error("ACP connection closed"); },
    async cancel() {}, close() {},
  });
  const ended = { n: 0 };
  const h = harness(repo, counted(agents, ended));
  const t = await h.engine.createTask({ title: "Add a", brief: "b", owned: ["src/a.ts"] });
  await until(() => started > 0);
  h.engine.closeAll();
  release();
  await until(() => ended.n === 1);
  // The prompt has thrown. Once the spec's flow ends, nothing more can happen.
  await h.engine.reload.idle("flow");
  expect(h.cards.filter((c) => c.taskId === t.id)).toEqual([]);
  expect(h.notices.filter((n) => n.includes("owned"))).toEqual([]);
  expect(await Bun.file(join(repo, ".orbit/state/tasks", t.id, "spec.md")).exists()).toBe(false);
  const saved = await h.store.load(t.id);
  expect([saved?.stage, saved?.status]).toEqual(["spec", "working"]);
});

test("a spec prompt that errors without a shutdown blocks the task, with no draft", async () => {
  const repo = await tempRepo();
  const agents: StartAgent = async () => ({ async prompt() { throw new Error("boom"); }, async cancel() {}, close() {} });
  const h = harness(repo, agents);
  const t = await h.engine.createTask({ title: "Add a", brief: "b", owned: ["src/a.ts"] });
  await until(() => h.cards.some((c) => c.taskId === t.id));
  expect(h.cards.some((c) => c.id.includes("-spec-"))).toBe(false);
  expect((await h.store.load(t.id))?.status).toBe("blocked");
});

/**
 * Workers leave files uncommitted, like a worker whose git commit was denied. The reviewer named "codex" does what the
 * given function says each time it's prompted: throw, reply in text without handing in anything, or submit a verdict.
 */
type CodexSays = Error | string | ReturnType<typeof verdictArgs>;
function noCommitAgents(files: string[], reviewer: (attempt: number) => CodexSays, seen?: { attempts: number }): StartAgent {
  return async (o) => ({
    async prompt(text: string) {
      if (o.instructions?.includes("You are a spec agent")) { await callTool(o, "submit_spec", { markdown: specMarkdown(ownedFrom(text), "SPEC DRAFT") }); o.onEvent({ kind: "done", stopReason: "end_turn" }); return; }
      if (o.instructions?.includes("You are a reviewer")) {
        if (o.agent === "claude") await callTool(o, "submit_verdict", verdictArgs("approve", { summary: "fine" }));
        else {
          const r = reviewer(seen ? seen.attempts++ : 0);
          if (r instanceof Error) throw r;
          if (typeof r === "string") o.onEvent({ kind: "text", text: r });
          else await callTool(o, "submit_verdict", r);
        }
      } else {
        for (const f of files) await $`mkdir -p ${join(o.cwd, f, "..")} && echo x >> ${join(o.cwd, f)}`;
        await callTool(o, "submit_build", { summary: "Done." });
      }
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {},
    close() {},
  });
}
const twoReviewers = { ...defaultWorkflow, reviewers: [{ agent: "claude" as const }, { agent: "codex" as const, model: "gpt-6.2" }] };
async function approved(repo: string, agents: StartAgent, workflow = twoReviewers) {
  const h = harness(repo, agents, 3, undefined, {}, offline, [], workflow);
  await h.engine.createTask({ title: "Add truncate(s, n)", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  return h;
}

test("Orbit commits the worker's changes with a message from the task title", async () => {
  const repo = await tempRepo();
  const h = await approved(repo, noCommitAgents(["src/a.ts"], () => verdictArgs("approve", { summary: "fine", findings: ["src/a.ts:1 nit"] })));
  await h.reach("T1", "done");
  const branch = h.tasks.get("T1")!.branch!;
  expect((await $`git log --format=%s ${branch}`.cwd(repo).text()).split("\n")[0]).toBe("feat: add truncate(s, n)");
  expect(await $`git show --name-only --format= ${branch}`.cwd(repo).text()).toContain("src/a.ts");
  // What the reviewers flagged reaches the orchestrator.
  expect(h.updates.join("\n")).toContain("codex/gpt-6.2: approve, low risk. fine\n  - src/a.ts:1 nit");
});

const scoped = { format: "{type}({scope}): {subject}", types: ["feat", "fix"], scopes: ["tui"] };

test("create_task refuses a type or scope the repo doesn't allow, naming the allowed ones, and saves the ones it takes", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ownFile }), 3, undefined, {}, offline, [], { commits: scoped });
  await expect(h.engine.createTask({ title: "a", brief: "x", owned: ["src/T1.ts"], type: "docs" })).rejects.toThrow("Allowed types: feat, fix");
  await expect(h.engine.createTask({ title: "a", brief: "x", owned: ["src/T1.ts"], scope: "api" })).rejects.toThrow("Allowed scopes: tui");
  const t = await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src/T1.ts"], type: "fix", scope: "tui" });
  expect(t).toMatchObject({ type: "fix", scope: "tui" });
  expect(await new TaskStore(repo).load(t.id)).toMatchObject({ type: "fix", scope: "tui" });
  expect((await h.specCard(t.id)) && h.cards[0]!.summary).toContain("Commit: fix(tui): add a");
});

test("a recreated task keeps the old task's type and scope unless given new ones", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ownFile }), 3, undefined, {}, offline, [], { commits: scoped });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src/T1.ts"], type: "fix", scope: "tui" });
  const kept = await h.engine.recreateTask("T1", "again");
  expect(kept.copy).toMatchObject({ type: "fix", scope: "tui" });
  const changed = await h.engine.recreateTask(kept.copy.id, "again", { type: "feat" });
  expect(changed.copy).toMatchObject({ type: "feat", scope: "tui" });
});

test("the commit takes the task's type and scope", async () => {
  const repo = await tempRepo();
  const h = harness(repo, noCommitAgents(["src/a.ts"], () => verdictArgs("approve", { summary: "fine", findings: [] })), 3, undefined, {}, offline, [], { ...twoReviewers, commits: scoped });
  await h.engine.createTask({ title: "Series 3: Add truncate(s, n)", brief: "x", owned: ["src"], scope: "tui" });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "done");
  expect((await $`git log --format=%s ${h.tasks.get("T1")!.branch!}`.cwd(repo).text()).split("\n")[0]).toBe("feat(tui): add truncate(s, n)");
});

test("changes outside owned paths are put back and never committed: the worker gets one prompt, then the task blocks", async () => {
  const repo = await tempRepo();
  const h = await approved(repo, noCommitAgents(["src/a.ts", "docs/b.md"], () => new Error("unused")));
  await h.reach("T1", "blocked");
  expect(h.tasks.get("T1")?.note).toContain("docs/b.md");
  expect(await Bun.file(join(h.tasks.get("T1")!.worktree!, "docs/b.md")).exists()).toBe(false);
  expect(await $`git log --format=%s ${h.tasks.get("T1")!.branch!}`.cwd(repo).text()).not.toContain("feat:");
});

test("a reviewer that never hands in a verdict, even after a reminder, is retried once, then blocks the task and is quoted", async () => {
  const repo = await tempRepo();
  const seen = { attempts: 0 };
  const h = await approved(repo, noCommitAgents(["src/a.ts"], () => "The model `gpt-6.2` does not exist or you do not have access to it.", seen));
  await h.reach("T1", "blocked");
  // Two tries, each a prompt and a reminder.
  expect(seen.attempts).toBe(4);
  const note = h.tasks.get("T1")!.note!;
  expect(note).toContain("codex/gpt-6.2");
  expect(note).toContain("does not exist");
  expect(h.cards.at(-1)?.actions).toEqual(["retry", "drop"]);
  expect(h.updates.join()).toContain("blocked at review");
});

test("a reviewer that errors once is retried and the review goes on", async () => {
  const repo = await tempRepo();
  const h = await approved(repo, noCommitAgents(["src/a.ts"], (n) => n === 0 ? new Error("boom") : verdictArgs(), { attempts: 0 }));
  await h.reach("T1", "done");
});

test("a reviewer's model is optional", async () => {
  const repo = await tempRepo();
  await Bun.write(join(repo, ".orbit/workflow.yaml"), "stages:\n  review:\n    reviewers:\n      - agent: codex\n  build:\n    implement: {}\n");
  const w = await loadWorkflow(repo);
  expect(w.reviewers).toEqual([{ agent: "codex", model: undefined }]);
  expect(w.implement.model).toBeUndefined();
  expect(w.spec.model).toBeUndefined();
});

test("the merge block is read under stages, as SPEC shows it, and at the top level", async () => {
  const repo = await tempRepo();
  await Bun.write(join(repo, ".orbit/workflow.yaml"), "stages:\n  merge:\n    maxRisk: low\n    maxLines: 200\n");
  expect((await loadWorkflow(repo)).merge).toMatchObject({ maxRisk: "low", maxLines: 200 });
  await Bun.write(join(repo, ".orbit/workflow.yaml"), "merge:\n  maxRisk: medium\n");
  expect((await loadWorkflow(repo)).merge.maxRisk).toBe("medium");
});

async function atReview(repo: string, extra: Partial<Task> = {}) {
  // The worktree is the temp repo. Without one, an overrule's PR step runs git where `bun test` was started.
  const h = harness(repo, fakeAgents({ write: [] }));
  const verdicts = [
    { reviewer: "claude/opus", verdict: "changes", risk: "medium", summary: "wants tabs", findings: ["a"] },
    { reviewer: "codex/gpt", verdict: "approve", risk: "low", summary: "ok", findings: [] },
  ];
  await h.store.save({ id: "T1", title: "a", stage: "review", status: "needs-you", owned: ["src"], worktree: repo, ...extra });
  await h.store.write("T1", "review.json", JSON.stringify(verdicts));
  return h;
}

test("overrule records the reason on the task, in its events and in the thread, and holds the PR", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.overrule("T1", "claude/opus", "Tabs are not in the spec");
  const t = (await h.store.load("T1"))!;
  expect(t.overruled).toBe("claude/opus overruled: Tabs are not in the spec");
  expect(t.risk).toBe("medium");
  expect(h.answered).toEqual(["T1 overruled claude/opus: Tabs are not in the spec"]);
  const events = (await h.store.read("T1", "events.jsonl"))!;
  expect(events).toContain('"move":"overrule"');
  expect(events).toContain("Tabs are not in the spec");
});

test("overrule refuses a reviewer who approved, an unknown one, no reason and a task not at review", async () => {
  const repo = await tempRepo();
  const h = await atReview(repo);
  await expect(h.engine.overrule("T1", "codex/gpt", "x")).rejects.toThrow("approved T1");
  await expect(h.engine.overrule("T1", "nobody", "x")).rejects.toThrow("no reviewer called nobody");
  await expect(h.engine.overrule("T1", "claude/opus", " ")).rejects.toThrow("written reason");
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "blocked", owned: ["src"] });
  await expect(h.engine.overrule("T2", "claude/opus", "x")).rejects.toThrow("only a task whose reviewers still want changes");
});

test("the round limit stops the orchestrator sending a task back from review again and again", async () => {
  const h = await atReview(await tempRepo(), { sentBack: 2 });
  await expect(h.engine.sendBack("T1", "again")).rejects.toThrow("Overrule a reviewer with a reason, ask the user, or drop it");
});

test("ask_user posts one lettered question in the thread, and every choice is recorded", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.askUser("T1", "Tabs or spaces?", ["tabs", "spaces"]);
  const card = h.cards.at(-1)!;
  expect(card.id).toMatch(/^T1-question-/);
  expect(card.from).toBe("Orchestrator");
  expect(card.summary).toBe("Tabs or spaces?\na) tabs\nb) spaces");
  expect(card.actions).toBeUndefined();
  expect((await h.store.load("T1"))!.question?.id).toBe(card.id);
  await h.engine.dropTask("T1", "not worth it");
  const events = (await h.store.read("T1", "events.jsonl"))!;
  expect(events).toContain('"move":"ask_user"');
  expect(events).toContain('"move":"drop"');
});

test("ask_user works on blocked, needs-you, done and dropped tasks, and refuses queued, working and spec", async () => {
  const h = await atReview(await tempRepo());
  for (const [stage, status, ok] of [["build", "blocked", true], ["review", "needs-you", true], ["merge", "done", true], ["build", "dropped", true], ["build", "queued", false], ["build", "working", false], ["spec", "needs-you", false]] as const) {
    await h.store.save({ id: "T9", title: "x", stage, status, owned: ["src"] });
    if (ok) { await h.engine.askUser("T9", "q?", ["a", "b"]); expect((await h.store.load("T9"))!.question).toBeDefined(); }
    else await expect(h.engine.askUser("T9", "q?", ["a", "b"])).rejects.toThrow(`T9 is at ${stage}, ${status}`);
  }
  await h.store.save({ id: "T8", title: "x", stage: "build", status: "blocked", owned: ["src"] });
  await expect(h.engine.askUser("T8", "q?", ["only"])).rejects.toThrow("at least two");
});

test("a second ask_user is refused while a question is open, and works once it's answered or the orchestrator moves", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.askUser("T1", "Tabs or spaces?", ["tabs", "spaces"]);
  await expect(h.engine.askUser("T1", "Again?", ["x", "y"])).rejects.toThrow("Tabs or spaces?");
  await h.engine.questionAnswered("T1");
  expect((await h.store.load("T1"))!.question).toBeUndefined();
  await h.engine.askUser("T1", "Again?", ["x", "y"]);
  await h.engine.dropTask("T1", "no");
  expect((await h.store.load("T1"))!.question).toBeUndefined();
  await h.engine.askUser("T1", "Third?", ["x", "y"]);
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "blocked", owned: ["src"] });
  await h.engine.askUser("T2", "Q?", ["x", "y"]);
  await h.engine.addOwnedPaths("T2", ["docs"], "needs docs");
  expect((await h.store.load("T2"))!.question).toBeUndefined();
  await h.engine.askUser("T2", "Q2?", ["x", "y"]);
});

test("widening a waiting task's paths closes its question and shows the message it replaced again", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.askUser("T1", "Q?", ["x", "y"]);
  const n = h.cards.length;
  await h.engine.addOwnedPaths("T1", ["docs"], "needs docs");
  expect(await h.store.load("T1")).toMatchObject({ status: "needs-you", owned: ["src", "docs"] });
  expect((await h.store.load("T1"))!.question).toBeUndefined();
  expect(h.answered).toEqual(["T1 added owned paths docs: needs docs"]);
  expect(h.cards.length).toBe(n + 1);
  expect(h.cards.at(-1)!.id).toMatch(/^T1-review-/);
});

test("answering a question shows the message it replaced again, with its a and r", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.askUser("T1", "Q?", ["x", "y"]);
  const n = h.cards.length;
  await h.engine.questionAnswered("T1");
  expect(h.cards.length).toBe(n + 1);
  expect(h.cards.at(-1)!.id).toMatch(/^T1-review-/);
  expect(h.cards.at(-1)!.actions).toEqual(["open PR anyway", "stop"]);
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "blocked", owned: ["src"] });
  await h.engine.askUser("T2", "Q?", ["x", "y"]);
  await h.engine.questionAnswered("T2");
  expect(h.cards.at(-1)!.id).toMatch(/^T2-blocked-/);
  expect(h.cards.at(-1)!.actions).toEqual(["retry", "drop"]);
});

test("resume shows an open question in place of the task's usual message", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.askUser("T1", "Q?", ["x", "y"]);
  h.cards.length = 0;
  await h.engine.resume();
  expect(h.cards.filter((c) => c.taskId === "T1").map((c) => c.id.split("-")[1])).toEqual(["question"]);
});

test("a reply in the thread answers the question with its text", async () => {
  const m = createModel();
  m.message({ id: "T1-question-1", taskId: "T1", stage: "review", from: "Orchestrator", title: "q", summary: "Q?\na) x\nb) y" });
  recordReply(m, "T1", "b, but keep the old flag");
  expect(m.state.messages[0]!.answer).toEqual({ kind: "reply", text: "b, but keep the old flag" });
  expect(m.waiting()).toEqual([]);
});

test("ask_user refuses an unknown task and an empty question, and two calls at once post one question", async () => {
  const h = await atReview(await tempRepo());
  await expect(h.engine.askUser("T9", "q?", ["x", "y"])).rejects.toThrow("Call list_tasks");
  await expect(h.engine.askUser("T1", "  ", ["x", "y"])).rejects.toThrow("needs some text");
  const n = h.cards.length;
  const both = await Promise.allSettled([h.engine.askUser("T1", "One?", ["x", "y"]), h.engine.askUser("T1", "Two?", ["x", "y"])]);
  expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(h.cards.length).toBe(n + 1);
});

test("send_back and overrule close an open question as the orchestrator's move", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.askUser("T1", "Q?", ["x", "y"]);
  await h.engine.overrule("T1", "claude/opus", "not in the spec");
  expect((await h.store.load("T1"))!.question).toBeUndefined();
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "blocked", owned: ["src"] });
  await h.engine.askUser("T2", "Q?", ["x", "y"]);
  await h.engine.sendBack("T2", "carry on");
  expect((await h.store.load("T2"))!.question).toBeUndefined();
  expect(h.answered).toContain("T2 sent back: carry on");
  expect(h.answered.some((a) => a.includes("Orbit moved the task on"))).toBe(false);
});

test("a done or dropped task's open question shows after a restart, and a stale copy keeps it", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  for (const [id, status] of [["T1", "done"], ["T2", "dropped"]] as const) {
    await h.store.save({ id, title: "a", stage: "build", status, owned: ["src"] });
    const stale = (await h.store.load(id))!;
    await h.engine.askUser(id, "Q?", ["x", "y"]);
    await h.engine.moves.update(stale, { rounds: 1 });
    expect((await h.store.load(id))!.question?.text).toBe("Q?\na) x\nb) y");
  }
  h.cards.length = 0;
  await h.engine.resume();
  expect(h.cards.map((c) => `${c.taskId} ${c.id.split("-")[1]}`).sort()).toEqual(["T1 question", "T2 question"]);
});

/** A task with a real worktree and branch, blocked, then given a PR in the given state. */
async function taskWithPr(state: string, closeError?: string) {
  const repo = await tempRepo();
  const calls: string[] = [];
  const thread: string[] = [];
  const forge: Forge = {
    ...offline,
    view: async () => { calls.push("view"); return { state, checks: [] }; },
    close: async (_cwd, pr, branch) => { calls.push(`close ${pr} ${branch}`); return closeError; },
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
}, 60_000);

test("a failed close still drops the task, and says so in its thread", async () => {
  const h = await taskWithPr("OPEN", "couldn't close the PR: no network");
  await h.engine.dropTask("T1", "Not needed");
  expect((await h.store.load("T1"))?.status).toBe("dropped");
  expect(h.thread.filter((l) => l.includes("Dropped, but"))).toEqual(["T1: Dropped, but Orbit couldn't close the PR: no network"]);
  expect(existsSync(h.worktree)).toBe(false);
});

test("dropping a task with no PR makes no forge call", async () => {
  const calls: string[] = [];
  const forge: Forge = { ...offline, view: async () => { calls.push("view"); return undefined; }, close: async () => { calls.push("close"); return undefined; } };
  const h = harness(await tempRepo(), fakeAgents({ write: [] }), 3, undefined, {}, forge);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.specCard("T1");
  await h.engine.dropTask("T1", "Not needed");
  expect(calls).toEqual([]);
});

test("two reviewers on the same agent with no model are separate reviewers", async () => {
  const repo = await tempRepo();
  const prompts: { model?: string; text: string }[] = [];
  const h = stepHarness(repo, {}, prompts);
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  // The worker's prompt, then one per reviewer. The verdicts are saved once both are in.
  await until(() => prompts.length >= 3);
  for (let i = 0; i < 400 && !(await h.store.read(t.id, "review.json")); i++) await Bun.sleep(25);
  expect(JSON.parse((await h.store.read(t.id, "review.json"))!).map((v: any) => v.reviewer)).toEqual(["claude", "claude#2"]);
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
  expect(started).toEqual([expect.stringContaining("T1 started from your local main, because fetching origin/main failed.")]);
  expect(h.notices.filter((n) => n.includes("rebased onto"))).toEqual([expect.stringContaining("T1's branch wasn't rebased onto origin/main")]);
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
  const merged = () => (h.engine as unknown as { postMerge(t: Task, base: string, sha: string): Promise<boolean> }).postMerge(task, "main", "abc");
  const spy = spyOn(sync, "syncBase");
  try {
    const reasons: [sync.SkipReason, string][] = [["fetch failed", "fetching origin/main failed"], ["other branch", "you're on another branch"], ["diverged", "commits origin doesn't"], ["merge failed", "couldn't apply the update"], ["no remote", "no origin remote"]];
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
  } finally { spy.mockRestore(); }
});

test("owned paths follow a file renamed on main, for open tasks only", async () => {
  const thread: string[] = [];
  const h = harness(await tempRepo(), fakeAgents({ write: [] }), 3, undefined, {}, offline, thread);
  const mk = (id: string, status: Task["status"], owned: string[]): Task => ({ id, title: id, stage: "build", status, owned });
  for (const t of [mk("T1", "blocked", ["SPEC.md", "src", "gone.md"]), mk("T2", "done", ["SPEC.md"]), mk("T3", "blocked", ["SPEC.md", "docs/SPEC.md"]), mk("T4", "dropped", ["SPEC.md"])]) await h.store.save(t);
  const spy = spyOn(sync, "syncBase").mockResolvedValue({ moved: true, files: [], renames: [{ from: "SPEC.md", to: "docs/SPEC.md" }] });
  try {
    await (h.engine as unknown as { postMerge(t: Task, base: string, sha: string): Promise<boolean> }).postMerge(mk("T9", "done", []), "main", "abc");
  } finally { spy.mockRestore(); }
  expect((await h.store.load("T1"))!.owned).toEqual(["docs/SPEC.md", "src", "gone.md"]);
  expect((await h.store.load("T2"))!.owned).toEqual(["SPEC.md"]);
  expect((await h.store.load("T3"))!.owned).toEqual(["docs/SPEC.md"]);
  expect((await h.store.load("T4"))!.owned).toEqual(["SPEC.md"]);
  expect(thread.filter((l) => l.includes("renamed on main"))).toEqual([
    "T1: Owned path SPEC.md is now docs/SPEC.md: it was renamed on main.",
    "T3: Owned path SPEC.md is now docs/SPEC.md: it was renamed on main.",
  ]);
});

test("a running task's own copy keeps the renamed owned path when it saves", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  const running: Task = { id: "T1", title: "T1", stage: "build", status: "working", owned: ["SPEC.md"] };
  await h.store.save({ ...running });
  const spy = spyOn(sync, "syncBase").mockResolvedValue({ moved: true, files: [], renames: [{ from: "SPEC.md", to: "docs/SPEC.md" }] });
  try {
    await (h.engine as unknown as { postMerge(t: Task, base: string, sha: string): Promise<boolean> }).postMerge({ ...running, id: "T9", owned: [] }, "main", "abc");
  } finally { spy.mockRestore(); }
  await h.engine.moves.update(running, { note: "going" });
  expect((await h.store.load("T1"))!.owned).toEqual(["docs/SPEC.md"]);
  expect(running.owned).toEqual(["docs/SPEC.md"]);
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

test("research notes that can't be saved are said in the task's thread, and the task goes on", async () => {
  const repo = await tempRepo();
  // A file where the knowledge folder goes, so saving a note fails.
  await Bun.write(join(repo, ".orbit/state/knowledge"), "x");
  const prompts: { model?: string; text: string }[] = [], thread: string[] = [];
  const h = stepHarness(repo, { research: { agent: "claude", model: "haiku", checks: [] } }, prompts, new Map(), thread);
  await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => prompts.some((p) => p.text.includes("You own:")));
  expect(thread.filter((l) => l.includes("research notes"))).toEqual([expect.stringContaining("T1: Couldn't save the research notes")]);
});

// What the dock shows is saved on the task record, so it survives a reload and a restart.

test("the step's start time is saved when the stage or step changes", async () => {
  const repo = await tempRepo();
  const h = stepHarness(repo, {}, []);
  const before = Date.now();
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => h.tasks.get(t.id)?.stage === "merge" || h.tasks.get(t.id)?.status === "blocked");
  const saved = (await h.store.load(t.id))!;
  expect(saved.stepAt).toBeGreaterThanOrEqual(before);
  expect(saved.stepAt).toBeLessThanOrEqual(Date.now());
});

test("a failing check is saved with its command and error lines, and a passing run clears it", async () => {
  const repo = await tempRepo();
  // Always fails: the task comes to you with the evidence on its record.
  const cmd = "test -f a.txt || exit 0; echo 'error: first problem' >&2; echo noise; echo 'FAIL second problem'; exit 1";
  const failing = stepHarness(repo, { done: { ...defaultWorkflow.done, checks: [cmd] } }, []);
  const t = await failing.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => failing.tasks.get(t.id)?.status === "needs-you");
  const saved = (await failing.store.load(t.id))!;
  expect(saved.failure).toEqual({ cmd, lines: ["FAIL second problem", "error: first problem"] });
  expect(saved.rounds).toBe(2);
  // Fails once, then passes: the failure is gone when the check passes.
  const repo2 = await tempRepo();
  // Each worker turn adds a line to a.txt, so the first round fails and the second passes.
  const once = stepHarness(repo2, { done: { ...defaultWorkflow.done, checks: ["test ! -f a.txt || test $(wc -l < a.txt) -ge 2 || { echo 'error: once' >&2; exit 1; }"] } }, []);
  const u = await once.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  // It passes after the fix round, so the task moves on. This repo has no remote, so it finishes on its branch.
  await until(() => once.tasks.get(u.id)?.status === "done");
  const after = (await once.store.load(u.id))!;
  expect(after.rounds).toBe(1);
  expect(after.failure).toBeUndefined();
});

test("files outside the owned paths are a cause on the failure", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: ["src/a.ts", "docs/b.md"] }));
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  const saved = (await h.store.load("T1"))!;
  expect(saved.failure?.cause).toContain("docs/b.md");
});

test("the gate's evidence is saved when it holds a PR, and cleared when the PR merges", async () => {
  const repo = await tempRepo();
  const remote = await mkdtemp(join(tmpdir(), "orbit-remote-"));
  await $`git init -q --bare -b main`.cwd(remote).quiet();
  await githubOrigin(repo, remote);
  // The remote needs main, so Orbit can find the repo's default branch.
  const toRemote = ["push", "-q", "origin", "main"];
  await $`git ${toRemote}`.cwd(repo).quiet();
  let merged = false;
  const forge: Forge = {
    open: async () => "https://example.test/pr/1",
    view: async () => ({ state: "OPEN", sha: "abc123", base: "main", checks: [{ name: "ci", state: merged ? "pass" : "fail" }, { name: "lint", state: "pass" }, { name: "e2e", state: "pending" }] }),
    required: async () => ["ci"],
    merge: async () => { merged = true; return undefined; },
    close: async () => undefined,
  };
  const cards: Card[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const engine = new Engine(repo, withStages({ ...defaultWorkflow, merge: { ...defaultWorkflow.merge, maxRisk: "high" } }), store, fakeAgents({ write: ["src/a.ts"] }),
    { task: (t) => tasks.set(t.id, t), card: (c) => cards.push(c), brief: () => {}, feed: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" }, { workers: 3, checkWait: { total: 0, every: 1 } }, forge);
  serve(engine, store);
  await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => cards.some((c) => c.id.includes("-spec-")));
  await engine.decide(cards.find((c) => c.id.includes("-spec-"))!.id, "approve");
  await until(() => cards.some((c) => c.id.includes("-merge-")));
  // The task record has what the gate saw: the PR's size, each check and each rule that held it.
  const held = (await store.load("T1"))!;
  expect(held.gate?.files).toBe(1);
  expect(held.gate?.lines).toBeGreaterThan(0);
  expect(held.gate?.checks).toEqual([{ name: "ci", state: "fail" }, { name: "lint", state: "pass" }, { name: "e2e", state: "pending" }]);
  expect(held.gate?.reasons).toContainEqual({ why: "failed-checks", checks: ["ci"] });
  expect(held.gate?.reasons).toContainEqual({ why: "pending-checks", checks: ["e2e"] });
  expect(held.stepAt).toBeGreaterThan(0);
  // You approve: the PR merges and the evidence is stale.
  await engine.decide(cards.find((c) => c.id.includes("-merge-"))!.id, "approve");
  await until(() => tasks.get("T1")?.status === "done");
  expect((await store.load("T1"))!.gate).toBeUndefined();
});

test("a waiver added after the first review reaches the re-review, and the held PR lists it", async () => {
  const repo = await tempRepo();
  const remote = await mkdtemp(join(tmpdir(), "orbit-remote-"));
  await $`git init -q --bare -b main`.cwd(remote).quiet();
  await githubOrigin(repo, remote);
  const toRemote = ["push", "-q", "origin", "main"];
  await $`git ${toRemote}`.cwd(repo).quiet();
  const forge: Forge = {
    open: async () => "https://example.test/pr/1",
    view: async () => ({ state: "OPEN", sha: "abc123", base: "main", checks: [{ name: "ci", state: "fail" }] }),
    required: async () => ["ci"],
    merge: async () => undefined,
    close: async () => undefined,
  };
  const prompts: string[] = [];
  let h: ReturnType<typeof harness>;
  const inner = fakeAgents({ write: ["src/a.ts"] });
  const agents: StartAgent = async (o) => {
    if (!o.instructions?.includes("You are a reviewer")) return inner(o);
    return {
      async prompt(text: string) {
        prompts.push(text);
        const first = prompts.length === 1;
        if (first) await h.engine.waive("T1", "2. Handle emoji", "Nobody types them");
        await callTool(o, "submit_verdict", verdictArgs(first ? "changes" : "approve"));
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  // One reviewer, so the second prompt is its re-review.
  h = harness(repo, agents, 3, undefined, {}, forge, [], { reviewers: [{ agent: "claude" }] });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.some((c) => c.id.includes("-merge-")));
  expect(prompts[0]).not.toContain("Waived");
  expect(prompts[1]).toStartWith("The worker changed the branch since your last verdict.");
  expect(prompts[1]).toContain("## Waived criteria\nThe orchestrator waived these. Don't ask for this work, even if you did before.\n\n- 2. Handle emoji\n  Reason: Nobody types them");
  const card = h.cards.find((c) => c.id.includes("-merge-"))!;
  expect(card.summary).toContain("### Waivers\n- 2. Handle emoji\n  Reason: Nobody types them\n\n### What to try\n");
  expect(card.summary).not.toContain("Waived criteria");
  // A restart rebuilds the same message from the task's files.
  const again = harness(repo, agents, 3, undefined, {}, forge, [], { reviewers: [{ agent: "claude" }] });
  await again.engine.resume();
  expect(again.cards.find((c) => c.id.includes("-merge-"))!.summary).toBe(card.summary);
});

test("the gate's evidence is cleared when a held PR is updated, so a gate that can't run again leaves none", async () => {
  const repo = await tempRepo();
  const remote = await mkdtemp(join(tmpdir(), "orbit-remote-"));
  await $`git init -q --bare -b main`.cwd(remote).quiet();
  await githubOrigin(repo, remote);
  const toRemote = ["push", "-q", "origin", "main"];
  await $`git ${toRemote}`.cwd(repo).quiet();
  // The PR is read once to update it, then GitHub goes offline. The gate then can't save fresh evidence, so any evidence left is stale.
  let reads = -1;
  const forge: Forge = {
    open: async () => "https://example.test/pr/1",
    view: async () => { if (reads >= 0 && ++reads > 1) throw new Error("offline"); return { state: "OPEN", sha: "abc123", base: "main", checks: [{ name: "ci", state: "fail" }], ...(reads === 1 ? { mergeable: "CONFLICTING" as const } : {}) }; },
    required: async () => ["ci"],
    merge: async () => undefined,
    close: async () => undefined,
  };
  const cards: Card[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const engine = new Engine(repo, withStages({ ...defaultWorkflow, merge: { ...defaultWorkflow.merge, maxRisk: "high" } }), store, fakeAgents({ write: ["src/a.ts"] }),
    { task: (t) => tasks.set(t.id, t), card: (c) => cards.push(c), brief: () => {}, feed: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" }, { workers: 3, checkWait: { total: 0, every: 1 } }, forge);
  serve(engine, store);
  await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => cards.some((c) => c.id.includes("-spec-")));
  await engine.decide(cards.find((c) => c.id.includes("-spec-"))!.id, "approve");
  await until(() => cards.some((c) => c.id.includes("-merge-")));
  expect((await store.load("T1"))!.gate?.checks).toEqual([{ name: "ci", state: "fail" }]);
  // A send-back re-enters the merge stage. The PR reads as conflicting, so Orbit rebases it and pushes a new head.
  reads = 0;
  await engine.sendBack("T1", "Once more");
  await until(() => reads > 1 && tasks.get("T1")?.status === "blocked");
  const after = (await store.load("T1"))!;
  expect(after.note).toContain("offline");
  expect(after.gate).toBeUndefined();
});

test("the dock's evidence survives a TaskStore save and load", async () => {
  const repo = await tempRepo();
  const store = new TaskStore(repo);
  const task: Task = {
    id: "T1", title: "x", stage: "merge", status: "needs-you", owned: ["src"], stepAt: 1234,
    gate: { files: 3, lines: 40, checks: [{ name: "ci", state: "fail" }], reasons: [{ why: "max-lines", lines: 40, max: 20 }] },
    failure: { cmd: "bun test", lines: ["error: x"], cause: "1 file changed outside the owned paths: a" },
  };
  await store.save(task);
  expect(await store.load("T1")).toEqual(task);
});

test("a halt stops a task without a card, and lifting it carries the task on", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const h = harness(repo, fakeAgents({ write: (p) => (prompts.push(p), []) }));
  halt(repo);
  // Orbit closed while T1 was working, under a halt: it waits, with nothing for you to answer.
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "working", owned: ["src"] });
  await h.engine.resume();
  expect(h.tasks.get("T1")).toMatchObject({ status: "blocked", halted: true });
  expect(h.tasks.get("T1")?.note).toContain("carries on when the halt is lifted");
  expect(h.cards).toEqual([]);
  lift(repo);
  await h.engine.lifted();
  expect(h.tasks.get("T1")?.halted).toBeUndefined();
  await until(() => prompts.length > 0);
  expect(h.tasks.get("T1")?.status).not.toBe("blocked");
  expect(h.notices).toContain("Halt lifted. T1 carries on from where it was.");
});

test("lifting a halt never saves a task it stopped as blocked with no halt, so the run isn't taken for idle", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  const stages = ["spec", "build", "review", "merge"] as const;
  for (const [i, stage] of stages.entries()) await h.store.save({ id: `T${i + 1}`, title: "a", stage, status: "blocked", halted: true, owned: [`src/${i}`] });
  // Only how lifted() saves them is under test, so none of them goes on to work.
  h.engine["build"] = async () => {};
  h.engine["draftSpec"] = async () => {};
  h.engine["mergeStage"].run = async () => {};
  const saves: Task[] = [];
  const save = h.store.save.bind(h.store);
  h.store.save = async (t) => { saves.push({ ...t }); await save(t); };
  await h.engine.lifted();
  expect(saves.filter((t) => t.status === "blocked" && !t.halted)).toEqual([]);
  expect((await h.store.list()).map((t) => [t.status, t.halted])).toEqual([["working", undefined], ["queued", undefined], ["queued", undefined], ["working", undefined]]);
});

test("a task a halt stopped carries on at start when the halt was lifted while Orbit was closed", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const h = harness(repo, fakeAgents({ write: (p) => (prompts.push(p), []) }));
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "blocked", halted: true, owned: ["src"], note: "Stopped by orbit halt." });
  await h.engine.resume();
  expect(h.cards).toEqual([]);
  await until(() => prompts.length > 0);
  expect(h.tasks.get("T1")?.status).not.toBe("blocked");
});

test("a halted task's open question shows after a restart, and closes when the halt is lifted", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  halt(repo);
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "blocked", halted: true, owned: ["src"], note: "Stopped by orbit halt." });
  await h.engine.askUser("T1", "Q?", ["x", "y"]);
  h.cards.length = 0;
  await h.engine.resume();
  expect(h.cards.map((c) => c.id.split("-")[1])).toEqual(["question"]);
  lift(repo);
  await h.engine.lifted();
  expect(h.tasks.get("T1")?.question).toBeUndefined();
  expect(h.answered).toEqual(["T1 Orbit moved the task on, so the question is closed."]);
});

/** A task whose PR the gate holds on a failed check `ci`. `fails` says whether ci still fails, given the reruns so far. */
async function failedCheckRun(o: { retries: number; fails: (reruns: number) => boolean; rerun?: boolean; failures?: boolean }) {
  const repo = await tempRepo();
  const remote = await mkdtemp(join(tmpdir(), "orbit-remote-"));
  await $`git init -q --bare -b main`.cwd(remote).quiet();
  await githubOrigin(repo, remote);
  const toRemote = ["push", "-q", "origin", "main"];
  await $`git ${toRemote}`.cwd(repo).quiet();
  const calls = { reruns: 0, merges: 0 };
  const forge: Forge = {
    open: async () => "https://example.test/pr/1",
    view: async () => ({ state: "OPEN", sha: "abc123", base: "main", checks: [{ name: "ci", state: o.fails(calls.reruns) ? "fail" : "pass" }] }),
    required: async () => ["ci"],
    merge: async () => { calls.merges++; return undefined; },
    close: async () => undefined,
    ...(o.rerun === false ? {} : { rerun: async () => { calls.reruns++; return undefined; } }),
    ...(o.failures === false ? {} : { failures: async () => "FAILING OUTPUT: expected 1, got 2" }),
  };
  const cards: Card[] = [];
  const thread: string[] = [];
  const prompts: string[] = [];
  const tasks = new Map<string, Task>();
  const store = new TaskStore(repo);
  const engine = new Engine(repo, withStages({ ...defaultWorkflow, merge: { ...defaultWorkflow.merge, maxRisk: "high", checkRetries: o.retries } }), store,
    fakeAgents({ write: (p) => { prompts.push(p); return ["src/a.ts"]; } }),
    { task: (t) => tasks.set(t.id, t), card: (c) => cards.push(c), brief: () => {}, feed: () => {}, notice: () => {}, thread: (_id, t) => thread.push(t) },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" }, { workers: 3, checkWait: { total: 0, every: 1 } }, forge);
  serve(engine, store);
  await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => cards.some((c) => c.id.includes("-spec-")));
  await engine.decide(cards.find((c) => c.id.includes("-spec-"))!.id, "approve");
  return { calls, cards, thread, prompts, tasks, store };
}

test("a failed check that passes after a rerun is merged by the gate, with no send-back and no question", async () => {
  const r = await failedCheckRun({ retries: 1, fails: (n) => n < 1 });
  await until(() => r.tasks.get("T1")?.status === "done");
  expect(r.calls).toEqual({ reruns: 1, merges: 1 });
  expect(r.cards.filter((c) => c.id.includes("-merge-"))).toEqual([]);
  expect(r.prompts.length).toBe(1);
  expect(r.thread.some((t) => t.startsWith("Reran failed check ci"))).toBe(true);
  const t = (await r.store.load("T1"))!;
  expect(t.sentBack ?? 0).toBe(0);
  expect(t.checkReruns).toEqual({ head: "abc123", count: 1 });
});

test("a check that fails again after its reruns goes back to the worker, once, without using a send-back", async () => {
  const r = await failedCheckRun({ retries: 1, fails: () => true });
  // The worker's second prompt is the send-back. After it the check fails again, and the PR waits for the user.
  await until(() => r.cards.some((c) => c.id.includes("-merge-")));
  expect(r.prompts.length).toBe(2);
  expect(r.prompts[1]).toContain("ci");
  expect(r.prompts[1]).toContain("FAILING OUTPUT: expected 1, got 2");
  expect(r.calls.reruns).toBe(1);
  expect(r.thread.some((t) => t.startsWith("Sent back to the worker"))).toBe(true);
  const t = (await r.store.load("T1"))!;
  expect(t.sentBack ?? 0).toBe(0);
  expect(t.checkSentBack).toBe(true);
  expect(t.gate?.reasons).toContainEqual({ why: "failed-checks", checks: ["ci"] });
  expect(r.calls.merges).toBe(0);
});

test("with checkRetries 0 a failed check is sent back at once, with no rerun", async () => {
  const r = await failedCheckRun({ retries: 0, fails: () => true });
  await until(() => r.prompts.length === 2);
  expect(r.calls.reruns).toBe(0);
  expect(r.prompts[1]).toContain("FAILING OUTPUT");
});

test("a failed check the forge can't rerun is held for the user", async () => {
  const r = await failedCheckRun({ retries: 1, fails: () => true, rerun: false });
  await until(() => r.cards.some((c) => c.id.includes("-merge-")));
  expect(r.prompts.length).toBe(1);
  expect((await r.store.load("T1"))!.checkSentBack).toBeUndefined();
});

test("recreate_task drops the task, copies it, and moves a queued dependent to the copy", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: ownFile, slow: 100 }));
  await h.engine.createTask({ title: "a", brief: "Do a.", owned: ["src/T1.ts"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => !!h.tasks.get("T1")?.branch);
  const old = (await h.store.load("T1"))!;
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "queued", owned: ["src/T2.ts"], after: ["T1"] });
  const r = await h.engine.recreateTask("T1", "wrong approach");
  expect(r.copy.id).toBe("T3");
  expect(r.waiting).toEqual(["T2"]);
  expect((await h.store.load("T1"))?.status).toBe("dropped");
  expect(await h.store.load("T3")).toMatchObject({ title: "a", owned: ["src/T1.ts"] });
  expect(await h.store.read("T3", "brief.md")).toBe(`Do a.\n\nRecreated from T1, because wrong approach. Its branch is ${old.branch}. Ask the worker to read it with git if it helps, for example \`git diff <base>...${old.branch}\`.\n`);
  // The old task's flow and the queue have settled.
  await h.engine.reload.idle("flow");
  const dep = (await h.store.load("T2"))!;
  expect(dep.after).toEqual(["T3"]);
  expect(dep.status).toBe("queued");
  expect(dep.note ?? "").not.toContain("dropped");
});

test("recreate_task closes the open question on a task that was already dropped", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "dropped", owned: ["src/a.ts"] });
  await h.engine.askUser("T1", "Q?", ["x", "y"]);
  const r = await h.engine.recreateTask("T1", "back");
  expect((await h.store.load("T1"))?.question).toBeUndefined();
  expect(h.answered).toEqual([`T1 recreated as ${r.copy.id}: back`]);
});

test("recreate_task refuses a done or missing task, and copies an already dropped one", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "done", owned: ["src/a.ts"] });
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "dropped", owned: ["src/b.ts"], after: ["T1"] });
  await h.store.write("T2", "brief.md", "Do b.");
  await expect(h.engine.recreateTask("T1", "x")).rejects.toThrow("T1 is already done");
  await expect(h.engine.recreateTask("T9", "x")).rejects.toThrow("There's no task T9");
  expect((await h.store.list()).map((t) => t.id)).toEqual(["T1", "T2"]);
  const r = await h.engine.recreateTask("T2", "back");
  expect(r.copy).toMatchObject({ title: "b", owned: ["src/b.ts"], after: ["T1"] });
  expect(await h.store.read(r.copy.id, "brief.md")).toBe("Do b.\n\nRecreated from T2, because back.\n");
});

test("recreate_task takes a new title and after, and an empty after clears it", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "done", owned: ["src/a.ts"] });
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "done", owned: ["src/b.ts"] });
  await h.store.save({ id: "T3", title: "c", stage: "build", status: "dropped", owned: ["src/c.ts"], after: ["T1"] });
  const titled = await h.engine.recreateTask("T3", "x", { title: "new" });
  expect(titled.copy).toMatchObject({ title: "new", after: ["T1"] });
  const moved = await h.engine.recreateTask("T3", "x", { after: ["T2"] });
  expect(moved.copy).toMatchObject({ title: "c", after: ["T2"] });
  const cleared = await h.engine.recreateTask("T3", "x", { after: [] });
  expect(cleared.copy.after).toBeUndefined();
});

test("recreate_task changes nothing when the new after is missing, dropped or would loop", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "blocked", owned: ["src/a.ts"] });
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "queued", owned: ["src/b.ts"], after: ["T1"] });
  await h.store.save({ id: "T3", title: "c", stage: "build", status: "queued", owned: ["src/c.ts"], after: ["T2"] });
  await h.store.save({ id: "T4", title: "d", stage: "build", status: "dropped", owned: ["src/d.ts"] });
  const before = await h.store.list();
  await expect(h.engine.recreateTask("T1", "x", { after: ["T9"] })).rejects.toThrow("There's no task T9");
  await expect(h.engine.recreateTask("T1", "x", { after: ["T4"] })).rejects.toThrow("T4 was dropped");
  await expect(h.engine.recreateTask("T1", "x", { after: ["T1"] })).rejects.toThrow("can't build on T1");
  await expect(h.engine.recreateTask("T1", "x", { after: ["T3"] })).rejects.toThrow("can't build on T1");
  expect(await h.store.list()).toEqual(before);
});

/** PR 1 fails ci. `main` is what GitHub says about ci on the base branch. Later PRs pass ci. */
async function brokenMainRun(main: "fail" | "pass" | "unreadable" | "missing") {
  const repo = await tempRepo();
  const remote = await mkdtemp(join(tmpdir(), "orbit-remote-"));
  await $`git init -q --bare -b main`.cwd(remote).quiet();
  await githubOrigin(repo, remote);
  const toRemote = ["push", "-q", "origin", "main"];
  await $`git ${toRemote}`.cwd(repo).quiet();
  const s = { opened: 0, merged: [] as string[], reruns: 0, fixPr: "", ci: new Map<string, "fail" | "pass">(), main };
  const forge: Forge = {
    open: async (_c, _b, title) => { const pr = `https://example.test/pr/${++s.opened}`; s.ci.set(pr, s.opened === 1 ? "fail" : "pass"); if (/broken/i.test(title)) s.fixPr = pr; return pr; },
    view: async (_c, pr) => ({ state: s.merged.includes(pr) ? "MERGED" : "OPEN", sha: "sha-" + pr.split("/").pop(), base: "main", checks: [{ name: "ci", state: s.ci.get(pr) ?? "pass" }] }),
    required: async () => ["ci"],
    merge: async (_c, pr) => { s.merged.push(pr); if (pr === s.fixPr) { s.ci.set("https://example.test/pr/1", "pass"); s.main = "pass"; } return undefined; },
    close: async () => undefined,
    rerun: async () => { s.reruns++; return undefined; },
    failures: async () => "FAILING OUTPUT",
    branchChecks: async () => s.main === "unreadable" ? undefined : { sha: "mainsha", checks: s.main === "missing" ? [] : [{ name: "ci", state: s.main }] },
  };
  const cards: Card[] = [];
  const thread: [string, string][] = [];
  const notices: string[] = [];
  const prompts: string[] = [];
  const tasks = new Map<string, Task>();
  /** Each task's owned paths as it was created, before its spec agent could fill them in. */
  const createdOwned = new Map<string, string[]>();
  const store = new TaskStore(repo);
  const engine = new Engine(repo, withStages({ ...defaultWorkflow, merge: { ...defaultWorkflow.merge, maxRisk: "high", checkRetries: 1 } }), store,
    fakeAgents({ write: (p) => { prompts.push(p); return ["src/a.ts"]; } }),
    { task: (t) => { if (!createdOwned.has(t.id)) createdOwned.set(t.id, [...t.owned]); tasks.set(t.id, t); }, card: (c) => cards.push(c), brief: () => {}, feed: () => {}, notice: (t) => notices.push(t), thread: (id, t) => thread.push([id, t]) },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" }, { workers: 3, checkWait: { total: 0, every: 1 } }, forge);
  serve(engine, store);
  const approve = async (id: string) => {
    await until(() => cards.some((c) => c.id.startsWith(id + "-spec-")));
    await engine.decide(cards.find((c) => c.id.startsWith(id + "-spec-"))!.id, "approve");
  };
  await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await approve("T1");
  return { s, cards, thread, notices, prompts, tasks, createdOwned, store, engine, approve };
}

test("a check that fails on the PR and on main creates one fix task, first in line, and holds the PR", async () => {
  const r = await brokenMainRun("fail");
  await until(() => r.tasks.get("T1")?.heldBy === "T2");
  const t1 = (await r.store.load("T1"))!;
  const t2 = (await r.store.load("T2"))!;
  expect(t2.mainFix).toBe(true);
  expect(t2.priority).toBeGreaterThan(0);
  expect(r.createdOwned.get("T2")).toEqual([]);
  expect(await Bun.file(join(r.store.dir("T2"), "brief.md")).text()).toMatch(/ci[^]*main[^]*mainsha[^]*T1/);
  expect(t1.status).toBe("working");
  expect(t1.note).toBe("Waiting for T2, which fixes the broken main");
  expect(t1.sentBack ?? 0).toBe(0);
  expect(t1.rounds ?? 0).toBe(0);
  expect(t1.checkSentBack).toBeUndefined();
  expect(r.prompts.length).toBe(1);
  expect(r.cards.filter((c) => c.id.includes("-merge-"))).toEqual([]);
  expect(r.thread.some(([id, t]) => id === "T1" && t.includes("T2"))).toBe(true);
  expect(r.notices.some((n) => n.includes("created T2") || n.includes("create"))).toBe(true);
});

test("a second task failing the same way creates no task, other PRs wait, and all merge once the fix task merges", async () => {
  const r = await brokenMainRun("fail");
  await until(() => r.tasks.get("T1")?.heldBy === "T2");
  await r.engine.createTask({ title: "Add b", brief: "y", owned: ["src"] });
  await r.approve("T3");
  await until(() => r.tasks.get("T3")?.heldBy === "T2");
  expect(await r.store.load("T4")).toBeUndefined();
  expect(r.tasks.get("T3")?.note).toBe("Waiting for T2, which fixes the broken main");
  expect(r.s.merged).toEqual([]);
  await r.approve("T2");
  await until(() => ["T1", "T2", "T3"].every((id) => r.tasks.get(id)?.status === "done"));
  expect(r.s.merged[0]).toBe(r.s.fixPr);
  expect(r.s.merged.length).toBe(3);
  expect(r.tasks.get("T1")?.heldBy).toBeUndefined();
});

for (const main of ["pass", "unreadable", "missing"] as const) {
  test(`a check that fails on the PR and is ${main} on main is sent back as before`, async () => {
    const r = await brokenMainRun(main);
    await until(() => r.prompts.length === 2);
    expect(await r.store.load("T2")).toBeUndefined();
    expect(r.tasks.get("T1")?.heldBy).toBeUndefined();
    expect(r.prompts[1]).toContain("FAILING OUTPUT");
  });
}

test("after a restart a PR held for an open fix task keeps waiting, with no block and no card", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "a", stage: "merge", status: "working", owned: ["src"], pr: "https://example.test/pr/1", heldBy: "T2", note: "Waiting for T2, which fixes the broken main" });
  await h.store.save({ id: "T2", title: "fix", stage: "build", status: "queued", owned: [], mainFix: true });
  await h.engine.resume();
  expect(h.cards).toEqual([]);
  expect((await h.store.load("T1"))).toMatchObject({ status: "working", heldBy: "T2" });
});

test("after a restart a hold on a fix task that finished meanwhile is released", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "a", stage: "merge", status: "working", owned: ["src"], pr: "https://example.test/pr/1", heldBy: "T2" });
  await h.store.save({ id: "T2", title: "fix", stage: "merge", status: "done", owned: [], mainFix: true });
  await h.engine.resume();
  // T1 is only in the map once the release has saved it.
  await until(() => h.tasks.has("T1") && !h.tasks.get("T1")!.heldBy);
  expect((await h.store.load("T1"))?.heldBy).toBeUndefined();
});

/** A task whose build runs one done check. The worker adds a line to src/a.ts each turn, or lib/a.ts for a task titled "Add b". */
async function checked(check: string, o: { retries?: number; setup?: string[] } = {}) {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const thread: string[] = [];
  const h = harness(repo, fakeAgents({ write: (p) => { prompts.push(p); return [p.includes(": Add b") ? "lib/a.ts" : "src/a.ts"]; } }), 3, undefined, { advance: "auto" }, offline, thread,
    { done: { ...defaultWorkflow.done, checks: [check], checkRetries: o.retries ?? 1 }, hooks: { worktreeSetup: o.setup } });
  const lines = (id: string) => thread.filter((l) => l.startsWith(`${id}: \``));
  const checkUpdates = (id: string) => h.updates.filter((u) => u.startsWith(`${id}: \``));
  /** Whether anything is left of the task's checkout of its base: the folder, or git's record of it. */
  const baseLeft = (id: string) => existsSync(join(repo, ".orbit/state/worktrees", `${id}-base`)) || existsSync(join(repo, ".git/worktrees", `${id}-base`));
  const create = () => h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  return { ...h, repo, prompts, thread, lines, checkUpdates, baseLeft, create };
}

/** A file outside every worktree, where a check records each run's folder. */
const runsFile = async () => join(await mkdtemp(join(tmpdir(), "orbit-runs-")), "runs");
const ranIn = async (file: string) => (await Bun.file(file).text()).trim().split("\n").map((d) => d.split("/").at(-1));

test("a check that passes on a rerun goes to review with no fix round", async () => {
  const runs = await runsFile();
  const check = `pwd >> ${runs}; test $(wc -l < ${runs}) -gt 1 || { echo 'FAIL flaky test'; exit 1; }`;
  const r = await checked(check);
  await r.create();
  await until(() => r.tasks.get("T1")?.status === "done");
  expect(r.prompts).toHaveLength(1);
  const t = (await r.store.load("T1"))!;
  expect(t.rounds ?? 0).toBe(0);
  expect(t.failure).toBeUndefined();
  expect(await ranIn(runs)).toEqual(["T1", "T1"]);
  for (const said of [r.lines("T1"), r.checkUpdates("T1")]) {
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(check);
    expect(said[0]).toContain("FAIL flaky test");
    expect(said[0]).toContain("passed on a rerun");
  }
});

test("a check that fails only on the task's branch gets a fix round, and the base checkout is removed", async () => {
  const runs = await runsFile();
  // Fails with one line in src/a.ts, as the first turn leaves it. The base has no such file. setup.txt shows the base was set up.
  const check = `pwd >> ${runs}; test -f setup.txt || exit 3; test ! -f src/a.ts || test $(wc -l < src/a.ts) -ge 2 || { echo 'FAIL broken by the task'; exit 1; }`;
  const r = await checked(check, { setup: ["touch setup.txt"] });
  await r.create();
  await until(() => r.tasks.get("T1")?.status === "done");
  expect(r.prompts).toHaveLength(2);
  expect(r.prompts[1]).toContain("checks failed");
  expect(r.prompts[1]).toContain("FAIL broken by the task");
  expect((await r.store.load("T1"))!.rounds).toBe(1);
  expect(await ranIn(runs)).toEqual(["T1", "T1", "T1-base", "T1"]);
  expect(r.baseLeft("T1")).toBe(false);
  expect(await r.store.load("T2")).toBeUndefined();
  for (const said of [r.lines("T1"), r.checkUpdates("T1")]) {
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(check);
    expect(said[0]).toContain("FAIL broken by the task");
    expect(said[0]).toContain("only on the task's branch");
    expect(said[0]).toContain("Fix round.");
  }
});

test("two tasks whose check fails on the base too make one fix task, get no fix round and go to review", async () => {
  const check = "echo 'FAIL broken on main'; exit 1";
  const r = await checked(check, { retries: 0 });
  // Neither waits for the other, so their checks run side by side.
  await r.create();
  await r.engine.createTask({ title: "Add b", brief: "y", owned: ["lib"] });
  await until(() => ["T1", "T2"].every((id) => r.tasks.get(id)?.reviews === 1));
  const fixes = (await r.store.list()).filter((t) => t.mainFix);
  expect(fixes.map((t) => t.id)).toEqual(["T3"]);
  for (const id of ["T1", "T2"]) {
    expect((await r.store.load(id))!.rounds ?? 0).toBe(0);
    expect(r.prompts.filter((p) => p.includes(`# Task ${id}:`) && p.includes("checks failed"))).toEqual([]);
    for (const said of [r.lines(id), r.checkUpdates(id)]) {
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(check);
      expect(said[0]).toContain("FAIL broken on main");
      expect(said[0]).toContain("fails on the base commit too");
      expect(said[0]).toContain("T3 fixes it");
    }
    expect(r.baseLeft(id)).toBe(false);
  }
});

test("a main-fix task whose check fails after its reruns gets a fix round without a base run", async () => {
  const runs = await runsFile();
  const r = await checked(`pwd >> ${runs}; echo 'FAIL still broken'; exit 1`);
  await r.engine.createTask({ title: "Fix main", brief: "x", owned: ["src"] }, { mainFix: true });
  await until(() => r.tasks.get("T1")?.status === "needs-you");
  expect((await r.store.load("T1"))!.rounds).toBe(2);
  expect(r.prompts).toHaveLength(3);
  // Three builds, each run once and rerun once, all in the task's own worktree.
  expect(await ranIn(runs)).toEqual(Array(6).fill("T1"));
  expect(r.lines("T1")).toHaveLength(3);
  expect(r.checkUpdates("T1")[0]).toContain("Fix round.");
  expect(r.checkUpdates("T1")[2]).toContain("comes to the user");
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
  let kept: { task: string }[] = [];
  for (let i = 0; i < 100 && !kept.length; i++) kept = await logged(repo, "tmp_kept");
  expect(kept).toMatchObject([{ task: "T1" }]);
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

/** Runs a task to review with a spec that doesn't list README.md, and returns its owned paths and the reviewer's prompt. */
async function reviewedWith(docs: string[]) {
  const repo = await tempRepo();
  const inner = fakeAgents({ write: ["src/a.ts"] });
  let prompt = "";
  const agents: StartAgent = async (o) => {
    const s = await inner(o);
    const spec = o.instructions?.includes("You are a spec agent");
    const reviewer = o.instructions?.includes("You are a reviewer");
    return {
      ...s,
      async prompt(text: string) {
        if (reviewer) prompt = text;
        if (!spec) return s.prompt(text);
        await callTool(o, "submit_spec", { markdown: specMarkdown(["src"]) });
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
    };
  };
  const h = harness(repo, agents);
  (h.engine as any).workflow = { ...defaultWorkflow, reviewers: [{ agent: "claude" }], done: { checks: [], criteria: [], docs } };
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["lib"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.tasks.get("T1")?.status === "done");
  return { owned: (await h.store.load("T1"))!.owned, prompt };
}

test("done.docs stays owned after the spec's paths replace the rough ones, and the reviewers check it", async () => {
  const { owned, prompt } = await reviewedWith(["README.md", "docs/API.md"]);
  expect(owned).toEqual(["src", "README.md", "docs/API.md"]);
  expect(prompt).toContain("## Definition of done\n- The spec's acceptance criteria\n- Each of these docs must change in the same PR as any change it describes: README.md, docs/API.md.\n\n## Checks");
});

test("with no done.docs, the owned paths and the review prompt are unchanged", async () => {
  const { owned, prompt } = await reviewedWith([]);
  expect(owned).toEqual(["src"]);
  expect(prompt).toContain("## Definition of done\n- The spec's acceptance criteria\n\n## Checks");
});

/** A task stopped on a check that, with the worker's file there, passes only once `gate` exists, a file outside the repo. It passes on the base. */
async function stoppedOnChecks() {
  const repo = await tempRepo();
  const gate = join(await mkdtemp(join(tmpdir(), "orbit-gate-")), "open");
  const prompts: string[] = [];
  const agents = fakeAgents({ write: ["src/a.ts"] });
  const counting: StartAgent = async (o) => {
    const s = await agents(o);
    return { ...s, prompt: async (text: string) => { if (o.instructions?.includes("You are a worker")) prompts.push(text); return s.prompt(text); } };
  };
  const check = `test ! -f src/a.ts || test -f ${gate} || { cat ${gate}.why 2>/dev/null; echo gate shut; false; }`;
  const h = harness(repo, counting, 3, undefined, {}, offline, [], { done: { ...defaultWorkflow.done, checks: [check] } });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await until(() => h.cards.length === 2);
  return { repo, gate, prompts, h, card: h.cards[1]! };
}

test("run checks again passes: no worker prompt, no round counted, and the round is committed and reviewed", async () => {
  const { repo, gate, prompts, h, card } = await stoppedOnChecks();
  expect(card.stage).toBe("build");
  expect(card.actions).toEqual(["open PR anyway", "stop", "run checks again"]);
  const before = { prompts: prompts.length, rounds: h.tasks.get("T1")!.rounds, sentBack: h.tasks.get("T1")!.sentBack };
  await Bun.write(gate, "");
  await h.engine.decide(card.id, "again");
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(prompts.length).toBe(before.prompts);
  expect(h.tasks.get("T1")!.rounds).toBe(before.rounds);
  expect(h.tasks.get("T1")!.sentBack).toBe(before.sentBack);
  expect(h.tasks.get("T1")!.reviews).toBe(1);
  expect(await $`git show orbit/t1-add-a:src/a.ts`.cwd(repo).text()).toContain("x");
  expect(await h.store.read("T1", "build.md")).toBe("Done.");
});

test("run checks again fails: the same stop comes back with the new output", async () => {
  const { gate, prompts, h, card } = await stoppedOnChecks();
  const before = { prompts: prompts.length, rounds: h.tasks.get("T1")!.rounds };
  await Bun.write(gate + ".why", "a new reason\n");
  await h.engine.decide(card.id, "again");
  await until(() => h.cards.length === 3);
  const again = h.cards[2]!;
  expect(again.title).toBe(card.title);
  expect(again.stage).toBe("build");
  expect(again.actions).toEqual(card.actions);
  expect(again.summary).toContain("a new reason");
  expect(h.tasks.get("T1")?.status).toBe("needs-you");
  expect(h.tasks.get("T1")!.rounds).toBe(before.rounds);
  expect(h.tasks.get("T1")!.sentBack).toBeUndefined();
  expect(prompts.length).toBe(before.prompts);
});

test("a plan question is saved in a file, refused twice, and shows on a fresh engine until it's answered", async () => {
  const repo = await tempRepo();
  const file = join(repo, ".orbit/state/plan-question.json");
  const first = harness(repo, fakeAgents({ write: [] }));
  expect(() => first.engine.askPlan("  ", ["x", "y"])).toThrow("needs some text");
  expect(() => first.engine.askPlan("q?", ["only", " "])).toThrow("at least two");
  expect(await Bun.file(file).exists()).toBe(false);
  first.engine.askPlan("Ship it as one feature?\nI recommend a.", ["one", "two"]);
  expect((await Bun.file(file).json()).text).toBe("Ship it as one feature?\nI recommend a.\na) one\nb) two");
  expect(() => first.engine.askPlan("Another?", ["x", "y"])).toThrow('"Ship it as one feature?"');

  const next = harness(repo, fakeAgents({ write: [] }));
  const shown: string[] = [];
  const planned = (next.engine as unknown as { on: { plan?: (q: { text: string }) => void } }).on;
  planned.plan = (q) => shown.push(q.text.split("\n")[0]!);
  await next.engine.resume();
  expect(shown).toEqual(["Ship it as one feature?"]);
  expect(() => next.engine.askPlan("Another?", ["x", "y"])).toThrow("Ship it as one feature?");
  expect(next.engine.planAnswered()?.text).toContain("b) two");
  expect(await Bun.file(file).exists()).toBe(false);
  expect(next.engine.planAnswered()).toBeUndefined();
  next.engine.askPlan("Another?", ["x", "y"]);
});

/**
 * A task whose one done check records each run in a file outside the worktree, and passes unless the worktree has
 * fail.txt. The worker writes src/a.ts, then does what `turn` says before it hands in, or ends its first turn there when
 * `turn` returns false. Ignores *.log.
 */
async function ownChecking(turn: (o: StageSessionOptions, h: { runs: () => number; release: () => Promise<unknown> }) => Promise<void | false>, o: { check?: string; wait?: number; agent?: "codex"; cap?: number } = {}) {
  const repo = await tempRepo();
  await $`echo '*.log' > .gitignore && mkdir src && echo t > src/tracked.ts && git add . && git commit -qm ignore`.cwd(repo);
  const file = await runsFile();
  const gate = file + "-go";
  const runs = () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0);
  const release = () => Bun.write(gate, "");
  const check = o.check ?? `echo run >> ${file}; echo CHECKED; test ! -f src/fail.txt`;
  let turns = 0;
  const agents: StartAgent = async (s) => ({
    async prompt() {
      if (s.instructions?.includes("You are a reviewer")) await callTool(s, "submit_verdict", verdictArgs());
      else {
        await $`mkdir -p src && echo x >> src/a.ts`.cwd(s.cwd);
        if (!turns++) {
          if (await turn(s as StageSessionOptions, { runs, release }) === false) return s.onEvent({ kind: "done", stopReason: "end_turn" });
        } else await $`rm -f src/fail.txt`.cwd(s.cwd);
        await callTool(s, "submit_build", { summary: "Done." });
      }
      s.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {}, close() {},
  });
  const store = new TaskStore(repo);
  const engine = new Engine(repo, withStages({ ...defaultWorkflow, spec: { ...defaultWorkflow.spec, advance: "auto" }, implement: { ...defaultWorkflow.implement, ...(o.agent ? { agent: o.agent } : {}) }, done: { ...defaultWorkflow.done, checks: [check.replaceAll("$GATE", gate).replaceAll("$RUNS", file)], checkRetries: 0 } }), store,
    async (s) => (s.instructions?.includes("You are a spec agent") ? fakeAgents({ write: [] })(s) : agents(s)),
    { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} }, { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" }, { workers: 1, runChecksWait: o.wait, ...(o.cap ? { toolCallWait: (a) => (a === "codex" ? o.cap! : 1e9) } : {}) }, offline);
  serve(engine, store);
  const log = join(await mkdtemp(join(tmpdir(), "orbit-log-")), "log.jsonl");
  initLog(repo, {}, log);
  onTestFinished(() => stopLog());
  let note: string | undefined;
  const lines = async () => (await Bun.file(log).text()).trim().split("\n").map((l) => JSON.parse(l));
  /** The log's repeat lines. Call it after built. */
  const repeats = async () => (await lines()).filter((l) => l.event.startsWith("repeat_"));
  /** Runs the task until its build is committed or blocked, and returns the log's check lines. */
  const built = async () => {
    const t = await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
    await engine.moves.next(t.id, (x) => x.status === "blocked" || (x.stage !== "spec" && x.stage !== "build"));
    note = (await store.load(t.id))?.note;
    stopLog();
    return (await lines()).filter((l) => l.src === "check");
  };
  return { built, runs, repeats, note: () => note };
}
const reused = (lines: { event: string }[]) => lines.filter((l) => l.event === "reused").length;

test("run_checks runs the done checks in the worktree, and a hand-in with no change since reuses a passing run", async () => {
  let said: { text: string; isError: boolean } | undefined;
  const h = await ownChecking(async (o) => { said = await callTool(o, "run_checks", {}); }, { check: "echo run >> $RUNS; echo CHECKED; test -f src/a.ts" });
  const lines = await h.built();
  expect(said!.isError).toBe(false);
  expect(said!.text).toStartWith("`echo run >> ");
  expect(said!.text).toContain("` passed:\nCHECKED");
  expect(h.runs()).toBe(1);
  expect(reused(lines)).toBe(1);
  expect(lines.find((l) => l.event === "reused")).toMatchObject({ task: "T1", commands: [expect.stringContaining("CHECKED")] });
  expect(lines.filter((l) => l.event === "run_checks")).toMatchObject([{ result: "passed" }]);
});

for (const [change, command, runs] of [
  ["editing a tracked file", "echo y >> src/tracked.ts", 2],
  ["adding an untracked file", "echo y > src/new.ts", 2],
  ["adding an ignored file", "echo y > src/new.log", 1],
] as const) {
  test(`after a passing run_checks, ${change} ${runs === 2 ? "runs the checks again" : "doesn't run them again"} at hand-in`, async () => {
    const h = await ownChecking(async (o) => {
      await callTool(o, "run_checks", {});
      await $`sh -c ${command}`.cwd(o.cwd);
    });
    const lines = await h.built();
    expect(h.runs()).toBe(runs);
    expect(reused(lines)).toBe(2 - runs);
  });
}

test("a failed run_checks is never reused", async () => {
  let said = "";
  const h = await ownChecking(async (o) => {
    await $`touch src/fail.txt`.cwd(o.cwd);
    said = (await callTool(o, "run_checks", {})).text;
  });
  const lines = await h.built();
  expect(said).toContain("` failed:\nCHECKED");
  // The worker's run, the hand-in's, the one on the base commit, then the fix round's.
  expect(h.runs()).toBe(4);
  expect(reused(lines)).toBe(0);
});

test("run_checks holds a run longer than the old wait and answers in one call", async () => {
  const said: string[] = [];
  const h = await ownChecking(async (o) => { said.push((await callTool(o, "run_checks", {})).text); }, { check: "echo run >> $RUNS; sleep 0.6; echo CHECKED", wait: 5000 });
  await h.built();
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("` passed:\nCHECKED");
  expect(said[0]).not.toContain("still running");
  expect(h.runs()).toBe(1);
});

test("a worker on an agent with a short tool-call limit gets the still-running reply at that limit, not at runChecksWait", async () => {
  const said: string[] = [];
  const h = await ownChecking(async (o, { release }) => {
    said.push((await callTool(o, "run_checks", {})).text);
    await release();
    while (!said.at(-1)!.includes("passed")) said.push((await callTool(o, "run_checks", {})).text);
  }, { check: "echo run >> $RUNS; while [ ! -f $GATE ]; do sleep 0.05; done", wait: 60_000, cap: 100, agent: "codex" });
  await h.built();
  expect(said[0]).toStartWith("The checks are still running.");
  expect(h.runs()).toBe(1);
});

test("toolCallWaitMs keeps Codex under its 60 second limit and Claude's run_checks ceiling under its own", () => {
  expect(toolCallWaitMs("codex")).toBeLessThan(60_000);
  expect(toolCallWaitMs("claude")).toBeGreaterThan(RUN_CHECKS_WAIT_MS);
});

test("run_checks says a slow run is still going, and the next call waits on the same run", async () => {
  const said: string[] = [];
  const h = await ownChecking(async (o, { release }) => {
    said.push((await callTool(o, "run_checks", {})).text);
    said.push((await callTool(o, "run_checks", {})).text);
    await release();
    while (!said.at(-1)!.includes("passed")) said.push((await callTool(o, "run_checks", {})).text);
  }, { check: "echo run >> $RUNS; while [ ! -f $GATE ]; do sleep 0.05; done", wait: 100 });
  await h.built();
  expect(said[0]).toBe("The checks are still running. Call run_checks again now: it waits on the same run, for up to 1 minute.");
  expect(said[1]).toBe(said[0]!);
  expect(h.runs()).toBe(1);
});

test("a hand-in waits for a run_checks still going, and reuses it", async () => {
  const h = await ownChecking(async (o, { release }) => {
    await callTool(o, "run_checks", {});
    setTimeout(release, 300);
  }, { check: "echo run >> $RUNS; while [ ! -f $GATE ]; do sleep 0.05; done", wait: 50 });
  const lines = await h.built();
  expect(h.runs()).toBe(1);
  expect(reused(lines)).toBe(1);
});

/** A worker's run_checks as Claude reports it: the call, then how it ended. */
let checksCall = 0;
const ended = (o: StageSessionOptions, status = "completed") => o.onEvent({ kind: "tool", id: `checks-${checksCall++}`, title: "orbit: run_checks", input: {}, status });

test("run_checks calls that only waited on one run never count as repeating", async () => {
  let last = "";
  const h = await ownChecking(async (o, { runs, release }) => {
    // Orbit says it's still running.
    for (let i = 0; i < 10; i++) { expect((await callTool(o, "run_checks", {})).text).toContain("still running"); ended(o); }
    // The agent gives up on the call while Orbit still holds it.
    const left: Promise<unknown>[] = [];
    for (let i = 0; i < 10; i++) { left.push(callTool(o, "run_checks", {})); await Bun.sleep(1); ended(o, "failed"); }
    await Promise.all(left);
    expect(runs()).toBe(1);
    await release();
    while (!last.includes("passed")) { last = (await callTool(o, "run_checks", {})).text; ended(o); }
  }, { check: "echo run >> $RUNS; while [ ! -f $GATE ]; do sleep 0.05; done", wait: 50 });
  await h.built();
  expect(last).toContain("passed");
  expect(h.runs()).toBe(1);
  expect(await h.repeats()).toEqual([]);
});

test("a run that ends between two run_checks calls answers the second, unless a file changed", async () => {
  for (const edited of [false, true]) {
    const said: string[] = [];
    const h = await ownChecking(async (o, { release }) => {
      said.push((await callTool(o, "run_checks", {})).text);
      await release();
      await Bun.sleep(500);
      if (edited) await $`echo y >> src/a.ts`.cwd(o.cwd);
      said.push((await callTool(o, "run_checks", {})).text);
    }, { check: "echo run >> $RUNS; while [ ! -f $GATE ]; do sleep 0.05; done", wait: 200 });
    await h.built();
    expect(said[0]).toContain("still running");
    expect(h.runs()).toBe(edited ? 2 : 1);
    if (!edited) expect(said[1]).toContain("passed");
  }
});

test("run_checks again after each finished run, with no edit between, is nudged at 4", async () => {
  const h = await ownChecking(async (o) => {
    for (let i = 0; i < 4; i++) { await callTool(o, "run_checks", {}); ended(o); }
    return false;
  });
  await h.built();
  expect(await h.repeats()).toMatchObject([{ event: "repeat_nudge", title: "orbit: run_checks", count: 4 }]);
});

test("run_checks again after each finished run, with no edit between, is stopped at 8", async () => {
  const h = await ownChecking(async (o) => {
    for (let i = 0; i < 8; i++) { await callTool(o, "run_checks", {}); ended(o); }
    return false;
  });
  await h.built();
  expect(h.runs()).toBe(8);
  expect(await h.repeats()).toMatchObject([{ event: "repeat_stop", title: "orbit: run_checks", count: 8 }]);
  expect(await h.note()).toContain(`ran "orbit: run_checks" 8 times with the same input`);
});

test("a run_checks after one finished runs the checks afresh", async () => {
  const h = await ownChecking(async (o) => {
    await callTool(o, "run_checks", {});
    await callTool(o, "run_checks", {});
  });
  await h.built();
  expect(h.runs()).toBe(2);
});

// Several review stages, or none (ADR 0022). Each test sets its own list.
const reviewStage = (name: string, maxReviews = 3): LifecycleStage => ({ kind: "review", name, reviewers: [{ agent: "claude", model: name }], maxReviews, checks: [], advance: "auto" });
const lifecycle = (...reviews: LifecycleStage[]): LifecycleStage[] => [{ ...defaultWorkflow.lifecycle[0]!, advance: "auto" } as LifecycleStage, defaultWorkflow.lifecycle.find((s) => s.kind === "build")!, ...reviews, defaultWorkflow.lifecycle.at(-1)!];

type Said = ["approve" | "changes", ("low" | "medium" | "high")?];

/** says: each review stage's verdicts, in the order it gives them. Past the last, it approves. */
async function reviews(stages: LifecycleStage[], says: Record<string, Said[]> = {}, o: { remote?: boolean; repo?: string; stuck?: () => string | undefined } = {}) {
  const repo = o.repo ?? (await tempRepo());
  const opened: { body: string; after: number }[] = [];
  const merged: string[] = [];
  let forge = offline;
  if (o.remote) {
    const remote = await mkdtemp(join(tmpdir(), "orbit-remote-"));
    await $`git init -q --bare -b main`.cwd(remote).quiet();
    await githubOrigin(repo, remote);
    await $`git push -q origin main`.cwd(repo).quiet();
    forge = {
      ...offline,
      open: async (_cwd, _branch, _title, body) => { opened.push({ body, after: said.length }); return "https://example.test/pr/1"; },
      view: async () => ({ state: "OPEN", sha: "abc123", base: "main", checks: [] }),
      required: async () => [],
      merge: async (_repo, pr) => { merged.push(pr); return undefined; },
    };
  }
  /** Each worker or reviewer turn, as "worker" or its stage. */
  const said: string[] = [];
  const prompts: string[] = [];
  let writes = 0;
  const inner = fakeAgents({ write: () => ["src/a.ts"] });
  const agents: StartAgent = async (s) => {
    if (!s.instructions?.includes("You are a worker") && !s.instructions?.includes("You are a reviewer")) return inner(s);
    const who = s.instructions.includes("You are a reviewer") ? s.model! : "worker";
    return {
      async prompt(text: string) {
        if (o.stuck?.() === who) throw new UsageLimitError("claude", "You've hit your 5-hour limit");
        said.push(who);
        prompts.push(text);
        if (who === "worker") {
          await $`mkdir -p ${join(s.cwd, "src")} && echo ${++writes} >> ${join(s.cwd, "src/a.ts")}`;
          await callTool(s, "submit_build", { summary: "Done." });
        } else {
          const [verdict, risk] = says[who]?.shift() ?? ["approve"];
          await callTool(s, "submit_verdict", { verdict, risk: risk ?? "low", summary: `${who} says ${verdict}`, findings: verdict === "changes" ? [`${who} finding`] : [] });
        }
        s.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {}, close() {},
    };
  };
  const workflow: Partial<Workflow> = { lifecycle: stages, merge: { ...defaultWorkflow.merge, maxRisk: "high", withoutChecks: true } };
  const h = harness(repo, agents, 3, undefined, {}, forge, [], workflow);
  const create = () => h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  const saved = async () => (await h.store.load("T1"))!;
  const verdicts = async (file = "review.json") => (JSON.parse((await h.store.read("T1", file))!) as any);
  const card = (kind: string) => h.cards.findLast((c) => c.id.startsWith(`T1-${kind}-`))!;
  return { ...h, repo, said, prompts, opened, merged, create, saved, verdicts, card };
}

test("two review stages run in list order, and the PR opens only once both pass", async () => {
  const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), {}, { remote: true });
  await h.create();
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "security", "code"]);
  expect(h.opened.map((p) => p.after)).toEqual([3]);
  expect(h.opened[0]!.body).toContain("- security:claude/security: approve");
  expect(h.opened[0]!.body).toContain("- code:claude/code: approve");
  expect(h.merged).toHaveLength(1);
  expect(Object.keys((await h.saved()).models!)).toEqual(["spec", "build", "security", "code"]);
  expect((await h.verdicts("verdicts-code.json")).verdicts.map((v: any) => v.reviewer)).toEqual(["code:claude/code"]);
});

test("a fix for the second review stage goes to the worker, then the first stage reviews again before the second", async () => {
  const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), { code: [["changes"]] });
  await h.create();
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "security", "code", "worker", "security", "code"]);
  expect(h.prompts[3]).toContain("code finding");
  expect(await h.saved()).toMatchObject({ rounds: 1, reviews: 4 });
});

test("fix rounds are shared by every review stage, and past them the task needs you", async () => {
  const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), { security: [["changes"]], code: [["changes"], ["changes"]] });
  await h.create();
  await h.reach("T1", "needs-you");
  expect(h.said).toEqual(["worker", "security", "worker", "security", "code", "worker", "security", "code"]);
  expect(await h.saved()).toMatchObject({ rounds: 2, stage: "review", step: "code" });
});

test("the task's risk is the highest any review stage gave", async () => {
  for (const [security, code] of [["low", "high"], ["high", "low"]] as const) {
    const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), { security: [["approve", security]], code: [["approve", code]] });
    await h.create();
    await h.reach("T1", "done");
    expect((await h.saved()).risk).toBe("high");
  }
});

test("with no review stage, a built task goes to merge and its PR is held for you", async () => {
  const h = await reviews(lifecycle(), {}, { remote: true });
  await h.create();
  await h.reach("T1", "needs-you");
  const t = await h.saved();
  expect(t.stage).toBe("merge");
  expect(t.gate!.reasons.map((r) => r.why)).toContain("no-review");
  expect(h.said).toEqual(["worker"]);
  expect(h.merged).toEqual([]);
  await until(() => h.updates.some((u) => u.includes("T1 had no review and its PR is open")));
});

test("a review stage past its maxReviews doesn't judge again, holds the PR, and the next stage still runs", async () => {
  const h = await reviews(lifecycle(reviewStage("security", 1), reviewStage("code")), { security: [["changes", "medium"]] }, { remote: true });
  await h.create();
  await h.reach("T1", "needs-you");
  expect(h.said).toEqual(["worker", "security", "worker", "code"]);
  const t = await h.saved();
  expect(t.overruled).toContain("the security stage's maxReviews is 1");
  expect(t.risk).toBe("medium");
  expect(t.gate!.reasons.map((r) => r.why)).toEqual(["overruled"]);
  expect(h.merged).toEqual([]);
});

test("each review stage counts its own reviews, and the last one past its cap goes to merge", async () => {
  const h = await reviews(lifecycle(reviewStage("security", 2), reviewStage("code", 1)), { code: [["changes"]] });
  await h.create();
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "security", "code", "worker", "security"]);
  expect((await h.saved()).overruled).toContain("the code stage's maxReviews is 1");
});

test("an overrule acts on the review stage the task stopped at, and the later stages still review", async () => {
  const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), { security: [["changes"], ["changes"], ["changes", "medium"]] });
  await h.create();
  await h.reach("T1", "needs-you");
  expect((await h.saved()).step).toBe("security");
  await expect(h.engine.overrule("T1", "code:claude/code", "No")).rejects.toThrow("Its reviewers are security:claude/security");
  await h.engine.overrule("T1", "security:claude/security", "Not in the spec");
  await h.reach("T1", "done");
  expect(h.said.at(-1)).toBe("code");
  const t = await h.saved();
  expect(t.overruled).toBe("security:claude/security overruled: Not in the spec");
  expect(t.risk).toBe("medium");
  expect((await h.verdicts()).map((v: any) => v.verdict)).toEqual(["changes", "approve"]);
});

test("opening the PR for you takes every review stage's latest verdicts", async () => {
  const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), { security: [["approve", "high"]], code: [["changes"], ["changes"], ["changes"]] }, { remote: true });
  await h.create();
  await h.reach("T1", "needs-you");
  // The later rounds' security reviews said low.
  expect((await h.verdicts()).map((v: any) => v.reviewer)).toEqual(["security:claude/security", "code:claude/code"]);
  await h.engine.decide(h.card("review").id, "approve");
  await until(() => h.opened.length === 1);
  expect(h.opened[0]!.body).toContain("security:claude/security: approve");
  expect(h.opened[0]!.body).toContain("code:claude/code: changes");
});

test("a retry of a task blocked in the second review stage resumes there", async () => {
  let stuck: string | undefined = "code";
  const h = await reviews(lifecycle(reviewStage("security"), reviewStage("code")), {}, { stuck: () => stuck });
  await h.create();
  await h.reach("T1", "blocked");
  stuck = undefined;
  await h.engine.decide(h.card("blocked").id, "approve");
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "security", "code"]);
});

test("a restart in the second review stage resumes there", async () => {
  const stages = lifecycle(reviewStage("security"), reviewStage("code"));
  let stuck: string | undefined = "code";
  const h = await reviews(stages, {}, { stuck: () => stuck });
  await h.create();
  await h.reach("T1", "blocked");
  h.engine.closeAll();
  // As a quit leaves it: still working in review.
  await h.store.save({ ...(await h.saved()), status: "working", note: undefined });
  const next = await reviews(stages, {}, { repo: h.repo });
  await next.engine.resume();
  await next.reach("T1", "done");
  expect(next.said).toEqual(["code"]);
});

test("a fix after a later review stage reruns the first, without building the stages in between again", async () => {
  const [spec, build, merge] = lifecycle() as [LifecycleStage, LifecycleStage, LifecycleStage];
  const second = { ...build, name: "polish" } as LifecycleStage;
  const h = await reviews([spec, build, reviewStage("security"), second, reviewStage("code"), merge], { code: [["changes"]] });
  await h.create();
  await h.reach("T1", "done");
  expect(h.said).toEqual(["worker", "security", "worker", "code", "worker", "security", "code"]);
});

// Calls the orchestrator makes for you (ADR 0024): recorded at hands-off only.
async function atLevel(level: "hands-off" | "balanced" | "hands-on", extra: Partial<Task> = {}) {
  const repo = await tempRepo();
  const home = await mkdtemp(join(tmpdir(), "orbit-home-"));
  const was = process.env.HOME;
  process.env.HOME = home;
  onTestFinished(() => { process.env.HOME = was; });
  await Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ autonomy: level }));
  const thread: string[] = [];
  const h = harness(repo, fakeAgents({ write: [] }), 3, undefined, {}, offline, thread);
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "blocked", owned: ["src"], worktree: repo, ...extra });
  await h.store.write("T1", "spec.md", "# Spec\n\n## Acceptance criteria\n1. It works\n");
  const decided = async () => ((await h.store.read("T1", "events.jsonl")) ?? "").split("\n").filter((l) => l.includes('"type":"decided"')).map((l) => JSON.parse(l));
  const lines = () => thread.filter((l) => l.includes("Decided for you"));
  return { ...h, thread, decided, lines };
}

const moves: [string, (h: Awaited<ReturnType<typeof atLevel>>) => Promise<unknown>, string][] = [
  ["send_back", (h) => h.engine.sendBack("T1", "Use tabs"), "Use tabs"],
  ["add_owned_paths", (h) => h.engine.addOwnedPaths("T1", ["docs/x.md"], "needs the doc"), "docs/x.md"],
  ["waive", (h) => h.engine.waive("T1", "It works", "can't be checked here"), "It works"],
  ["drop_task", (h) => h.engine.dropTask("T1", "no longer wanted"), "Dropped"],
];

for (const [name, move, word] of moves) {
  test(`${name} at hands-off writes a Decided for you thread line, notice and event`, async () => {
    const h = await atLevel("hands-off");
    await move(h);
    expect(h.lines().length).toBe(1);
    expect(h.lines()[0]).toContain(word);
    expect(h.notices.filter((n) => n.startsWith("T1: Decided for you")).length).toBe(1);
    const [d] = await h.decided();
    expect(d.decision).toContain(word);
    expect(d.reason).toBeTruthy();
    expect(h.lines()[0]).toContain(d.reason);
  });

  for (const level of ["balanced", "hands-on"] as const) {
  test(`${name} at ${level} writes no Decided for you record`, async () => {
    const h = await atLevel(level);
    await move(h);
    expect(h.lines()).toEqual([]);
    expect(h.notices.some((n) => n.includes("Decided for you"))).toBe(false);
    expect(await h.decided()).toEqual([]);
  });
  }
}

test("overrule at hands-off records the decision, at balanced it doesn't", async () => {
  for (const level of ["hands-off", "balanced", "hands-on"] as const) {
    const h = await atLevel(level, { stage: "review", status: "needs-you" });
    await h.store.write("T1", "review.json", JSON.stringify([{ reviewer: "claude/opus", verdict: "changes", risk: "medium", summary: "wants tabs", findings: ["a"] }]));
    await h.engine.overrule("T1", "claude/opus", "Tabs are not in the spec");
    expect(h.lines().length).toBe(level === "hands-off" ? 1 : 0);
    expect((await h.decided()).length).toBe(level === "hands-off" ? 1 : 0);
  }
});

test("a refused move at hands-off writes no record", async () => {
  const h = await atLevel("hands-off");
  await expect(h.engine.sendBack("T9", "x")).rejects.toThrow();
  await expect(h.engine.addOwnedPaths("T1", ["/etc"], "x")).rejects.toThrow();
  await expect(h.engine.waive("T1", "It works", " ")).rejects.toThrow();
  await expect(h.engine.overrule("T1", "nobody", "x")).rejects.toThrow();
  const w = await atLevel("hands-off", { sentBack: 99 });
  await expect(w.engine.sendBack("T1", "x")).rejects.toThrow();
  for (const x of [h, w]) { expect(x.lines()).toEqual([]); expect(x.notices.some((n) => n.includes("Decided for you"))).toBe(false); expect(await x.decided()).toEqual([]); }
});

test("a failed red-green proof gives the worker a fix round with the reason, and the proof runs again after it", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const thread: string[] = [];
  // The test is src/a.ts. It passes only where src/b.ts exists, so the first turn's branch fails it and the base always does.
  const proof = { test: "test -f src/b.ts || { echo '(fail) needs b'; exit 1; } #{file}", tests: ["src/a.ts"], exempt: [] };
  const h = harness(repo, fakeAgents({ write: (p) => { prompts.push(p); return prompts.length === 1 ? ["src/a.ts"] : ["src/a.ts", "src/b.ts"]; } }), 3, undefined, { advance: "auto" }, offline, thread, { proof });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("Red-green proof failed");
  expect(prompts[1]).toContain("src/a.ts: it fails on the branch");
  expect((await h.store.load("T1"))!.rounds).toBe(1);
  const lines = thread.filter((l) => l.startsWith("T1: Red-green proof"));
  expect(lines).toEqual([
    expect.stringContaining("Red-green proof failed: src/a.ts: it fails on the branch"),
    "T1: Red-green proof passed: 1 test proven (red on the base, green on the branch).",
  ]);
  const saved = JSON.parse((await h.store.read("T1", "proof.json"))!);
  expect(saved).toMatchObject({ status: "pass", files: [{ file: "src/a.ts", ok: true }] });
  expect(saved.files[0].base).toHaveLength(3);
  expect(saved.files[0].branch).toHaveLength(3);
  expect(saved.head).toBe((await $`git rev-parse ${h.tasks.get("T1")!.branch!}`.cwd(repo).text()).trim());
});

test("with no proof: block no proof runs and none is saved", async () => {
  const repo = await tempRepo();
  const thread: string[] = [];
  const h = harness(repo, fakeAgents({ write: ["src/a.ts"] }), 3, undefined, { advance: "auto" }, offline, thread);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => h.tasks.get("T1")?.status === "done");
  expect(await h.store.read("T1", "proof.json")).toBeUndefined();
  expect(thread.filter((l) => l.includes("Red-green"))).toEqual([]);
});

test("a task that has spent exactly budget.task tokens blocks with the budget note, and one token under doesn't", async () => {
  for (const [spentTokens, blocks] of [[1000, true], [999, false]] as const) {
    const repo = await tempRepo();
    const h = harness(repo, fakeAgents({ write: ["a.txt"] }), 3, { task: 1000 });
    await h.store.save({ id: "T1", title: "a", stage: "build", status: "queued", owned: ["a.txt"], tokens: { build: { input: spentTokens, output: 0, cacheRead: 0, cacheWrite: 0 } } });
    await h.engine.pump();
    if (blocks) {
      expect(h.tasks.get("T1")?.status).toBe("blocked");
      expect(h.tasks.get("T1")?.note).toContain("its budget is");
    } else {
      expect(h.tasks.get("T1")?.note ?? "").not.toContain("budget");
      expect(h.tasks.get("T1")?.status).not.toBe("blocked");
    }
  }
});

test("a task blocked at the round cap gets fresh rounds on retry: 2 fix prompts and a fresh review", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  let reviews = 0;
  // Each turn counts 1011 tokens. The budget runs out on the third review, after both fix rounds.
  const budget: { task?: number } = { task: 8500 };
  const inner = fakeAgents({ write: (p) => { prompts.push(p); return ["src/a.ts"]; }, verdict: "changes", tokens: 1 });
  const agents: StartAgent = async (o) => {
    const s = await inner(o);
    return o.instructions?.includes("You are a reviewer") ? { ...s, prompt: (t: string) => { reviews++; return s.prompt(t); } } : s;
  };
  const h = harness(repo, agents, 3, budget);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  const fixes = () => prompts.filter((p) => p.includes("The reviewers asked for changes")).length;
  await h.reach("T1", "blocked");
  expect(fixes()).toBe(MAX_ROUNDS);
  expect((await h.store.load("T1"))!.rounds).toBe(MAX_ROUNDS);
  const before = reviews;
  budget.task = 1_000_000;
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  // Retry resets rounds, so the reviewers' next "changes" gets 2 more fix prompts, not an instant cap.
  await until(() => fixes() === 2 * MAX_ROUNDS);
  expect(reviews).toBeGreaterThan(before);
  await until(() => h.cards.some((c) => c.id.includes("-review-")));
  expect(fixes()).toBe(2 * MAX_ROUNDS);
});

test("with done.checkRetries 0 a failing build check is not rerun in the task's worktree", async () => {
  const repo = await tempRepo();
  const log = join(await mkdtemp(join(tmpdir(), "orbit-runs-")), "runs");
  const h = harness(repo, fakeAgents({ write: ["a.txt"] }), 3, undefined, {}, offline, [], { done: { ...defaultWorkflow.done, checks: [`pwd >> ${log}; false`], checkRetries: 0 } });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  // The one run in the worktree, then the one on the base commit. A rerun would be a second line in the worktree.
  await until(() => existsSync(log) && readFileSync(log, "utf8").trim().split("\n").length >= 2);
  const worktree = realpathSync((await h.store.load("T1"))!.worktree!);
  expect(readFileSync(log, "utf8").trim().split("\n").filter((l) => l === worktree)).toHaveLength(1);
});

/** Workers repeat one call `times` times a turn, cut short when Orbit cancels. Once nudged, they stop repeating and hand in. */
function repeating(times: number, prompts: string[], cancels: { n: number }, obeys = true): StartAgent {
  const base = fakeAgents({ write: ["src/a.ts"] });
  return async (o) => {
    const inner = await base(o);
    if (o.role !== "implement") return inner;
    let cancelled = false;
    return {
      ...inner,
      async cancel() { cancelled = true; cancels.n++; },
      async prompt(text: string) {
        prompts.push(text);
        cancelled = false;
        if (obeys && text.includes("same tool call")) return inner.prompt(text);
        for (let i = 0; i < times && !cancelled; i++) {
          o.onEvent({ kind: "tool", id: `c${prompts.length}-${i}`, title: "bun test", status: "completed", input: { command: "bun test" } });
          await Bun.sleep(1);
        }
        if (!cancelled) return inner.prompt(text);
      },
    };
  };
}

async function logged(dir: string, event: string) {
  await Bun.sleep(50);
  const text = await Bun.file(join(dir, ".orbit/state/log.jsonl")).text();
  return text.trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.event === event);
}

test("a worker that repeats one call 4 times has its turn cancelled and hears a nudge", async () => {
  const dir = await tempRepo();
  initLog(dir, {});
  onTestFinished(stopLog);
  const prompts: string[] = [];
  const cancels = { n: 0 };
  const h = harness(dir, repeating(10, prompts, cancels), 3, undefined, {}, offline, [], { reviewers: [{ agent: "claude" }] });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "done");
  expect(cancels.n).toBe(1);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("bun test");
  expect(prompts[1]).toContain("Try something else");
  expect(await logged(dir, "repeat_nudge")).toMatchObject([{ task: "T1", title: "bun test", count: 4 }]);
  expect(await logged(dir, "repeat_stop")).toEqual([]);
});

test("a worker that keeps repeating to 8 is stopped and the task blocks", async () => {
  const dir = await tempRepo();
  initLog(dir, {});
  onTestFinished(stopLog);
  const prompts: string[] = [];
  const thread: string[] = [];
  const h = harness(dir, repeating(10, prompts, { n: 0 }, false), 3, undefined, {}, offline, thread, { reviewers: [{ agent: "claude" }] });
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "blocked");
  const t = (await h.store.load("T1"))!;
  expect(t.note).toContain(`ran "bun test" 8 times with the same input`);
  expect(blockedCards(h.cards).length).toBeGreaterThan(0);
  expect(JSON.stringify(h.cards.filter((c) => c.id.includes("-blocked-")))).toContain("bun test");
  expect(await logged(dir, "repeat_stop")).toMatchObject([{ task: "T1", title: "bun test", count: 8 }]);
});

test("each stage session gets Orbit's server plus the user's MCP servers for its role", async () => {
  const repo = await tempRepo();
  const seen = new Map<string, string[]>();
  const inner = fakeAgents({ write: ["src/a.ts"] });
  const agents: StartAgent = async (o) => { seen.set(o.role!, (o.mcp ?? []).map((s) => s.name)); return inner(o); };
  const cards: Card[] = [];
  const store = new TaskStore(repo);
  const engine = new Engine(repo, withStages({ ...defaultWorkflow }), store, agents,
    { task: () => {}, card: (c) => cards.push(c), brief: () => {}, feed: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 3, mcpServers: [{ name: "all", url: "http://all" }, { name: "build", url: "http://build", roles: ["worker"] }, { name: "look", command: "look", roles: ["spec", "reviewer"] }, { name: "boss", url: "http://boss", roles: ["orchestrator"] }] }, offline);
  serve(engine, store);
  await engine.createTask({ title: "Add a", brief: "x", owned: ["src"] });
  await until(() => cards.some((c) => c.id.includes("-spec-")));
  await engine.decide(cards.find((c) => c.id.includes("-spec-"))!.id, "approve");
  await until(() => seen.has("review"));
  expect(seen.get("spec")).toEqual(["orbit", "all", "look"]);
  expect(seen.get("implement")).toEqual(["orbit", "all", "build"]);
  expect(seen.get("review")).toEqual(["orbit", "all", "look"]);
});

test("each stage session gets the skills its role is given, plus the ones its stage's instructions name", async () => {
  const repo = await tempRepo();
  const inner = fakeAgents({ write: ["a.txt"] });
  const skills = new Map<string, unknown>();
  const agents: StartAgent = async (o) => { if (!skills.has(o.role ?? "?")) skills.set(o.role ?? "?", o.skills); return inner(o); };
  const h = harness(repo, agents, 3, undefined, { instructions: "Use these skills: grill." });
  h.engine.skillRules = () => [{ name: "typescript-magician", roles: ["worker"] }, { name: "code-review", roles: ["reviewer"] }, { name: "everywhere" }];
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  // The spec agent: the entry with no roles, and the stage's own skill. Never a skill meant for another role.
  expect(skills.get("spec")).toEqual(["everywhere", "grill"]);
  expect(skills.get("implement")).toEqual(["typescript-magician", "everywhere"]);
  expect(skills.get("review")).toEqual(["code-review", "everywhere"]);
});

test("with no skills entries a stage session gets no skills", async () => {
  const repo = await tempRepo();
  const inner = fakeAgents({ write: ["a.txt"] });
  const seen: unknown[] = [];
  const agents: StartAgent = async (o) => { seen.push(o.skills); return inner(o); };
  const h = harness(repo, agents);
  h.engine.skillRules = () => [];
  const t = await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  expect(seen.length).toBeGreaterThan(2);
  for (const s of seen) expect(s).toEqual([]);
});

/** A repo with these skills in its .claude/skills. */
async function skilledRepo(...names: string[]) {
  const repo = await tempRepo();
  for (const n of names) await Bun.write(join(repo, ".claude/skills", n, "SKILL.md"), `---\nname: ${n}\n---\n`);
  return repo;
}
/** Agents that record what each role's first session started with. */
function recorded(inner = fakeAgents({ write: ["a.txt"] })) {
  const seen = new Map<string, { skills: unknown; instructions: string }>();
  const agents: StartAgent = async (o) => { if (!seen.has(o.role!)) seen.set(o.role!, { skills: o.skills, instructions: o.instructions ?? "" }); return inner(o); };
  return { seen, agents };
}

test("a task's skills reach only its named roles, on top of the config's and with no duplicates", async () => {
  const repo = await skilledRepo("pdf", "house", "code-review");
  const { seen, agents } = recorded();
  const h = harness(repo, agents);
  h.engine.skillRules = () => [{ name: "house" }];
  const t = await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], skills: [{ name: "pdf" }, { name: "house", roles: ["worker"] }, { name: "code-review", roles: ["reviewer"] }] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  expect(seen.get("spec")).toEqual({ skills: ["house"], instructions: "You are a spec agent" });
  expect(seen.get("implement")!.skills).toEqual(["house", "pdf"]);
  expect(seen.get("implement")!.instructions).toEndWith("\n\nUse these skills: pdf, house.");
  expect(seen.get("review")).toEqual({ skills: ["house", "code-review"], instructions: "You are a reviewer\n\nUse these skills: code-review." });

  // Another task gets what the config gives and nothing more.
  seen.clear();
  const other = await h.engine.createTask({ title: "Add b", brief: "x", owned: ["a.txt"] });
  expect((await h.store.load(other.id))!).not.toHaveProperty("skills");
  await h.engine.decide(await h.specCard(other.id), "approve");
  await h.reach(other.id, "done");
  expect([...seen.keys()].sort()).toEqual(["implement", "review", "spec"]);
  for (const s of seen.values()) {
    expect(s.skills).toEqual(["house"]);
    expect(s.instructions).not.toContain("Use these skills:");
  }
});

test("a task's skills for the spec and report roles reach the spec agent, research and design", async () => {
  const repo = await skilledRepo("map");
  const instructions: string[] = [];
  const h = stepHarness(repo, { research: { agent: "claude", checks: [] }, design: { agent: "claude", checks: [] } }, [], undefined, undefined, undefined, instructions);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], skills: [{ name: "map", roles: ["spec", "report"] }] });
  await until(() => instructions.some((i) => i.includes("You are a reviewer")));
  const has = (who: string) => instructions.filter((i) => i.includes(who)).map((i) => i.includes("Use these skills: map."));
  expect(has("You are a spec agent")).toEqual([true]);
  expect(has("researching")).toEqual([true]);
  expect(has("designing")).toEqual([true]);
  expect(has("You are a worker")).toEqual([false]);
  expect(has("You are a reviewer")).not.toContain(true);
});

test("on an agent that can't limit skills, a task's skills are named but not listed, and a config entry still is", async () => {
  const repo = await tempRepo();
  const { seen, agents } = recorded();
  const h = harness(repo, agents, 3, undefined, {}, offline, [], { implement: { agent: "codex" } });
  const run = async () => {
    seen.clear();
    // Orbit can't see which skills Codex has, so it passes the name on.
    const t = await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], skills: [{ name: "not-in-any-folder" }] });
    await h.engine.decide(await h.specCard(t.id), "approve");
    await h.reach(t.id, "done");
    return seen.get("implement")!;
  };
  h.engine.skillRules = () => [];
  const plain = await run();
  expect(plain.skills).toEqual([]);
  expect(plain.instructions).toContain("Use these skills: not-in-any-folder.");
  // The list a session refuses to start with is the config's alone.
  h.engine.skillRules = () => [{ name: "house", roles: ["worker"] }];
  expect((await run()).skills).toEqual(["house"]);
});

test("a skill the agent can't load is refused, and no task is created", async () => {
  const repo = await skilledRepo("pdf");
  const h = harness(repo, fakeAgents({ write: ["a.txt"] }), 3, undefined, {}, offline, [], { implement: { agent: "codex" }, reviewers: [{ agent: "codex" }], reviewFallback: { agent: "claude" } });
  const refused = (name: string, roles?: string[]) => h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], skills: [{ name: "pdf" }, { name, ...(roles ? { roles } : {}) }] }).then(() => "", (e: Error) => e.message);
  // A plugin's skill, whichever agent runs the role, and with no stage for it.
  h.engine.pluginRules = () => [];
  h.engine.pluginExec = async () => ({ ok: true, out: "[]" });
  expect(await refused("tools:lint")).toMatch(/"tools:lint" can't be given to the worker: it comes from a plugin.*No task was created.*create the task without it/);
  expect(await refused("tools:lint", ["report"])).toContain("it comes from a plugin");
  // The review's fallback limits skills, so the name is checked though the reviewer itself doesn't.
  const missing = await refused("no-such-skill", ["worker", "reviewer"]);
  expect(missing).toContain('"no-such-skill" can\'t be given to the worker or reviewer: it isn\'t in');
  expect(missing).toContain(join(repo, ".claude/skills"));
  expect(await refused("no-such-skill", ["spec"])).toContain("it isn't in");
  expect(await refused("pdf", ["orchestrator"])).toContain('names "orchestrator"');
  expect(await h.store.list()).toEqual([]);
  expect(h.briefs).toEqual([]);
});

test("a plugin's skill reaches the roles its plugin is on for, from the config, a stage, a model and create_task", async () => {
  const repo = await tempRepo();
  const shelf = pluginShelf();
  onTestFinished(shelf.install());
  shelf.add("tools@m", Object.fromEntries(["cfg", "stage", "model", "task"].map((n) => [`skills/${n}/SKILL.md`, skillMd(n)])));
  const seen = new Map<string, SessionOptions>();
  const inner = fakeAgents({ write: ["a.txt"] });
  const agents: StartAgent = async (o) => { if (!seen.has(o.role!)) seen.set(o.role!, o); return inner(o); };
  const h = harness(repo, agents, 3, undefined, {}, offline, [], { implement: { agent: "claude", model: "haiku", instructions: "Use these skills: tools:stage." } });
  h.engine.skillRules = () => [{ name: "tools:cfg", roles: ["worker"] }];
  h.engine.modelRules = () => [{ agent: "claude", model: "haiku", skills: ["tools:model"] }];
  h.engine.pluginRules = () => [{ name: "tools@m", roles: ["worker"] }];
  const t = await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], skills: [{ name: "tools:task" }] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "done");
  expect(seen.get("implement")).toMatchObject({ plugins: ["tools@m"], skills: ["tools:cfg", "tools:stage", "tools:task", "tools:model"] });
  // Roles it isn't on for start with no word of it.
  for (const role of ["spec", "review"]) { expect(seen.get(role)!.skills).toEqual([]); expect("plugins" in seen.get(role)!).toBe(false); }
});

test("create_task refuses a plugin's skill whose plugin is off for a role that gets it, or that its agent can't load", async () => {
  const shelf = pluginShelf();
  onTestFinished(shelf.install());
  shelf.add("tools@m", { "skills/lint/SKILL.md": skillMd("lint") });
  const h = harness(await tempRepo(), fakeAgents({ write: ["a.txt"] }), 3, undefined, {}, offline, [], { reviewers: [{ agent: "codex" }] });
  h.engine.skillRules = () => [];
  h.engine.pluginRules = () => [{ name: "tools@m", roles: ["worker"] }];
  const refused = (name: string, roles: string[]) => h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], skills: [{ name, roles }] }).then(() => "", (e: Error) => e.message);
  expect(await refused("tools:lint", ["worker", "spec"])).toContain('can\'t be given to the spec: it comes from a plugin that\'s off for the spec. This entry in `plugins` in config.json turns it on: {"name":"tools@m","roles":["worker","spec"]}. No task was created.');
  expect(await refused("tools:nope", ["worker"])).toContain("tools@m has no such skill. It has tools:lint");
  h.engine.pluginRules = () => [{ name: "tools@m" }];
  expect(await refused("tools:lint", ["reviewer"])).toContain("Codex can't load Claude Code plugins");
  expect(await h.store.list()).toEqual([]);
});

test("a session doesn't start when the config names a plugin's skill with its plugin off, and says which entry turns it on", async () => {
  const shelf = pluginShelf();
  onTestFinished(shelf.install());
  shelf.add("tools@m", { "skills/lint/SKILL.md": skillMd("lint") });
  const started: string[] = [];
  const inner = fakeAgents({ write: ["a.txt"] });
  const h = harness(await tempRepo(), async (o) => { started.push(o.role!); return inner(o); });
  h.engine.skillRules = () => [{ name: "tools:lint", roles: ["worker"] }];
  h.engine.pluginRules = () => [];
  const t = await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await h.engine.decide(await h.specCard(t.id), "approve");
  await h.reach(t.id, "blocked");
  expect(started).not.toContain("implement");
  expect(h.cards.map((c) => c.summary).join("\n")).toContain('off for the worker. This entry in `plugins` in config.json turns it on: {"name":"tools@m","roles":["worker"]}');
});

test("a task's skills are saved, so a new Orbit's sessions get them, and so does a recreated copy", async () => {
  const repo = await skilledRepo("pdf", "code-review");
  const skills = [{ name: "pdf" }, { name: "code-review", roles: ["reviewer", "worker"] }];
  const old = harness(repo, fakeAgents({ write: ["a.txt"] }));
  await old.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], skills });
  await old.specCard("T1");

  const { seen, agents } = recorded();
  const next = harness(repo, agents);
  next.engine.skillRules = () => [];
  await next.engine.resume();
  await next.engine.decide(await next.specCard("T1"), "approve");
  await next.reach("T1", "done");
  expect(seen.get("implement")!.skills).toEqual(["pdf", "code-review"]);
  expect(seen.get("review")!.skills).toEqual(["code-review"]);

  await next.engine.createTask({ title: "Add b", brief: "x", owned: ["b.txt"], skills });
  const { copy } = await next.engine.recreateTask("T2", "fresh start");
  expect((await next.store.load(copy.id))!.skills).toEqual([{ name: "pdf", roles: ["worker"] }, { name: "code-review", roles: ["reviewer", "worker"] }]);
});

test("every stage session on a model with an entry gets its skills on top of the rest, and one on another model gets nothing new", async () => {
  const repo = await skilledRepo("pdf", "house", "magic");
  const { seen, agents } = recorded();
  const run = async (model: string) => {
    seen.clear();
    const ref = { agent: "claude" as const, model };
    const h = harness(repo, agents, 3, undefined, { ...ref, instructions: "Use these skills: grill." }, offline, [], { implement: ref, reviewers: [ref] });
    h.engine.skillRules = () => [{ name: "house" }];
    h.engine.modelRules = () => [{ agent: "claude", model: "haiku", skills: ["magic", "house"] }, { agent: "codex", model: "opus", skills: ["other"] }];
    const t = await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], skills: [{ name: "pdf" }] });
    await h.engine.decide(await h.specCard(t.id), "approve");
    await h.reach(t.id, "done");
  };
  await run("haiku");
  expect(seen.get("spec")!.skills).toEqual(["house", "grill", "magic"]);
  expect(seen.get("implement")!.skills).toEqual(["house", "pdf", "magic"]);
  expect(seen.get("review")!.skills).toEqual(["house", "magic"]);
  for (const s of seen.values()) {
    expect(s.instructions).toContain("These skills come with your model: magic, house. Use each one when it fits the work.");
    expect(s.instructions).toContain("aren't always needed");
  }
  expect(seen.get("implement")!.instructions).toContain("Use these skills: pdf.");

  await run("opus");
  expect(seen.get("spec")!.skills).toEqual(["house", "grill"]);
  expect(seen.get("implement")!.skills).toEqual(["house", "pdf"]);
  expect(seen.get("review")).toEqual({ skills: ["house"], instructions: "You are a reviewer" });
  for (const s of seen.values()) expect(s.instructions).not.toContain("come with your model");
});

test("research and design get their model's skills, and an escalated worker gets the new model's and not the old one's", async () => {
  const seen: { who: string; model?: string; skills: unknown }[] = [];
  const inner = fakeAgents({ write: ["a.txt"] });
  const agents: StartAgent = async (o) => {
    seen.push({ who: o.role!, model: o.model, skills: o.skills });
    if (o.role !== "research" && o.role !== "design") return inner(o);
    return { async prompt() { await callTool(o, "submit_report", { report: "NOTES" }); o.onEvent({ kind: "done", stopReason: "end_turn" }); }, async cancel() {}, close() {} };
  };
  const step = { agent: "claude" as const, model: "haiku", checks: [] };
  // The check never passes, so the first failure escalates.
  const h = harness(await tempRepo(), agents, 3, undefined, { advance: "auto" }, offline, [], { research: step, design: step, implement: { agent: "claude", model: "haiku", escalate: { agent: "claude", model: "opus" } }, done: { checks: ["test ! -f a.txt"], criteria: [], docs: [] } });
  h.engine.skillRules = () => [];
  h.engine.modelRules = () => [{ agent: "claude", model: "haiku", skills: ["small"] }, { agent: "claude", model: "opus", skills: ["big"] }];
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await until(() => seen.some((s) => s.model === "opus"));
  const of = (who: string) => seen.filter((s) => s.who === who).map((s) => [s.model, s.skills]);
  expect(of("research")).toEqual([["haiku", ["small"]]]);
  expect(of("design")).toEqual([["haiku", ["small"]]]);
  expect(of("implement")).toEqual([["haiku", ["small"]], ["opus", ["big"]]]);
});

test("the models entries are read from the config each time a session starts", async () => {
  const repo = await tempRepo();
  const { seen, agents } = recorded();
  const ref = { agent: "claude" as const, model: "a-model-only-this-test-names" };
  const h = harness(repo, agents, 3, undefined, ref, offline, [], { implement: ref });
  h.engine.skillRules = () => [];
  const write = (skills: string[]) => Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ models: [{ ...ref, skills }] }));
  await write(["one"]);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  const card = await h.specCard("T1");
  await write(["two"]);
  await h.engine.decide(card, "approve");
  await until(() => seen.has("implement"));
  expect(seen.get("spec")!.skills).toEqual(["one"]);
  expect(seen.get("implement")!.skills).toEqual(["two"]);
});

test("a model's skills are listed for an agent that can't limit skills, so its session refuses to start", async () => {
  const { seen, agents } = recorded();
  const h = harness(await tempRepo(), agents, 3, undefined, { advance: "auto" }, offline, [], { implement: { agent: "codex", model: "gpt-5" }, reviewers: [{ agent: "codex", model: "gpt-6" }] });
  h.engine.skillRules = () => [];
  h.engine.modelRules = () => [{ agent: "codex", model: "gpt-5", skills: ["pdf"] }];
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await until(() => seen.has("review"));
  expect(seen.get("implement")!.skills).toEqual(["pdf"]);
  expect(seen.get("review")!.skills).toEqual([]);
});

/** A repo with these skills committed, so a worker's worktree has them. Each is a folder and its SKILL.md's frontmatter. */
async function committedSkills(skills: Record<string, string>) {
  const repo = await tempRepo();
  for (const [folder, front] of Object.entries(skills)) await Bun.write(join(repo, ".claude/skills", folder, "SKILL.md"), `---\n${front}\n---\nBody\n`);
  // Forced, since your own global gitignore may leave .claude out.
  await $`git add -f . && git commit -qm skills`.cwd(repo);
  return repo;
}
/** Agents whose worker opens these skills, a list for each of its turns, and whose reviewer's prompts are kept. */
function skillAgents(turns: string[][], prompts: string[], verdict: (n: number) => "approve" | "changes" = () => "approve", write: (model?: string) => string[] = () => ["a.txt"]): StartAgent {
  return async (o) => {
    const session = await fakeAgents({ write: write(o.model) })(o);
    return {
      ...session,
      async prompt(text: string) {
        if (o.role === "implement") for (const skill of turns.shift() ?? []) o.onEvent({ kind: "tool", id: skill, title: "", status: "completed", skill });
        if (o.role !== "review") return session.prompt(text);
        prompts.push(text);
        await callTool(o, "submit_verdict", verdictArgs(verdict(prompts.length)));
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
    };
  };
}
const haiku = { agent: "claude" as const, model: "haiku" };
const oneReviewer = { reviewers: [{ agent: "claude" as const }] };
const SKILLS_HEADING = "\n\n## Skills that came with the worker's model\n";
/** The section on the worker's skills, which ends where the next heading starts. */
const skillsSection = (prompt: string) => { const at = prompt.indexOf(SKILLS_HEADING); return at < 0 ? undefined : prompt.slice(at, prompt.indexOf("\n\n## ", at + 5)); };

test("reviewers are told which of the worker's model skills it opened, and a re-review shows the ones opened since", async () => {
  const repo = await committedSkills({
    "t280-one": "name: t280-one\ndescription: >-\n  Folds\n  lines",
    // Not valid YAML, but agents take it.
    "t280-two": "name: t280-two\ndescription: Use when: writing",
    // Opened by the name in its SKILL.md, and listed by its folder.
    "t280-three": "name: t280-alias\ndescription: Third",
  });
  const prompts: string[] = [];
  const h = harness(repo, skillAgents([["t280-one"], ["t280-alias"]], prompts, (n) => (n === 1 ? "changes" : "approve")), 3, undefined, { advance: "auto" }, offline, [], { implement: haiku, ...oneReviewer });
  h.engine.skillRules = () => [{ name: "from-the-skills-list" }];
  h.engine.modelRules = () => [{ ...haiku, skills: ["t280-one", "t280-two", "t280-three", "t280-gone"] }];
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await until(() => prompts.length === 2);
  const file = (name: string) => join(h.tasks.get("T1")!.worktree!, ".claude/skills", name, "SKILL.md");
  const list = (three: string) => `
- \`t280-one\`: opened
  Description: Folds lines
  File: ${file("t280-one")}
- \`t280-two\`: not opened
  Description: Use when: writing
  File: ${file("t280-two")}
- \`t280-three\`: ${three}
  Description: Third
  File: ${file("t280-three")}
- \`t280-gone\`: not opened

`;
  expect(skillsSection(prompts[0]!)).toContain(list("not opened"));
  expect(skillsSection(prompts[1]!)).toContain(list("opened"));
  expect(prompts[1]).toStartWith("The worker changed the branch since your last verdict.");
  expect(prompts[0]!.indexOf(SKILLS_HEADING)).toBeLessThan(prompts[0]!.indexOf("## Diff"));
  expect(prompts[1]!.indexOf(SKILLS_HEADING)).toBeLessThan(prompts[1]!.indexOf("## What changed since your last review"));
  for (const p of prompts) {
    expect(p).not.toContain("from-the-skills-list");
    for (const rule of ["skipping one isn't a fault by itself", "read its `SKILL.md` and judge the change against it", "You don't need the skill itself", "only when skipping it left a real problem in this change", "with file:line", "It isn't proof that the worker ignored it"]) expect(skillsSection(p)).toContain(rule);
  }
});

test("with no skills from models, both review prompts are the same as without the section", async () => {
  const run = async (model: string, extra: { skills?: { name: string }[] } = {}) => {
    const prompts: string[] = [];
    const h = harness(await committedSkills({ "t280-one": "name: t280-one" }), skillAgents([["t280-one"]], prompts, (n) => (n === 1 ? "changes" : "approve")), 3, undefined, { advance: "auto" }, offline, [], { implement: { agent: "claude", model }, ...oneReviewer });
    h.engine.skillRules = () => [{ name: "t280-one", roles: ["worker"] }];
    h.engine.modelRules = () => [{ ...haiku, skills: ["t280-one"] }];
    await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"], ...extra });
    await until(() => prompts.length === 2);
    return prompts;
  };
  const given = await run("haiku");
  // On this model the same skill comes from the skills list and the task, and the worker opens it.
  const plain = await run("opus", { skills: [{ name: "t280-one" }] });
  for (const [i, p] of plain.entries()) {
    expect(p).not.toContain("t280-one");
    expect(p).toBe(given[i]!.replace(skillsSection(given[i]!)!, ""));
  }
});

test.each([
  ["with its own skills lists those", ["t280-big", "t280-small"], ["`t280-big`: not opened", "`t280-small`: opened"]],
  ["with none has no section", [], undefined],
])("after an escalation, a model %s", async (_, big, listed) => {
  const prompts: string[] = [];
  // Only the escalated model writes the file the check needs. The check passes on the base commit, so it isn't excused.
  const agents = skillAgents([["t280-small"]], prompts, undefined, (model) => (model === "opus" ? ["a.txt", "b.txt"] : ["a.txt"]));
  const h = harness(await tempRepo(), agents, 3, undefined, { advance: "auto" }, offline, [], { implement: { ...haiku, escalate: { agent: "claude", model: "opus" } }, ...oneReviewer, done: { checks: ["test ! -f a.txt || test -f b.txt"], criteria: [], docs: [] } });
  h.engine.skillRules = () => [];
  h.engine.modelRules = () => [{ ...haiku, skills: ["t280-old", "t280-small"] }, { agent: "claude", model: "opus", skills: big }];
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt", "b.txt"] });
  await until(() => prompts.length === 1);
  const lines = skillsSection(prompts[0]!)?.split("\n").filter((l) => l.startsWith("- `")).map((l) => l.slice(2));
  expect(lines).toEqual(listed);
});

test("the skills a worker opened are still known after a full restart", async () => {
  const repo = await tempRepo();
  const prompts: string[] = [];
  const working = skillAgents([["t280-one"]], prompts);
  // The reviewer fails until the restart, so the review runs again after it.
  const failing: StartAgent = async (o) => (o.role === "review" ? { async prompt() { throw new Error("no reviewer"); }, async cancel() {}, close() {} } : working(o));
  const on = (agents: StartAgent) => {
    const h = harness(repo, agents, 3, undefined, { advance: "auto" }, offline, [], { implement: haiku, ...oneReviewer });
    h.engine.skillRules = () => [];
    h.engine.modelRules = () => [{ ...haiku, skills: ["t280-one", "t280-two"] }];
    return h;
  };
  const h = on(failing);
  await h.engine.createTask({ title: "Add a", brief: "x", owned: ["a.txt"] });
  await h.reach("T1", "blocked");
  const next = on(working);
  await next.engine.resume();
  await next.engine.decide(next.cards.findLast((c) => c.taskId === "T1")!.id, "approve");
  await until(() => prompts.length === 1);
  expect(skillsSection(prompts[0]!)).toContain("- `t280-one`: opened\n- `t280-two`: not opened");
});

/** Runs the default postMerge on a merged T9, with the sync coming back as given. */
async function mergedWith(h: ReturnType<typeof harness>, extra: object) {
  const task: Task = { id: "T9", title: "b", stage: "merge", status: "done", owned: [] };
  await h.store.save({ ...task });
  const spy = spyOn(sync, "syncBase").mockImplementation(async () => ({ moved: false, ...extra }) as Awaited<ReturnType<typeof sync.syncBase>>);
  try {
    await (h.engine as unknown as { postMerge(t: Task, base: string, sha: string): Promise<boolean> }).postMerge(task, "main", "abc");
  } finally { spy.mockRestore(); }
}
const heldFiles = { kept: { ref: "stash@{0}", sha: "abc123", message: "orbit: set aside", files: ["a b.ts", "c.ts"] } };

test.each([
  ["held files", heldFiles, true, []],
  ["a roadmap with markers", { marked: ["docs/ROADMAP.md"] }, false, ["`docs/ROADMAP.md` has conflict markers with both versions. Resolve them."]],
  ["both", { ...heldFiles, marked: ["docs/ROADMAP.md"] }, true, ["`docs/ROADMAP.md` has conflict markers with both versions. Resolve them."]],
])("after a merge, %s: held files wait on the task, and only markers are a chat notice", async (_, extra, warned, notices) => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  await mergedWith(h, extra);
  expect(h.notices).toEqual(notices.map((n) => expect.stringContaining(n)));
  for (const n of h.notices) for (const part of ["a b.ts", "stash", "git "]) expect(n).not.toContain(part);
  expect(h.cards).toHaveLength(warned ? 1 : 0);
  if (!warned) return;
  const card = h.cards[0]!;
  expect(card).toMatchObject({ taskId: "T9", from: "Orbit", actions: ["dismiss"] });
  expect(card.waits).toBeUndefined();
  expect(card.summary).toStartWith("`a b.ts`, `c.ts` conflicted");
  for (const part of ['"orbit: set aside"', "git diff abc123^1 abc123 -- 'a b.ts' c.ts | git apply --3way", "git stash list", "git stash drop 'stash@{n}'"]) expect(card.summary).toContain(part);
});

test("a held-files warning comes back after a restart and after a question, until you dismiss it", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await mergedWith(h, heldFiles);
  const summary = h.cards[0]!.summary;

  const next = harness(repo, fakeAgents({ write: [] }));
  await next.engine.resume();
  expect(next.cards).toEqual([expect.objectContaining({ taskId: "T9", summary, actions: ["dismiss"] })]);

  await next.engine.askUser("T9", "Keep them?", ["Yes", "No"]);
  expect(next.cards.at(-1)!.id).toContain("-question-");
  await next.engine.questionAnswered("T9");
  expect(next.cards.at(-1)).toMatchObject({ summary, actions: ["dismiss"] });

  await next.engine.decide(next.cards.at(-1)!.id, "approve");
  expect(next.store.warning("T9")).toBeUndefined();
  expect((await next.store.load("T9"))!.status).toBe("done");
  const after = harness(repo, fakeAgents({ write: [] }));
  await after.engine.resume();
  expect(after.cards).toEqual([]);
});

test("a card posted again after a restart is marked restored, so an ask in the thread stays there and a pinned one stays pinned", async () => {
  for (const wrote of [true, false]) {
    const repo = await tempRepo();
    const h = harness(repo, fakeAgents({ write: [] }));
    await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
    await h.specCard("T1");
    // The thread as the TUI saves it.
    const first = createModel();
    const saved: Promise<unknown>[] = [];
    first.onThread((id, e) => void saved.push(h.store.thread(id, e)));
    const card = h.cards.at(-1)!;
    first.message(card);
    if (wrote) recordReply(first, "T1", "what about b?");
    await Promise.all(saved);

    const again = harness(repo, fakeAgents({ write: [] }));
    await again.engine.resume();
    const posted = again.cards.at(-1)!;
    expect(posted.id).not.toBe(card.id);
    expect(card.restored).toBeUndefined();
    expect(posted.restored).toBe(true);

    const model = createModel();
    model.loadThreads(await again.store.threads());
    model.message(posted);
    const events = model.state.threads.T1!;
    expect(movedAt(events, model.state.messages.at(-1))).toBe(wrote ? events.findIndex((e) => e.kind === "message" && e.message.id === card.id) : undefined);
    const kinds = threadItems(events, model.state.messages, [], undefined, false, false).map((i) => i.kind);
    expect(kinds.filter((k) => k === "ask" || k === "message")).toEqual([wrote ? "ask" : "message"]);
    if (wrote) expect(kinds.indexOf("ask")).toBeLessThan(kinds.indexOf("you"));
  }
});

test("a blocked card posted again after a restart is marked restored", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "Add a", stage: "build", status: "blocked", owned: ["a.txt"], note: "stuck" });
  await h.engine.resume();
  expect(h.cards.map((c) => [c.id.split("-")[1], c.restored])).toEqual([["blocked", true]]);
});

/** Spec agents that wait for release() before each hand-in. */
function heldSpecs() {
  const waiting: (() => void)[] = [];
  const agents: StartAgent = async (o) => ({
    async prompt() {
      if (!o.instructions?.includes("You are a spec agent")) return new Promise<void>(() => {});
      await new Promise<void>((r) => waiting.push(r));
      o.onEvent({ kind: "tokens", input: 100, output: 10, cacheRead: 0, cacheWrite: 0 });
      await callTool(o, "submit_spec", { markdown: specMarkdown(["src/a.ts"], "SPEC DRAFT") });
      o.onEvent({ kind: "done", stopReason: "end_turn" });
    },
    async cancel() {}, close() {},
  });
  return { agents, waiting };
}

test("with advance: auto, reviewSpec holds that task's spec and its revisions for the user, and other tasks go on", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: ownFile, slow: 100 }), 3, undefined, { advance: "auto" });
  await h.engine.createTask({ title: "a", brief: "x", owned: ["src/T1.ts"], reviewSpec: true });
  await h.engine.createTask({ title: "b", brief: "x", owned: ["src/T2.ts"] });
  await h.engine.moves.next("T2", (t) => t.stage !== "spec");
  const first = await h.specCard("T1");
  expect(h.cards.find((c) => c.id === first)!.title).toBe("T1 a - approve the spec");
  await h.reach("T1", "needs-you");
  expect(h.cards.some((c) => c.id.startsWith("T2-spec-"))).toBe(false);
  expect(await h.engine.replySpec("T1", "Rename it")).toBe(true);
  await until(() => h.cards.some((c) => c.title === "T1 a - approve the revised spec"));
  expect(await h.store.load("T1")).toMatchObject({ stage: "spec", status: "needs-you" });
  await h.engine.decide(await h.specCard("T1"), "approve");
  expect((await h.store.load("T1"))!.stage).not.toBe("spec");
});

test("review_spec landing while the spec agent drafts holds the spec, and the flow's later saves keep it", async () => {
  const fake = heldSpecs();
  const h = harness(await tempRepo(), fake.agents, 3, undefined, { advance: "auto" });
  await h.engine.createTask({ title: "a", brief: "x", owned: ["src"] });
  await until(() => fake.waiting.length === 1);
  await h.engine.reviewSpec("T1");
  expect((await h.store.load("T1"))!.reviewSpec).toBe(true);
  fake.waiting[0]!();
  await h.specCard("T1");
  // The flow saved its own copy after the call: its tokens are there, and so is the request.
  const t = (await h.store.load("T1"))!;
  expect(t).toMatchObject({ stage: "spec", status: "needs-you", reviewSpec: true });
  expect(spent(t)).toBe(110);
});

test("a save from an older copy of the task keeps the review request", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  const old: Task = { id: "T1", title: "a", stage: "spec", status: "working", owned: ["src/a.ts"] };
  await h.store.save({ ...old, reviewSpec: true });
  await h.engine.moves.update(old, { note: "x" });
  expect(old.reviewSpec).toBe(true);
  expect((await h.store.load("T1"))!.reviewSpec).toBe(true);
});

test("a small task whose brief is its spec waits for the user when a review is requested", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }), 3, undefined, { advance: "auto" });
  await h.engine.createTask({ title: "a", brief: specMarkdown(["src/a.ts"], "FROM BRIEF"), owned: ["src"], small: true, reviewSpec: true });
  await h.specCard("T1");
  expect(h.cards[0]!.summary).toContain("FROM BRIEF");
  expect(await h.store.load("T1")).toMatchObject({ stage: "spec", status: "needs-you" });
});

test("a review request still applies after a restart and a lifecycle switch, and recreate_task copies it", async () => {
  const repo = await tempRepo();
  const spec = { ...defaultWorkflow.lifecycle[0]!, advance: "auto" } as LifecycleStage;
  const stages = [spec, ...defaultWorkflow.lifecycle.slice(1)];
  const workflow: Partial<Workflow> = { defaultLifecycle: "one", lifecycles: { one: { when: "a", stages }, two: { when: "b", stages } } };
  const fake = heldSpecs();
  const h = harness(repo, fake.agents, 3, undefined, { advance: "auto" }, offline, [], workflow);
  await h.engine.createTask({ title: "a", brief: "x", owned: ["src"], reviewSpec: true });
  await until(() => fake.waiting.length === 1);
  // Orbit restarts mid-draft: a new engine starts the spec again from the saved task.
  h.engine.closeAll();
  const next = harness(repo, fakeAgents({ write: [] }), 3, undefined, { advance: "auto" }, offline, [], workflow);
  await next.engine.resume();
  await next.reach("T1", "needs-you");
  const before = await next.specCard("T1");
  await next.engine.switchLifecycle("T1", "two");
  await until(() => next.cards.some((c) => c.id.startsWith("T1-spec-") && c.id !== before));
  expect(await next.store.load("T1")).toMatchObject({ stage: "spec", status: "needs-you", lifecycleName: "two", reviewSpec: true });
  const { copy } = await next.engine.recreateTask("T1", "fresh");
  await next.specCard(copy.id);
  expect(await next.store.load(copy.id)).toMatchObject({ stage: "spec", status: "needs-you", reviewSpec: true });
});
