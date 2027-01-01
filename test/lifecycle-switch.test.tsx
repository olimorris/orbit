// Switching a task's lifecycle at its spec stage (ADR 0025).
import { afterAll, afterEach, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { $ } from "bun";
import { join } from "node:path";
import type { SessionOptions } from "../src/acp/session.ts";
import { remote } from "../src/commands/remote.ts";
import { serve } from "../src/commands/serve.ts";
import { defaultWorkflow, type Stage, type Workflow } from "../src/config/workflow.ts";
import { halt, lift } from "../src/halt/state.ts";
import { flushLog } from "../src/log.ts";
import { serveMcp } from "../src/mcp/server.ts";
import { Engine, type Card, type StartAgent } from "../src/tasks/engine.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { App, type AppProps } from "../src/tui/app.tsx";
import { createModel, type Model } from "../src/tui/model.ts";
import { ladder } from "../src/tui/thread/thread.tsx";
import { colour } from "../src/tui/theme.ts";
import { callTool, specMarkdown } from "./fixtures/stage.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const until = async (f: () => boolean | Promise<boolean>, ms = 25_000) => {
  const end = Date.now() + ms;
  while (!(await f()) && Date.now() < end) await Bun.sleep(25);
  expect(await f()).toBe(true);
};

const servers: { stop(): void }[] = [];
const engines: Engine[] = [];
afterAll(() => {
  for (const e of engines) e.closeAll();
  for (const s of servers) s.stop();
});

const spec = (over: object) => ({ ...defaultWorkflow.lifecycle[0]!, ...over }) as Stage;
const feature: Stage[] = [
  spec({ instructions: "FEATURE RULES", advance: "approve" }),
  ...defaultWorkflow.lifecycle.slice(1),
];
const bugfix: Stage[] = [
  spec({
    instructions: "BUGFIX RULES",
    model: "haiku",
    advance: "auto",
    checks: ["grep -q BUGFIX .orbit/state/tasks/T1/spec.md"],
  }),
  ...defaultWorkflow.lifecycle.slice(1).filter((s) => s.kind !== "review"),
];
const chore: Stage[] = [
  spec({ instructions: "CHORE RULES", advance: "approve" }),
  ...defaultWorkflow.lifecycle.slice(1),
];
const lifecycles = {
  feature: { when: "New behaviour.", stages: feature },
  bugfix: { when: "A fix for something broken.", stages: bugfix },
  chore: { when: "Upkeep.", stages: chore },
};
const named: Workflow = { ...defaultWorkflow, lifecycle: feature, defaultLifecycle: "feature", lifecycles };
const plain = (x: unknown) => JSON.parse(JSON.stringify(x));

type Session = {
  options: SessionOptions;
  prompts: string[];
  closed: boolean /** Its turn has run to its end, late hand-in and done event included. */;
  ended?: boolean;
};
/** Spec agents hand in a draft that names their rules. hold: rules whose agent keeps its turn open. Workers never finish. */
function agents(hold: string[] = []) {
  const sessions: Session[] = [];
  const release: (() => void)[] = [];
  const start: StartAgent = async (options) => {
    const s: Session = { options, prompts: [], closed: false };
    sessions.push(s);
    const rules = /(\w+) RULES/.exec(options.instructions ?? "")?.[1];
    return {
      async prompt(text: string) {
        s.prompts.push(text);
        if (!rules) return new Promise<void>(() => {});
        if (hold.includes(rules)) await new Promise<void>((r) => release.push(r));
        await callTool(options, "submit_spec", {
          markdown: specMarkdown(["a.txt"], `${rules} DRAFT ${s.prompts.length}`),
        }).catch(() => {});
        options.onEvent({ kind: "done", stopReason: "end_turn" });
        s.ended = true;
      },
      async cancel() {},
      close() {
        s.closed = true;
      },
    };
  };
  const specs = () => sessions.filter((s) => s.options.instructions?.includes("RULES"));
  return { start, sessions, specs, release };
}

