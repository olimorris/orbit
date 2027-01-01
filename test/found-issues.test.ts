import { afterAll, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Autonomy } from "../src/config/autonomy.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { serveMcp } from "../src/mcp/server.ts";
import type { Forge } from "../src/merge/forge.ts";
import { Engine, type Card, type Listener, type StartAgent } from "../src/tasks/engine.ts";
import {
  markIssuesShown,
  recordedIssuesText,
  recordIssues,
  unsentIssuesText,
  unshownIssues,
} from "../src/tasks/results/found-issues.ts";
import { DECIDES, Moves, type Said } from "../src/tasks/moves.ts";
import type { StageEvent } from "../src/tasks/results/stage-tools.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { callTool, specMarkdown, verdictArgs } from "./fixtures/stage.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const servers: { stop(): void }[] = [];
const dirs: string[] = [];
afterAll(async () => {
  for (const s of servers) s.stop();
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
function tmp() {
  const dir = tempDir("orbit-found-");
  dirs.push(dir);
  return dir;
}

const parser = { file: "src/parse.ts", problem: "It drops the last line when the file has no newline at the end." };
const clock = { file: "src/clock.ts", problem: "Midnight shows as 24:00." };
/** How many times a text names each of the two issues. */
const named = (text: string) =>
  [parser, clock].map(({ file, problem }) => text.split(`- ${file}: ${problem}`).length - 1);

test("an issue is the same whatever its case and whitespace, and is kept once in its first words", () => {
  const store = new TaskStore(tmp());
  recordIssues(store, "T1", [parser, { ...parser }]);
  recordIssues(store, "T1", [
    { file: "SRC/parse.ts", problem: parser.problem.toUpperCase().replaceAll(" ", "  ") },
    { file: "src/other.ts", problem: parser.problem },
    { file: parser.file, problem: clock.problem },
  ]);
  recordIssues(store, "T1", undefined);
  expect(store.foundIssues("T1")).toEqual([
    parser,
    { file: "src/other.ts", problem: parser.problem },
    { file: parser.file, problem: clock.problem },
  ]);
  expect(store.foundIssues("T2")).toEqual([]);
});

test("an issue found after the others were shown is the only one left to show", () => {
  const store = new TaskStore(tmp());
  recordIssues(store, "T1", [parser]);
  expect(unshownIssues(store, "T1")).toEqual([parser]);
  markIssuesShown(store, "T1");
  recordIssues(store, "T1", [parser, clock]);
  expect(unshownIssues(store, "T1")).toEqual([clock]);
});

test("with no issues there's nothing to tell the orchestrator or a new worker", () => {
  const store = new TaskStore(tmp());
  expect(unsentIssuesText(store, { id: "T1" })).toBeUndefined();
  expect(recordedIssuesText(store, "T1")).toBeUndefined();
});

// A task's news, from Moves alone.

type Update = { text: string; wake: boolean };
function movesOn(repo: string, level: Autonomy = "balanced") {
  const store = new TaskStore(repo);
  const updates: Update[] = [];
  const on: Listener = {
    task: () => {},
    card: () => {},
    feed: () => {},
    notice: () => {},
    update: (text, wake) => updates.push({ text, wake: !!wake }),
  };
  const moves = new Moves({ repo, store, on, forge: {} as Forge, cleanUp: async () => {}, level: () => level });
  return { store, moves, updates };
}
async function savedTask(store: TaskStore): Promise<Task> {
  const task: Task = { id: "T1", title: "Add a", stage: "build", status: "working", owned: ["a.txt"] };
  await store.save(task);
  return task;
}

const gate = { checks: [], reasons: [] };
const said: Said = { notice: "n", news: "NEWS" };
const ask = { text: "Turn it off?" };
const endings: [name: string, wakes: boolean, run: (moves: Moves, task: Task) => Promise<unknown>][] = [
  ["is blocked", true, (m, t) => m.block(t, "No disk")],
  ["is blocked while nobody is woken", false, (m, t) => m.block(t, "No disk", { wake: false })],
  ["needs the user", true, (m, t) => m.needsYou(t, "build", "Checks fail", "why", "NEWS")],
  ["waits for an approval", true, (m, t) => m.awaitApproval(t, { stage: "build", result: "r" })],
  ["asks about the sandbox", false, (m, t) => m.askSandbox(t, { stage: "build", status: "blocked", note: "x", ask })],
  ["is held", true, (m, t) => m.hold(t, { note: "risk", gate, text: "t", news: "NEWS" })],
  ["merges", false, (m, t) => m.done(t, "Merged.", said)],
  ["is dropped by the user", false, (m, t) => m.drop(t, "You dropped it.", said)],
  ["is dropped by the orchestrator", false, (m, t) => m.drop(t, "The orchestrator dropped it.", { notice: "n" })],
];
for (const [name, wakes, run] of endings)
  test(`a task that ${name} sends its issues with that news, and wakes the orchestrator only if the news does`, async () => {
    const h = movesOn(tmp());
    const task = await savedTask(h.store);
    recordIssues(h.store, "T1", [parser, clock]);
    await run(h.moves, task);
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]!.wake).toBe(wakes);
    expect(h.updates[0]!.text).toContain("T1's worker found these issues outside the task and didn't fix them:");
    expect(named(h.updates[0]!.text)).toEqual([1, 1]);
  });

