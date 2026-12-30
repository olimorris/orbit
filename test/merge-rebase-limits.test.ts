// A worker's usage limit in the rebase of a merge or a sent back build.
import { expect, spyOn, test } from "bun:test";
import { type Task } from "../src/tasks/store.ts";
import * as git from "../src/tasks/git.ts";
import { setUpHeld, until, remote, two } from "./fixtures/merge-rebase.ts";

setUpHeld();

const LIMIT = "Individual quota reached. Resets in 2s.";
const waits = (s: Awaited<ReturnType<typeof two>>) => s.engine.moves.next("T2", (t) => !!t.limited);

test("a worker's usage limit in a merge's rebase makes the task wait at merge, then the rebase runs again by itself", async () => {
  const s = await two(["CONFLICTING"], undefined, [LIMIT]);
  const waiting = waits(s);
  await s.mergeT1();
  const t = await waiting;
  expect(t).toMatchObject({
    stage: "merge",
    status: "queued",
    note: expect.stringMatching(/^Claude is out of quota until /),
  });
  // The rebase was aborted, and the task's commits are kept.
  expect(await git.rebasing(t.worktree!)).toBe(false);
  expect(await git.headSha(t.worktree!)).toBe(s.before);
  await until(() => s.cards.some((c) => c.taskId === "T2" && c.title.includes("out of quota")));
  expect(s.cards.find((c) => c.title.includes("out of quota"))).toMatchObject({
    stage: "merge",
    waits: true,
    summary: expect.stringContaining("Orbit then tries the merge again"),
  });
  await until(() => s.cards.filter((c) => c.id.startsWith("T2-merge-")).length === 2);
  expect(s.prompts.filter((p) => p.includes("Orbit is rebasing"))).toHaveLength(2);
  expect(await remote(s.repo, s.t2.branch!)).not.toBe(s.before);
  const end = (await s.store.load("T2"))!;
  expect(end).toMatchObject({ stage: "merge", status: "needs-you" });
  expect([end.rounds ?? 0, end.sentBack ?? 0, end.reviews]).toEqual([0, 0, s.t2.reviews]);
  expect(s.answered).toContain("T2: Orbit is trying the merge again");
});

test("your retry of a merge that waits for a worker's usage limit runs its rebase at once", async () => {
  const s = await two(["CONFLICTING"], undefined, ["Individual quota reached. Resets in 3h."]);
  const waiting = waits(s);
  await s.mergeT1();
  await waiting;
  await until(() => s.cards.some((c) => c.title.includes("out of quota")));
  await s.engine.decide(s.cards.find((c) => c.title.includes("out of quota"))!.id, "approve");
  await until(() => s.cards.filter((c) => c.id.startsWith("T2-merge-")).length === 2);
  expect(s.prompts.filter((p) => p.includes("Orbit is rebasing"))).toHaveLength(2);
});

test("a PR merged on GitHub while its task waits for a usage limit is finished without waiting for the reset", async () => {
  const s = await two(["CONFLICTING"], undefined, ["Individual quota reached. Resets in 3h."]);
  const waiting = waits(s);
  await s.mergeT1();
  await waiting;
  s.close(await remote(s.repo, s.t2.branch!));
  await s.engine.resume();
  await until(() => s.tasks.get("T2")?.status === "done");
  expect(s.prompts.filter((p) => p.includes("Orbit is rebasing"))).toHaveLength(1);
});

