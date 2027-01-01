// /model: the picker's lists, and what enter does. Fake agents stand in for real ones.
import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startRuntime } from "../src/runtime.ts";
import type { AgentSession, OfferedOption, Probed, SessionOptions } from "../src/acp/session.ts";
import { roleRefusal, type AgentKind } from "../src/agents/registry.ts";
import { modelRows } from "../src/tui/picker.ts";
import { TaskStore, reviewerKey, workerKey, type Task } from "../src/tasks/store.ts";
import type { SupervisorClient } from "../src/supervisor/client.ts";
import type { SessionInfo } from "../src/supervisor/wire.ts";
import { tempDir } from "./temp.ts";

type Runtime = Awaited<ReturnType<typeof startRuntime>>;
const live: Runtime[] = [];
afterEach(() => {
  for (const r of live.splice(0)) r.stop();
});

const claudeOptions = (model = "opus", effort = "medium"): OfferedOption[] => [
  {
    id: "model",
    category: "model",
    current: model,
    values: ["opus", "sonnet"],
    choices: [
      { value: "opus", name: "Opus", description: "Most capable" },
      { value: "sonnet", description: "Fast and capable" },
    ],
  },
  {
    id: "effort",
    current: effort,
    values: ["low", "medium", "high"],
    choices: [{ value: "low" }, { value: "medium" }, { value: "high" }],
  },
];
const codexProbe: Probed = {
  images: false,
  options: [
    {
      id: "model",
      category: "model",
      current: "gpt-5",
      values: ["gpt-5"],
      choices: [{ value: "gpt-5", name: "GPT-5", description: "Frontier" }],
    },
    {
      id: "reasoning_effort",
      current: "high",
      values: ["medium", "high"],
      choices: [{ value: "medium" }, { value: "high" }],
    },
  ],
};

/** The orchestrator's fake: it records each set option, and refuses them all when `fixed`. */
function fake(fixed = false) {
  const started: SessionOptions[] = [];
  const closed: number[] = [];
  const set: string[] = [];
  const start = async (o: SessionOptions): Promise<AgentSession> => {
    const n = started.push(o);
    let options = o.agent === "codex" ? codexProbe.options : claudeOptions(o.model, o.effort);
    return {
      get options() {
        return options;
      },
      ...(fixed
        ? {}
        : {
            async setOption(what: "model" | "effort", value: string) {
              set.push(`${what}=${value}`);
              options = options.map((x) =>
                x.id === (what === "model" ? "model" : "effort") ? { ...x, current: value } : x,
              );
            },
          }),
      prompt: () => new Promise<void>(() => {}),
      async cancel() {},
      close() {
        closed.push(n);
      },
    };
  };
  return { started, closed, set, start };
}

async function setup(
  opts: {
    fixed?: boolean;
    supervisor?: Parameters<typeof startRuntime>[0]["supervisor"];
    dir?: string;
    probe?: (k: AgentKind) => Promise<Probed>;
  } = {},
) {
  const dir = opts.dir ?? tempDir("orbit-pick-");
  if (!opts.dir) {
    await $`git init -q -b main`.cwd(dir);
    await mkdir(join(dir, ".orbit"));
  }
  // The orchestrator's settings, which a pick never writes.
  const workflow = join(dir, ".orbit/config.json");
  if (!existsSync(workflow))
    await Bun.write(workflow, JSON.stringify({ orchestrator: { agent: "claude", model: "opus", effort: "medium" } }));
  const orchestrator = fake(opts.fixed);
  const rt = await startRuntime({
    cwd: dir,
    demo: false,
    home: dir,
    agents: { orchestrator: orchestrator.start },
    supervisor: opts.supervisor,
    probe:
      opts.probe ??
      (async (k) => {
        if (k === "codex") return codexProbe;
        throw new Error("not logged in");
      }),
  });
  live.push(rt);
  await Promise.all([rt.ready, rt.restored]);
  // Not the skills installed on this machine, which Codex can't be kept to.
  rt.engine.skillRules = () => [];
  rt.engine.modelRules = () => [];
  const notices = () => rt.model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));
  const picker = () => rt.model.state.modelPicker!;
  const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v));
  const group = (agent: string) =>
    JSON.parse(JSON.stringify(picker().groups.find((g) => g.agent === agent)!)) as ReturnType<
      typeof picker
    >["groups"][number];
  const until = async (f: () => unknown) => {
    for (let i = 0; i < 400 && !f(); i++) await Bun.sleep(5);
    expect(f()).toBeTruthy();
  };
  return { dir, workflow, rt, orchestrator, notices, picker, group, until, plain };
}

