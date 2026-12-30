import { afterEach, expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import { status } from "../src/commands/serve.ts";
import type { Autonomy } from "../src/config/autonomy.ts";
import type { Card, Listener, StartAgent } from "../src/tasks/engine.ts";
import { DECIDES, MAX_ROUNDS, Moves, cardKind } from "../src/tasks/moves.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import type { Forge } from "../src/merge/forge.ts";
import { startRuntime } from "../src/runtime.ts";
import { programStatus } from "../src/tui/status.ts";
import { createModel } from "../src/tui/model.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

/** A Moves at a level, with everything it reports kept. */
async function setup(level: Autonomy) {
  const repo = tempDir("orbit-interrupt-");
  const store = new TaskStore(repo);
  const cards: Card[] = [];
  const notices: string[] = [];
  const news: { text: string; wake?: boolean; stopped?: string }[] = [];
  const delegated: string[] = [];
  const on: Listener = {
    task: () => {},
    card: (c) => cards.push(c),
    feed: () => {},
    notice: (n) => notices.push(n),
    update: (text, wake, _id, _hold, stopped) => news.push({ text, wake, stopped }),
    delegated: (id, yes) => delegated.push(`${id} ${yes ? "on" : "off"}`),
  };
  let now = level;
  const moves = new Moves({ repo, store, on, forge: {} as Forge, cleanUp: async () => {}, level: () => now });
  return {
    store,
    moves,
    cards,
    notices,
    news,
    delegated,
    set: (l: Autonomy) => {
      now = l;
    },
  };
}
const task = (o: Partial<Task> = {}): Task => ({
  id: "T1",
  title: "Add a",
  stage: "build",
  status: "working",
  owned: ["src/a.ts"],
  ...o,
});

/** A task that's saved already, as every task a move is made on is. */
async function saved(h: { store: TaskStore }, o: Partial<Task> = {}): Promise<Task> {
  const t = task(o);
  await h.store.save(t);
  return t;
}
const kinds = (h: { cards: Card[] }) => h.cards.map((c) => cardKind(c.id));
const gate = { checks: [], reasons: [] };

for (const level of ["hands-on", "balanced"] as const) {
  test(`at ${level} a block, a review stop and a held PR post their cards and wake the orchestrator as before`, async () => {
    const h = await setup(level);
    const a = task();
    await h.moves.create(a);
    await h.moves.block(a, "No disk");
    await h.moves.needsYou(await saved(h, { id: "T2" }), "review", "Reviewers still want changes", "findings", "news");
    await h.moves.hold(await saved(h, { id: "T3", pr: "http://pr/3" }), {
      note: "risk",
      gate,
      text: "held",
      news: "held news",
    });
    expect(kinds(h)).toEqual(["blocked", "review", "merge"]);
    expect(h.cards.every((c) => !c.waits)).toBe(true);
    expect(h.news.every((n) => n.wake && !n.stopped && !n.text.includes(DECIDES))).toBe(true);
    expect(h.delegated).toEqual([]);
  });
}

test("at hands-off a blocked task a move can clear goes to the orchestrator first, with no card", async () => {
  const h = await setup("hands-off");
  const a = task();
  await h.moves.create(a);
  expect(await h.moves.block(a, "No disk")).toBe(true);
  expect(h.cards).toEqual([]);
  expect(h.notices).toEqual([]);
  expect(h.delegated).toEqual(["T1 on"]);
  expect(h.news).toHaveLength(1);
  expect(h.news[0]!.wake).toBe(true);
  expect(h.news[0]!.stopped).toBeTruthy();
  expect(h.news[0]!.text).toContain("T1 is blocked at build: No disk");
  expect(h.news[0]!.text).toContain(DECIDES);
});

test("at hands-off reviewers who still want changes, and checks that still fail, go to the orchestrator first", async () => {
  const h = await setup("hands-off");
  await h.moves.needsYou(
    await saved(h, { id: "T1", stage: "review" }),
    "review",
    "Reviewers still want changes",
    "findings",
    "T1 needs the user: Reviewers still want changes.",
  );
  await h.moves.needsYou(
    await saved(h, { id: "T2" }),
    "build",
    "Checks still fail after 2 rounds",
    "bad",
    "T2 needs the user: checks.",
  );
  expect(h.cards).toEqual([]);
  expect(h.delegated).toEqual(["T1 on", "T2 on"]);
  expect(h.news.map((n) => n.text.includes(DECIDES) && !!n.stopped)).toEqual([true, true]);
});

test("when the orchestrator's turn ends with the task still stopped, its card posts as it would have", async () => {
  const h = await setup("hands-off");
  const a = task();
  await h.moves.create(a);
  await h.moves.block(a, "No disk");
  await h.moves.handBack([{ id: "T1", stopped: h.news[0]!.stopped! }]);
  expect(kinds(h)).toEqual(["blocked"]);
  expect(h.cards[0]!.actions).toEqual(["retry", "drop"]);
  expect(h.delegated).toEqual(["T1 on", "T1 off"]);
  // A second hand-back posts nothing more.
  await h.moves.handBack([{ id: "T1", stopped: h.news[0]!.stopped! }]);
  expect(h.cards).toHaveLength(1);
  // A needs-you stop keeps its own summary and actions.
  await h.moves.needsYou(
    await saved(h, { id: "T2", stage: "review" }),
    "review",
    "Reviewers still want changes",
    "the findings",
    "news",
  );
  await h.moves.handBack([{ id: "T2", stopped: h.news[1]!.stopped! }]);
  expect(h.cards[1]).toMatchObject({ summary: "the findings", actions: ["open PR anyway", "stop"] });
});

test("when the orchestrator moves the task on or drops it, no card posts", async () => {
  const h = await setup("hands-off");
  const a = task();
  await h.moves.create(a);
  await h.moves.block(a, "No disk");
  // send_back, or waive and a pass: the task works again.
  await h.moves.change(a, { status: "working", sentBack: 1 });
  await h.moves.handBack([{ id: "T1", stopped: h.news[0]!.stopped! }]);
  const b = task({ id: "T2" });
  await h.moves.create(b);
  await h.moves.block(b, "No net");
  await h.moves.change(b, { status: "dropped" });
  await h.moves.handBack([{ id: "T2", stopped: h.news[1]!.stopped! }]);
  expect(h.cards).toEqual([]);
  expect(h.delegated).toEqual(["T1 on", "T1 off", "T2 on", "T2 off"]);
});

test("when the orchestrator asks the user, only the question card posts", async () => {
  const h = await setup("hands-off");
  const a = task();
  await h.moves.create(a);
  await h.moves.block(a, "No disk");
  await h.moves.ask(a, "Retry or drop?\na) retry\nb) drop");
  await h.moves.handBack([{ id: "T1", stopped: h.news[0]!.stopped! }]);
  expect(kinds(h)).toEqual(["question"]);
});

test("a move that leaves the task stopped still ends with its card", async () => {
  const h = await setup("hands-off");
  const a = task();
  await h.moves.create(a);
  await h.moves.block(a, "Edited a file outside owned paths");
  await h.moves.change(a, { owned: ["src/a.ts", "src/b.ts"] });
  await h.moves.handBack([{ id: "T1", stopped: h.news[0]!.stopped! }]);
  expect(kinds(h)).toEqual(["blocked"]);
});

test("a newer stop is left for its own turn", async () => {
  const h = await setup("hands-off");
  const a = task();
  await h.moves.create(a);
  await h.moves.block(a, "First");
  const first = h.news[0]!.stopped!;
  await h.moves.change(a, { status: "working" });
  await h.moves.block(a, "Second");
  await h.moves.handBack([{ id: "T1", stopped: first }]);
  expect(h.cards).toEqual([]);
  await h.moves.handBack([{ id: "T1", stopped: h.news[1]!.stopped! }]);
  expect(kinds(h)).toEqual(["blocked"]);
});

test("at hands-off a block no move can clear posts its card at once", async () => {
  const h = await setup("hands-off");
  // A spent budget, a usage limit, an error past its retries and a failed worktreeSetup are final.
  const a = task();
  await h.moves.create(a);
  await h.moves.block(a, "T1 has used 5k tokens and its budget is 4k.", { final: true });
  expect(kinds(h)).toEqual(["blocked"]);
  expect(h.news[0]).toMatchObject({ wake: true, stopped: undefined });
  expect(h.news[0]!.text).not.toContain(DECIDES);
  // No send-backs left.
  const b = task({ id: "T2", sentBack: MAX_ROUNDS });
  await h.moves.create(b);
  await h.moves.block(b, "No disk");
  await h.moves.needsYou(
    await saved(h, { id: "T3", sentBack: MAX_ROUNDS }),
    "review",
    "Reviewers still want changes",
    "f",
    "news",
  );
  expect(kinds(h)).toEqual(["blocked", "blocked", "review"]);
  expect(h.delegated).toEqual([]);
  // A block before the spec is approved can't be sent back either.
  await h.moves.block(await saved(h, { id: "T4", stage: "spec" }), "Spec agent failed");
  expect(kinds(h)).toHaveLength(4);
});

test("turning the level down stops new orchestrator-first handling, and a task it already holds still gets its card", async () => {
  const h = await setup("hands-off");
  const a = task();
  await h.moves.create(a);
  await h.moves.block(a, "No disk");
  h.set("balanced");
  const b = task({ id: "T2" });
  await h.moves.create(b);
  await h.moves.block(b, "No net");
  expect(h.cards.map((c) => c.taskId)).toEqual(["T2"]);
  await h.moves.handBack([{ id: "T1", stopped: h.news[0]!.stopped! }]);
  expect(h.cards.map((c) => c.taskId)).toEqual(["T2", "T1"]);
});

test("at hands-off a held PR's card waits: posted at once, with the orchestrator told as usual", async () => {
  const h = await setup("hands-off");
  await h.moves.hold(await saved(h, { stage: "merge", pr: "http://pr/1" }), {
    note: "risk",
    gate,
    text: "held",
    news: "held news",
  });
  expect(h.cards).toHaveLength(1);
  expect(h.cards[0]).toMatchObject({ waits: true, actions: ["merge", "leave it"] });
  expect(h.news).toEqual([{ text: "held news", wake: true, stopped: undefined }]);
});

test("after a restart a stopped task the orchestrator hadn't dealt with gets its card back, as Now", async () => {
  const h = await setup("hands-off");
  await h.moves.restore(await saved(h, { status: "blocked", note: "No disk" }));
  await h.moves.restore(
    await saved(h, { id: "T2", stage: "review", status: "needs-you", note: "Reviewers still want changes" }),
  );
  expect(kinds(h)).toEqual(["blocked", "review"]);
  expect(h.cards.every((c) => !c.waits)).toBe(true);
});

test("a task the orchestrator holds is not in Needs you, and is again once handed back", () => {
  const model = createModel();
  model.setTasks([task({ status: "blocked", note: "No disk" })]);
  expect(model.taskGroups().waiting.map((t) => t.id)).toEqual(["T1"]);
  model.delegate("T1", true);
  expect(model.taskGroups().waiting).toEqual([]);
  model.delegate("T1", false);
  expect(model.taskGroups().waiting.map((t) => t.id)).toEqual(["T1"]);
});

test("waiting with no signal reports only once nothing is running", () => {
  // A held PR waits while a task is worked or the orchestrator is busy.
  expect(programStatus({ busy: false, working: 2, waiting: 0, waits: 1 })).toMatchObject({
    state: "working",
    message: "2 tasks running",
  });
  expect(programStatus({ busy: true, working: 0, waiting: 0, waits: 1 })).toMatchObject({
    state: "working",
    message: "thinking",
  });
  // Nothing left running: it signals.
  expect(programStatus({ busy: false, working: 0, waiting: 0, waits: 1 })).toMatchObject({
    state: "blocked",
    message: "1 task needs you",
  });
  // A card that signals wins over work.
  expect(programStatus({ busy: false, working: 1, waiting: 1, waits: 1 })).toMatchObject({
    state: "blocked",
    message: "1 task needs you",
  });
});

const idle: StartAgent = async (o) => ({
  async prompt() {
    o.onEvent({ kind: "done", stopReason: "end_turn" });
  },
  async cancel() {},
  close() {},
});
const running: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of running.splice(0)) await s.stop();
});

