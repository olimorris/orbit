// Questions asked in a thread, and the plan question.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { createModel, recordReply } from "../src/tui/model.ts";
import { setUpEngine, tempRepo, fakeAgents, harness, atReview } from "./fixtures/engine.ts";

setUpEngine();

test("ask_user posts one lettered question in the thread, and every choice is recorded", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.askUser("T1", "Tabs or spaces?", ["tabs", "spaces"]);
  const card = h.cards.at(-1)!;
  expect(card.id).toMatch(/^T1-question-/);
  expect(card.from).toBe("Orchestrator");
  expect(card.summary).toBe("Tabs or spaces?\na) tabs\nb) spaces");
  expect(card.actions).toBeUndefined();
  expect((await h.store.load("T1"))!.question?.id).toBe(card.id);
  await h.engine.dropTask("T1", "not worth it");
  const events = (await h.store.read("T1", "events.jsonl"))!;
  expect(events).toContain('"move":"ask_user"');
  expect(events).toContain('"move":"drop"');
});

test("ask_user works on blocked, needs-you, done and dropped tasks, and refuses queued, working and spec", async () => {
  const h = await atReview(await tempRepo());
  for (const [stage, status, ok] of [
    ["build", "blocked", true],
    ["review", "needs-you", true],
    ["merge", "done", true],
    ["build", "dropped", true],
    ["build", "queued", false],
    ["build", "working", false],
    ["spec", "needs-you", false],
  ] as const) {
    await h.store.save({ id: "T9", title: "x", stage, status, owned: ["src"] });
    if (ok) {
      await h.engine.askUser("T9", "q?", ["a", "b"]);
      expect((await h.store.load("T9"))!.question).toBeDefined();
    } else await expect(h.engine.askUser("T9", "q?", ["a", "b"])).rejects.toThrow(`T9 is at ${stage}, ${status}`);
  }
  await h.store.save({ id: "T8", title: "x", stage: "build", status: "blocked", owned: ["src"] });
  await expect(h.engine.askUser("T8", "q?", ["only"])).rejects.toThrow("at least two");
});

test("a second ask_user is refused while a question is open, and works once it's answered or the orchestrator moves", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.askUser("T1", "Tabs or spaces?", ["tabs", "spaces"]);
  await expect(h.engine.askUser("T1", "Again?", ["x", "y"])).rejects.toThrow("Tabs or spaces?");
  await h.engine.questionAnswered("T1");
  expect((await h.store.load("T1"))!.question).toBeUndefined();
  await h.engine.askUser("T1", "Again?", ["x", "y"]);
  await h.engine.dropTask("T1", "no");
  expect((await h.store.load("T1"))!.question).toBeUndefined();
  await h.engine.askUser("T1", "Third?", ["x", "y"]);
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "blocked", owned: ["src"] });
  await h.engine.askUser("T2", "Q?", ["x", "y"]);
  await h.engine.addOwnedPaths("T2", ["docs"], "needs docs");
  expect((await h.store.load("T2"))!.question).toBeUndefined();
  await h.engine.askUser("T2", "Q2?", ["x", "y"]);
});

test("widening a waiting task's paths closes its question and shows the message it replaced again", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.askUser("T1", "Q?", ["x", "y"]);
  const n = h.cards.length;
  await h.engine.addOwnedPaths("T1", ["docs"], "needs docs");
  expect(await h.store.load("T1")).toMatchObject({ status: "needs-you", owned: ["src", "docs"] });
  expect((await h.store.load("T1"))!.question).toBeUndefined();
  expect(h.answered).toEqual(["T1 added owned paths docs: needs docs"]);
  expect(h.cards.length).toBe(n + 1);
  expect(h.cards.at(-1)!.id).toMatch(/^T1-review-/);
});

test("answering a question shows the message it replaced again, with its a and r", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.askUser("T1", "Q?", ["x", "y"]);
  const n = h.cards.length;
  await h.engine.questionAnswered("T1");
  expect(h.cards.length).toBe(n + 1);
  expect(h.cards.at(-1)!.id).toMatch(/^T1-review-/);
  expect(h.cards.at(-1)!.actions).toEqual(["open PR anyway", "stop"]);
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "blocked", owned: ["src"] });
  await h.engine.askUser("T2", "Q?", ["x", "y"]);
  await h.engine.questionAnswered("T2");
  expect(h.cards.at(-1)!.id).toMatch(/^T2-blocked-/);
  expect(h.cards.at(-1)!.actions).toEqual(["retry", "drop"]);
});