test("a task the orchestrator drops with no issues sends nothing, as before", async () => {
  const h = movesOn(tmp());
  await h.moves.drop(await savedTask(h.store), "The orchestrator dropped it.", { notice: "n" });
  expect(h.updates).toEqual([]);
});

test("at hands-off a stop the orchestrator decides first carries the issues too", async () => {
  const h = movesOn(tmp(), "hands-off");
  const task = await savedTask(h.store);
  recordIssues(h.store, "T1", [parser]);
  await h.moves.block(task, "No disk");
  expect(h.updates[0]!.text).toContain(DECIDES);
  expect(named(h.updates[0]!.text)).toEqual([1, 0]);
});

test("a second stop sends only what's new, and so does a new Orbit on the same folder", async () => {
  const repo = tmp();
  const first = movesOn(repo);
  const task = await savedTask(first.store);
  recordIssues(first.store, "T1", [parser]);
  await first.moves.block(task, "No disk");
  await first.moves.change(task, { status: "working" });
  await first.moves.block(task, "No net");
  expect(first.updates.map((u) => named(u.text))).toEqual([
    [1, 0],
    [0, 0],
  ]);
  recordIssues(first.store, "T1", [parser, clock]);

  const second = movesOn(repo);
  await second.moves.change(task, { status: "working" });
  await second.moves.done(task, "Merged.", said);
  expect(second.updates.map((u) => named(u.text))).toEqual([[0, 1]]);
});

test("a stop that Orbit tells nobody of, as while it closes, leaves the issues for the next news", async () => {
  const repo = tmp();
  const closing = movesOn(repo);
  const task = await savedTask(closing.store);
  recordIssues(closing.store, "T1", [parser]);
  await closing.moves.block(task, "Closing", { quiet: true });
  expect(closing.updates).toEqual([]);
  const next = movesOn(repo);
  await next.moves.drop(task, "You dropped it.", said);
  expect(next.updates.map((u) => named(u.text))).toEqual([[1, 0]]);
});

// The whole path, with fake agents: the worker hands in, the checks run, and the task stops or ends.

/** What the fake worker does in each of its turns, in order across its sessions. */
type Turn = (worker: { call: typeof submit; write: (text: string) => Promise<unknown> }) => Promise<unknown>;
const submit = (_args: object, _tool?: string): Promise<{ text: string; isError: boolean }> => {
  throw new Error("each worker has its own");
};

async function newRepo() {
  const repo = tmp();
  await initRepo(repo);
  return repo;
}

/** An Orbit on this repo. Its check fails while a.txt says BAD. */
function orbitOn(repo: string, turns: Turn[]) {
  const store = new TaskStore(repo);
  const updates: string[] = [];
  const reports: StageEvent[] = [];
  const cards: Card[] = [];
  const tasks = new Map<string, Task>();
  /** The instructions of each worker session, and every prompt a reviewer got. */
  const workers: string[] = [];
  const reviewed: string[] = [];
  const agents: StartAgent = async (o) => {
    const instructions = o.instructions ?? "";
    if (instructions.includes("You are a worker")) workers.push(instructions);
    return {
      async prompt(text) {
        if (instructions.includes("You are a spec agent"))
          await callTool(o, "submit_spec", { markdown: specMarkdown(["a.txt"]) });
        else if (instructions.includes("You are a reviewer")) {
          reviewed.push(instructions + text);
          await callTool(o, "submit_verdict", verdictArgs());
        } else
          await turns.shift()!({
            call: (args, tool = "submit_build") => callTool(o, tool, args),
            write: (text) => Bun.write(join(o.cwd, "a.txt"), text),
          });
        o.onEvent({ kind: "done", stopReason: "end_turn" });
      },
      async cancel() {},
      close() {},
    };
  };
  const engine = new Engine(
    repo,
    withStages({
      ...defaultWorkflow,
      spec: { ...defaultWorkflow.spec, advance: "auto" },
      done: { ...defaultWorkflow.done, checks: ["! grep -qs BAD a.txt"] },
      reviewers: [{ agent: "claude" }],
    }),
    store,
    agents,
    {
      task: (t) => tasks.set(t.id, structuredClone(t)),
      card: (c) => cards.push(c),
      report: (_id, event) => reports.push(event),
      update: (text) => updates.push(text),
      feed: () => {},
      notice: () => {},
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: 1 },
  );
  servers.push(serveMcp(engine, store));
  const until = async (isTrue: () => boolean) => {
    const end = Date.now() + 20_000;
    while (!isTrue() && Date.now() < end) await Bun.sleep(25);
    expect(isTrue()).toBe(true);
  };
  return {
    engine,
    store,
    updates,
    workers,
    reviewed,
    cards,
    until,
    create: () => engine.createTask({ title: "Add a", brief: "Add a", owned: ["a.txt"] }),
    status: (status: Task["status"]) => until(() => tasks.get("T1")?.status === status),
    /** How often the updates so far name each issue. */
    sent: () => named(updates.join("\n")),
    /** The issues on each build summary in the thread. */
    shown: () =>
      reports.flatMap((e) => (e.kind === "result" && e.role === "implement" ? [e.foundIssues ?? "none"] : [])),
  };
}