test("the picker lists the running agent from its live session, and probes the others", async () => {
  const t = await setup();
  t.rt.modelCommand();
  // The running agent is known at once, with names and descriptions. A value with no name keeps its value.
  expect(t.group("claude")).toMatchObject({
    state: "ready",
    effort: "medium",
    models: [
      { value: "opus", name: "Opus", desc: "Most capable" },
      { value: "sonnet", name: "sonnet", desc: "Fast and capable" },
    ],
  });
  expect(t.plain(t.picker().running)).toEqual({ agent: "claude", model: "opus", effort: "medium" });
  expect(t.picker()).toMatchObject({ view: "models", agent: "claude" });
  await t.until(() => t.group("codex").state !== "checking");
  expect(t.group("codex")).toMatchObject({
    state: "ready",
    effort: "high",
    models: [{ value: "gpt-5", name: "GPT-5", desc: "Frontier" }],
  });
  // Gemini can't run: its guard covers no role. It isn't probed, and has no rows to pick.
  expect(t.group("gemini")).toMatchObject({
    state: "unavailable",
    reason: expect.stringContaining("can't be kept in bounds"),
  });
  // Antigravity's guard only covers a reviewer, so the picker says so and never probes it.
  expect(t.group("antigravity")).toMatchObject({
    state: "unavailable",
    models: [],
    reason: roleRefusal("antigravity", "orchestrator"),
  });
  expect(t.group("antigravity").reason).toContain("can only review");
});

test("/agents opens the picker on the agents, on the running agent", async () => {
  const t = await setup();
  t.rt.agentsCommand();
  expect(t.picker()).toMatchObject({ view: "agents", agent: "claude" });
  expect(t.picker().groups.map((g) => g.agent)).toContain("codex");
});

test("an agent whose probe fails shows why and has nothing to pick", async () => {
  const t = await setup({
    probe: async () => {
      throw new Error("not logged in");
    },
  });
  t.rt.modelCommand();
  await t.until(() => t.group("codex").state !== "checking");
  expect(t.group("codex")).toMatchObject({ state: "unavailable", reason: "not logged in", models: [] });
  expect(modelRows(t.plain(t.picker())).map((r) => r.kind)).toEqual(["model", "model"]);
  // The agent that failed has no models to open.
  t.rt.model.jumpModelPicker(1);
  t.rt.model.closePickerModels();
  t.rt.model.jumpModelPicker(2);
  t.rt.model.openPickerModels();
  expect(t.picker().view).toBe("agents");
});

test("a new model and effort on the same agent are set on the live session: no new session, the chat stays", async () => {
  const t = await setup();
  const before = await Bun.file(t.workflow).text();
  t.rt.model.say("keep me");
  await t.rt.pickModel({ agent: "claude", model: "sonnet", effort: "high" });
  expect(t.orchestrator.set).toEqual(["model=sonnet", "effort=high"]);
  expect(t.orchestrator.started).toHaveLength(1);
  expect(t.orchestrator.closed).toEqual([]);
  expect(t.rt.model.state.items.some((i) => i.kind === "you" && i.text === "keep me")).toBe(true);
  expect(t.notices()).toContain("The orchestrator now runs sonnet at high effort.");
  expect(t.rt.model.state.agent).toBe("claude (sonnet, high)");
  // The next picker shows the new pick as what runs now.
  t.rt.modelCommand();
  expect(t.plain(t.picker().running)).toEqual({ agent: "claude", model: "sonnet", effort: "high" });
  // workflow.yaml is untouched.
  expect(await Bun.file(t.workflow).text()).toBe(before);
});

