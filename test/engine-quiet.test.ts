// Tasks an engine starts past its limits while the machine is quiet (workers.maxAcrossReposWhenQuiet, ADR 0062).
import { expect, onTestFinished, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultWorkflow, type Workflow } from "../src/config/workflow.ts";
import { halt } from "../src/halt/state.ts";
import { initLog, stopLog } from "../src/log.ts";
import { serveMcp } from "../src/mcp/server.ts";
import type { SessionMeta } from "../src/supervisor/wire.ts";
import { Engine, type LiveSession, type StageSessionOptions, type StartAgent } from "../src/tasks/engine.ts";
import { runCheck, setCheckSlots } from "../src/tasks/git.ts";
import { Places, placesDir } from "../src/tasks/places.ts";
import { TaskStore, type Task } from "../src/tasks/store.ts";
import { offline } from "./fixtures/engine.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import { fakeMachine, type FakeMachine } from "./fixtures/machine.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { pollUntil } from "./poll.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();

const temp = () => tempDir("orbit-eq-");
const queued = (i: number, over: Partial<Task> = {}): Task => ({
  id: `T${i}`,
  title: `Add ${i}`,
  stage: "build",
  status: "queued",
  owned: [`${i}.txt`],
  ...over,
});

async function repoWith(...tasks: Task[]) {
  const repo = temp();
  await initRepo(repo);
  const store = new TaskStore(repo);
  for (const t of tasks) await store.save(t);
  return repo;
}
const some = (n: number) => Array.from({ length: n }, (_, i) => queued(i + 1));

type Held = { o: StageSessionOptions; meta: SessionMeta; closed: boolean };
type Options = {
  home?: string;
  workers?: number;
  max?: number;
  ceiling?: number;
  gap?: number;
  holds?: boolean;
  startOverlappingTasks?: boolean;
  budget?: { totalTokens?: number };
  held?: Held[];
  owner?: number;
  workflow?: Partial<Workflow>;
};
/** An Orbit whose workers never end their turn. Its normal limit is 1, its ceiling 3 and there's no gap between starts, unless o says. holds: holdNewWorkWhenMachineBusy is on. */
async function orbit(repo: string, m: FakeMachine, o: Options = {}) {
  const held = o.held ?? [];
  const session = (h: Held) => ({
    prompt: () => new Promise<void>(() => {}),
    async cancel() {},
    close() {
      h.closed = true;
    },
    setMeta(meta: SessionMeta) {
      h.meta = meta;
    },
  });
  const start: StartAgent = async (s: StageSessionOptions) => {
    const h = { o: s, meta: s.meta!, closed: false };
    held.push(h);
    return session(h);
  };
  const store = new TaskStore(repo);
  const home = o.home ?? temp();
  const places = await Places.open({
    home,
    repo,
    max: o.max,
    maxAcrossReposWhenQuiet: o.ceiling ?? 3,
    startGap: o.gap ?? 0,
    owner: o.owner,
  });
  const notices: string[] = [];
  const engine = new Engine(
    repo,
    withStages({ ...defaultWorkflow, ...o.workflow }),
    store,
    start,
    { task: () => {}, card: () => {}, feed: () => {}, notice: (n) => notices.push(n) },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    {
      workers: o.workers ?? 1,
      startOverlappingTasks: o.startOverlappingTasks,
      budget: o.budget,
      places,
      quiet: m.machine,
      machine: o.holds ? m.machine : undefined,
    },
    offline,
  );
  const server = serveMcp(engine, store);
  onTestFinished(() => {
    engine.closeAll();
    places.close();
    server.stop();
    setCheckSlots(1);
  });
  const working = async () => (await store.list()).filter((t) => t.status === "working").map((t) => t.id);
  const works = (...ids: string[]) => pollUntil(async () => (await working()).join() === ids.join(), 10_000);
  /** Nothing more starts, however long the machine reads as it does now. */
  const staysAt = async (...ids: string[]) => {
    await m.pass(90_000);
    await Bun.sleep(100);
    await engine.pump();
    expect(await working()).toEqual(ids);
  };
  /** Reads the machine until these are the ones working. */
  const goesTo = (...ids: string[]) =>
    pollUntil(async () => {
      await m.pass(3_000);
      return (await working()).join() === ids.join();
    }, 10_000);
  const note = async (id: string) => (await store.load(id))?.note;
  const live = (): LiveSession[] =>
    held
      .filter((h) => !h.closed)
      .map((h) => ({ meta: h.meta, attach: () => ({ session: session(h), turn: new Promise<void>(() => {}) }) }));
  const turning = (n: number) =>
    pollUntil(
      () => held.filter((h) => !h.closed && !!store.state(h.meta.task!).seats?.[h.meta.label]?.turn).length === n,
    );
  return { engine, store, home, places, held, notices, working, works, staysAt, goesTo, note, live, turning };
}

