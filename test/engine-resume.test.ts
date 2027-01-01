// What a restart or reload brings back.
import { expect, spyOn, test } from "bun:test";
import { type Task } from "../src/tasks/store.ts";
import { createModel, recordReply } from "../src/tui/model.ts";
import { movedAt } from "../src/tui/thread/dock.ts";
import { threadItems } from "../src/tui/thread/thread.tsx";
import * as git from "../src/tasks/git.ts";
import * as sync from "../src/merge/sync.ts";
import type { Forge } from "../src/merge/forge.ts";
import { setUpEngine, until, offline, tempRepo, fakeAgents, harness, repoWithOrigin } from "./fixtures/engine.ts";

setUpEngine();

test("a task carried on after a reload is queued again, with no notice", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "first", stage: "build", status: "blocked", owned: [] });
  await h.store.save({
    id: "T2",
    title: "next",
    stage: "build",
    status: "working",
    parked: true,
    owned: [],
    after: ["T1"],
  });
  await h.engine.resume();
  expect(await h.store.load("T2")).toMatchObject({ stage: "build", status: "queued" });
  expect(h.notices.filter((n) => n.includes("T2"))).toEqual([]);
});

test("resume carries an interrupted build on, and brings back waiting cards", async () => {
  const repo = await tempRepo();
  const thread: string[] = [];
  const h = harness(repo, fakeAgents({ write: ["src/a.ts"] }), 3, undefined, {}, offline, thread);
  await h.store.save({ id: "T1", title: "a", stage: "build", status: "working", owned: ["src"] });
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "blocked", owned: ["src"], note: "No commits." });
  await h.store.save({ id: "T3", title: "c", stage: "spec", status: "needs-you", owned: ["src"] });
  await h.store.write("T3", "spec.md", "Build c");
  await h.store.save({ id: "T4", title: "d", stage: "merge", status: "done", owned: [] });
  await h.engine.resume();
  expect(thread).toContain("T1: Orbit closed while this was at build. It carried on from there.");
  expect(h.updates).toContain(
    "Picked up from the last run: T1 carried on at build; T2 is blocked at build; T3 is needs-you at spec.",
  );
  expect(h.cards.map((c) => c.taskId).sort()).toEqual(["T2", "T3"]);
  expect(h.cards.find((c) => c.taskId === "T3")?.id).toMatch(/^T3-spec-/);
  expect(h.updates.every((u) => !u.startsWith("[wake]"))).toBe(true);
  // With no remote, the carried-on build goes all the way to done.
  await h.reach("T1", "done");
});

test("resume runs an interrupted merge again", async () => {
  const repo = await tempRepo();
  const thread: string[] = [];
  const h = harness(repo, fakeAgents({ write: [] }), 3, undefined, {}, offline, thread);
  const wt = await git.addWorktree(repo, "T1", "a", []);
  await h.store.save({
    id: "T1",
    title: "a",
    stage: "merge",
    status: "working",
    owned: ["src"],
    worktree: wt.path,
    branch: wt.branch,
    base: wt.base,
  });
  await h.engine.resume();
  await h.reach("T1", "done");
  expect(thread).toContain("T1: Orbit closed while this was at merge. It carried on from there.");
  expect(h.cards).toEqual([]);
});

test("resume finishes a task at merge whose PR is already merged, and starts the task waiting on it", async () => {
  const repo = await repoWithOrigin();
  const pr = "https://example.test/pr/1";
  const forge: Forge = { ...offline, view: async () => ({ state: "MERGED", sha: "abc", base: "main", checks: [] }) };
  const h = harness(repo, fakeAgents({ write: [] }), 3, undefined, {}, forge);
  const wt = await git.addWorktree(repo, "T1", "a", []);
  await h.store.save({
    id: "T1",
    title: "a",
    stage: "merge",
    status: "working",
    owned: ["src"],
    worktree: wt.path,
    branch: wt.branch,
    base: wt.base,
    pr,
    prBase: "main",
  });
  await h.store.save({
    id: "T2",
    title: "next",
    stage: "build",
    status: "working",
    parked: true,
    owned: [],
    after: ["T1"],
  });
  await h.engine.resume();
  await h.reach("T1", "done");
  expect(await h.store.load("T1")).toMatchObject({ status: "done", note: "The PR was merged outside Orbit." });
  await h.reach("T2", "queued");
});

