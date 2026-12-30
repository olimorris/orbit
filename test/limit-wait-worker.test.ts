// A worker's or spec agent's usage limit through the engine: how its task waits and carries on by itself. A worker's turn in a rebase is in merge-rebase-limits.test.ts.
import { expect, test } from "bun:test";
import { $ } from "bun";
import { join } from "node:path";
import type { Image } from "../src/acp/session.ts";
import type { AgentRef, Workflow } from "../src/config/workflow.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { limitedNote, runIsIdle } from "../src/tasks/moves.ts";
import { refName, type Task } from "../src/tasks/store.ts";
import { callTool } from "./fixtures/stage.ts";
import {
  setUpLimits,
  until,
  AGY,
  OPUS,
  CODEX,
  resetsIn,
  NO_TIME,
  LONG,
  type World,
  world,
  tempRepo,
  engineOn,
  ran,
} from "./fixtures/limit-wait.ts";

setUpLimits();

const SOON = resetsIn(1),
  WORKER = "claude/sonnet",
  SPEC = refName(defaultWorkflow.spec as AgentRef);
const byWorker = (w: World, id = "T1") => w.work.turns.filter((t) => t.role === "implement" && t.task === id);
const bySpec = (w: World, id = "T1") => w.work.turns.filter((t) => t.role === "spec" && t.task === id);
const counts = (t: Task) => [t.rounds ?? 0, t.sentBack ?? 0, t.reviews ?? 0];
const PICKED_UP = "Its work is in this worktree, so carry on from it.";
const oneReviewer = { reviewers: [CODEX] };
/** Closes this Orbit and starts another on the same repo, as a restart does. */
async function restart(h: ReturnType<typeof engineOn>, repo: string, w: World, o: Parameters<typeof engineOn>[3] = {}) {
  h.engine.closeAll();
  const next = engineOn(repo, w, oneReviewer, o);
  await next.engine.resume();
  return next;
}

test("a worker's first build waits, holds no worker or paths, wakes nobody, and carries on from its edits by itself", async () => {
  const w = world(),
    repo = await tempRepo();
  w.work.hits[WORKER] = [resetsIn(4)];
  const h = engineOn(repo, w, oneReviewer, { workers: 1 });
  await h.make();
  const waiting = await h.waits();
  const note = limitedNote(waiting.limited!);
  expect(waiting).toMatchObject({
    stage: "build",
    step: "build",
    status: "queued",
    note,
    limited: { agent: "claude" },
  });
  expect(h.store.limits()).toEqual({ [WORKER]: waiting.limited!.until });
  expect(await Bun.file(join(waiting.worktree!, "T1.txt")).text()).toBe("half\n");
  await until(() => h.cards.length === 1);
  expect(h.cards[0]).toMatchObject({
    stage: "build",
    waits: true,
    actions: ["retry", "drop"],
    summary: expect.stringContaining(`${note}.\n\nOrbit then tries the build again`),
  });
  expect(runIsIdle(await h.store.list())).toBe(false);
  // Another task on the only worker, with the same path and an agent that isn't limited.
  h.engine.moves
    .next("T2", (t) => t.stage === "spec")
    .then(() =>
      h.store.patchModels("T2", (m) => {
        (m.picks ??= {}).build = OPUS;
      }),
    );
  await h.make("T2", { owned: ["T1.txt", "T2.txt"] });
  await until(() => w.built.includes("T2"));
  expect(byWorker(w)).toHaveLength(1);
  const end = await h.done();
  const [first, again] = byWorker(w);
  expect(byWorker(w)).toHaveLength(2);
  expect(again!.at).toBeGreaterThanOrEqual(waiting.limited!.until);
  expect(again!.session).not.toBe(first!.session);
  expect(again!.prompt).toContain(PICKED_UP);
  expect(again!.prompt).toContain("# Task T1");
  expect(first!.prompt).not.toContain(PICKED_UP);
  expect(counts(end)).toEqual([0, 0, 1]);
  expect(await $`git show ${end.branch!}:T1.txt`.cwd(repo).text()).toBe("half\nx\n");
  expect(h.answered.filter((l) => l.startsWith("T1"))).toEqual(["T1: Orbit is trying the build again"]);
  expect(h.woke).toEqual([]);
});

