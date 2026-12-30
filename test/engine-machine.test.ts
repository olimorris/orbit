// The queue and checks of an engine on a machine that's short of memory or CPU (holdNewWorkWhenMachineBusy, ADR 0061).
import { expect, onTestFinished, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { halt, lift } from "../src/halt/state.ts";
import { initLog, stopLog } from "../src/log.ts";
import { serveMcp } from "../src/mcp/server.ts";
import type { SessionMeta } from "../src/supervisor/wire.ts";
import { Engine, type LiveSession, type StageSessionOptions, type StartAgent } from "../src/tasks/engine.ts";
import { setCheckSlots } from "../src/tasks/git.ts";
import { holdText } from "../src/tasks/hold-notice.ts";
import { Places, placesDir } from "../src/tasks/places.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { offline } from "./fixtures/engine.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { fakeMachine, type FakeMachine } from "./fixtures/machine.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { callTool } from "./fixtures/stage.ts";
import { pollUntil } from "./poll.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const temp = () => tempDir("orbit-em-");
const MEMORY = "Waiting for memory.",
  CPU = "Waiting for CPU.";
const queued = (i: number): Task => ({
  id: `T${i}`,
  title: `Add ${i}`,
  stage: "build",
  status: "queued",
  owned: [`${i}.txt`],
});

/** A repo with tasks already past their spec, T1 first, waiting for a worker. */
async function repoWith(tasks: number) {
  const repo = temp();
  await initRepo(repo);
  const store = new TaskStore(repo);
  for (let i = 1; i <= tasks; i++) await store.save(queued(i));
  return repo;
}

type Held = { o: StageSessionOptions; meta: SessionMeta; closed: boolean; end: () => void; turn?: Promise<void> };
/** An Orbit whose workers' turns end only when the test says. held: the sessions a supervisor kept from the one before it. */
async function orbit(
  repo: string,
  m: FakeMachine,
  o: { places?: Places; checks?: string[]; held?: Held[]; workers?: number } = {},
) {
  const held = o.held ?? [];
  const session = (h: Held) => ({
    prompt: () => {
      const turn = Promise.withResolvers<void>();
      h.end = turn.resolve;
      return (h.turn = turn.promise);
    },
    async cancel() {},
    close() {
      h.closed = true;
    },
    setMeta(meta: SessionMeta) {
      h.meta = meta;
    },
  });
  const start: StartAgent = async (s: StageSessionOptions) => {
    const h: Held = { o: s, meta: s.meta!, closed: false, end() {} };
    held.push(h);
    return session(h);
  };
  const store = new TaskStore(repo);
  /** Each task's notes as they were shown, one for each change. */
  const notes: Record<string, (string | undefined)[]> = {};
  /** What Orbit said about held work, and every other way it can reach you or the orchestrator. */
  const said: unknown[][] = [],
    woke: string[] = [];
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, done: { ...defaultWorkflow.done, checks: o.checks ?? [], checkRetries: 0 } }),
    store,
    start,
    {
      task: (t) => {
        const all = (notes[t.id] ??= []);
        if (!all.length || all.at(-1) !== t.note) all.push(t.note);
      },
      card: (c) => {
        woke.push(c.id);
      },
      feed: () => {},
      report: (id) => {
        woke.push(id);
      },
      idle: () => {
        woke.push("idle");
      },
      notice: (...args) => {
        if (args[0].includes("holdNewWorkWhenMachineBusy")) said.push(args);
      },
    },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: o.workers ?? 3, machine: m.machine, places: o.places },
    offline,
  );
  const server = serveMcp(engine, store);
  const calls: Promise<unknown>[] = [];
  /** callTool(), for a call the test may end without waiting for. */
  const call: typeof callTool = (...args) => {
    const said = callTool(...args);
    calls.push(said.catch(() => {}));
    return said;
  };
  onTestFinished(async () => {
    // A check that still waits would keep the process's only slot, and its call would fail a later test. This stops both.
    const over = engine.handOver();
    await Promise.race([Promise.all([over, ...calls]), Bun.sleep(4_000)]);
    engine.closeAll();
    server.stop();
    setCheckSlots(1);
  });
  const working = async () => (await store.list()).filter((t) => t.status === "working").map((t) => t.id);
  const works = (...ids: string[]) => pollUntil(async () => (await working()).join() === ids.join(), 10_000);
  const note = async (id: string) => (await store.load(id))?.note;
  /** The task's worker, once its turn has started. */
  const worker = async (id: string) => {
    const find = () =>
      held.find(
        (h) =>
          h.meta.task === id &&
          h.meta.role === "implement" &&
          !h.closed &&
          h.turn &&
          store.state(id).seats?.[h.meta.label]?.turn,
      );
    await pollUntil(() => !!find(), 10_000);
    return find()!;
  };
  const live = (): LiveSession[] =>
    held
      .filter((h) => !h.closed)
      .map((h) => ({
        meta: h.meta,
        attach: () => {
          h.o = { ...h.o, mcp: [{ name: "orbit", url: engine.stages.urlFor(h.meta.grant!.token) }] };
          return { session: session(h), turn: h.turn };
        },
      }));
  return { engine, store, held, call, working, works, note, notes, said, woke, worker, live };
}

