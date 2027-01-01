// The queue on its own, with no engine: the tests act on its decisions by saving them, as the engine does.
import { expect, onTestFinished, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Settings } from "../src/config/load.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { halt, lift } from "../src/halt/state.ts";
import { initLog, stopLog } from "../src/log.ts";
import { holdText } from "../src/tasks/hold-notice.ts";
import type { PendingPick } from "../src/tasks/model-pick.ts";
import { Places, placesDir } from "../src/tasks/places.ts";
import { TaskQueue, type Decision, type QueueLimits } from "../src/tasks/queue.ts";
import { Reload } from "../src/tasks/reload.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { fakeMachine } from "./fixtures/machine.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

const temp = () => tempDir("orbit-q-");
const MEMORY = "Waiting for memory.";
const SHARED = "Waiting for the limit shared by your open Orbits. It lets 1 task run at once.";
const HALTED = "Waiting: orbit halt is on. Run orbit halt --lift to carry on.";
const SPENT = "Waiting: the run's token budget is spent.";

const queued = (i: number, over: Partial<Task> = {}): Task => ({
  id: `T${i}`,
  title: `Add ${i}`,
  stage: "build",
  status: "queued",
  owned: [`${i}.txt`],
  ...over,
});
const some = (n: number) => Array.from({ length: n }, (_, i) => queued(i + 1));

type Options = Partial<QueueLimits> & { budget?: Settings["budget"]; repo?: string };

/** A queue over saved tasks. started: the tasks it started, in order. limited: when each task's model is due back. */
async function queueOf(tasks: Task[], { budget = {}, repo = temp(), ...limits }: Options = {}) {
  const store = new TaskStore(repo);
  for (const t of tasks) await store.save(t);
  const reload = new Reload();
  const started: string[] = [];
  const decisions: Decision[] = [];
  const notices: string[] = [];
  const limited: Record<string, number> = {};
  const asked: Record<string, PendingPick> = {};
  let idles = 0;
  const change = async (task: Task, fields: Partial<Task>) => {
    Object.assign(task, fields);
    await store.save({ ...task });
  };
  const carryOut = async (d: Decision): Promise<void> => {
    decisions.push(d);
    switch (d.kind) {
      case "start":
      case "startWithoutSlot":
        started.push(d.task.id);
        return change(d.task, { status: "working", note: undefined });
      case "wait":
        return change(d.task, { note: d.note });
      case "waitForPick":
        return change(d.task, { note: d.note, waitsForPick: true, limited: undefined });
      case "pickSettled":
        return change(d.task, { note: undefined, waitsForPick: undefined });
      case "block":
        return change(d.task, { status: "blocked", note: d.reason });
    }
  };
  const queue = new TaskQueue({
    repo,
    workflow: defaultWorkflow,
    store,
    reload,
    limits: { workers: 3, ...limits },
    on: {
      notice: (text) => notices.push(text),
      idle: () => {
        idles++;
      },
    },
    carryOut,
    budget: async () => budget,
    runTokens: (all) => store.lifetimeTokens(all),
    askedPick: (id) => asked[id],
    startsAsked: async () => true,
    startLimit: async ({ id }) => (limited[id]! > Date.now() ? limited[id] : undefined),
  });
  onTestFinished(() => {
    reload.close();
    queue.close();
  });
  const note = async (id: string) => (await store.load(id))?.note;
  /** The task ends, and its slot goes back. */
  const finish = async (id: string, status: Task["status"] = "done") => {
    await store.save({ ...(await store.load(id))!, status });
    queue.release(id);
    await queue.pump();
  };
  const starts = (...ids: string[]) => pollUntil(() => started.join() === ids.join());
  return {
    queue,
    store,
    reload,
    repo,
    budget,
    started,
    decisions,
    notices,
    limited,
    asked,
    note,
    finish,
    starts,
    idles: () => idles,
  };
}

async function placesFor(o: {
  home: string;
  repo: string;
  max?: number;
  ceiling?: number;
  gap?: number;
  owner?: number;
}) {
  const { ceiling, gap = 0, ...rest } = o;
  const places = await Places.open({ ...rest, maxAcrossReposWhenQuiet: ceiling, startGap: gap });
  onTestFinished(() => places.close());
  return places;
}

