// What a task's next turn is owed (next-job.json): how it's saved, cleared once given, and read from an older Orbit's files.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { defaultWorkflow, type AgentRef } from "../src/config/workflow.ts";
import { halt, lift } from "../src/halt/state.ts";
import type { LiveSession } from "../src/tasks/engine.ts";
import type { NextJob } from "../src/tasks/live.ts";
import { TaskStore, refName, type Task } from "../src/tasks/store.ts";
import { callTool } from "./fixtures/stage.ts";
import { setUpLimits, until, CODEX, LONG, type World, world, tempRepo, engineOn } from "./fixtures/limit-wait.ts";

setUpLimits();

const WORKER = "claude/sonnet",
  SPEC = refName(defaultWorkflow.spec as AgentRef);
const NOTE = "Make it blue.",
  FIX = "Orbit's checks failed. Fix the colour.";
const PICKED_UP = "ran out of quota. Its work is in this worktree";
const OUTSIDE = "Internal error";
const oneReviewer = { reviewers: [CODEX] };
type Orbit = ReturnType<typeof engineOn>;
type Options = Parameters<typeof engineOn>[3];
const prompts = (w: World, role: "implement" | "spec") =>
  w.work.turns.filter((t) => t.role === role && t.task === "T1").map((t) => t.prompt);
const given = (w: World, words: string) => w.work.turns.filter((t) => t.prompt.includes(words)).length;

const HOWS = ["a reload", "a full restart"] as const;
/** A session no task has, so resume() takes this start for a reload. */
const other = {
  meta: { role: "helper", label: "helper" },
  attach: () => {
    throw new Error("not a stage's");
  },
} as unknown as LiveSession;
/** Another Orbit on the same repo, in place of the old one. between: changes the files while none runs. */
async function takeOver(
  how: (typeof HOWS)[number],
  old: Orbit,
  repo: string,
  w: World,
  o: Options = {},
  between?: () => Promise<unknown>,
) {
  // A pass of the old queue still under way would start the task once between() ends its limit.
  await old.engine.pump();
  if (how === "a reload") {
    await old.engine.handOver();
    await old.engine.park();
  } else old.engine.closeAll();
  await between?.();
  const next = engineOn(repo, w, oneReviewer, o);
  await next.engine.resume(how === "a reload" ? [other] : []);
  return next;
}

/** T1's worker leaves work in its worktree, then blocks. */
async function blockedBuild(o: Options = {}) {
  const w = world(),
    repo = await tempRepo();
  w.work.does = async (a) => {
    await $`echo x >> T1.txt`.cwd(a.cwd);
    if (prompts(w, "implement").length === 1) await callTool(a, "report_blocked", { reason: "Which colour?" });
    else await callTool(a, "submit_build", { summary: "Done." });
  };
  const h = engineOn(repo, w, oneReviewer, o);
  await h.make();
  await h.engine.moves.next("T1", (t) => t.status === "blocked");
  return { w, repo, h };
}

test("the record is set, looked at and cleared at once, and an ended task keeps none", async () => {
  const store = new TaskStore(await tempRepo());
  const task = { id: "T1", title: "a", stage: "build", status: "queued", owned: [] } as Task;
  await store.save(task);
  expect(store.nextJob("T1")).toBeUndefined();
  for (const next of [
    { job: { note: NOTE } },
    { job: { fix: FIX, then: "review" }, waited: true },
    { waited: true },
  ] satisfies NextJob[]) {
    store.setNextJob("T1", next);
    expect(store.nextJob("T1")).toEqual(next);
    expect(store.nextJob("T1")).toEqual(next);
  }
  store.clearNextJob("T1");
  expect(store.nextJob("T1")).toBeUndefined();
  store.setNextJob("T1", {});
  expect(existsSync(join(store.dir("T1"), "next-job.json"))).toBe(false);
  for (const status of ["done", "dropped"] as const) {
    await store.save({ ...task, status });
    store.setNextJob("T1", { job: { note: NOTE } });
    expect(store.nextJob("T1")).toBeUndefined();
  }
});

