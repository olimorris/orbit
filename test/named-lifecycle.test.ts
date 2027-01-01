// A task's lifecycle in a repo with lifecycles: (ADR 0025).
import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { formatStatus } from "../src/commands/remote.ts";
import { status } from "../src/commands/serve.ts";
import { defaultSettings } from "../src/config/load.ts";
import { defaultWorkflow, taskLifecycle, type Stage, type Workflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { fillOrchestratorPrompt, taskAgent, type Runtime } from "../src/runtime.ts";
import { Engine, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { createModel } from "../src/tui/model.ts";
import { callTool } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

const feature = defaultWorkflow.lifecycle;
const bugfix: Stage[] = feature.filter((s) => s.kind !== "review");
const named: Workflow = {
  ...defaultWorkflow,
  lifecycle: feature,
  defaultLifecycle: "feature",
  lifecycles: {
    feature: { when: "New behaviour.", stages: feature },
    bugfix: { when: "A fix for something broken.", stages: bugfix },
  },
};

// The spec agent never finishes, so a task stays where it was created.
const hangs: StartAgent = async () => ({ prompt: () => new Promise<void>(() => {}), async cancel() {}, close() {} });

async function setup(workflow: Workflow = named) {
  const repo = tempDir();
  await initRepo(repo);
  const store = new TaskStore(repo);
  const engineOn = (w: Workflow) =>
    new Engine(
      repo,
      w,
      store,
      hangs,
      { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} },
      { worker: "w", reviewer: "r", spec: "s" },
      { workers: 3 },
    );
  const engine = engineOn(workflow);
  const server = serveMcp(engine, store);
  servers.push(server);
  const { url } = server.link.open();
  const call = async (name: string, args: object) => {
    const res = await callTool({ mcp: [{ name: "orbit", url }] } as never, name, args as never);
    return JSON.stringify(res);
  };
  const make = (lifecycle?: string) =>
    engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"], lifecycle });
  return { repo, store, engine, engineOn, make, call };
}
const args = { title: "Add a", brief: "Make a", owned: ["a.txt"], summary: "Adds a." };
const roadmap = (repo: string) => join(repo, defaultSettings.roadmap);

test("a task saves the lifecycle it was given, or the default", async () => {
  const h = await setup();
  await h.make();
  await h.make("bugfix");
  expect(await h.store.load("T1")).toMatchObject({
    lifecycleName: "feature",
    lifecycle: JSON.parse(JSON.stringify(feature)),
  });
  expect(await h.store.load("T2")).toMatchObject({
    lifecycleName: "bugfix",
    lifecycle: JSON.parse(JSON.stringify(bugfix)),
  });
});

test("create_task refuses a name that isn't there, and makes nothing", async () => {
  const h = await setup();
  for (const lifecycle of ["chore", "constructor", ""]) {
    expect(await h.call("create_task", { ...args, lifecycle })).toContain("The lifecycles are: feature, bugfix.");
  }
  expect(await h.store.list()).toEqual([]);
  expect(existsSync(roadmap(h.repo))).toBe(false);
  expect(await h.call("create_task", { ...args, lifecycle: "bugfix" })).toContain("Created T1");
  expect((await h.store.load("T1"))!.lifecycleName).toBe("bugfix");
});

test("a repo without lifecycles: refuses any name, saves none and shows none", async () => {
  const h = await setup(defaultWorkflow);
  expect(await h.call("create_task", { ...args, lifecycle: "feature" })).toContain("this repo has no named lifecycles");
  expect(await h.store.list()).toEqual([]);
  expect(existsSync(roadmap(h.repo))).toBe(false);
  await h.make();
  expect(await h.store.load("T1")).not.toHaveProperty("lifecycleName");
  expect(await h.call("list_tasks", {})).not.toContain("lifecycle");
  await expect(h.engine.recreateTask("T1", "again", { lifecycle: "feature" })).rejects.toThrow("no named lifecycles");
});

test("recreate_task keeps the old name with the config's stages now, or takes a new one", async () => {
  const h = await setup();
  await h.make("bugfix");
  const changed = bugfix.filter((s) => s.kind !== "merge");
  const later = h.engineOn({
    ...named,
    lifecycles: { ...named.lifecycles, bugfix: { when: "A fix.", stages: changed } },
  });
  const { copy } = await later.recreateTask("T1", "again");
  expect(copy.lifecycleName).toBe("bugfix");
  expect(copy.lifecycle).toEqual(changed);
  expect(await h.call("recreate_task", { id: copy.id, reason: "bigger", lifecycle: "feature" })).toContain(
    "Recreated T2 as T3",
  );
  expect((await h.store.load("T3"))!.lifecycleName).toBe("feature");
});

test("recreate_task is refused, and drops nothing, when the name has gone or is wrong", async () => {
  const h = await setup();
  await h.make("bugfix");
  expect(await h.call("recreate_task", { id: "T1", reason: "x", lifecycle: "chore" })).toContain(
    "The lifecycles are: feature, bugfix.",
  );
  const later = h.engineOn({ ...named, lifecycles: { feature: named.lifecycles!.feature! } });
  await expect(later.recreateTask("T1", "x")).rejects.toThrow(
    `There's no lifecycle "bugfix". The lifecycles are: feature.`,
  );
  expect((await h.store.list()).map((t) => [t.id, t.status])).toEqual([["T1", "working"]]);
  expect((await later.recreateTask("T1", "x", { lifecycle: "feature" })).copy.lifecycleName).toBe("feature");
});

test("recreate_task gives an unnamed task the default, and drops the name once lifecycles: has gone", async () => {
  const h = await setup();
  await h.engineOn(defaultWorkflow).createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
  const { copy } = await h.engine.recreateTask("T1", "again");
  expect(copy.lifecycleName).toBe("feature");
  const { copy: plain } = await h.engineOn(defaultWorkflow).recreateTask(copy.id, "again");
  expect(plain.lifecycleName).toBeUndefined();
  expect(plain.lifecycle).toEqual(defaultWorkflow.lifecycle);
});

test("list_tasks and orbit status show the task's lifecycle name", async () => {
  const h = await setup();
  await h.make("bugfix");
  expect(await h.call("list_tasks", {})).toContain("T1 Add a: spec, working, lifecycle bugfix");
  const model = createModel();
  model.setTasks(await h.store.list());
  const seen = status({ model, isIdle: () => true, behind: () => ({}) } as unknown as Runtime);
  expect(seen.tasks[0]!.lifecycleName).toBe("bugfix");
  expect(formatStatus(seen)).toContain("PR -, lifecycle bugfix");
  expect(formatStatus({ ...seen, tasks: [{ ...seen.tasks[0]!, lifecycleName: undefined }] })).not.toContain(
    "lifecycle",
  );
});

test("the orchestrator's prompt lists the lifecycles only in a repo that has them", async () => {
  const text = await Bun.file(new URL("../prompts/orchestrator.md", import.meta.url)).text();
  const repo = tempDir();
  const withNames = await fillOrchestratorPrompt(text, repo, named, defaultSettings);
  expect(withNames).toContain("## Lifecycles");
  expect(withNames).toContain("`create_task`'s `lifecycle`");
  expect(withNames).toContain("The user can name one in the chat.");
  expect(withNames).toContain(
    "- `feature` (default): New behaviour. Stages: spec, build, review, merge.\n- `bugfix`: A fix for something broken. Stages: spec, build, merge.\n\n\n## What's known",
  );
  const without = await fillOrchestratorPrompt(text, repo, defaultWorkflow, defaultSettings);
  expect(without).not.toMatch(/lifecycle|\{\{/i);
  expect(without).toContain("then bullets.\n\n\n## What's known");
});

// Two lifecycles whose agents and merge policies differ.
const roles = (agent: "claude" | "codex", model: string, maxRisk: "none" | "low") =>
  feature.map(
    (s): Stage =>
      s.kind === "merge"
        ? { ...s, policy: { ...s.policy, maxRisk } }
        : s.kind === "review"
          ? { ...s, reviewers: [{ agent, model: model + "-review" }] }
          : { ...s, agent, model: `${model}-${s.kind}` },
  );
const differ: Workflow = {
  ...named,
  lifecycles: {
    feature: { when: "New behaviour.", stages: roles("claude", "big", "none") },
    bugfix: { when: "A fix.", stages: roles("codex", "small", "low") },
  },
};

test("taskLifecycle gives the named lifecycle's stages, merge policy and roles", () => {
  expect(taskLifecycle(differ, "bugfix")).toMatchObject({
    stages: differ.lifecycles!.bugfix!.stages,
    merge: { maxRisk: "low" },
    spec: { agent: "codex", model: "small-spec" },
    implement: { agent: "codex", model: "small-build" },
    reviewers: [{ agent: "codex", model: "small-review" }],
  });
  expect(taskLifecycle(differ, "feature")).toMatchObject({
    merge: { maxRisk: "none" },
    implement: { model: "big-build" },
  });
});

test("taskLifecycle gives a repo without lifecycles: its one lifecycle, to a task with no name", () => {
  const { spec, implement, reviewers, merge, lifecycle: stages } = defaultWorkflow;
  expect(taskLifecycle(defaultWorkflow, undefined)).toEqual({ stages, spec, implement, reviewers, merge });
});

test("taskLifecycle gives nothing when no lifecycle matches", () => {
  for (const name of ["chore", "constructor", ""]) expect(taskLifecycle(differ, name)).toBeUndefined();
  expect(taskLifecycle(differ, undefined)).toBeUndefined();
  expect(taskLifecycle(defaultWorkflow, "feature")).toBeUndefined();
});

test("the thread header names the agents of the task's lifecycle, and none once it has gone", () => {
  const header = (lifecycleName: string | undefined) =>
    (["spec", "build", "review"] as const).map((stage) => taskAgent({ stage, lifecycleName }, differ, defaultSettings));
  expect(header("feature")).toEqual(["claude (big-spec)", "claude (big-build)", "claude (big-review)"]);
  expect(header("bugfix")).toEqual(["codex (small-spec)", "codex (small-build)", "codex (small-review)"]);
  expect(header("chore")).toEqual([undefined, undefined, undefined]);
  expect(header(undefined)).toEqual([undefined, undefined, undefined]);
});

test("the thread header shows the model a stage session really runs, per seat, and falls back without one", () => {
  const live = {
    worker: { agent: "claude", name: "sonnet-5.5" },
    "claude/big-review": { agent: "claude", name: "opus-5.5" },
  };
  expect(taskAgent({ stage: "build", lifecycleName: "feature", live }, differ, defaultSettings)).toBe(
    "claude (sonnet-5.5)",
  );
  // Before the session started, or with no usable name: today's label.
  expect(taskAgent({ stage: "build", lifecycleName: "feature" }, differ, defaultSettings)).toBe("claude (big-build)");
  expect(taskAgent({ stage: "spec", lifecycleName: "feature", live }, differ, defaultSettings)).toBe(
    "claude (big-spec)",
  );
  // A different agent ran the seat (a fallback): its name isn't used.
  expect(
    taskAgent(
      { stage: "build", lifecycleName: "feature", live: { worker: { agent: "codex", name: "x-1" } } },
      differ,
      defaultSettings,
    ),
  ).toBe("claude (big-build)");
  // Your pick shows before the seat's session has opened. After that, what really runs does.
  const picks = { build: { agent: "codex" as const, model: "gpt-5", effort: "high" } };
  expect(taskAgent({ stage: "build", lifecycleName: "feature", picks }, differ, defaultSettings)).toBe(
    "codex (gpt-5, high)",
  );
  expect(
    taskAgent(
      {
        stage: "build",
        lifecycleName: "feature",
        picks,
        running: { worker: { stage: "build", agent: "claude", model: "big-build", name: "sonnet-5.5" } },
      },
      differ,
      defaultSettings,
    ),
  ).toBe("claude (sonnet-5.5)");
  // Each reviewer falls back on its own.
  const two: Workflow = {
    ...differ,
    lifecycles: {
      feature: {
        when: "x",
        stages: differ.lifecycles!.feature!.stages.map(
          (st): Stage =>
            st.kind === "review"
              ? {
                  ...st,
                  reviewers: [
                    { agent: "claude", model: "a" },
                    { agent: "claude", model: "b" },
                  ],
                }
              : st,
        ),
      },
    },
  };
  const header = taskAgent(
    { stage: "review", lifecycleName: "feature", live: { "claude/a": { agent: "claude", name: "opus-5.5" } } },
    two,
    defaultSettings,
  );
  expect(header).toBe("claude (opus-5.5), claude (b)");
});