test("a task shown after its PR's checks changed carries the newest ones", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }), 3, undefined, {}, offline);
  const task: Task = { id: "T1", title: "a", stage: "merge", status: "needs-you", owned: ["src"] };
  await h.store.save(task);
  const shown: Task["prChecks"][] = [];
  const show = h.engine["on"].task;
  h.engine["on"].task = (t) => {
    shown.push(t.prChecks);
    show(t);
  };
  // The checks are read between the save and the task being shown.
  const event = h.store.event.bind(h.store);
  h.store.event = async (id, e) => {
    h.store.patchPrChecks(id, (c) => {
      c.counts = { passed: 1, failed: 0, total: 1 };
    });
    await event(id, e);
  };
  await h.engine.moves.change(task, { note: "x" });
  expect(shown).toEqual([{ passed: 1, failed: 0, total: 1 }]);
});

test("resume checks the waiting PRs' states at once, and closes the card of a task it finishes", async () => {
  const repo = await tempRepo();
  const pr = "https://example.test/pr/1";
  let asked = 0;
  const forge: Forge = {
    ...offline,
    view: async () => ({ state: "MERGED", sha: "abc", base: "main", checks: [] }),
    states: async (_c, prs) => {
      asked++;
      return new Map(prs.map((p) => [p, { state: "MERGED" }]));
    },
  };
  const h = harness(repo, fakeAgents({ write: [] }), 3, undefined, {}, forge);
  await h.store.save({ id: "T1", title: "a", stage: "merge", status: "needs-you", owned: ["src"], pr, prBase: "main" });
  // Not before resume(), which restores the card from what it reads.
  await Bun.sleep(50);
  expect(asked).toBe(0);
  await h.engine.resume();
  // The interval is 15 seconds, so only the first check can finish it in time.
  await h.reach("T1", "done");
  expect(asked).toBe(1);
  expect(h.answered).toContain("T1 The PR was merged outside Orbit.");
  h.engine.closeAll();
});

test("after a restart a PR held for an open fix task keeps waiting, with no block and no card", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await h.store.save({
    id: "T1",
    title: "a",
    stage: "merge",
    status: "working",
    owned: ["src"],
    pr: "https://example.test/pr/1",
    heldBy: "T2",
    note: "Waiting for T2, which fixes the broken main",
  });
  await h.store.save({ id: "T2", title: "fix", stage: "build", status: "queued", owned: [], mainFix: true });
  await h.engine.resume();
  expect(h.cards).toEqual([]);
  expect(await h.store.load("T1")).toMatchObject({ status: "working", heldBy: "T2" });
});

test("after a restart a hold on a fix task that finished meanwhile is released", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await h.store.save({
    id: "T1",
    title: "a",
    stage: "merge",
    status: "working",
    owned: ["src"],
    pr: "https://example.test/pr/1",
    heldBy: "T2",
  });
  await h.store.save({ id: "T2", title: "fix", stage: "merge", status: "done", owned: [], mainFix: true });
  await h.engine.resume();
  // T1 is only in the map once the release has saved it.
  await until(() => h.tasks.has("T1") && !h.tasks.get("T1")!.heldBy);
  expect((await h.store.load("T1"))?.heldBy).toBeUndefined();
});

/** Runs the default postMerge on a merged T9, with the sync coming back as given. */
async function mergedWith(h: ReturnType<typeof harness>, extra: object) {
  const task: Task = { id: "T9", title: "b", stage: "merge", status: "done", owned: [] };
  await h.store.save({ ...task });
  const spy = spyOn(sync, "syncBase").mockImplementation(
    async () => ({ moved: false, ...extra }) as Awaited<ReturnType<typeof sync.syncBase>>,
  );
  try {
    await (h.engine as unknown as { postMerge(t: Task, base: string, sha: string): Promise<boolean> }).postMerge(
      task,
      "main",
      "abc",
    );
  } finally {
    spy.mockRestore();
  }
}
const heldFiles = { kept: { ref: "stash@{0}", sha: "abc123", message: "orbit: set aside", files: ["a b.ts", "c.ts"] } };