async function setup(
  o: {
    workflow?: Workflow;
    hold?: string[] /** Runs before each agent's session opens. */;
    starting?: () => Promise<void>;
  } = {},
) {
  const repo = tempDir();
  await initRepo(repo);
  const store = new TaskStore(repo);
  const model = createModel();
  const cards: Card[] = [];
  const notices: string[] = [];
  const fake = agents(o.hold);
  const engine = new Engine(
    repo,
    o.workflow ?? named,
    store,
    async (options) => {
      await o.starting?.();
      return fake.start(options);
    },
    {
      task: (t) => model.upsertTask(t),
      card: (c) => {
        cards.push(c);
        model.message(c);
      },
      feed: () => {},
      thread: (id, text, stage) => model.addThread(id, { kind: "move", stage, text }),
      report: (id, event) => model.addThread(id, event),
      answered: (id, text) => model.handled(id, text),
      notice: (text) => notices.push(text),
    },
    { worker: "w", reviewer: "r", spec: "s" },
    { workers: 3 },
  );
  engines.push(engine);
  servers.push(serveMcp(engine, store));
  const make = (lifecycle?: string) =>
    engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"], lifecycle });
  const load = async () => (await store.load("T1"))!;
  const lines = () => (model.state.threads.T1 ?? []).flatMap((e) => (e.kind === "move" ? [e.text] : []));
  return { repo, store, engine, model, cards, notices, make, load, lines, ...fake };
}

test("a switch withdraws the card and runs the new spec stage from the draft, then advances by it", async () => {
  const h = await setup();
  await h.make();
  await until(() => h.cards.length === 1);

  const r = await h.engine.switchLifecycle("T1", "bugfix");
  expect(r).toMatchObject({
    changed: true,
    message: "Switched T1 to bugfix. The spec agent is drafting its spec again.",
  });
  expect(h.model.state.messages[0]!.answer).toEqual({ kind: "handled", text: "Withdrawn: the lifecycle changed" });
  expect(h.lines()).toContain("Switched to bugfix");
  // The old card can't be approved.
  await h.engine.decide(h.cards[0]!.id, "approve");

  // bugfix's spec advances by itself, once its own check passes.
  await until(async () => (await h.load()).stage === "build");
  expect(await h.load()).toMatchObject({ lifecycleName: "bugfix", lifecycle: plain(bugfix) });
  const [first, second] = h.specs();
  expect(first!.closed).toBe(true);
  expect(second!.options).toMatchObject({ model: "haiku", instructions: expect.stringContaining("BUGFIX RULES") });
  expect(second!.prompts[0]).toContain("## Spec so far\n");
  expect(second!.prompts[0]).toContain("FEATURE DRAFT 1");
  expect(second!.prompts[0]).toContain("switched this task to the bugfix lifecycle");
  expect(await h.store.read("T1", "spec.md")).toContain("BUGFIX DRAFT");
  expect(h.cards).toHaveLength(1);
});

test("a switch to a spec that waits posts a new card, which is approved", async () => {
  const h = await setup();
  await h.make();
  await until(() => h.cards.length === 1);
  await h.engine.switchLifecycle("T1", "chore");
  await until(() => h.cards.length === 2);
  expect(h.cards[1]!.title).toContain("approve the revised spec");
  expect(h.cards[1]!.summary).toContain("CHORE DRAFT");
  await h.engine.decide(h.cards[1]!.id, "approve");
  expect(await h.load()).toMatchObject({ stage: "build", lifecycleName: "chore" });
  await expect(h.engine.switchLifecycle("T1", "feature")).rejects.toThrow(
    "T1 has passed its spec, so its lifecycle is fixed. A different lifecycle means a new task.",
  );
  expect((await h.load()).lifecycleName).toBe("chore");
});