test("of an older Orbit's copies, step.json's note goes before waited.json's job, and that before rebase-due.json's note", async () => {
  const store = new TaskStore(await tempRepo());
  await store.save({ id: "T1", title: "a", stage: "build", status: "queued", owned: [] } as Task);
  const write = async (files: Record<string, object>) => {
    for (const [name, text] of Object.entries(files)) await store.write("T1", name, JSON.stringify(text));
  };
  const step = { "step.json": { note: "step", draft: "D" } },
    waited = { "waited.json": { job: { note: "waited" } } },
    due = { "rebase-due.json": { branch: "main", note: "due", from: "abc" } };
  const cases: [Record<string, object>, NextJob][] = [
    [
      { ...step, ...waited, ...due },
      { job: { note: "step" }, waited: true },
    ],
    [
      { ...waited, ...due },
      { job: { note: "waited" }, waited: true },
    ],
    [
      { "waited.json": {}, ...due },
      { job: { note: "due" }, waited: true },
    ],
    [due, { job: { note: "due" } }],
  ];
  for (const [files, expected] of cases) {
    await write(files);
    store.adoptOldJob("T1");
    expect(store.nextJob("T1")).toEqual(expected);
    expect(await store.read("T1", "waited.json")).toBeUndefined();
    expect(JSON.parse((await store.read("T1", "rebase-due.json"))!)).toEqual({ branch: "main", from: "abc" });
    store.clearNextJob("T1");
    // The old copies are gone, so a later start finds nothing.
    store.adoptOldJob("T1");
    expect(store.nextJob("T1")).toBeUndefined();
  }
  expect(store.state("T1")).toEqual({ draft: "D" });
  // What the last version left once a job was taken.
  await store.write("T1", "waited.json", "");
  await store.write("T1", "rebase-due.json", "");
  store.adoptOldJob("T1");
  expect(store.nextJob("T1")).toBeUndefined();
  expect(await store.read("T1", "rebase-due.json")).toBe("");
});