test.each([
  ["held files", heldFiles, true, []],
  [
    "a roadmap with markers",
    { marked: ["docs/ROADMAP.md"] },
    false,
    ["`docs/ROADMAP.md` has conflict markers with both versions. Resolve them."],
  ],
  [
    "both",
    { ...heldFiles, marked: ["docs/ROADMAP.md"] },
    true,
    ["`docs/ROADMAP.md` has conflict markers with both versions. Resolve them."],
  ],
])(
  "after a merge, %s: held files wait on the task, and only markers are a chat notice",
  async (_, extra, warned, notices) => {
    const h = harness(await tempRepo(), fakeAgents({ write: [] }));
    await mergedWith(h, extra);
    expect(h.notices).toEqual(notices.map((n) => expect.stringContaining(n)));
    for (const n of h.notices) for (const part of ["a b.ts", "stash", "git "]) expect(n).not.toContain(part);
    expect(h.cards).toHaveLength(warned ? 1 : 0);
    if (!warned) return;
    const card = h.cards[0]!;
    expect(card).toMatchObject({ taskId: "T9", from: "Orbit", actions: ["dismiss"] });
    expect(card.waits).toBeUndefined();
    expect(card.summary).toStartWith("`a b.ts`, `c.ts` conflicted");
    for (const part of [
      '"orbit: set aside"',
      "git diff abc123^1 abc123 -- 'a b.ts' c.ts | git apply --3way",
      "git stash list",
      "git stash drop 'stash@{n}'",
    ])
      expect(card.summary).toContain(part);
  },
);

test("a held-files warning comes back after a restart and after a question, until you dismiss it", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await mergedWith(h, heldFiles);
  const summary = h.cards[0]!.summary;

  const next = harness(repo, fakeAgents({ write: [] }));
  await next.engine.resume();
  expect(next.cards).toEqual([expect.objectContaining({ taskId: "T9", summary, actions: ["dismiss"] })]);

  await next.engine.askUser("T9", "Keep them?", ["Yes", "No"]);
  expect(next.cards.at(-1)!.id).toContain("-question-");
  await next.engine.questionAnswered("T9");
  expect(next.cards.at(-1)).toMatchObject({ summary, actions: ["dismiss"] });

  await next.engine.decide(next.cards.at(-1)!.id, "approve");
  expect(next.store.warning("T9")).toBeUndefined();
  expect((await next.store.load("T9"))!.status).toBe("done");
  const after = harness(repo, fakeAgents({ write: [] }));
  await after.engine.resume();
  expect(after.cards).toEqual([]);
});

test("a card posted again after a restart is marked restored, so an ask in the thread stays there and a pinned one stays pinned", async () => {
  for (const wrote of [true, false]) {
    const repo = await tempRepo();
    const h = harness(repo, fakeAgents({ write: [] }));
    await h.engine.createTask({ title: "Add a", brief: "Make a", owned: ["a.txt"] });
    await h.specCard("T1");
    // The thread as the TUI saves it.
    const first = createModel();
    const saved: Promise<unknown>[] = [];
    first.onThread((id, e) => void saved.push(h.store.thread(id, e)));
    const card = h.cards.at(-1)!;
    first.message(card);
    if (wrote) recordReply(first, "T1", "what about b?");
    await Promise.all(saved);

    const again = harness(repo, fakeAgents({ write: [] }));
    await again.engine.resume();
    const posted = again.cards.at(-1)!;
    expect(posted.id).not.toBe(card.id);
    expect(card.restored).toBeUndefined();
    expect(posted.restored).toBe(true);

    const model = createModel();
    model.loadThreads(await again.store.threads());
    model.message(posted);
    const events = model.state.threads.T1!;
    expect(movedAt(events, model.state.messages.at(-1))).toBe(
      wrote ? events.findIndex((e) => e.kind === "message" && e.message.id === card.id) : undefined,
    );
    const kinds = threadItems(events, model.state.messages, [], undefined, false, false).map((i) => i.kind);
    expect(kinds.filter((k) => k === "ask" || k === "message")).toEqual([wrote ? "ask" : "message"]);
    if (wrote) expect(kinds.indexOf("ask")).toBeLessThan(kinds.indexOf("you"));
  }
});

test("a blocked card posted again after a restart is marked restored", async () => {
  const repo = await tempRepo();
  const h = harness(repo, fakeAgents({ write: [] }));
  await h.store.save({ id: "T1", title: "Add a", stage: "build", status: "blocked", owned: ["a.txt"], note: "stuck" });
  await h.engine.resume();
  expect(h.cards.map((c) => [c.id.split("-")[1], c.restored])).toEqual([["blocked", true]]);
});