test("only the effort changing sets only the effort", async () => {
  const t = await setup();
  await t.rt.pickModel({ agent: "claude", model: "opus", effort: "low" });
  expect(t.orchestrator.set).toEqual(["effort=low"]);
  expect(t.notices()).toContain("The orchestrator now runs opus at low effort.");
});

test("picking what already runs closes with no change", async () => {
  const t = await setup();
  const before = t.rt.model.state.items.length;
  await t.rt.pickModel({ agent: "claude", model: "opus", effort: "medium" });
  expect(t.orchestrator.set).toEqual([]);
  expect(t.orchestrator.started).toHaveLength(1);
  expect(t.rt.model.state.items).toHaveLength(before);
});

test("another agent always starts a fresh orchestrator session on it", async () => {
  const t = await setup();
  const before = await Bun.file(t.workflow).text();
  t.rt.model.say("old chat");
  await t.rt.pickModel({ agent: "codex", model: "gpt-5", effort: "high" });
  await t.rt.ready;
  expect(t.orchestrator.set).toEqual([]);
  expect(t.orchestrator.closed).toEqual([1]);
  expect(t.orchestrator.started).toHaveLength(2);
  expect(t.orchestrator.started[1]).toMatchObject({
    agent: "codex",
    model: "gpt-5",
    effort: "high",
    role: "orchestrator",
  });
  expect(t.rt.model.state.items.some((i) => i.kind === "you")).toBe(false);
  expect(t.notices()).toContain(
    "The orchestrator now runs Codex gpt-5 at high effort. It started a fresh conversation to switch.",
  );
  expect(t.rt.model.state.agent).toBe("codex (gpt-5, high)");
  expect(await Bun.file(t.workflow).text()).toBe(before);
});

test("the same agent starts fresh when it can't switch in the session, or setting it fails", async () => {
  const fixed = await setup({ fixed: true });
  await fixed.rt.pickModel({ agent: "claude", model: "sonnet", effort: "medium" });
  await fixed.rt.ready;
  expect(fixed.orchestrator.started).toHaveLength(2);
  expect(fixed.orchestrator.started[1]).toMatchObject({ agent: "claude", model: "sonnet", effort: "medium" });
  expect(fixed.notices()).toContain(
    "The orchestrator now runs sonnet at medium effort. It started a fresh conversation to switch.",
  );

  // A session whose setOption rejects.
  const dir = tempDir("orbit-pick-");
  await $`git init -q -b main`.cwd(dir);
  const started: SessionOptions[] = [];
  const rt = await startRuntime({
    cwd: dir,
    demo: false,
    home: dir,
    agents: {
      orchestrator: async (o) => {
        started.push(o);
        return {
          options: claudeOptions(),
          async setOption() {
            throw new Error("the agent refused");
          },
          prompt: () => new Promise<void>(() => {}),
          async cancel() {},
          close() {},
        };
      },
    },
  });
  live.push(rt);
  await rt.ready;
  await rt.pickModel({ agent: "claude", model: "sonnet" });
  await rt.ready;
  expect(started).toHaveLength(2);
  expect(started[1]).toMatchObject({ agent: "claude", model: "sonnet" });
});

test("a pick that starts a new conversation clears the context count, and one that keeps the session or is refused leaves it", async () => {
  const t = await setup();
  const count = () => [t.rt.model.state.tokens, t.rt.model.state.context];
  const report = (used: number) => t.orchestrator.started.at(-1)!.onEvent({ kind: "usage", used, size: 1_000_000 });
  report(500_000);
  t.rt.model.setRun(900, 1000);
  // Set on the live session, and then no change at all.
  await t.rt.pickModel({ agent: "claude", model: "sonnet", effort: "medium" });
  await t.rt.pickModel({ agent: "claude", model: "sonnet", effort: "medium" });
  expect(count()).toEqual([500_000, 50]);
  // /model and /agents both pick through pickModel.
  await t.rt.pickModel({ agent: "codex", model: "gpt-5", effort: "high" });
  expect(count()).toEqual([0, undefined]);
  await t.rt.ready;
  expect(count()).toEqual([0, undefined]);
  expect(t.rt.model.state.run).toEqual({ tokens: 900, budget: 1000 });
  report(20_000);
  expect(count()).toEqual([20_000, 2]);
  void t.rt.say("work");
  await t.rt.pickModel({ agent: "claude", model: "opus" });
  expect(count()).toEqual([20_000, 2]);
});