test("status().needsYou counts a held PR only once nothing is running, and the level is read from the config each time", async () => {
  const dir = tempDir("orbit-interrupt-serve-");
  await $`git init -q -b main`.cwd(dir);
  // A home of its own, so the machine's personal config can't set the level.
  const home = tempDir("orbit-interrupt-home-");
  const runtime = await startRuntime({ cwd: dir, demo: false, home, agents: { start: idle, orchestrator: idle } });
  running.push({ stop: async () => runtime.stop() });
  const s = { runtime };
  const { model, engine } = runtime;
  const held = {
    id: "T1-merge-x",
    taskId: "T1",
    stage: "merge",
    from: "Orbit",
    title: "T1 - PR held for you",
    summary: "held",
    actions: ["merge", "leave it"],
    waits: true,
  } as const;
  const merge = task({ id: "T1", stage: "merge", status: "needs-you", pr: "http://pr/1" });
  // T2 is being worked.
  model.setTasks([merge, task({ id: "T2" })]);
  model.message({ ...held, actions: [...held.actions] });
  let view = status(s.runtime);
  expect(view.waiting).toHaveLength(1);
  expect(view.needsYou).toBe(false);
  // Nothing is running.
  model.setTasks([merge, task({ id: "T2", status: "done" })]);
  expect(status(s.runtime).needsYou).toBe(true);
  // An ordinary card signals at once.
  model.setTasks([merge, task({ id: "T2" })]);
  model.message({
    id: "T2-blocked-x",
    taskId: "T2",
    stage: "build",
    from: "Orbit",
    title: "T2 - blocked",
    summary: "x",
    actions: ["retry", "drop"],
  });
  view = status(s.runtime);
  expect(view.needsYou).toBe(true);
  expect(engine.autonomy()).toBe("balanced");
  await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ autonomy: "hands-off" }));
  expect(engine.autonomy()).toBe("hands-off");
  await Bun.write(join(dir, ".orbit/config.json"), JSON.stringify({ autonomy: "balanced" }));
  expect(engine.autonomy()).toBe("balanced");
});

test("at hands-off a task over its token budget posts its blocked card at once, and the engine wakes the orchestrator without the decide line", async () => {
  const dir = tempDir("orbit-interrupt-budget-");
  await $`git init -q -b main`.cwd(dir);
  await Bun.write(
    join(dir, ".orbit/config.json"),
    JSON.stringify({ autonomy: "hands-off", budget: { tokensPerTask: 1000 } }),
  );
  const store = new TaskStore(dir);
  await store.save({
    id: "T1",
    title: "Old",
    stage: "build",
    status: "queued",
    owned: ["a"],
    tokens: { implement: { input: 5000, output: 0, cacheRead: 0 } },
  });
  await store.write("T1", "spec.md", "# Old");
  const rt = await startRuntime({
    cwd: dir,
    demo: false,
    home: tempDir("orbit-interrupt-home-"),
    agents: { start: idle, orchestrator: idle },
  });
  try {
    await rt.engine.pump();
    expect(rt.model.waiting().map((m) => cardKind(m.id))).toEqual(["blocked"]);
    expect(rt.model.state.delegated).toEqual([]);
  } finally {
    rt.stop();
  }
});