test("resume shows an open question in place of the task's usual message", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.askUser("T1", "Q?", ["x", "y"]);
  h.cards.length = 0;
  await h.engine.resume();
  expect(h.cards.filter((c) => c.taskId === "T1").map((c) => c.id.split("-")[1])).toEqual(["question"]);
});

test("a reply in the thread answers the question with its text", async () => {
  const m = createModel();
  m.message({
    id: "T1-question-1",
    taskId: "T1",
    stage: "review",
    from: "Orchestrator",
    title: "q",
    summary: "Q?\na) x\nb) y",
  });
  recordReply(m, "T1", "b, but keep the old flag");
  expect(m.state.messages[0]!.answer).toEqual({ kind: "reply", text: "b, but keep the old flag" });
  expect(m.waiting()).toEqual([]);
});

test("ask_user refuses an unknown task and an empty question, and two calls at once post one question", async () => {
  const h = await atReview(await tempRepo());
  await expect(h.engine.askUser("T9", "q?", ["x", "y"])).rejects.toThrow("Call list_tasks");
  await expect(h.engine.askUser("T1", "  ", ["x", "y"])).rejects.toThrow("needs some text");
  const n = h.cards.length;
  const both = await Promise.allSettled([
    h.engine.askUser("T1", "One?", ["x", "y"]),
    h.engine.askUser("T1", "Two?", ["x", "y"]),
  ]);
  expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(h.cards.length).toBe(n + 1);
});

test("send_back and overrule close an open question as the orchestrator's move", async () => {
  const h = await atReview(await tempRepo());
  await h.engine.askUser("T1", "Q?", ["x", "y"]);
  await h.engine.overrule("T1", "claude/opus", "not in the spec");
  expect((await h.store.load("T1"))!.question).toBeUndefined();
  await h.store.save({ id: "T2", title: "b", stage: "build", status: "blocked", owned: ["src"] });
  await h.engine.askUser("T2", "Q?", ["x", "y"]);
  await h.engine.sendBack("T2", "carry on");
  expect((await h.store.load("T2"))!.question).toBeUndefined();
  expect(h.answered).toContain("T2 sent back: carry on");
  expect(h.answered.some((a) => a.includes("Orbit moved the task on"))).toBe(false);
});

test("a done or dropped task's open question shows after a restart, and a stale copy keeps it", async () => {
  const h = harness(await tempRepo(), fakeAgents({ write: [] }));
  for (const [id, status] of [
    ["T1", "done"],
    ["T2", "dropped"],
  ] as const) {
    await h.store.save({ id, title: "a", stage: "build", status, owned: ["src"] });
    const stale = (await h.store.load(id))!;
    await h.engine.askUser(id, "Q?", ["x", "y"]);
    await h.engine.moves.change(stale, { rounds: 1 });
    expect((await h.store.load(id))!.question?.text).toBe("Q?\na) x\nb) y");
  }
  h.cards.length = 0;
  await h.engine.resume();
  expect(h.cards.map((c) => `${c.taskId} ${c.id.split("-")[1]}`).sort()).toEqual(["T1 question", "T2 question"]);
});

test("a plan question is saved in a file, refused twice, and shows on a fresh engine until it's answered", async () => {
  const repo = await tempRepo();
  const file = join(repo, ".orbit/state/plan-question.json");
  const first = harness(repo, fakeAgents({ write: [] }));
  expect(() => first.engine.askPlan("  ", ["x", "y"])).toThrow("needs some text");
  expect(() => first.engine.askPlan("q?", ["only", " "])).toThrow("at least two");
  expect(await Bun.file(file).exists()).toBe(false);
  first.engine.askPlan("Ship it as one feature?\nI recommend a.", ["one", "two"]);
  expect((await Bun.file(file).json()).text).toBe("Ship it as one feature?\nI recommend a.\na) one\nb) two");
  expect(() => first.engine.askPlan("Another?", ["x", "y"])).toThrow('"Ship it as one feature?"');

  const next = harness(repo, fakeAgents({ write: [] }));
  const shown: string[] = [];
  const planned = (next.engine as unknown as { on: { plan?: (q: { text: string }) => void } }).on;
  planned.plan = (q) => shown.push(q.text.split("\n")[0]!);
  await next.engine.resume();
  expect(shown).toEqual(["Ship it as one feature?"]);
  expect(() => next.engine.askPlan("Another?", ["x", "y"])).toThrow("Ship it as one feature?");
  expect(next.engine.planAnswered()?.text).toContain("b) two");
  expect(await Bun.file(file).exists()).toBe(false);
  expect(next.engine.planAnswered()).toBeUndefined();
  next.engine.askPlan("Another?", ["x", "y"]);
});