for (const max of [undefined, 1])
  for (const holds of [false, true]) {
    test(`once the machine goes quiet, tasks start by themselves up to the ceiling, with maxAcrossRepos ${max ?? "unset"} and holdNewWorkWhenMachineBusy ${holds ? "on" : "off"}`, async () => {
      const m = fakeMachine({ cpu: 0.6 });
      const h = await orbit(await repoWith(...some(5)), m, { max, workers: max ? 3 : 1, holds });
      await h.engine.resume();
      await h.staysAt("T1");
      m.is.cpu = 0.1;
      await h.goesTo("T1", "T2", "T3");
      await h.staysAt("T1", "T2", "T3");
      expect(await h.note("T4")).toBe("Waiting for a free worker. 3 are busy.");
      expect(await h.note("T5")).toBe("Waiting for a free worker. 3 are busy.");
    });
  }

test("when the machine gets busy the extras carry on, and nothing starts until the count is under the normal limit", async () => {
  const m = fakeMachine();
  await m.goQuiet();
  const h = await orbit(await repoWith(...some(5)), m);
  await h.engine.resume();
  await h.goesTo("T1", "T2", "T3");
  await h.turning(3);
  m.is.cpu = 1;
  await m.pass(18_000);
  await h.engine.dropTask("T1", "Not needed");
  await h.staysAt("T2", "T3");
  expect(await h.note("T4")).toBe("Waiting for a free worker. 2 are busy.");
  await h.engine.dropTask("T2", "Not needed");
  await h.staysAt("T3");
  expect(h.held.filter((s) => !s.closed).map((s) => s.meta.task)).toEqual(["T3"]);
  await h.engine.dropTask("T3", "Not needed");
  await h.works("T4");
});

test("each extra is logged with the readings that allowed it, and a normal start isn't", async () => {
  const m = fakeMachine();
  await m.goQuiet();
  const repo = await repoWith(...some(2));
  const h = await orbit(repo, m);
  const log = join(temp(), "log.jsonl");
  initLog(repo, {}, log);
  onTestFinished(() => stopLog());
  await h.engine.resume();
  await h.goesTo("T1", "T2");
  stopLog();
  const extra = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((l) => l.event === "extra_start");
  expect(extra).toMatchObject([
    { src: "engine", task: "T2", cpu: expect.closeTo(0.1), memory: { kind: "level", value: 1, available: 70 } },
  ]);
});

test("an extra still waits for its after tasks and its paths, and goes in order", async () => {
  const m = fakeMachine();
  await m.goQuiet();
  const h = await orbit(
    await repoWith(
      queued(1),
      queued(2, { after: ["T1"] }),
      queued(3, { owned: ["1.txt"] }),
      queued(4),
      queued(5, { priority: 1, owned: ["5.txt"] }),
    ),
    m,
    { ceiling: 9 },
  );
  // T5 is first, then T1 as an extra.
  await h.engine.resume();
  await h.goesTo("T1", "T4", "T5");
  await h.staysAt("T1", "T4", "T5");
});