test("a merge whose wait ends just as its PR is found merged on GitHub is taken once, and finished once", async () => {
  const s = await two(["CONFLICTING"], undefined, [LIMIT]);
  const waiting = waits(s);
  await s.mergeT1();
  await waiting;
  s.close(await remote(s.repo, s.t2.branch!));
  const stage = (
    s.engine as unknown as { mergeStage: { run(t: Task): Promise<void>; finishMerged(): Promise<Task | undefined> } }
  ).mergeStage;
  const runs = spyOn(stage, "run");
  // The merge is held just before it's saved as working, so its file still says it waits.
  const taking = Promise.withResolvers<void>(),
    go = Promise.withResolvers<void>();
  const save = s.engine.moves.change.bind(s.engine.moves);
  const held = spyOn(s.engine.moves, "change").mockImplementation(async (task, change, holds) => {
    if (task.id === "T2" && typeof change === "object" && change.stage === "merge" && change.status === "working") {
      taking.resolve();
      await go.promise;
    }
    return save(task, change, holds);
  });
  try {
    await taking.promise;
    expect(await s.store.load("T2")).toMatchObject({ stage: "merge", status: "queued", limited: expect.anything() });
    expect(await stage.finishMerged()).toBeUndefined();
    expect((await s.store.load("T2"))!.status).toBe("queued");
    go.resolve();
    expect(runs).toHaveBeenCalledTimes(1);
    await runs.mock.results[0]!.value;
  } finally {
    go.resolve();
    held.mockRestore();
    runs.mockRestore();
  }
  // The next check finds nothing left to finish.
  expect(await stage.finishMerged()).toBeUndefined();
  expect(await s.store.load("T2")).toMatchObject({
    stage: "merge",
    status: "done",
    note: "The PR was merged outside Orbit.",
  });
  expect(s.notices.filter((n) => n.startsWith("T2 done:"))).toHaveLength(1);
  expect(s.merges.filter((m) => m.includes("/2@"))).toEqual([]);
});

test("a usage limit with no reset time in a merge's rebase blocks the task as before", async () => {
  const s = await two(["CONFLICTING"], undefined, ["Quota exceeded."]);
  const blocked = s.engine.moves.next("T2", (t) => t.status === "blocked");
  await s.mergeT1();
  expect((await blocked).note).toBe("Couldn't rebase the PR after another merge. Claude usage limit: Quota exceeded.");
});

for (const restarts of [false, true])
  test(`a worker's usage limit in a sent back build's rebase makes the build wait, and the rebase and the note both come again${restarts ? " after a restart" : ""}`, async () => {
    const s = await two(["CONFLICTING"], undefined, [LIMIT]);
    await s.store.save({ ...s.t2, stage: "build", step: "build", status: "blocked", note: "Stuck" });
    await s.moveMain("moved");
    const waiting = waits(s);
    await s.engine.sendBack("T2", "Make it blue.");
    expect(await waiting).toMatchObject({ stage: "build", status: "queued", sentBack: 1 });
    let store = s.store;
    if (restarts) {
      s.engine.closeAll();
      store = (await s.again()).store;
    }
    const at = s.prompts.length;
    await until(() => s.prompts.length >= at + 2);
    expect(s.prompts[at]).toContain("Orbit is rebasing your branch onto origin/main before you carry on");
    expect(s.prompts[at + 1]).toContain("## From the orchestrator\nMake it blue.");
    await until(() => s.tasks.get("T2")?.status === "needs-you");
    const end = (await store.load("T2"))!;
    expect([end.stage, end.sentBack, end.rounds ?? 0]).toEqual(["merge", 1, 0]);
    expect(end.base).not.toBe(s.t2.base);
  });

test("a merge that waited for a worker's usage limit tells the worker after a restart, once, and is owed nothing once its PR is held", async () => {
  const s = await two(["CONFLICTING"], undefined, [LIMIT]);
  const waiting = waits(s);
  await s.mergeT1();
  await waiting;
  await s.engine.pump();
  expect(s.store.nextJob("T2")).toEqual({ waited: true });
  s.engine.closeAll();
  const { store } = await s.again();
  const held = () =>
    s.tasks.get("T2")?.status === "needs-you" && s.prompts.filter((p) => p.includes("Orbit is rebasing")).length === 2;
  await until(held);
  expect(s.prompts.filter((p) => p.includes("then ran out of quota"))).toHaveLength(1);
  expect(store.nextJob("T2")).toBeUndefined();
});