/** A check that records each run outside the worktree. */
function recorded() {
  const file = join(temp(), "runs");
  return {
    check: `echo run >> ${file}`,
    runs: () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0),
  };
}

test("with memory low, queued tasks wait with a note and no place, then start by themselves once there's room", async () => {
  const home = temp();
  const repo = await repoWith(2);
  const places = await Places.open({ home, repo, max: 5 });
  onTestFinished(() => places.close());
  const m = fakeMachine();
  await m.lowMemory();
  const h = await orbit(repo, m, { places });
  await h.engine.resume();
  expect([await h.note("T1"), await h.note("T2")]).toEqual([MEMORY, MEMORY]);
  expect(h.held).toEqual([]);
  // It neither holds a shared place nor stands in line for one.
  expect(existsSync(placesDir(home))).toBe(false);
  m.level(1);
  await m.pass(30_000);
  expect(await h.working()).toEqual([]);
  await m.pass(3_000);
  await h.works("T1", "T2");
  expect([await h.note("T1"), await h.note("T2")]).toEqual([undefined, undefined]);
});

test("a held task that has another reason to wait says that one", async () => {
  const repo = await repoWith(1);
  const m = fakeMachine();
  await m.lowMemory();
  const h = await orbit(repo, m);
  await h.store.save({ ...queued(2), after: ["T1"] });
  await h.engine.resume();
  expect([await h.note("T1"), await h.note("T2")]).toEqual([MEMORY, "Waiting for T1 to finish."]);
});

test("after 5 minutes one queued task starts, the next waits 5 minutes from then, and each is logged", async () => {
  const repo = await repoWith(2);
  const log = join(temp(), "log.jsonl");
  const m = fakeMachine();
  await m.lowMemory();
  const h = await orbit(repo, m);
  initLog(repo, {}, log);
  onTestFinished(() => stopLog());
  await h.engine.resume();
  await m.pass(5 * 60_000 - 3_000);
  expect(await h.working()).toEqual([]);
  await m.pass(3_000);
  await h.works("T1");
  await h.engine.pump();
  expect(await h.note("T2")).toBe(MEMORY);
  await m.pass(5 * 60_000 - 3_000);
  expect(await h.working()).toEqual(["T1"]);
  await m.pass(3_000);
  await h.works("T1", "T2");
  // Nothing is held now. A task queued a minute later waits only what's left of the 5 minutes.
  await h.engine.pump();
  await m.pass(60_000);
  await h.store.save(queued(3));
  await h.engine.pump();
  expect(await h.note("T3")).toBe(MEMORY);
  await m.pass(4 * 60_000 - 3_000);
  expect(await h.working()).toEqual(["T1", "T2"]);
  await m.pass(3_000);
  await h.works("T1", "T2", "T3");
  stopLog();
  const forced = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((l) => l.event === "forced_start");
  expect(forced.map((l) => [l.src, l.task, l.what])).toEqual([
    ["engine", "T1", "memory"],
    ["engine", "T2", "memory"],
    ["engine", "T3", "memory"],
  ]);
});

