// The queue with workers.maxAcrossRepos set (ADR 0060): Orbits in different repos that share one limit.
import { afterAll, expect, onTestFinished, test } from "bun:test";
import { $ } from "bun";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { halt } from "../src/halt/state.ts";
import { serveMcp } from "../src/mcp/server.ts";
import type { SessionMeta } from "../src/supervisor/wire.ts";
import { Engine, type LiveSession, type StageSessionOptions, type StartAgent } from "../src/tasks/engine.ts";
import { Places } from "../src/tasks/places.ts";
import { TaskStore } from "../src/tasks/store.ts";
import { offline } from "./fixtures/engine.ts";
import { withStages } from "./fixtures/lifecycle.ts";
import type { OrbitOptions } from "./fixtures/orbit.ts";
import { skipOriginCheck } from "./fixtures/origin.ts";
import { pollUntil } from "./poll.ts";
import { initRepo } from "./repo.ts";
import { tempDir } from "./temp.ts";

skipOriginCheck();
const servers: { stop(): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop();
});

const temp = () => tempDir("orbit-ep-");
const NOTE = "Waiting for the limit shared by your open Orbits. It lets 1 task run at once.";

/** A repo with tasks already past their spec, T1 first, waiting for a worker. */
async function repoWith(tasks: number) {
  const repo = temp();
  await initRepo(repo);
  const github = "https://github.com/o/r.git";
  await $`git remote add origin ${github} && git config url.${join(repo, ".git")}.insteadOf ${github}`.cwd(repo);
  const store = new TaskStore(repo);
  for (let i = 1; i <= tasks; i++)
    await store.save({ id: `T${i}`, title: `Add ${i}`, stage: "build", status: "queued", owned: [`${i}.txt`] });
  return repo;
}

type Held = { o: StageSessionOptions; meta: SessionMeta; closed: boolean };
/** An Orbit whose workers never end their turn. held: the sessions a supervisor kept from the one before it. */
async function orbit(
  home: string,
  repo: string,
  o: { max?: number; workers?: number; held?: Held[]; owner?: number } = {},
) {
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
  const notices: string[] = [];
  const places = await Places.open({ home, repo, max: o.max ?? 1, owner: o.owner });
  const engine = new Engine(
    repo,
    withStages(defaultWorkflow),
    store,
    start,
    { task: () => {}, card: () => {}, feed: () => {}, notice: (n) => notices.push(n) },
    { worker: "You are a worker", reviewer: "You are a reviewer", spec: "You are a spec agent" },
    { workers: o.workers ?? 3, places },
    offline,
  );
  servers.push(serveMcp(engine, store));
  onTestFinished(() => {
    engine.closeAll();
    places.close();
  });
  const live = (): LiveSession[] =>
    held
      .filter((h) => !h.closed)
      .map((h) => ({ meta: h.meta, attach: () => ({ session: session(h), turn: new Promise<void>(() => {}) }) }));
  /** Waits until these tasks are the ones working. */
  const works = (...ids: string[]) => pollUntil(async () => (await working()).join() === ids.join(), 5_000);
  const working = async () => (await store.list()).filter((t) => t.status === "working").map((t) => t.id);
  const note = async (id: string) => {
    const t = await store.load(id);
    return t?.status === "queued" ? t.note : `it's ${t?.status}`;
  };
  /** Every worker's turn has started, so a handover finds it part way through. */
  const turning = (n: number) =>
    pollUntil(
      () =>
        held.filter((h) => !h.closed).length === n &&
        held.every((h) => h.closed || !!store.state(h.meta.task!).seats?.[h.meta.label]?.turn),
    );
  return { engine, store, notices, places, held, live, working, works, note, turning };
}

test("Orbits in separate processes never run more tasks than the shared limit, nor two checks at once", async () => {
  const [home, shared] = [temp(), temp()];
  const [go, order] = [join(shared, "go"), join(shared, "order")];
  const repos = await Promise.all([repoWith(2), repoWith(2), repoWith(2)]);
  const all = repos.map((repo, i) => {
    const options: OrbitOptions = { home, repo, name: "abc"[i]!, max: 2, workers: i ? 3 : 1, together: 2, go, order };
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/orbit.ts"), JSON.stringify(options)], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    });
    onTestFinished(() => p.kill("SIGKILL"));
    return p;
  });
  for (const p of all) await p.stdout.getReader().read();
  writeFileSync(go, "");
  expect(await Promise.all(all.map((p) => p.exited))).toEqual([0, 0, 0]);
  const lines = readFileSync(order, "utf8").trim().split("\n");
  const most = (what: string) =>
    lines
      .filter((l) => l.slice(1).startsWith(what))
      .reduce(
        (a, l) => {
          const now = a.now + (l[0] === "+" ? 1 : -1);
          return { now, most: Math.max(a.most, now) };
        },
        { now: 0, most: 0 },
      ).most;
  expect(lines.filter((l) => l.startsWith("+task"))).toHaveLength(6);
  expect(most("task")).toBe(2);
  expect(most("task a")).toBe(1);
  expect(lines.filter((l) => l.startsWith("+check")).length).toBeGreaterThanOrEqual(6);
  expect(most("check")).toBe(1);
});