for (const how of HOWS) {
  const old: [name: string, file: string, saved: object, words: string][] = [
    ["a note in step.json", "step.json", { note: NOTE }, NOTE],
    ["a fix round in waited.json", "waited.json", { job: { fix: FIX, then: "build" } }, FIX],
    ["a wait with no job in waited.json", "waited.json", {}, PICKED_UP],
    ["a note in rebase-due.json", "rebase-due.json", { branch: "main", note: NOTE }, NOTE],
  ];
  for (const [name, file, saved, words] of old)
    test(`${name} from the version before reaches the worker once, after ${how}`, async () => {
      const { w, repo, h } = await blockedBuild();
      const next = await takeOver(how, h, repo, w, {}, async () => {
        await h.store.change("T1", () => ({ status: "queued", note: undefined }));
        await h.store.write("T1", file, JSON.stringify(saved));
      });
      await next.done();
      expect(prompts(w, "implement")).toHaveLength(2);
      expect(prompts(w, "implement")[1]).toContain(words);
      expect(next.store.nextJob("T1")).toBeUndefined();
      expect(existsSync(join(next.store.dir("T1"), "waited.json"))).toBe(false);
      expect(next.store.state("T1")).not.toHaveProperty("note");
    });

  test(`a spec reply in waited.json from the version before reaches the spec agent once, after ${how}`, async () => {
    const w = world(),
      repo = await tempRepo(),
      o = { flow: { spec: { ...defaultWorkflow.spec, advance: "approve" as const } } };
    const h = engineOn(repo, w, oneReviewer, o);
    await h.make();
    await until(() => h.cards.length === 1);
    const next = await takeOver(how, h, repo, w, o, async () => {
      await h.store.change("T1", () => ({ status: "queued", limited: { agent: "claude", until: Date.now() - 1 } }));
      await h.store.write("T1", "waited.json", JSON.stringify({ job: { reply: "Use tabs." } }));
    });
    await next.engine.moves.next("T1", (t) => t.status === "needs-you");
    expect(given(w, "The user replied:\n\nUse tabs.")).toBe(1);
    expect(next.store.nextJob("T1")).toBeUndefined();
  });

  for (const kind of ["note", "fix"] as const)
    test(`a queued task's ${kind} outlives ${how} in the queue, and a restart mid-turn doesn't give it again`, async () => {
      const { w, repo, h } = await blockedBuild();
      const words = kind === "note" ? NOTE : FIX,
        job = kind === "note" ? { note: NOTE } : { fix: FIX, then: "build" as const };
      // No worker is free until the second start.
      const held = await takeOver(how, h, repo, w, { workers: 0 }, async () => {
        await h.store.change("T1", () => ({ status: "queued", note: undefined }));
        h.store.setNextJob("T1", { job, waited: true });
      });
      expect(held.store.nextJob("T1")).toEqual({ job, waited: true });
      expect(given(w, words)).toBe(0);
      // This turn never ends.
      w.work.does = () => new Promise(() => {});
      const working = await takeOver(how, held, repo, w);
      await until(() => given(w, words) === 1);
      expect(prompts(w, "implement")[1]).toContain(PICKED_UP);
      expect(working.store.nextJob("T1")).toBeUndefined();
      await takeOver("a full restart", working, repo, w);
      await until(() => prompts(w, "implement").length === 3);
      expect(given(w, words)).toBe(1);
    });

  for (const wait of ["a usage limit", "an outside error"] as const) {
    const fail = (w: World, ran: string) => {
      if (wait === "a usage limit") w.work.hits[ran] = [LONG];
      else w.work.breaks = { [ran]: [OUTSIDE] };
    };
    /** The limit is over by the next start. */
    const over = (h: Orbit) => async () => {
      if (wait === "a usage limit")
        await h.store.change("T1", (t) => ({ limited: { ...t.limited!, until: Date.now() - 1 } }));
      for (const ran of [WORKER, SPEC])
        h.store.saveLimit(
          ran === SPEC ? (defaultWorkflow.spec as AgentRef) : { agent: "claude", model: "sonnet" },
          undefined,
        );
    };

    test(`a turn with a note that hits ${wait} is owed it again, also after ${how} in the wait`, async () => {
      const { w, repo, h } = await blockedBuild();
      fail(w, WORKER);
      await h.engine.sendBack("T1", NOTE);
      await until(() => given(w, NOTE) === 1 && !!h.store.nextJob("T1"));
      expect(h.store.nextJob("T1")).toEqual({
        job: { note: NOTE },
        ...(wait === "a usage limit" ? { waited: true } : {}),
      });
      if (wait === "a usage limit") await until(() => !!h.tasks.get("T1")?.limited);
      const next = await takeOver(how, h, repo, w, {}, over(h));
      const end = await next.done();
      expect(given(w, NOTE)).toBe(2);
      expect([end.sentBack, end.rounds ?? 0]).toEqual([1, 0]);
      expect(next.store.nextJob("T1")).toBeUndefined();
    });

    test(`a review's fix round that hits ${wait} is owed again, also after ${how} in the wait`, async () => {
      const w = world({}, ["changes"]),
        repo = await tempRepo();
      const h = engineOn(repo, w, oneReviewer);
      void h.engine.moves.next("T1", (t) => t.stage === "review").then(() => fail(w, WORKER));
      await h.make();
      await until(() => given(w, "The reviewers asked for changes.") === 1 && !!h.store.nextJob("T1"));
      if (wait === "a usage limit") await until(() => !!h.tasks.get("T1")?.limited);
      const next = await takeOver(how, h, repo, w, {}, over(h));
      const end = await next.done();
      expect(given(w, "The reviewers asked for changes.")).toBe(2);
      expect([end.rounds, end.reviews]).toEqual([1, 2]);
      expect(w.reviews).toHaveLength(2);
    });

    test(`a spec reply that hits ${wait} is owed again, also after ${how} in the wait`, async () => {
      const w = world(),
        repo = await tempRepo(),
        o = { flow: { spec: { ...defaultWorkflow.spec, advance: "approve" as const } } };
      const h = engineOn(repo, w, oneReviewer, o);
      await h.make();
      await until(() => h.cards.length === 1);
      fail(w, SPEC);
      await h.engine.replySpec("T1", "Use tabs.");
      await until(() => given(w, "Use tabs.") === 1 && !!h.store.nextJob("T1"));
      if (wait === "a usage limit") await until(() => !!h.tasks.get("T1")?.limited);
      const next = await takeOver(how, h, repo, w, o, over(h));
      await next.engine.moves.next("T1", (t) => t.status === "needs-you");
      expect(given(w, "Use tabs.")).toBe(2);
      expect(next.store.nextJob("T1")).toBeUndefined();
    });
  }
}

test("a newer note replaces a waiting job, and the worker is still told of the work already there", async () => {
  const { w, repo, h: old } = await blockedBuild();
  old.store.setNextJob("T1", { job: { fix: FIX, then: "build" }, waited: true });
  // A worker that kept its session knows what it did, so this one is new.
  const h = await takeOver("a full restart", old, repo, w);
  await h.engine.sendBack("T1", NOTE);
  await h.done();
  const last = prompts(w, "implement").at(-1)!;
  expect(last).toContain(NOTE);
  expect(last).toContain(PICKED_UP);
  expect(given(w, FIX)).toBe(0);
});