test("with only CPU high, queued tasks start and the check after a hand-in waits for CPU", async () => {
  const repo = await repoWith(1);
  const { check, runs } = recorded();
  const m = fakeMachine({ cpu: 1 });
  await m.pass(18_000);
  const h = await orbit(repo, m, { checks: [check] });
  await h.engine.resume();
  const w = await h.worker("T1");
  await h.call(w.o, "submit_build", { summary: "Done." });
  w.end();
  await pollUntil(async () => (await h.note("T1")) === CPU);
  expect((await h.store.load("T1"))!.status).toBe("working");
  expect(runs()).toBe(0);
  m.is.cpu = 0;
  await m.pass(18_000);
  await m.readUntil(pollUntil(() => runs() === 1));
  expect(h.notes.T1!.filter((n) => n)).toEqual([CPU]);
  expect(await h.note("T1")).not.toBe(CPU);
});

test("a worker's run_checks waits too, with the note, which goes as the check starts", async () => {
  const repo = await repoWith(1);
  const { check, runs } = recorded();
  const m = fakeMachine();
  const h = await orbit(repo, m, { checks: [check] });
  await h.engine.resume();
  const w = await h.worker("T1");
  await m.lowMemory();
  // Its session goes on as before.
  expect(w.closed).toBe(false);
  const said = h.call(w.o, "run_checks", {});
  await pollUntil(async () => (await h.note("T1")) === MEMORY);
  expect(runs()).toBe(0);
  await m.roomy();
  expect((await m.readUntil(said)).text).toContain("passed");
  expect(await h.note("T1")).toBeUndefined();
  expect(runs()).toBe(1);
});

test("a reload during the wait leaves no note, and the task whose session outlived it goes on while memory is low", async () => {
  const repo = await repoWith(2);
  const { check, runs } = recorded();
  const m = fakeMachine();
  const old = await orbit(repo, m, { checks: [check], workers: 1 });
  await old.engine.resume();
  const w = await old.worker("T1");
  await m.lowMemory();
  const said = old.call(w.o, "run_checks", {});
  await pollUntil(async () => (await old.note("T1")) === MEMORY);
  await old.engine.handOver();
  expect(await old.note("T1")).toBeUndefined();
  expect((await said).text).toContain("Call run_checks again");
  await old.engine.park();
  expect(await old.note("T1")).toBeUndefined();

  const next = await orbit(repo, m, { checks: [check], held: old.held, workers: 2 });
  await next.engine.resume(next.live());
  expect(await next.working()).toEqual(["T1"]);
  expect(w.closed).toBe(false);
  expect(await next.note("T2")).toBe(MEMORY);
  expect(runs()).toBe(0);
});

test("after a quit during the wait, the next Orbit clears the note, with the setting on or off", async () => {
  const repo = await repoWith(0);
  const store = new TaskStore(repo);
  // At spec, so nothing queues it again.
  await store.save({ ...queued(1), stage: "spec", status: "working", note: MEMORY });
  await store.save({ ...queued(2), note: MEMORY });
  const engine = new Engine(
    repo,
    withStages(defaultWorkflow),
    store,
    async () => ({ prompt: () => new Promise<void>(() => {}), async cancel() {}, close() {} }),
    { task: () => {}, card: () => {}, feed: () => {}, notice: () => {} },
    { worker: "w", reviewer: "r", spec: "s" },
    { workers: 3 },
    offline,
  );
  const server = serveMcp(engine, store);
  onTestFinished(() => {
    engine.closeAll();
    server.stop();
  });
  await engine.resume();
  expect((await store.load("T1"))!.note).toBeUndefined();
  await pollUntil(async () => (await store.load("T2"))!.status === "working");
  expect((await store.load("T2"))!.note).toBeUndefined();
});

