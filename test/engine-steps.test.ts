// Research, design and the settings each stage starts with.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Engine, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, lifecycleOf, type Task } from "../src/tasks/store.ts";
import { defaultSpecTemplate, loadSpecTemplate, loadWorkflow } from "../src/config/workflow.ts";
import { verdictArgs } from "./fixtures/stage.ts";
import {
  setUpEngine,
  until,
  offline,
  serve,
  tempRepo,
  fakeAgents,
  harness,
  stepHarness,
  ownFile,
  noCommitAgents,
  twoReviewers,
  approved,
} from "./fixtures/engine.ts";
import { tempDir } from "./temp.ts";

setUpEngine();

test("research and design run first, each with its own model, and hand their results on", async () => {
  const repo = await tempRepo();
  const prompts: { model?: string; text: string }[] = [];
  const h = stepHarness(
    repo,
    {
      research: { agent: "claude", model: "haiku", checks: [] },
      design: { agent: "claude", model: "opus", checks: [] },
      implement: { agent: "claude", model: "sonnet" },
    },
    prompts,
  );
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
  const opt = (value: string, name: string) => [
    { id: "model", current: value, values: [value], choices: [{ value, name }] },
  ];
  // Spec agent and worker name their model. The first reviewer names none.
  const agents: StartAgent = async (o) => {
    const s = await base(o);
    const options = o.instructions?.includes("You are a reviewer") ? undefined : opt("m", "Sonnet 5.5");
    return { ...s, options };
  };
  const tasks = new Map<string, Task>();
  const h = stepHarness(await tempRepo(), {}, [], tasks);
  const e = new Engine(
    h.engine["repo"],
    h.engine["workflow"],
    h.store,
    agents,
    { task: (t) => tasks.set(t.id, t), card: () => {}, feed: () => {}, thread: () => {}, notice: () => {} },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    undefined,
    offline,
  );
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
  const h = stepHarness(
    await tempRepo(),
    { design: { agent: "claude", checks: [] } },
    [],
    undefined,
    undefined,
    adr,
    instructions,
  );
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
  await Bun.write(
    join(repo, ".orbit/workflow.yaml"),
    "stages:\n  build:\n    research:\n      model: haiku\n      checks: ['true']\n    implement:\n      model: sonnet\n",
  );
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
  expect(h.updates.join()).toContain(
    "T1 passed review. The repo has no remote, so the work is on branch orbit/t1-add-a",
  );
  expect(await $`git log --oneline ${h.tasks.get("T1")!.branch!}`.cwd(repo).text()).toContain("feat: add a");
  // The commit the review judged is saved with the task, so the merge stage can list what came after it.
  expect((await h.store.load("T1"))!.reviewedHead).toBe(
    (await $`git rev-parse ${h.tasks.get("T1")!.branch!}`.cwd(repo).text()).trim(),
  );
  expect(await Bun.file(join(repo, ".git/info/exclude")).text()).toContain(".orbit/state/");
});

test("the spec template: the project's wins over the user's, else the built-in one", async () => {
  const repo = await tempRepo();
  const home = tempDir("orbit-home-");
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
  await Bun.write(
    join(repo, ".orbit/workflow.yaml"),
    "stages:\n  spec:\n    agent: codex\n    model: gpt-6.2\n    checks: ['true']\n    instructions:\n      skills: [grill]\n",
  );
  expect((await loadWorkflow(repo)).spec).toMatchObject({
    agent: "codex",
    model: "gpt-6.2",
    checks: ["true"],
    advance: "approve",
    instructions: "Use these skills: grill.",
  });
});

test("Orbit commits the worker's changes with a message from the task title", async () => {
  const repo = await tempRepo();
  const h = await approved(
    repo,
    noCommitAgents(["src/a.ts"], () => verdictArgs("approve", { summary: "fine", findings: ["src/a.ts:1 nit"] })),
  );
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
  await expect(h.engine.createTask({ title: "a", brief: "x", owned: ["src/T1.ts"], type: "docs" })).rejects.toThrow(
    "Allowed types: feat, fix",
  );
  await expect(h.engine.createTask({ title: "a", brief: "x", owned: ["src/T1.ts"], scope: "api" })).rejects.toThrow(
    "Allowed scopes: tui",
  );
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
  const h = harness(
    repo,
    noCommitAgents(["src/a.ts"], () => verdictArgs("approve", { summary: "fine", findings: [] })),
    3,
    undefined,
    {},
    offline,
    [],
    { ...twoReviewers, commits: scoped },
  );
  await h.engine.createTask({ title: "Series 3: Add truncate(s, n)", brief: "x", owned: ["src"], scope: "tui" });
  await h.engine.decide(await h.specCard("T1"), "approve");
  await h.reach("T1", "done");
  expect((await $`git log --format=%s ${h.tasks.get("T1")!.branch!}`.cwd(repo).text()).split("\n")[0]).toBe(
    "feat(tui): add truncate(s, n)",
  );
});

test("a reviewer's model is optional", async () => {
  const repo = await tempRepo();
  await Bun.write(
    join(repo, ".orbit/workflow.yaml"),
    "stages:\n  review:\n    reviewers:\n      - agent: codex\n  build:\n    implement: {}\n",
  );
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

test("research notes that can't be saved are said in the task's thread, and the task goes on", async () => {
  const repo = await tempRepo();
  // A file where the knowledge folder goes, so saving a note fails.
  await Bun.write(join(repo, ".orbit/state/knowledge"), "x");
  const prompts: { model?: string; text: string }[] = [],
    thread: string[] = [];
  const h = stepHarness(
    repo,
    { research: { agent: "claude", model: "haiku", checks: [] } },
    prompts,
    new Map(),
    thread,
  );
  await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  await until(() => prompts.some((p) => p.text.includes("You own:")));
  expect(thread.filter((l) => l.includes("research notes"))).toEqual([
    expect.stringContaining("T1: Couldn't save the research notes"),
  ]);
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