test("tasks put first that share paths go in order, as extras", async () => {
  const m = fakeMachine();
  await m.goQuiet();
  const h = await orbit(
    await repoWith(
      queued(1, { priority: 3 }),
      queued(2, { priority: 2, owned: ["shared.txt"] }),
      queued(3, { priority: 1, owned: ["shared.txt"] }),
    ),
    m,
  );
  await h.engine.resume();
  await h.goesTo("T1", "T2");
  await h.staysAt("T1", "T2");
});

test("with startOverlappingTasks, an extra that shares paths starts after those that don't", async () => {
  const m = fakeMachine();
  await m.goQuiet();
  const h = await orbit(await repoWith(queued(1), queued(2, { owned: ["1.txt"] }), queued(3)), m, {
    startOverlappingTasks: true,
  });
  await h.engine.resume();
  await h.works("T1", "T3");
  await h.goesTo("T1", "T2", "T3");
});

test("no extra starts under a halt or a spent run budget", async () => {
  const m = fakeMachine();
  await m.goQuiet();
  const h = await orbit(await repoWith(...some(2)), m, { workers: 0 });
  halt((h.engine as unknown as { repo: string }).repo);
  await h.engine.resume();
  await h.staysAt();
  const spent = await orbit(await repoWith(...some(2)), m, { workers: 0, budget: { totalTokens: 0 } });
  await spent.engine.resume();
  await spent.staysAt();
});

test("an extra whose model has a usage limit on record waits for it, the next task goes, and it starts by itself once it's over", async () => {
  const m = fakeMachine();
  await m.goQuiet();
  const h = await orbit(await repoWith(...some(3)), m);
  h.store.patchModels("T2", (t) => {
    t.picks = { build: { agent: "claude", model: "opus" } };
  });
  h.store.saveLimit({ agent: "claude", model: "opus" }, Date.now() + 3_000);
  await h.engine.resume();
  await h.works("T1", "T3");
  await m.pass(9_000);
  expect(await h.working()).toEqual(["T1", "T3"]);
  await h.works("T1", "T2", "T3");
});

test("with a research stage, it's that stage's model whose usage limit holds an extra, until the report is written", async () => {
  const m = fakeMachine();
  await m.goQuiet();
  const [research, build] = [
    { agent: "claude" as const, model: "haiku", checks: [] },
    { agent: "claude" as const, model: "opus" },
  ];
  const at = async (limited: { agent: "claude"; model: string }, written: boolean) => {
    const h = await orbit(await repoWith(...some(1)), m, { workers: 0, workflow: { research, implement: build } });
    if (written) await h.store.write("T1", "research.md", "Found it.");
    h.store.saveLimit(limited, Date.now() + 3_600_000);
    await h.engine.resume();
    return h;
  };
  await (await at(research, false)).staysAt();
  await (await at(build, false)).works("T1");
  await (await at(build, true)).staysAt();
  await (await at(research, true)).works("T1");
});

test("a worker due to fix review findings is held by its own model's usage limit, not the reviewer's", async () => {
  const m = fakeMachine();
  await m.goQuiet();
  const at = async (model: string) => {
    const h = await orbit(await repoWith(queued(1, { step: "review" })), m, {
      workers: 0,
      workflow: { implement: { agent: "claude", model: "opus" }, reviewers: [{ agent: "claude", model: "haiku" }] },
    });
    h.store.setNextJob("T1", { job: { fix: "Fix it.", then: "review" }, waited: true });
    h.store.saveLimit({ agent: "claude", model }, Date.now() + 3_600_000);
    await h.engine.resume();
    return h;
  };
  await (await at("opus")).staysAt();
  const h = await at("haiku");
  await pollUntil(async () => (await h.store.load("T1"))!.status !== "queued");
});