test("a switch mid-draft stands the old draft down, and nothing it does late is saved", async () => {
  const h = await setup({ hold: ["FEATURE"] });
  await h.make();
  await until(() => h.specs()[0]?.prompts.length === 1);
  await h.engine.switchLifecycle("T1", "chore");
  await until(() => h.cards.length === 1);
  // The old agent's turn ends after the new card is up.
  h.release[0]!();
  // Wait for the old turn to end, and for the engine to be done with it, then check it saved nothing.
  await until(() => h.specs()[0]!.ended === true);
  await h.engine.reload.idle("turn", "flow");
  expect(await h.load()).toMatchObject({ stage: "spec", status: "needs-you", lifecycleName: "chore" });
  expect(h.cards).toHaveLength(1);
  expect(h.specs()[0]!.closed).toBe(true);
  expect(h.specs()[0]!.prompts).toHaveLength(1);
  expect(await h.store.read("T1", "spec.md")).toContain("CHORE DRAFT");
});

test("a switch away and back mid-draft leaves the first draft stood down, though the task runs its lifecycle again", async () => {
  const h = await setup({ hold: ["FEATURE", "CHORE"] });
  await h.make();
  await until(() => h.release.length === 1);
  await h.engine.switchLifecycle("T1", "chore");
  await until(() => h.release.length === 2);
  await h.engine.switchLifecycle("T1", "feature");
  await until(() => h.release.length === 3);
  const [first, second, third] = h.specs();
  const before = await h.load(),
    step = h.store.state("T1"),
    lines = h.lines();
  const events = async () => (await h.store.read("T1", "events.jsonl"))!;
  const had = await events();
  // The first two drafts end late. Both are for a task that's at spec, and the first is for the lifecycle it runs.
  h.release[0]!();
  h.release[1]!();
  await until(() => !!first!.ended && !!second!.ended);
  await Bun.sleep(100);
  expect([first!.prompts.length, second!.prompts.length]).toEqual([1, 1]);
  expect(await h.load()).toEqual(before);
  expect(h.store.state("T1")).toEqual(step);
  expect(await events()).toBe(had);
  expect(h.lines()).toEqual(lines);
  expect(h.cards).toEqual([]);
  expect(third!.closed).toBe(false);
  // The draft in hand is the only one that lands.
  h.release[2]!();
  await until(() => h.cards.length === 1);
  expect(h.cards[0]!.summary).toContain("FEATURE DRAFT 1");
  expect(await h.load()).toMatchObject({ stage: "spec", status: "needs-you", lifecycleName: "feature" });
});

for (const [how, move] of [
  [
    "a switch away and back",
    async (h) => {
      await h.engine.switchLifecycle("T1", "chore");
      await h.engine.switchLifecycle("T1", "feature");
    },
  ],
  [
    "a drop",
    async (h) => {
      await h.engine.dropTask("T1", "not needed");
    },
  ],
  [
    "the task leaving spec",
    async (h) => {
      await h.engine.moves.change(await h.load(), { stage: "build", status: "blocked", note: "elsewhere" });
    },
  ],
] as [string, (h: Awaited<ReturnType<typeof setup>>) => Promise<void>][])
  test(`a spec agent still starting at ${how} is closed with no prompt`, async () => {
    const opening: (() => void)[] = [];
    const h = await setup({ starting: () => new Promise((r) => opening.push(r)) });
    await h.make();
    await until(() => opening.length === 1);
    await move(h);
    const before = await h.load();
    opening[0]!();
    await until(() => h.specs().length === 1 && h.specs()[0]!.closed);
    await Bun.sleep(100);
    expect(h.specs()[0]!.prompts).toEqual([]);
    expect(await h.load()).toEqual(before);
    expect(h.store.state("T1").seats?.["spec agent"]).toBeUndefined();
    expect(h.cards).toEqual([]);
  });

test("a reply the spec agent hadn't finished with goes to the new spec stage", async () => {
  const h = await setup({ hold: ["FEATURE"] });
  await h.make();
  await until(() => h.release.length === 1);
  h.release[0]!();
  await until(() => h.cards.length === 1);
  await h.engine.replySpec("T1", "Also handle b.");
  await until(() => h.release.length === 2);
  await h.engine.switchLifecycle("T1", "chore");
  await until(() => h.cards.length === 2);
  expect(h.specs()[1]!.prompts[0]).toContain("FEATURE DRAFT 1");
  expect(h.specs()[1]!.prompts[0]).toContain("The user replied:\n\nAlso handle b.");
});