/** Reads the log lines written while fn runs. */
async function loggedIn(repo: string, fn: () => Promise<void>): Promise<Record<string, unknown>[]> {
  const file = join(temp(), "log.jsonl");
  initLog(repo, {}, file);
  onTestFinished(() => stopLog());
  await fn();
  stopLog();
  const lines = readFileSync(file, "utf8").trim().split("\n");
  return lines.map((l) => JSON.parse(l));
}

// Order, paths, after tasks, halt and budget.

test("carried-on tasks start first, then prioritised ones with the latest first, then by ID", async () => {
  const h = await queueOf([queued(10), queued(2), queued(3, { priority: 1 }), queued(4, { priority: 2 }), queued(5)], {
    workers: 1,
  });
  h.queue.carryOnFirst("T5");
  await h.queue.pump();
  for (const id of ["T5", "T4", "T3", "T2"]) await h.finish(id);
  expect(h.started).toEqual(["T5", "T4", "T3", "T2", "T10"]);
});

test("pump says whether it started the task it was asked about, and saves the others' notes before it resolves", async () => {
  const h = await queueOf(some(2), { workers: 1 });
  expect(await h.queue.pump("T2")).toBe(false);
  expect(h.started).toEqual(["T1"]);
  expect(await h.note("T2")).toBe("Waiting for a free worker. 1 are busy.");
  await h.store.save({ ...(await h.store.load("T1"))!, status: "done" });
  expect(await h.queue.pump("T2")).toBe(true);
});

test("two passes asked for at once never start a task twice", async () => {
  const h = await queueOf(some(4), { workers: 2 });
  await Promise.all([h.queue.pump(), h.queue.pump(), h.queue.pump()]);
  expect(h.started).toEqual(["T1", "T2"]);
});

test("a task behind a prioritised one doesn't take the paths it's waiting for", async () => {
  const h = await queueOf([
    queued(1, { priority: 9, owned: ["a"] }),
    queued(2, { priority: 1, owned: ["a", "b"] }),
    queued(3, { owned: ["b"] }),
    queued(4),
  ]);
  await h.queue.pump();
  expect(h.started).toEqual(["T1", "T4"]);
  expect(await h.note("T2")).toBe("Waiting for T1, which owns some of the same paths.");
  expect(await h.note("T3")).toBe("Waiting for T2, which is first in line for some of the same paths.");
  await h.finish("T1");
  expect(h.started).toEqual(["T1", "T4", "T2"]);
});

test("with startOverlappingTasks, tasks that share paths get only the workers left over, prioritised first", async () => {
  const tasks = [
    queued(1, { priority: 9, owned: ["x"] }),
    queued(2, { owned: ["x"] }),
    queued(3, { owned: ["x"], priority: 1 }),
    queued(4),
  ];
  const h = await queueOf(tasks, { startOverlappingTasks: true });
  await h.queue.pump();
  expect(h.started).toEqual(["T1", "T4", "T3"]);
  expect(await h.note("T2")).toBe("Waiting for a free worker. 3 are busy.");
});

test("with startOverlappingTasks, a carried-on task that shares paths doesn't wait for the others to start first", async () => {
  const h = await queueOf([queued(1, { owned: ["x"] }), queued(2), queued(3, { owned: ["x"] })], {
    startOverlappingTasks: true,
    workers: 2,
  });
  h.queue.carryOnFirst("T1");
  h.queue.carryOnFirst("T3");
  await h.queue.pump();
  expect(h.started).toEqual(["T1", "T3"]);
});

test("a task waits for its after tasks, and is blocked when one was dropped", async () => {
  const h = await queueOf([queued(1), queued(2, { after: ["T1"] })], { startOverlappingTasks: true });
  await h.queue.pump();
  expect(await h.note("T2")).toBe("Waiting for T1 to finish.");
  await h.finish("T1", "dropped");
  expect(h.decisions.at(-1)).toMatchObject({
    kind: "block",
    reason: "T1 was dropped, and this task builds on it. Drop this task, or ask the orchestrator for a new plan.",
    final: false,
  });
  expect(h.started).toEqual(["T1"]);
});

test("a task that builds on a missing task is blocked, and the next one still starts", async () => {
  const h = await queueOf([queued(2, { after: ["T1"] }), queued(3)]);
  await h.queue.pump();
  expect(h.decisions[0]).toMatchObject({
    kind: "block",
    reason: "T1 no longer exists, and this task builds on it. Drop this task, or ask the orchestrator for a new plan.",
    final: false,
  });
  expect(h.started).toEqual(["T3"]);
});