// With workers at 0, every task starts as an extra, so the ceiling is the only limit.
for (const [what, max, workers] of [
  ["set", 2, 3],
  ["unset", undefined, 0],
] as const) {
  test(`with workers.maxAcrossRepos ${what}, extra tasks of Orbits in separate processes never go past the ceiling`, async () => {
    const [home, shared] = [temp(), temp()];
    const [go, order] = [join(shared, "go"), join(shared, "order")];
    const repos = await Promise.all([repoWith(3), repoWith(3), repoWith(3)]);
    const all = repos.map((repo, i) => {
      const options: OrbitOptions = {
        home,
        repo,
        name: "abc"[i]!,
        max,
        maxAcrossReposWhenQuiet: 3,
        workers,
        together: 3,
        go,
        order,
      };
      const p = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/orbit.ts"), JSON.stringify(options)], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
      });
      onTestFinished(() => p.kill("SIGKILL"));
      return p;
    });
    for (const p of all) await p.stdout.getReader().read();
    writeFileSync(go, "");
    expect(await Promise.all(all.map((p) => p.exited))).toEqual([0, 0, 0]);
    let now = 0,
      most = 0;
    const lines = readFileSync(order, "utf8")
      .trim()
      .split("\n")
      .filter((l) => l.slice(1).startsWith("task"));
    for (const l of lines) most = Math.max(most, (now += l[0] === "+" ? 1 : -1));
    expect(lines.filter((l) => l[0] === "+")).toHaveLength(9);
    expect(most).toBe(3);
  });
}

test("a task over the shared limit says so, and starts within 5 seconds of a place freeing up in another repo", async () => {
  const home = temp();
  const a = await orbit(home, await repoWith(1));
  const b = await orbit(home, await repoWith(1));
  await b.store.save({ ...(await b.store.load("T1"))!, status: "blocked", note: "Stuck" });
  await a.engine.resume();
  await b.engine.resume();
  await b.engine.decide("T1-blocked-1", "approve");
  await a.works("T1");
  expect(await b.note("T1")).toBe(NOTE);
  expect(b.notices.at(-1)).toBe(
    "Retrying T1. It's queued: waiting for the limit shared by your open Orbits. It lets 1 task run at once.",
  );
  const freed = Date.now();
  await a.engine.dropTask("T1", "Not needed");
  await b.works("T1");
  expect(Date.now() - freed).toBeLessThan(5_000);
});

test("this Orbit's own workers.max still holds, with its own note, and leaves the other places to other repos", async () => {
  const home = temp();
  const a = await orbit(home, await repoWith(2), { max: 2, workers: 1 });
  const b = await orbit(home, await repoWith(1), { max: 2 });
  await a.engine.resume();
  await a.works("T1");
  expect(await a.note("T2")).toBe("Waiting for a free worker. 1 are busy.");
  await b.engine.resume();
  await b.works("T1");
});

test("an Orbit in line whose tasks can't start any more lets the next one go", async () => {
  const home = temp();
  const [a, b, c] = [
    await orbit(home, await repoWith(1)),
    await orbit(home, await repoWith(1)),
    await orbit(home, await repoWith(1)),
  ];
  for (const o of [a, b, c]) await o.engine.resume();
  expect([await b.note("T1"), await c.note("T1")]).toEqual([NOTE, NOTE]);
  halt((b.engine as unknown as { repo: string }).repo);
  await a.engine.dropTask("T1", "Not needed");
  await c.works("T1");
  expect(await b.note("T1")).toContain("orbit halt is on");
});

test("an Orbit waiting to restart leaves the line", async () => {
  const home = temp();
  const [a, b, c] = [
    await orbit(home, await repoWith(1)),
    await orbit(home, await repoWith(1)),
    await orbit(home, await repoWith(1)),
  ];
  for (const o of [a, b, c]) await o.engine.resume();
  void b.engine.drain();
  await a.engine.dropTask("T1", "Not needed");
  await c.works("T1");
  expect(await b.working()).toEqual([]);
});

for (const [what, dropped] of [
  ["a rejoined task and one that's queued again keep their places, whatever the limit is now", false],
  ["the place of a task that didn't carry on goes to another repo", true],
] as const) {
  test(`through a reload, ${what}`, async () => {
    const home = temp();
    const repo = await repoWith(dropped ? 2 : 3);
    // The parent's pid stands for the supervisor's, which a reload keeps.
    const old = await orbit(home, repo, { max: 2, owner: process.ppid });
    const other = await orbit(home, await repoWith(1), { max: 2 });
    await old.engine.resume();
    await other.engine.resume();
    await old.works("T1", "T2");
    await old.turning(2);
    await old.engine.handOver();
    await old.engine.park();
    old.places.close(true);

    // While it's down, nobody takes them.
    expect(await other.places.free()).toBe(false);
    await other.engine.pump();
    expect(await other.working()).toEqual([]);
    // T1's session outlived the reload. T2's didn't.
    old.held.find((h) => h.meta.task === "T2")!.closed = true;
    if (dropped) await old.store.save({ ...(await old.store.load("T2"))!, status: "dropped" });

    const next = await orbit(home, repo, { max: dropped ? 2 : 1, held: old.held, owner: process.ppid });
    // Only what it starts from here is over the limit.
    await next.engine.resume(next.live());
    if (dropped) {
      await other.works("T1");
      await next.works("T1");
    } else {
      await next.works("T1", "T2");
      expect(await next.note("T3")).toBe(NOTE);
      expect(await other.working()).toEqual([]);
    }
  });
}