test("under a halt a switch is saved, and the new spec stage runs when it's lifted", async () => {
  const h = await setup();
  await h.make();
  await until(() => h.cards.length === 1);
  halt(h.repo);
  const r = await h.engine.switchLifecycle("T1", "chore");
  expect(r.message).toContain("when the halt is lifted");
  expect(await h.load()).toMatchObject({ status: "blocked", halted: true, lifecycleName: "chore" });
  expect(h.specs()).toHaveLength(1);
  lift(h.repo);
  await h.engine.lifted();
  await until(() => h.cards.length === 2);
  expect(h.specs()[1]!.prompts[0]).toContain("FEATURE DRAFT 1");
});

test("a refused switch says why and changes nothing", async () => {
  const h = await setup();
  await h.make();
  await until(() => h.cards.length === 1);
  const before = await h.load();
  const same = async () => {
    expect(await h.load()).toEqual(before);
    expect(h.specs()).toHaveLength(1);
    expect(h.lines().filter((l) => l.startsWith("Switched"))).toEqual([]);
    expect(h.model.waiting()).toHaveLength(1);
  };

  for (const name of ["nope", "constructor", ""])
    await expect(h.engine.switchLifecycle("T1", name)).rejects.toThrow("The lifecycles are: feature, bugfix, chore.");
  await expect(h.engine.switchLifecycle("T9", "chore")).rejects.toThrow("There's no task T9.");
  expect(await h.engine.switchLifecycle("T1", "feature")).toMatchObject({
    changed: false,
    message: "T1 already runs feature, so nothing changed.",
  });
  await same();

  await h.engine.decide(h.cards[0]!.id, "reject");
  await expect(h.engine.switchLifecycle("T1", "chore")).rejects.toThrow(
    "T1 is dropped, so its lifecycle is fixed. A different lifecycle means a new task.",
  );
  await h.store.save({ ...(await h.load()), status: "done", stage: "merge" });
  await expect(h.engine.switchLifecycle("T1", "chore")).rejects.toThrow("T1 is done");
  expect((await h.load()).lifecycleName).toBe("feature");
});

test("a repo without lifecycles: refuses a switch", async () => {
  const h = await setup({ workflow: { ...defaultWorkflow, spec: { ...defaultWorkflow.spec }, lifecycle: feature } });
  await h.make();
  await until(() => h.cards.length === 1);
  await expect(h.engine.switchLifecycle("T1", "chore")).rejects.toThrow("This repo has no named lifecycles");
  expect((await h.load()).lifecycleName).toBeUndefined();
});

test("orbit lifecycle switches over the socket, prints what it did, and is in --help", async () => {
  const repo = tempDir();
  await initRepo(repo);
  const fake = agents(["FEATURE", "BUGFIX", "CHORE"]);
  const s = await serve(repo, {
    agents: { start: fake.start, orchestrator: async () => ({ async prompt() {}, async cancel() {}, close() {} }) },
  });
  try {
    const none = await remote(repo, "lifecycle", ["T1", "chore"]);
    expect(none).toEqual({ code: 1, out: "This repo has no named lifecycles, so there's nothing to switch." });
    // The repo starts with no lifecycles:, so the running engine's workflow gets them here.
    Object.assign((s.runtime.engine as unknown as { workflow: Workflow }).workflow, {
      lifecycle: feature,
      lifecycles,
      defaultLifecycle: "feature",
    });
    await s.runtime.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });

    expect(await remote(repo, "lifecycle", ["T1", "chore"])).toEqual({
      code: 0,
      out: "Switched T1 to chore. The spec agent is drafting its spec again.",
    });
    const json = await remote(repo, "lifecycle", ["T1", "bugfix", "--json"]);
    expect(JSON.parse(json.out)).toMatchObject({ task: "T1", lifecycle: "bugfix", changed: true });
    expect((await remote(repo, "lifecycle", ["T1", "bugfix"])).out).toBe("T1 already runs bugfix, so nothing changed.");
    expect(await remote(repo, "lifecycle", ["T1", "nope"])).toEqual({
      code: 1,
      out: 'There\'s no lifecycle "nope". The lifecycles are: feature, bugfix, chore.',
    });
    expect(await remote(repo, "lifecycle", ["T1"])).toEqual({ code: 1, out: "Usage: orbit lifecycle <task> <name>" });
  } finally {
    await s.stop();
    flushLog();
  }
  const help = await $`bun ${join(import.meta.dir, "../src/cli.ts")} --help`.text();
  expect(help).toContain("orbit lifecycle <task> <name>");
});