test("a task due to start anyway that finds every shared place taken starts as soon as one is free", async () => {
  const [home, repo] = [temp(), await repoWith(1)];
  const other = await Places.open({ home, repo: "/other", max: 1 });
  other.put(["X"]);
  const places = await Places.open({ home, repo, max: 1 });
  onTestFinished(() => {
    places.close();
    other.close();
  });
  const m = fakeMachine();
  await m.lowMemory();
  const h = await orbit(repo, m, { places });
  await h.engine.resume();
  await m.pass(5 * 60_000);
  await pollUntil(async () => ((await h.note("T1")) ?? "").includes("shared by your open Orbits"));
  other.give("X");
  await h.works("T1");
});

test("a task dropped while its run_checks waits doesn't hold up a later reload", async () => {
  const repo = await repoWith(1);
  const { check } = recorded();
  const m = fakeMachine();
  const h = await orbit(repo, m, { checks: [check] });
  await h.engine.resume();
  const w = await h.worker("T1");
  await m.lowMemory();
  void h.call(w.o, "run_checks", {}).catch(() => {});
  await pollUntil(async () => (await h.note("T1")) === MEMORY);
  await h.engine.dropTask("T1", "Not needed");
  w.end();
  expect(await h.note("T1")).not.toBe(MEMORY);
  expect(await Promise.race([h.engine.handOver().then(() => "handed over"), Bun.sleep(5_000)])).toBe("handed over");
});

test("queued tasks held for a minute are said once in the chat, forced start included, and nothing is woken or asked", async () => {
  const repo = await repoWith(2);
  const m = fakeMachine();
  await m.lowMemory();
  const h = await orbit(repo, m);
  await h.engine.resume();
  await m.pass(57_000);
  expect(h.said).toEqual([]);
  await m.pass(3_000);
  // No tone, because nothing has failed.
  expect(h.said).toEqual([[holdText("memory", ["T1", "T2"], [])]]);
  expect(h.woke).toEqual([]);
  expect(h.held).toEqual([]);
  await m.pass(4 * 60_000);
  await h.works("T1");
  await h.engine.pump();
  await m.pass(2 * 60_000);
  expect(await h.note("T2")).toBe(MEMORY);
  expect(h.said).toHaveLength(1);
});

test("a check held for a minute is said in the chat, with what it waits for", async () => {
  const repo = await repoWith(1);
  const { check, runs } = recorded();
  const m = fakeMachine();
  const h = await orbit(repo, m, { checks: [check] });
  await h.engine.resume();
  const w = await h.worker("T1");
  m.is.cpu = 1;
  await m.pass(18_000);
  const ran = h.call(w.o, "run_checks", {});
  await pollUntil(async () => (await h.note("T1")) === CPU);
  await m.pass(57_000);
  expect(h.said).toEqual([]);
  await m.pass(3_000);
  expect(h.said).toEqual([[holdText("CPU", [], ["T1"])]]);
  expect(runs()).toBe(0);
  await m.roomy();
  expect((await m.readUntil(ran)).text).toContain("passed");
  expect(h.said).toHaveLength(1);
});

test("a held task that's dropped, or held back by a halt, isn't said to be waiting for memory", async () => {
  const repo = await repoWith(2);
  const m = fakeMachine();
  await m.lowMemory();
  const h = await orbit(repo, m);
  await h.engine.resume();
  await h.engine.dropTask("T1", "Not needed");
  await h.engine.pump();
  halt(repo);
  await m.pass(2 * 60_000);
  expect(h.said).toEqual([]);
  lift(repo);
  await h.engine.pump();
  await m.pass(63_000);
  expect(h.said).toEqual([[holdText("memory", ["T2"], [])]]);
});