test("an issue handed in again in a fix round is shown and sent once, and reviewers and build.md don't have it", async () => {
  const orbit = orbitOn(await newRepo(), [
    async ({ call, write }) => {
      await write("BAD");
      await call({ summary: "First.", foundIssues: [parser] });
    },
    async ({ call, write }) => {
      await write("good");
      await call({ summary: "Second.", foundIssues: [{ ...parser, file: "SRC/parse.ts" }, clock] });
    },
  ]);
  await orbit.create();
  await orbit.status("done");
  expect(orbit.shown()).toEqual([[parser], [clock]]);
  expect(orbit.sent()).toEqual([1, 1]);
  expect(await orbit.store.read("T1", "build.md")).toBe("Second.");
  expect(orbit.reviewed.length).toBeGreaterThan(0);
  expect(orbit.reviewed.join("\n")).not.toContain("src/parse.ts");
});

test("a second hand-in in the same turn that leaves an issue out doesn't lose it", async () => {
  const orbit = orbitOn(await newRepo(), [
    async ({ call, write }) => {
      await write("good");
      await call({ summary: "First.", foundIssues: [parser] });
      await call({ summary: "Second." });
    },
  ]);
  await orbit.create();
  await orbit.status("done");
  expect(orbit.shown()).toEqual([[parser]]);
  expect(orbit.sent()).toEqual([1, 0]);
});

test("a hand-in with no issues, or an empty list, has none on its summary and adds nothing to the news", async () => {
  const orbit = orbitOn(await newRepo(), [
    async ({ call, write }) => {
      await write("BAD");
      await call({ summary: "First.", foundIssues: [] });
    },
    async ({ call, write }) => {
      await write("good");
      await call({ summary: "Second." });
    },
  ]);
  await orbit.create();
  await orbit.status("done");
  expect(orbit.shown()).toEqual(["none", "none"]);
  expect(orbit.updates.join("\n")).not.toContain("outside the task");
});

test("an issue that wasn't sent when Orbit restarted goes with the next news, and the new worker is told it's recorded", async () => {
  const repo = await newRepo();
  let fixing = false;
  const before = orbitOn(repo, [
    async ({ call, write }) => {
      await write("BAD");
      await call({ summary: "First.", foundIssues: [parser] });
    },
    // The fix round is still going when Orbit closes.
    () => {
      fixing = true;
      return new Promise(() => {});
    },
  ]);
  await before.create();
  await before.until(() => fixing);
  expect(before.sent()).toEqual([0, 0]);
  expect(before.workers.join("\n")).not.toContain("already recorded");
  before.engine.closeAll();

  const after = orbitOn(repo, [
    async ({ call, write }) => {
      await write("good");
      await call({ summary: "Second.", foundIssues: [parser] });
    },
  ]);
  await after.engine.resume();
  await after.status("done");
  expect(after.workers).toHaveLength(1);
  expect(after.workers[0]).toContain("## Issues already recorded");
  expect(named(after.workers[0]!)).toEqual([1, 0]);
  expect(after.shown()).toEqual(["none"]);
  expect(after.sent()).toEqual([1, 0]);
});

test("an issue that was sent before Orbit restarted isn't sent or shown again", async () => {
  const repo = await newRepo();
  const before = orbitOn(repo, [
    async ({ call, write }) => {
      await write("BAD");
      await call({ summary: "First.", foundIssues: [parser] });
    },
    ({ call }) => call({ reason: "I need b.txt" }, "report_blocked"),
  ]);
  await before.create();
  await before.status("blocked");
  await before.until(() => before.updates.length > 0);
  expect(before.sent()).toEqual([1, 0]);
  before.engine.closeAll();

  const after = orbitOn(repo, [
    async ({ call, write }) => {
      await write("good");
      await call({ summary: "Second.", foundIssues: [parser] });
    },
  ]);
  await after.engine.resume();
  await after.engine.decide(after.cards.findLast((c) => c.id.includes("-blocked-"))!.id, "approve");
  await after.status("done");
  expect(after.shown()).toEqual(["none"]);
  expect(after.sent()).toEqual([0, 0]);
});