test("a halt and a spent run budget hold every task, and carryOnIfFree starts them once that's over", async () => {
  const h = await queueOf([queued(1), queued(2, { stage: "spec" })]);
  halt(h.repo);
  await h.queue.pump();
  expect([await h.note("T1"), await h.note("T2")]).toEqual([HALTED, HALTED]);
  lift(h.repo);
  h.budget!.totalTokens = 0;
  await h.queue.pump();
  await h.queue.pump();
  expect([await h.note("T1"), await h.note("T2")]).toEqual([SPENT, SPENT]);
  expect(h.notices).toHaveLength(1);
  expect(h.notices[0]).toStartWith("The run's token budget (0) is spent, so no new work starts.");
  await h.queue.carryOnIfFree();
  expect(h.started).toEqual([]);
  h.budget!.totalTokens = undefined;
  await h.queue.carryOnIfFree();
  expect(h.started).toEqual(["T1", "T2"]);
});

test("a task over its own token budget is blocked for the user, and the next one starts", async () => {
  const tokens = { build: { input: 2_000, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const h = await queueOf([queued(1, { tokens }), queued(2)], { budget: { tokensPerTask: 1_000 } });
  await h.queue.pump();
  expect(h.decisions[0]).toMatchObject({ kind: "block", final: true });
  expect(await h.note("T1")).toStartWith("T1 has used 2k tokens and its budget is 1k.");
  expect(h.started).toEqual(["T2"]);
});

test("a task at spec or merge starts with no worker free, whatever it comes after or shares", async () => {
  const h = await queueOf(
    [queued(1), queued(2, { stage: "spec", after: ["T1"], owned: ["1.txt"] }), queued(3, { stage: "merge" })],
    { workers: 1 },
  );
  await h.queue.pump();
  expect(h.decisions.map((d) => [d.kind, d.task.id])).toEqual([
    ["start", "T1"],
    ["startWithoutSlot", "T2"],
    ["startWithoutSlot", "T3"],
  ]);
  expect(["T1", "T2", "T3"].filter((id) => h.queue.hasSlot(id))).toEqual(["T1"]);
});

test("a task waits for its usage limit with no slot, then starts by itself", async () => {
  const until = Date.now() + 500;
  const h = await queueOf([queued(1, { limited: { agent: "claude", until } }), queued(2)], { workers: 2 });
  await h.queue.pump();
  expect(h.started).toEqual(["T2"]);
  expect(await h.note("T1")).toContain("out of quota until");
  await h.starts("T2", "T1");
  expect(Date.now()).toBeGreaterThanOrEqual(until);
});

test("a task the user is asked a model for waits with no slot, and goes on once that's settled", async () => {
  const h = await queueOf(some(2), { workers: 1 });
  h.asked.T1 = {
    question: "q",
    task: "T1",
    key: "k",
    who: "the worker",
    was: "opus",
    pick: { agent: "claude", model: "sonnet" },
  };
  await h.queue.pump();
  expect(h.started).toEqual(["T2"]);
  expect(await h.note("T1")).toBe("Waiting for your answer in the chat about the worker's model.");
  delete h.asked.T1;
  await h.finish("T2");
  expect(h.started).toEqual(["T2", "T1"]);
});

// Slots.

test("a slot a stopped task still holds goes back at the next pass", async () => {
  const h = await queueOf(some(2), { workers: 1 });
  await h.queue.pump();
  await h.store.save({ ...(await h.store.load("T1"))!, status: "needs-you" });
  await h.queue.pump();
  expect(h.queue.hasSlot("T1")).toBe(false);
  expect(h.started).toEqual(["T1", "T2"]);
});

test("a slot taken outside a pass goes past the limit, and nothing starts until the count is under it", async () => {
  const h = await queueOf([queued(1), queued(2), queued(3, { status: "working" })], { workers: 1 });
  await h.queue.pump();
  h.queue.takeSlot("T3");
  expect(h.queue.isOverWorkerLimit).toBe(true);
  await h.queue.pump();
  expect(await h.note("T2")).toBe("Waiting for a free worker. 2 are busy.");
  await h.finish("T1");
  expect(h.started).toEqual(["T1"]);
  await h.finish("T3");
  expect(h.started).toEqual(["T1", "T2"]);
});

test("a change between passes runs after the pass under way and before the next", async () => {
  const h = await queueOf(some(1), { workers: 0 });
  const first = h.queue.pump();
  let noteThen: string | undefined;
  const change = h.queue.betweenPasses(async () => {
    noteThen = await h.note("T1");
    await h.store.save(queued(1, { stage: "spec" }));
  });
  expect(await h.queue.pump("T1")).toBe(true);
  await Promise.all([first, change]);
  expect(noteThen).toBe("Waiting for a free worker. 0 are busy.");
  // One that fails tells its caller, and holds up no pass.
  await expect(h.queue.betweenPasses(() => Promise.reject(new Error("no disk")))).rejects.toThrow("no disk");
  await h.queue.pump();
});

// Held for a restore.

test("work done while the queue is held for a restore finishes without a pass, and nothing starts until the hold ends", async () => {
  const h = await queueOf(some(3), { workers: 2 });
  let pumped: Promise<boolean> | undefined;
  let passDone = false;
  await h.queue.whileHeld(async () => {
    expect(h.queue.isHeld).toBe(true);
    pumped = h.queue.pump("T3");
    void pumped.then(() => {
      passDone = true;
    });
    h.queue.takeBackSlots(["T1"]);
    await h.store.save(queued(1, { status: "working" }));
    h.queue.carryOnFirst("T3");
    // Long enough for a pass that wasn't held.
    await Bun.sleep(100);
    expect(h.started).toEqual([]);
    expect(passDone).toBe(false);
  });
  expect(h.queue.isHeld).toBe(false);
  expect(await pumped).toBe(true);
  // T1 had its slot back first, so there was one worker left.
  expect(h.started).toEqual(["T3"]);
});

test("a restore that fails says so, and lets the queue go", async () => {
  const h = await queueOf(some(1));
  await expect(h.queue.whileHeld(() => Promise.reject(new Error("bad file")))).rejects.toThrow("bad file");
  expect(await h.queue.pump("T1")).toBe(true);
});

// The memory hold.

test("with memory low, tasks wait with a note and no place, then start by themselves once there's room", async () => {
  const [home, repo, m] = [temp(), temp(), fakeMachine()];
  await m.lowMemory();
  const places = await placesFor({ home, repo, max: 5 });
  const h = await queueOf([queued(1), queued(2, { after: ["T1"] }), queued(3)], { repo, places, machine: m.machine });
  await h.queue.pump();
  expect([await h.note("T1"), await h.note("T2"), await h.note("T3")]).toEqual([
    MEMORY,
    "Waiting for T1 to finish.",
    MEMORY,
  ]);
  expect(places.has("T1")).toBe(false);
  await m.roomy();
  await h.starts("T1", "T3");
  expect(places.has("T1")).toBe(true);
});

test("after 5 minutes one task starts anyway, the next waits 5 minutes from then, and each is logged", async () => {
  const m = fakeMachine();
  await m.lowMemory();
  const h = await queueOf(some(2), { machine: m.machine });
  const lines = await loggedIn(h.repo, async () => {
    await h.queue.pump();
    await m.pass(5 * 60_000 - 3_000);
    expect(h.started).toEqual([]);
    await m.pass(3_000);
    await h.starts("T1");
    await h.queue.pump();
    expect(await h.note("T2")).toBe(MEMORY);
    await m.pass(5 * 60_000 - 3_000);
    expect(h.started).toEqual(["T1"]);
    await m.pass(3_000);
    await h.starts("T1", "T2");
    // A task queued a minute later waits only what's left of the 5 minutes.
    await h.queue.pump();
    await m.pass(60_000);
    await h.store.save(queued(3));
    await h.queue.pump();
    await m.pass(4 * 60_000 - 3_000);
    expect(h.started).toEqual(["T1", "T2"]);
    await m.pass(3_000);
    await h.starts("T1", "T2", "T3");
  });
  const forced = lines.filter((l) => l.event === "forced_start");
  expect(forced.map((l) => [l.src, l.task, l.what])).toEqual([
    ["engine", "T1", "memory"],
    ["engine", "T2", "memory"],
    ["engine", "T3", "memory"],
  ]);
});

test("a forced start that finds every shared place taken goes as soon as one is free", async () => {
  const [home, repo, m] = [temp(), temp(), fakeMachine()];
  const other = await placesFor({ home, repo: "/other", max: 1 });
  other.put(["X"]);
  await m.lowMemory();
  const places = await placesFor({ home, repo, max: 1 });
  const h = await queueOf(some(1), { repo, places, machine: m.machine });
  await h.queue.pump();
  await m.pass(5 * 60_000);
  await pollUntil(async () => (await h.note("T1")) === SHARED);
  other.give("X");
  await h.starts("T1");
});

test("held tasks and a held check are said in one notice, and none comes once the queue is closed", async () => {
  const m = fakeMachine();
  await m.lowMemory();
  const h = await queueOf([queued(1), queued(2, { status: "working" })], { machine: m.machine });
  const closed = await queueOf(some(1), { machine: m.machine });
  await h.queue.pump();
  await closed.queue.pump();
  h.queue.holdCheck("T2", true);
  closed.queue.close();
  await m.pass(60_000);
  expect(h.notices).toEqual([holdText("memory", ["T1"], ["T2"])]);
  expect(closed.notices).toEqual([]);
});

// Extra tasks.

/** A queue that may start extras. Its own limit is 1 and the ceiling 3, unless o says. */
async function quietQueue(
  tasks: Task[],
  o: Options & { max?: number; ceiling?: number; gap?: number; home?: string } = {},
) {
  const { max, ceiling = 3, gap, home = temp(), ...rest } = o;
  const m = fakeMachine();
  await m.goQuiet();
  const repo = temp();
  const places = await placesFor({ home, repo, max, ceiling, gap });
  const h = await queueOf(tasks, { repo, workers: 1, places, quiet: m.machine, ...rest });
  await h.queue.whileHeld(async () => {});
  /** Reads the machine until these have started, in this order. */
  const goesTo = (...ids: string[]) =>
    pollUntil(async () => {
      await m.pass(3_000);
      return h.started.join() === ids.join();
    });
  /** Nothing more starts, however long the machine reads as it does now. */
  const staysAt = async (...ids: string[]) => {
    await m.pass(90_000);
    await Bun.sleep(50);
    await h.queue.pump();
    expect(h.started).toEqual(ids);
  };
  return { ...h, m, places, goesTo, staysAt };
}

for (const max of [undefined, 1])
  test(`once the machine is quiet, extras start up to the ceiling, with maxAcrossRepos ${max ?? "unset"}`, async () => {
    const h = await quietQueue(some(5), { max, workers: max ? 3 : 1 });
    h.m.is.cpu = 0.6;
    await h.m.pass(18_000);
    await h.queue.pump();
    await h.staysAt("T1");
    h.m.is.cpu = 0.1;
    await h.goesTo("T1", "T2", "T3");
    await h.staysAt("T1", "T2", "T3");
    expect(await h.note("T4")).toBe("Waiting for a free worker. 3 are busy.");
    // A busy machine stops none of them, and nothing starts until the count is under the normal limit.
    h.m.is.cpu = 1;
    await h.m.pass(18_000);
    await h.finish("T1");
    if (!max) expect(await h.note("T4")).toBe("Waiting for a free worker. 2 are busy.");
    await h.finish("T2");
    expect(h.started).toEqual(["T1", "T2", "T3"]);
    await h.finish("T3");
    expect(h.started).toEqual(["T1", "T2", "T3", "T4"]);
  });

test("an extra goes in order, after its after tasks and its paths, and is logged with the readings", async () => {
  const h = await quietQueue(
    [
      queued(1),
      queued(2, { after: ["T1"] }),
      queued(3, { owned: ["1.txt"] }),
      queued(4),
      queued(5, { priority: 3 }),
      queued(6, { priority: 2, owned: ["shared"] }),
      queued(7, { priority: 1, owned: ["shared"] }),
    ],
    { ceiling: 9 },
  );
  const lines = await loggedIn(h.repo, async () => {
    await h.queue.pump();
    await h.goesTo("T5", "T6", "T1", "T4");
    await h.staysAt("T5", "T6", "T1", "T4");
  });
  const extras = lines.filter((l) => l.event === "extra_start");
  expect(extras.map((l) => l.task)).toEqual(["T6", "T1", "T4"]);
  expect(extras[0]).toMatchObject({ src: "engine", cpu: expect.closeTo(0.1), running: 1 });
});

test("with startOverlappingTasks, an extra that shares paths goes after those that don't", async () => {
  const h = await quietQueue([queued(1), queued(2, { owned: ["1.txt"] }), queued(3)], { startOverlappingTasks: true });
  await h.queue.pump();
  await h.goesTo("T1", "T3", "T2");
});

test("no extra starts under a halt or a spent run budget", async () => {
  const h = await quietQueue(some(2), { workers: 0 });
  halt(h.repo);
  await h.queue.pump();
  await h.staysAt();
  const spent = await quietQueue(some(2), { workers: 0, budget: { totalTokens: 0 } });
  await spent.queue.pump();
  await spent.staysAt();
});

test("an extra whose model has a usage limit is passed over, then starts by itself once it's over", async () => {
  const h = await quietQueue(some(3));
  const until = Date.now() + 1_000;
  h.limited.T2 = until;
  await h.queue.pump();
  await h.starts("T1", "T3");
  await h.starts("T1", "T3", "T2");
  expect(Date.now()).toBeGreaterThanOrEqual(until);
});

test("a forced start is no extra, and a failed reading stops extras alone", async () => {
  const m = fakeMachine();
  await m.lowMemory();
  const held = await quietQueue(some(3), { machine: m.machine, quiet: m.machine });
  await held.queue.pump();
  await m.pass(5 * 60_000);
  await held.starts("T1");
  await m.pass(6 * 60_000);
  expect(held.started).toEqual(["T1"]);

  const h = await quietQueue(some(3));
  h.m.is.memory = async () => {
    throw new Error("gone");
  };
  await h.m.pass(18_000);
  await h.queue.pump();
  await h.staysAt("T1");
  await h.finish("T1");
  expect(h.started).toEqual(["T1", "T2"]);
});

test("no extra starts for a while after any start", async () => {
  const h = await quietQueue(some(2), { gap: 60_000 });
  await h.queue.pump();
  await h.staysAt("T1");
});

test("an Orbit whose last waiting task starts as an extra leaves the line for a normal place", async () => {
  const home = temp();
  const other = await placesFor({ home, repo: "/other", max: 1 });
  other.put(["X"]);
  const h = await quietQueue([queued(1)], { home, max: 1 });
  h.m.is.cpu = 0.6;
  await h.m.pass(18_000);
  await h.queue.pump();
  expect(await h.note("T1")).toBe(SHARED);
  h.m.is.cpu = 0.1;
  await h.goesTo("T1");
  await h.finish("T1");
  other.hold([]);
  expect(other.take("Y")).toBe(true);
});

test("a places folder that can't be read stops extras and not normal tasks", async () => {
  const home = temp();
  mkdirSync(join(home, ".config/orbit"), { recursive: true });
  // A file where the folder should be.
  writeFileSync(placesDir(home), "");
  const h = await quietQueue(some(4), { home, workers: 2 });
  await h.queue.pump();
  await h.staysAt("T1", "T2");
  await h.finish("T1");
  expect(h.started).toEqual(["T1", "T2", "T3"]);
  expect(h.notices).toEqual([]);
  // It's looked at again by itself.
  rmSync(placesDir(home));
  await h.goesTo("T1", "T2", "T3", "T4");
});

test("with maxAcrossRepos set, a places folder that can't be read starts nothing, and the chat says why", async () => {
  const [home, repo] = [temp(), temp()];
  mkdirSync(join(home, ".config/orbit"), { recursive: true });
  writeFileSync(placesDir(home), "");
  const h = await queueOf(some(1), { repo, places: await placesFor({ home, repo, max: 1 }) });
  expect(await h.queue.pump("T1")).toBe(false);
  expect(h.started).toEqual([]);
  expect(h.notices[0]).toStartWith("Orbit couldn't start queued tasks: ");
});

// Places shared with other Orbits.

/** A queue that shares places in this home folder. Its own limit is 3, and the shared one 1, unless o says. */
async function sharing(
  home: string,
  tasks: Task[],
  o: { max?: number; workers?: number; repo?: string; owner?: number } = {},
) {
  const repo = o.repo ?? temp();
  const places = await placesFor({ home, repo, max: o.max ?? 1, owner: o.owner });
  const h = await queueOf(tasks, { repo, places, workers: o.workers ?? 3 });
  return { ...h, places };
}

test("a task over the shared limit says so, and starts once another Orbit gives a place back", async () => {
  const home = temp();
  const a = await sharing(home, some(1));
  const b = await sharing(home, some(1));
  await a.queue.pump();
  await b.queue.pump();
  expect(b.started).toEqual([]);
  expect(await b.note("T1")).toBe(SHARED);
  await a.finish("T1");
  await b.starts("T1");
});

test("this Orbit's own limit still holds, with its own note, and leaves the other places to other repos", async () => {
  const home = temp();
  const a = await sharing(home, some(2), { max: 2, workers: 1 });
  const b = await sharing(home, some(1), { max: 2 });
  await a.queue.pump();
  expect(await a.note("T2")).toBe("Waiting for a free worker. 1 are busy.");
  await b.queue.pump();
  expect(b.started).toEqual(["T1"]);
});

/** One Orbit has the only place, a second is in line for it, and a third is behind that one. */
async function inLine() {
  const home = temp();
  const [a, b, c] = [await sharing(home, some(1)), await sharing(home, some(1)), await sharing(home, some(1))];
  for (const h of [a, b, c]) await h.queue.pump();
  expect([await b.note("T1"), await c.note("T1")]).toEqual([SHARED, SHARED]);
  return { a, b, c };
}

test("an Orbit in line whose tasks can't start any more lets the next one go", async () => {
  const { a, b, c } = await inLine();
  halt(b.repo);
  await a.finish("T1");
  await c.starts("T1");
  expect(await b.note("T1")).toBe(HALTED);
});

test("a drain leaves the line and starts nothing, and pump starts the queue again once it's cancelled", async () => {
  const { a, b, c } = await inLine();
  b.queue.drain();
  void b.reload.drain();
  await a.finish("T1");
  await c.starts("T1");
  await c.finish("T1");
  await b.queue.pump();
  expect(b.started).toEqual([]);
  b.reload.resume();
  await b.queue.pump();
  expect(b.started).toEqual(["T1"]);
});

test("a handover starts nothing and keeps this Orbit's spot in line", async () => {
  const { a, b, c } = await inLine();
  b.queue.handOver();
  void b.reload.handOver();
  await b.queue.pump();
  await a.finish("T1");
  // Longer than the wait between two looks for a place.
  await Bun.sleep(1_200);
  expect([b.started, c.started]).toEqual([[], []]);
  expect(await b.places.free()).toBe(true);
  expect(await c.places.free()).toBe(false);
});

test("through a reload tasks keep their places, and the first pass after the restore gives back those not running", async () => {
  const [home, repo] = [temp(), temp()];
  // The parent's pid stands for the supervisor's, which a reload keeps.
  const old = await sharing(home, some(2), { repo, max: 2, owner: process.ppid });
  await old.queue.pump();
  old.queue.handOver();
  void old.reload.handOver();
  old.places.close(true);
  const other = await sharing(home, some(1), { max: 2 });
  await other.queue.pump();
  expect(other.started).toEqual([]);

  // T1's session outlived the reload. T2 was dropped meanwhile. The limit is lower now, and T1 still carries on.
  await old.store.save({ ...(await old.store.load("T2"))!, status: "dropped" });
  const next = await sharing(home, [], { repo, max: 1, owner: process.ppid });
  await next.store.save(queued(3));
  await next.queue.whileHeld(async () => {
    next.queue.takeBackSlots(["T1"]);
    expect(next.places.has("T2")).toBe(true);
  });
  await next.queue.pump();
  expect([next.places.has("T1"), next.places.has("T2")]).toEqual([true, false]);
  expect(await next.note("T3")).toBe(SHARED);
  await other.starts("T1");
});

// Whether the run is idle.

test("the run is idle once nothing can start, and a halt keeps the news", async () => {
  const h = await queueOf(some(1));
  await h.queue.pump();
  h.store.addIdleWake({ id: "T1", what: "T1 is done" });
  halt(h.repo);
  await h.finish("T1");
  expect(h.idles()).toBe(0);
  expect(await h.queue.idleNow()).toEqual([]);
  lift(h.repo);
  await h.queue.carryOnIfFree();
  expect(h.idles()).toBe(1);
  expect(await h.queue.idleNow()).toMatchObject([{ id: "T1", what: "T1 is done" }]);
});

test("news of a task that ended while another works is discarded", async () => {
  const h = await queueOf(some(2));
  await h.queue.pump();
  h.store.addIdleWake({ id: "T1", what: "T1 is done" });
  await h.finish("T1");
  expect(h.idles()).toBe(0);
  expect(h.store.idleWake()).toEqual([]);
});