for (const restarts of [false, true]) {
  const after = restarts ? ", also after a restart" : "";
  test(`a fix round for failed checks goes to the worker again with the same findings${after}`, async () => {
    const w = world(),
      repo = await tempRepo();
    const o = { flow: { done: { checks: ["! grep -q bad T1.txt"], criteria: [], docsToKeepCurrent: [] } } };
    w.work.does = async (a, text) => {
      if (byWorker(w).length === 1) {
        await $`echo bad > T1.txt`.cwd(a.cwd);
        w.work.hits[WORKER] = [SOON];
      } else await $`echo good > T1.txt`.cwd(a.cwd);
      await callTool(a, "submit_build", { summary: text.slice(0, 5) });
    };
    let h = engineOn(repo, w, oneReviewer, o);
    await h.make();
    expect(counts(await h.waits())).toEqual([1, 0, 0]);
    if (restarts) h = await restart(h, repo, w, o);
    const end = await h.done();
    const turns = byWorker(w);
    expect(turns).toHaveLength(3);
    for (const t of turns.slice(1)) expect(t.prompt).toContain("Orbit's checks failed. Fix these.");
    expect(turns[2]!.prompt.slice(turns[2]!.prompt.indexOf("Orbit's checks failed"))).toBe(
      turns[1]!.prompt.slice(turns[1]!.prompt.indexOf("Orbit's checks failed")),
    );
    expect(turns[2]!.prompt).toContain(PICKED_UP);
    expect(counts(end)).toEqual([1, 0, 1]);
  });

  test(`a fix round for a review goes to the worker, not back to review${after}`, async () => {
    const w = world({}, ["changes"]),
      repo = await tempRepo();
    let h = engineOn(repo, w, oneReviewer);
    h.engine.moves
      .next("T1", (t) => t.stage === "review")
      .then(() => {
        w.work.hits[WORKER] = [SOON];
      });
    await h.make();
    expect(await h.waits()).toMatchObject({ stage: "build", step: "review", status: "queued", rounds: 1, reviews: 1 });
    if (restarts) h = await restart(h, repo, w);
    const end = await h.done();
    expect(byWorker(w)).toHaveLength(3);
    expect(byWorker(w)[2]!.prompt).toContain("The reviewers asked for changes.");
    expect(byWorker(w)[2]!.prompt).toContain("src/a.ts:1 fix it");
    expect(w.reviews).toHaveLength(2);
    expect(w.reviews[1]!.at).toBeGreaterThanOrEqual(byWorker(w)[2]!.at);
    expect(counts(end)).toEqual([1, 0, 2]);
  });

  test(`a send-back's note reaches the worker again${after}`, async () => {
    const w = world(),
      repo = await tempRepo();
    w.work.does = async (a) => {
      if (byWorker(w).length === 1) return callTool(a, "report_blocked", { reason: "Which colour?" });
      await $`echo x >> T1.txt`.cwd(a.cwd);
      return callTool(a, "submit_build", { summary: "Done." });
    };
    let h = engineOn(repo, w, oneReviewer);
    await h.make();
    await h.engine.moves.next("T1", (t) => t.status === "blocked");
    w.work.hits[WORKER] = [SOON];
    await h.engine.sendBack("T1", "Make it blue.");
    expect(counts(await h.waits())).toEqual([0, 1, 0]);
    if (restarts) h = await restart(h, repo, w);
    const end = await h.done();
    expect(byWorker(w).map((t) => t.prompt.includes("## From the orchestrator\nMake it blue."))).toEqual([
      false,
      true,
      true,
    ]);
    expect(counts(end)).toEqual([0, 1, 1]);
  });

  for (const who of ["you", "the orchestrator"])
    test(`a spec being revised for ${who} is revised with the same words${after}`, async () => {
      const w = world(),
        repo = await tempRepo();
      const o = {
        flow: {
          spec: { ...defaultWorkflow.spec, advance: who === "you" ? ("approve" as const) : ("delegate" as const) },
        },
      };
      let h = engineOn(repo, w, oneReviewer, o);
      await h.make();
      await until(() => h.cards.length === 1);
      w.work.hits[SPEC] = [SOON];
      const image: Image = { data: "aGk=", mimeType: "image/png" };
      const waits = h.waits();
      if (who === "you") await h.engine.replySpec("T1", "Use tabs.", [image]);
      else
        await until(async () =>
          h.engine.reviseSpec("T1", "Use tabs.", "The user likes tabs.").then(
            () => true,
            () => false,
          ),
        );
      expect(await waits).toMatchObject({ stage: "spec", status: "queued" });
      if (restarts) h = await restart(h, repo, w, o);
      await until(() => bySpec(w).length === 3);
      const last = bySpec(w)[2]!;
      expect(last.prompt).toContain(
        `${who === "you" ? "The user replied" : "The orchestrator wrote this note about the spec, not the user"}:\n\nUse tabs.`,
      );
      expect(last.images).toBe(who === "you" ? 1 : 0);
      await until(() => h.cards.filter((c) => c.title.includes("approve the")).length === (restarts ? 1 : 2));
    });
}