// The TUI.

const open: { renderer: { destroy(): void } }[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.renderer.destroy();
});

const choices = Object.entries(lifecycles).map(([name, l]) => ({ name, when: l.when }));
function thread(task: Partial<Task> = {}, o: { lifecycles?: boolean; ask?: boolean } = {}): Model {
  const model = createModel();
  if (o.lifecycles !== false) model.setLifecycles(choices);
  model.setTasks([
    { id: "T1", title: "Add a", stage: "spec", status: "needs-you", owned: [], lifecycleName: "feature", ...task },
  ]);
  if (o.ask !== false)
    model.message({
      id: "T1-spec-a",
      taskId: "T1",
      stage: "spec",
      from: "Spec agent",
      title: "T1 Add a - approve the spec",
      summary: "SPEC",
      actions: ["approve", "reject"],
    });
  model.openThread("T1");
  return model;
}
async function render(model: Model, props: Partial<AppProps> = {}, width = 130) {
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} {...props} />, {
    width,
    height: 40,
    kittyKeyboard: true,
  });
  open.push(t);
  const frame = async () => {
    await Bun.sleep(20);
    await t.renderOnce();
    await t.renderOnce();
    return t.captureCharFrame();
  };
  const press = async (key: string) => {
    if (key === "escape") t.mockInput.pressEscape();
    else t.mockInput.pressKey(key);
    return frame();
  };
  return { frame, press };
}

test("the spec approval's dock names the lifecycle, and the key row has the key that switches it", async () => {
  const t = await render(thread());
  const f = await t.frame();
  expect(f).toMatch(/┃ lifecycle +feature · s to switch/);
  expect(f).toContain("s switch lifecycle");
  expect(f).toMatch(/◆ spec ── ○ build ── ○ review ── ○ merge {2,}feature/);
  expect(await t.press("?")).toMatch(/s\s+switch lifecycle/);
});

test("s picks another lifecycle by name, and esc changes nothing", async () => {
  const picked: [string, string][] = [];
  const t = await render(thread(), { onLifecycle: (id, name) => picked.push([id, name]) });
  await t.frame();
  let f = await t.press("s");
  expect(f).toContain("switch lifecycle · now feature");
  expect(f).toMatch(/1 {2}bugfix +A fix for something broken\./);
  expect(f).toMatch(/2 {2}chore +Upkeep\./);
  expect(f).toMatch(/1-2 pick +esc cancel/);
  // The approval keys don't act while the picker is up.
  expect(f).not.toContain("a approve");
  f = await t.press("escape");
  expect(f).not.toContain("now feature");
  expect(f).toContain("a approve");
  expect(picked).toEqual([]);
  await t.press("s");
  f = await t.press("2");
  expect(picked).toEqual([["T1", "chore"]]);
  expect(f).not.toContain("now feature");
});

test("past spec the name stays on the ladder at every stage, and s does nothing", async () => {
  for (const [stage, status] of [
    ["build", "working"],
    ["review", "working"],
    ["merge", "needs-you"],
    ["merge", "done"],
    ["spec", "dropped"],
  ] as const) {
    const t = await render(thread({ stage, status }, { ask: false }));
    await t.frame();
    const f = await t.press("s");
    expect(f).toMatch(/. spec ──.* {2,}feature/);
    expect(f).not.toContain("switch lifecycle");
  }
});