test("a failed reading stops extras, and the normal limit works as usual", async () => {
  const m = fakeMachine();
  m.is.memory = async () => {
    throw new Error("gone");
  };
  const h = await orbit(await repoWith(...some(3)), m);
  await h.engine.resume();
  await h.staysAt("T1");
  await h.engine.dropTask("T1", "Not needed");
  await h.works("T2");
});

test("holdNewWorkWhenMachineBusy's forced start doesn't start an extra", async () => {
  const m = fakeMachine();
  await m.lowMemory();
  const h = await orbit(await repoWith(...some(3)), m, { holds: true });
  await h.engine.resume();
  await m.pass(5 * 60_000);
  await h.works("T1");
  await m.pass(6 * 60_000);
  await h.staysAt("T1");
});

test("no extra starts for a while after a start in any Orbit, and a reload doesn't cut that short", async () => {
  const m = fakeMachine();
  await m.goQuiet();
  const [home, repo] = [temp(), await repoWith(...some(2))];
  const other = await orbit(await repoWith(...some(2)), m, { home, gap: 60_000 });
  // The parent's pid stands for the supervisor's, which a reload keeps.
  const old = await orbit(repo, m, { home, gap: 60_000, owner: process.ppid });
  await old.engine.resume();
  await old.works("T1");
  await other.engine.resume();
  await other.staysAt("T1");
  await old.staysAt("T1");
  // Only the reloaded Orbit's own start is left to count.
  other.engine.closeAll();
  other.places.close();
  await old.turning(1);
  await old.engine.handOver();
  await old.engine.park();
  old.places.close(true);
  const next = await orbit(repo, m, { home, gap: 60_000, held: old.held, owner: process.ppid });
  await next.engine.resume(next.live());
  await next.staysAt("T1");
});

test("an Orbit whose last waiting task starts as an extra leaves the line for a normal place", async () => {
  const m = fakeMachine({ cpu: 0.6 });
  const home = temp();
  const other = await Places.open({ home, repo: "/other", max: 1 });
  onTestFinished(() => other.close());
  other.put(["X"]);
  const h = await orbit(await repoWith(queued(1)), m, { home, max: 1 });
  await h.engine.resume();
  expect(await h.note("T1")).toContain("shared by your open Orbits");
  other.hold([]);
  other.put(["X"]);
  m.is.cpu = 0.1;
  await h.goesTo("T1");
  await h.engine.dropTask("T1", "Not needed");
  other.hold([]);
  await pollUntil(() => other.take("Y"));
});

test("on its own it doesn't share check slots, and maxAcrossRepos still does", async () => {
  const m = fakeMachine();
  const dir = temp();
  for (const max of [undefined, 5]) {
    const h = await orbit(await repoWith(), m, { max });
    const other = await Places.open({ home: h.home, repo: "/other", max: 5 });
    expect(other.takeCheck("theirs", 1)).toBe(true);
    const mine = runCheck(dir, "true").then(() => "ran");
    expect(await Promise.race([mine, Bun.sleep(max ? 700 : 10_000).then(() => "waits")])).toBe(max ? "waits" : "ran");
    other.close();
    await mine;
  }
});

test("on its own, a places folder that can't be used stops extras and not normal tasks", async () => {
  const m = fakeMachine();
  await m.goQuiet();
  const home = temp();
  mkdirSync(join(home, ".config/orbit"), { recursive: true });
  // A file where the folder should be.
  writeFileSync(placesDir(home), "");
  const h = await orbit(await repoWith(...some(4)), m, { home, workers: 2 });
  await h.engine.resume();
  await h.works("T1", "T2");
  await h.staysAt("T1", "T2");
  await h.engine.dropTask("T1", "Not needed");
  await h.works("T2", "T3");
  expect(h.notices.filter((n) => n.includes("couldn't start queued tasks"))).toEqual([]);
  // It's looked at again by itself.
  rmSync(placesDir(home));
  await h.goesTo("T2", "T3", "T4");
});