test("a spec agent waits at spec, then drafts again with no free worker and its after task unfinished", async () => {
  const w = world(),
    repo = await tempRepo();
  let free = () => {};
  const busy = new Promise<void>((r) => {
    free = r;
  });
  w.work.does = async (a) => {
    if (a.task === "T1") await busy;
    await $`echo x >> ${a.task + ".txt"}`.cwd(a.cwd);
    await callTool(a, "submit_build", { summary: "Done." });
  };
  const h = engineOn(repo, w, oneReviewer, { workers: 1 });
  await h.make();
  await until(() => w.built.includes("T1"));
  w.work.hits[SPEC] = [SOON];
  await h.make("T2", { after: ["T1"] });
  const t = await h.waits("T2");
  expect(t).toMatchObject({ stage: "spec", status: "queued", note: limitedNote(t.limited!) });
  expect(h.cards.at(-1)).toMatchObject({
    taskId: "T2",
    stage: "spec",
    summary: expect.stringContaining("tries the spec again"),
  });
  // Drafted, so now it waits for T1 as any task does.
  await h.engine.moves.next("T2", (x) => x.stage === "build" && !!x.note?.startsWith("Waiting for T1"));
  expect(bySpec(w, "T2")).toHaveLength(2);
  expect(bySpec(w, "T2")[1]!.at).toBeGreaterThanOrEqual(t.limited!.until);
  expect(h.answered).toContain("T2: Orbit is trying the spec again");
  free();
  await h.done("T2");
  expect(h.woke).toEqual([]);
});

test("a worker still limited waits again with the new time, at least a minute on, and no count changes", async () => {
  const w = world();
  w.work.hits[WORKER] = [resetsIn(1), resetsIn(2)];
  const h = engineOn(await tempRepo(), w, oneReviewer);
  await h.make();
  const first = await h.waits();
  const second = await h.waits("T1", first.limited!.until);
  expect(h.store.limits()[WORKER]).toBe(second.limited!.until);
  expect(counts(second)).toEqual([0, 0, 0]);
  await h.done();
  expect(byWorker(w)).toHaveLength(3);
  const slow = world();
  slow.work.hits[WORKER] = [resetsIn(1)];
  const s = engineOn(await tempRepo(), slow, oneReviewer, { gap: 60_000 });
  await s.make();
  expect((await s.waits()).limited!.until - byWorker(slow)[0]!.at).toBeGreaterThanOrEqual(60_000);
});

test("while a limit stands, a worker, a picked one, an escalated one and a spec agent on it wait with no failed try", async () => {
  const w = world({}, ["changes"]);
  const h = engineOn(await tempRepo(), w, oneReviewer, {
    flow: { implement: { agent: "claude", model: "sonnet", escalate: OPUS } },
  });
  const HAIKU: AgentRef = { agent: "claude", model: "haiku" };
  h.store.saveLimit(OPUS, Date.now() + 3_600_000);
  h.store.saveLimit(HAIKU, Date.now() + 3_600_000);
  // The fix round goes to escalate, which is limited.
  await h.make();
  expect(await h.waits()).toMatchObject({
    stage: "build",
    step: "review",
    limited: { agent: "claude", until: h.store.limits()["claude/opus"] },
  });
  expect(byWorker(w).map((t) => t.ran)).toEqual([WORKER]);
  // A pick made while its spec is drafted.
  void h.engine.moves
    .next("T2", (t) => t.stage === "spec")
    .then(() =>
      h.store.patchModels("T2", (m) => {
        (m.picks ??= {}).build = HAIKU;
      }),
    );
  await h.make("T2");
  expect((await h.waits("T2")).limited!.until).toBe(h.store.limits()["claude/haiku"]!);
  expect(byWorker(w, "T2")).toEqual([]);
  h.store.saveLimit(defaultWorkflow.spec as AgentRef, Date.now() + 3_600_000);
  await h.make("T3");
  expect(await h.waits("T3")).toMatchObject({ stage: "spec" });
  expect(bySpec(w, "T3")).toEqual([]);
});