test("a task still drafting its spec can switch", async () => {
  const t = await render(thread({ status: "working" }, { ask: false }));
  expect(await t.frame()).toContain("s switch lifecycle");
  expect(await t.press("s")).toContain("now feature");
});

test("a repo without lifecycles: shows no name, row or key", async () => {
  const t = await render(thread({}, { lifecycles: false }));
  const f = await t.frame();
  expect(f).toContain("approve the spec");
  expect(f).not.toContain("lifecycle");
  expect(f).not.toContain("feature");
  expect(await t.press("s")).not.toContain("lifecycle");
  expect(await t.press("?")).not.toContain("lifecycle");
});

test("a switch's line shows in a quiet thread with the new spec's ask open", async () => {
  const model = thread({}, { ask: false });
  model.addThread("T1", { kind: "move", stage: "spec", text: "Switched to chore" });
  model.addThread("T1", { kind: "result", stage: "spec", role: "spec", text: specMarkdown(["a.txt"], "NEW") });
  model.message({
    id: "T1-spec-b",
    taskId: "T1",
    stage: "spec",
    from: "Spec agent",
    title: "T1 Add a - approve the revised spec",
    summary: "NEW",
    actions: ["approve", "reject"],
  });
  const t = await render(model);
  expect(await t.frame()).toContain("· Switched to chore");
});

test("the lifecycle name is at the ladder's right end, before the agent", () => {
  const task: Task = { id: "T1", title: "Add a", stage: "build", status: "working", owned: [] };
  const full = "✓ spec ── ▸ build ── ○ review ── ○ merge";
  const line = (agent?: string) =>
    ladder(task, agent, 100, "medium")
      .map((r) => r.text)
      .join("");
  expect(line()).toBe(full + " ".repeat(100 - full.length - "medium".length) + "medium");
  const both = "medium · claude (opus-5.6)";
  expect(line("claude (opus-5.6)")).toBe(full + " ".repeat(100 - full.length - both.length) + both);
  for (const agent of [undefined, "claude (opus-5.6)"])
    expect(ladder(task, agent, 100, "medium").at(-1)!.fg).toBe(colour.dim);
});

test("a short ladder line drops the agent, then the lifecycle name, then shrinks the stages", () => {
  const task: Task = { id: "T1", title: "Add a", stage: "build", status: "working", owned: [] };
  const full = "✓ spec ── ▸ build ── ○ review ── ○ merge";
  const line = (width: number, agent?: string) =>
    ladder(task, agent, width, "dependencies")
      .map((r) => r.text)
      .join("");
  const at = (room: number, agent?: string) => line(full.length + 2 + room, agent);
  // The agent is cut, then dropped.
  expect(at(25, "claude (opus)")).toBe(full + "  dependencies · claude (o…");
  expect(at(18, "claude (opus)")).toBe(full + "  dependencies · cl…");
  expect(at(17, "claude (opus)")).toBe(full + "       dependencies");
  // Then the name.
  expect(at(12, "claude (opus)")).toBe(full + "  dependencies");
  expect(at(11)).toBe(full + "  dependenci…");
  expect(at(3)).toBe(full + "  de…");
  expect(at(2)).toBe(full);
  expect(at(0)).toBe(full);
  // Then the ladder, with nothing at the right.
  expect(line(39, "claude")).toBe("✓ ── ▸ build ── ○ ── ○");
  expect(line(17)).toBe("✓─▸ build─○─○");
  expect(line(11)).toBe("✓─▸ bu…─○─○");
  for (let width = 11; width < 100; width++) {
    for (const agent of [undefined, "claude (opus)"]) {
      expect(Bun.stringWidth(line(width, agent))).toBeLessThanOrEqual(width);
      expect(line(width, agent).match(/[✓▸○]/g)).toHaveLength(4);
    }
  }
});