test("a task over its budget in the queue keeps its note for your retry", async () => {
  const { w, repo, h } = await blockedBuild();
  const budget = async (tokensPerTask: number) =>
    Bun.write(join(repo, ".orbit/config.json"), JSON.stringify({ budget: { tokensPerTask } }));
  await h.store.change("T1", () => ({ tokens: { build: { input: 1000, output: 0, cacheRead: 0 } } }));
  await budget(10);
  const cards = h.cards.length;
  await h.engine.sendBack("T1", NOTE);
  await until(() => h.cards.length > cards);
  expect(given(w, NOTE)).toBe(0);
  await budget(1_000_000);
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  await h.done();
  expect(given(w, NOTE)).toBe(1);
});

test("a stop in the job's own turn clears it, and so does a drop", async () => {
  const { w, h } = await blockedBuild();
  w.work.does = async (a) => callTool(a, "report_blocked", { reason: "Still stuck" });
  await h.engine.sendBack("T1", NOTE);
  await until(() => given(w, NOTE) === 1);
  await until(() => h.tasks.get("T1")?.status === "blocked");
  expect(h.store.nextJob("T1")).toBeUndefined();
  h.store.setNextJob("T1", { job: { note: NOTE } });
  await h.engine.dropTask("T1", "Not needed");
  expect(h.store.nextJob("T1")).toBeUndefined();
});

for (const kind of ["note", "fix"] as const)
  test(`a halt while a ${kind}'s turn waits to be tried again after an outside error keeps it for when it's lifted`, async () => {
    const words = kind === "note" ? NOTE : "The reviewers asked for changes.";
    let w: World, h: Orbit;
    if (kind === "note") {
      ({ w, h } = await blockedBuild());
      w.work.breaks = { [WORKER]: [OUTSIDE] };
      await h.engine.sendBack("T1", NOTE);
    } else {
      w = world({}, ["changes"]);
      h = engineOn(await tempRepo(), w, oneReviewer);
      void h.engine.moves
        .next("T1", (t) => t.stage === "review")
        .then(() => {
          w.work.breaks = { [WORKER]: [OUTSIDE] };
        });
      await h.make();
    }
    await until(() => given(w, words) === 1 && !!h.store.nextJob("T1"));
    halt(h.store.repo);
    h.engine.halt();
    await until(() => h.tasks.get("T1")?.halted);
    expect(h.store.nextJob("T1")?.job).toBeDefined();
    lift(h.store.repo);
    await h.engine.lifted();
    await h.done();
    expect(given(w, words)).toBe(2);
    expect(h.store.nextJob("T1")).toBeUndefined();
  });

for (const stop of [...HOWS, "a halt"] as const)
  test(`a first build that waited for a usage limit still tells its next worker, when ${stop} comes before the prompt goes out`, async () => {
    const w = world(),
      repo = await tempRepo();
    w.work.hits[WORKER] = [LONG];
    const h = engineOn(repo, w, oneReviewer);
    await h.make();
    await h.waits();
    await h.engine.pump();
    expect(h.store.nextJob("T1")).toEqual({ waited: true });
    // The next try gets as far as opening its session.
    const opening = Promise.withResolvers<void>(),
      go = Promise.withResolvers<void>();
    const inner = h.engine as unknown as { startAgent: (o: unknown) => Promise<unknown> };
    const start = inner.startAgent;
    inner.startAgent = async (o) => {
      opening.resolve();
      await go.promise;
      return start(o);
    };
    await until(() => h.cards.length === 1);
    await h.engine.decide(h.cards[0]!.id, "approve");
    await opening.promise;
    let next = h;
    if (stop === "a halt") {
      halt(repo);
      inner.startAgent = start;
      go.reject(new Error("Stopped"));
      await until(() => h.tasks.get("T1")?.halted);
      lift(repo);
      h.store.saveLimit({ agent: "claude", model: "sonnet" }, undefined);
      await h.engine.lifted();
    } else {
      const over = async () => h.store.saveLimit({ agent: "claude", model: "sonnet" }, undefined);
      if (stop === "a reload") {
        const handed = h.engine.handOver();
        go.resolve();
        await handed;
        await h.engine.park();
      } else {
        h.engine.closeAll();
        go.reject(new Error("Orbit is closing"));
        await Bun.sleep(100);
      }
      await over();
      next = engineOn(repo, w, oneReviewer);
      await next.engine.resume(stop === "a reload" ? [other] : []);
    }
    await next.done();
    expect(prompts(w, "implement")).toHaveLength(2);
    expect(prompts(w, "implement")[1]).toContain(PICKED_UP);
    expect(next.store.nextJob("T1")).toBeUndefined();
  });