test("/model refuses with a note while the orchestrator is busy, a demo pick, and while reloading", async () => {
  const t = await setup();
  void t.rt.say("work");
  await t.until(() => !t.rt.isIdle() || t.rt.model.state.busy);
  t.rt.modelCommand();
  expect(t.rt.model.state.modelPicker).toBeUndefined();
  expect(t.notices().at(-1)).toBe("The orchestrator is busy, so its model stays. Try again when it's idle.");

  const demo = await startRuntime({ cwd: t.dir, demo: true });
  live.push(demo);
  // The demo opens the picker with sample agents, and refuses to apply a pick.
  demo.modelCommand();
  expect(demo.model.state.modelPicker).toMatchObject({ view: "models" });
  await demo.pickModel({ agent: "claude", model: "claude-haiku-5-5" });
  expect(demo.model.state.items).toContainEqual(
    expect.objectContaining({ kind: "notice", text: "The demo can't change the orchestrator's model.", tone: "bad" }),
  );

  const r = await setup();
  void r.rt.reload();
  r.rt.modelCommand();
  expect(r.rt.model.state.modelPicker).toBeUndefined();
  expect(r.notices().at(-1)).toBe("Orbit is reloading. Run /model once it's back.");
});

/** A fake supervisor client that keeps one orchestrator session, as a reload finds it. */
function supervisor(sessions: SessionInfo[], fakeAgent: ReturnType<typeof fake>) {
  const client: Pick<SupervisorClient, "welcome" | "start" | "attach" | "setMeta"> = {
    welcome: { protocol: 1, mcp: "", changed: [], sessions },
    start: fakeAgent.start as never,
    attach: ((id: string) => ({
      id,
      ...(fakeAgent.started.length ? {} : {}),
      prompt: () => new Promise<void>(() => {}),
      async cancel() {},
      close() {},
    })) as never,
    async setMeta() {},
  };
  return client;
}

test("the pick survives a reload, and a fresh start goes back to workflow.yaml", async () => {
  const first = await setup({ supervisor: supervisor([], fake()) });
  await first.rt.pickModel({ agent: "codex", model: "gpt-5", effort: "high" });
  await first.rt.ready;
  const pick = join(first.dir, ".orbit/state/orchestrator-pick.json");
  expect(JSON.parse(readFileSync(pick, "utf8"))).toEqual({ agent: "codex", model: "gpt-5", effort: "high" });
  first.rt.stop();

  // A reload: the supervisor still holds the orchestrator's session.
  const held: SessionInfo = {
    session: "s1",
    meta: { role: "orchestrator", label: "orchestrator", orchestrator: { token: "kept" } },
    images: true,
  };
  const reloaded = await setup({ dir: first.dir, supervisor: supervisor([held], fake()) });
  expect(reloaded.rt.model.state.agent).toBe("codex (gpt-5, high)");
  expect(reloaded.rt.agentFor({ stage: "plan" } as never)).toBe("codex (gpt-5, high)");
  expect(existsSync(pick)).toBe(true);
  reloaded.rt.stop();

  // A fresh start: no session is held, so workflow.yaml applies again and the pick is gone.
  const fresh = await setup({ dir: first.dir, supervisor: supervisor([], fake()) });
  expect(fresh.rt.model.state.agent).toBeUndefined();
  expect(fresh.orchestrator.started[0]).toMatchObject({ agent: "claude", model: "opus", effort: "medium" });
  expect(existsSync(pick)).toBe(false);
});