test("a picked worker's limit is saved under what ran", async () => {
  const w = world();
  w.work.hits["claude/opus"] = [LONG];
  const h = engineOn(await tempRepo(), w, oneReviewer);
  void h.engine.moves
    .next("T1", (t) => t.stage === "spec")
    .then(() =>
      h.store.patchModels("T1", (m) => {
        (m.picks ??= {}).build = OPUS;
      }),
    );
  await h.make();
  await h.waits();
  expect(Object.keys(h.store.limits())).toEqual(["claude/opus"]);
});

test("your retry tries the worker at once, ends the limit when it works, and isn't taken by the next review", async () => {
  const w = world();
  w.work.hits[WORKER] = [LONG, LONG];
  const h = engineOn(await tempRepo(), w, { reviewers: [AGY], reviewFallback: CODEX });
  h.store.saveLimit(AGY, Date.now() + 3_600_000);
  await h.make();
  const first = (await h.waits()).limited!.until;
  await until(() => h.cards.length === 1);
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  await h.waits("T1", first);
  await until(() => h.cards.length === 2);
  await h.engine.decide(h.cards.at(-1)!.id, "approve");
  const end = await h.done();
  expect(byWorker(w)).toHaveLength(3);
  expect(h.store.limits()[WORKER]).toBeLessThanOrEqual(Date.now());
  // The reviewer's limit stands, so the fallback judges.
  expect(ran(w)).toEqual(["codex"]);
  expect(end.tryLimited).toBeUndefined();
});

test("your retry tries a waiting spec agent at once, though its limit is still on record", async () => {
  const w = world();
  w.work.hits[SPEC] = [LONG];
  const h = engineOn(await tempRepo(), w, oneReviewer);
  await h.make();
  await h.waits();
  await until(() => h.cards.length === 1);
  await h.engine.decide(h.cards[0]!.id, "approve");
  await h.done();
  expect(bySpec(w)).toHaveLength(2);
  expect(h.store.limits()[SPEC]).toBeLessThanOrEqual(Date.now());
});

test("changing a waiting worker's model starts it at once with the same job, unless the new one is limited too", async () => {
  const w = world({}, ["changes"]);
  const h = engineOn(await tempRepo(), w, oneReviewer);
  h.engine.moves
    .next("T1", (t) => t.stage === "review")
    .then(() => {
      w.work.hits[WORKER] = [LONG];
    });
  h.store.saveLimit({ agent: "claude", model: "haiku" }, Date.now() + 7_200_000);
  await h.make();
  await h.waits();
  await h.engine.changeModel("T1", "build", { agent: "claude", model: "haiku" });
  expect(await h.store.load("T1")).toMatchObject({
    stage: "build",
    status: "queued",
    limited: { until: h.store.limits()["claude/haiku"] },
  });
  expect(byWorker(w)).toHaveLength(2);
  await h.engine.changeModel("T1", "build", { agent: "claude", model: "opus" });
  await h.done();
  expect(byWorker(w).map((t) => t.ran)).toEqual([WORKER, WORKER, "claude/opus"]);
  expect(byWorker(w)[2]!.prompt).toContain("The reviewers asked for changes.");
  expect(h.answered).toEqual(["T1: Orbit is trying the build again"]);
});

test("with no time in the message, a worker or spec agent blocks the task as before", async () => {
  const w = world();
  w.work.hits[WORKER] = [NO_TIME];
  const h = engineOn(await tempRepo(), w, oneReviewer);
  await h.make();
  expect((await h.engine.moves.next("T1", (t) => t.status === "blocked")).note).toBe(`Claude usage limit: ${NO_TIME}`);
  w.work.hits[SPEC] = [NO_TIME];
  await h.make("T2");
  expect(await h.engine.moves.next("T2", (t) => t.status === "blocked")).toMatchObject({
    stage: "spec",
    note: `Claude usage limit: ${NO_TIME}`,
  });
  await until(() => h.cards.length === 2);
  expect(h.cards.map((c) => c.title.split(" - ")[1])).toEqual(["blocked", "blocked"]);
  expect(h.store.limits()).toEqual({});
});

test("a research agent's usage limit still blocks the task, though its message gives a time", async () => {
  const w = world(),
    h = engineOn(await tempRepo(), w, oneReviewer, {
      flow: { research: { agent: "claude", model: "haiku" } } as Partial<Workflow>,
    });
  w.work.hits["claude/haiku"] = [LONG];
  await h.make();
  expect(await h.engine.moves.next("T1", (t) => t.status === "blocked")).toMatchObject({
    step: "research",
    note: `Claude usage limit: ${LONG}`,
  });
  expect(h.store.limits()).toEqual({});
});