const task = (patch: Partial<Task> = {}): Task => ({
  id: "T1",
  title: "Add a",
  stage: "spec",
  status: "working",
  owned: ["a.ts"],
  ...patch,
});

test("changeModel opens the picker on a task's worker and reviewers, even while the orchestrator is busy", async () => {
  const t = await setup();
  await new TaskStore(t.dir).save(task());
  void t.rt.say("work");
  await t.until(() => t.rt.model.state.busy);
  await t.rt.changeModelCommand("T1");
  const p = t.plain(t.picker());
  expect(p).toMatchObject({ view: "seats", task: { id: "T1", at: 0 } });
  expect(p.task!.seats[0]).toMatchObject({ key: workerKey("build"), name: "Worker", who: "the worker" });
  expect(p.task!.seats.length).toBeGreaterThan(1);
  // Antigravity can review and never build. Gemini can do neither, for its own reason.
  expect(p.task!.seats[0]!.own.antigravity).toMatchObject({
    state: "unavailable",
    reason: expect.stringContaining("can only review"),
  });
  expect(p.task!.seats[1]!.own.antigravity).toBeUndefined();
  expect(p.task!.seats[1]!.own.gemini!.reason).toBe("Gemini can't be kept in bounds, so it can't run a reviewer.");
  await t.until(() => t.group("codex").state === "ready");
});

test("a reviewer with no session yet doesn't take the effort the worker's live session is on", async () => {
  const probed: string[] = [];
  const t = await setup({
    probe: async (k) => {
      probed.push(k);
      if (k === "claude") return { images: false, options: claudeOptions("opus", "low") };
      throw new Error("not logged in");
    },
  });
  t.rt.engine.openAgents = async () => ({
    agents: [
      {
        key: "build",
        name: "Worker",
        who: "the worker",
        now: { agent: "claude", model: "opus", effort: "high" },
        options: claudeOptions("opus", "high"),
        refused: {},
      },
      {
        key: "review claude/sonnet",
        name: "Reviewer claude/sonnet",
        who: "reviewer claude/sonnet",
        now: { agent: "claude", model: "sonnet" },
        refused: {},
      },
    ],
  });
  await t.rt.changeModelCommand("T1");
  await t.until(() => t.group("claude").state === "ready");
  // The worker's own rows come from its session, the reviewer's from what a new session starts with.
  const m = t.rt.model;
  m.openPickerModels();
  expect(m.enterPickerRow()).toMatchObject({ model: "opus", effort: "high", seat: { key: "build" } });
  m.closePickerModels();
  m.closePickerModels();
  m.jumpModelPicker(2);
  m.openPickerModels();
  expect(m.enterPickerRow()).toMatchObject({ model: "sonnet", effort: "low", seat: { key: "review claude/sonnet" } });
  expect(probed).toContain("claude");
});

test("a pick for a task's worker is saved with the task, and leaves the config and the orchestrator alone", async () => {
  const t = await setup();
  const store = new TaskStore(t.dir);
  await store.save(task());
  const before = readFileSync(t.workflow, "utf8");
  await t.rt.changeModelCommand("T1");
  const { seats } = t.plain(t.picker()).task!;
  await t.rt.pickModel({ agent: "codex", model: "gpt-5", effort: "high", seat: { task: "T1", key: seats[0]!.key } });
  expect(t.rt.model.state.hint).toBeUndefined();
  await t.rt.pickModel({ agent: "claude", model: "sonnet", seat: { task: "T1", key: seats[1]!.key } });
  expect((await store.load("T1"))!.picks).toEqual({
    [seats[0]!.key]: { agent: "codex", model: "gpt-5", effort: "high" },
    [seats[1]!.key]: { agent: "claude", model: "sonnet" },
  });
  expect(readFileSync(t.workflow, "utf8")).toBe(before);
  expect([t.orchestrator.started.length, t.orchestrator.set]).toEqual([1, []]);
  // Opened again, the list says what each will run.
  await t.rt.changeModelCommand("T1");
  expect(t.plain(t.picker()).task!.seats[0]!.running).toEqual({ agent: "codex", model: "gpt-5", effort: "high" });
});

test("changeModel says so in one line when nothing on the task is open, and a refused pick says why", async () => {
  const t = await setup();
  const store = new TaskStore(t.dir);
  await store.save(task({ status: "done", stage: "merge" }));
  await t.rt.changeModelCommand("T1");
  expect(t.rt.model.state.modelPicker).toBeUndefined();
  expect(t.rt.model.state.hint).toBe("T1 is done, so its models can't change");
  await store.save(task({ id: "T2", stage: "merge" }));
  await t.rt.changeModelCommand("T2");
  expect(t.rt.model.state.modelPicker).toBeUndefined();
  expect(t.rt.model.state.hint).toBe("No worker or reviewer on T2 has work left");
  await t.rt.pickModel({ agent: "claude", model: "opus", seat: { task: "T2", key: workerKey("build") } });
  expect(t.rt.model.state.hint).toContain("has finished its build stage");
  expect(t.notices().at(-1)).toBe(t.rt.model.state.hint);
  expect((await store.load("T2"))!.picks).toBeUndefined();
  void t.rt.reload();
  await t.rt.changeModelCommand("T2");
  expect(t.rt.model.state.hint).toBe("Orbit is reloading. Try again once it's back.");
});

test("the demo opens a task's picker with sample agents, and refuses to apply a pick", async () => {
  const demo = await startRuntime({ cwd: tempDir("orbit-pick-"), demo: true });
  live.push(demo);
  const open = demo.model.state.tasks.find((x) => x.status !== "done" && x.status !== "dropped")!;
  await demo.changeModelCommand(open.id);
  expect(demo.model.state.modelPicker).toMatchObject({ view: "seats", task: { id: open.id } });
  await demo.pickModel({
    agent: "claude",
    model: "opus",
    seat: { task: open.id, key: reviewerKey("review", "claude/opus") },
  });
  expect(demo.model.state.hint).toBe("The demo can't change a task's model.");
  demo.model.closeModelPicker();
  await demo.changeModelCommand(demo.model.state.tasks.find((x) => x.status === "done")!.id);
  expect(demo.model.state.modelPicker).toBeUndefined();
});

test("an agent the user added is in a task's picker, for its reviewer and not its worker", async () => {
  const dir = tempDir("orbit-pick-");
  await $`git init -q -b main`.cwd(dir);
  await Bun.write(
    join(dir, ".config/orbit/config.json"),
    JSON.stringify({ addedAgents: [{ name: "my-agent", command: ["my-agent"] }] }),
  );
  const offered: Probed = {
    images: false,
    options: [
      { id: "model", category: "model", current: "m1", values: ["m1"] },
      { id: "think", category: "thought_level", current: "low", values: ["low", "high"] },
    ],
  };
  const t = await setup({
    dir,
    probe: async (k) => {
      if (k === "my-agent") return offered;
      throw new Error("not logged in");
    },
  });
  await new TaskStore(dir).save(task());
  await t.rt.changeModelCommand("T1");
  const { seats } = t.plain(t.picker()).task!;
  expect(seats[0]!.own["my-agent"]).toMatchObject({
    state: "unavailable",
    reason: expect.stringContaining("my-agent can only review."),
  });
  expect(seats[1]!.own["my-agent"]).toBeUndefined();
  await t.until(() => t.group("my-agent").state === "ready");
  expect(t.group("my-agent")).toMatchObject({
    label: "my-agent",
    models: [{ value: "m1" }],
    efforts: [{ value: "low" }, { value: "high" }],
    effort: "low",
  });
  await t.rt.pickModel({
    agent: "my-agent",
    model: "m1",
    effort: "high",
    seat: { task: "T1", key: seats[1]!.key },
  } as Parameters<typeof t.rt.pickModel>[0]);
  expect(new TaskStore(dir).models("T1").picks?.[seats[1]!.key]).toEqual({
    agent: "my-agent",
    model: "m1",
    effort: "high",
  });
  // Nothing about it is in the options of an agent Orbit knows.
  expect(t.orchestrator.started.every((o) => !("added" in o))).toBe(true);
});
