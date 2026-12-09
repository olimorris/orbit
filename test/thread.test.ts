import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore, type Task, type TaskStatus } from "../src/tasks/store.ts";
import { taskStatus, type ThreadEvent } from "../src/tasks/thread.ts";
import { fitStatus, threadItems } from "../src/tui/thread.tsx";
import { createModel, recordDecision, recordReply } from "../src/tui/model.ts";

test("a thread's events are saved to thread.jsonl and read back into a new model, answers included", async () => {
  const store = new TaskStore(await mkdtemp(join(tmpdir(), "ratchet-thread-")));
  const first = createModel();
  first.onThread((id, e) => void store.thread(id, e));
  first.addThread("T1", { kind: "brief", text: "Do a." });
  first.message({ id: "T1-spec-1", taskId: "T1", stage: "spec", from: "Spec agent", title: "T1 a - approve the spec", summary: "spec" });
  first.openThread("T1");
  recordDecision(first, "T1-spec-1", "reject");
  first.message({ id: "T1-spec-2", taskId: "T1", stage: "spec", from: "Spec agent", title: "T1 a - approve the revised spec", summary: "spec 2" });
  await Bun.sleep(50);
  const saved = await store.threads();
  expect(saved["T1"]!.map((e) => e.kind)).toEqual(["brief", "message", "answer", "message"]);
  const second = createModel();
  second.loadThreads(saved);
  expect(second.state.threads["T1"]).toHaveLength(4);
  // The answered draft is back. The one still waiting comes back from the engine, as it did before threads.
  expect(second.state.messages.map((x) => x.id)).toEqual(["T1-spec-1"]);
  expect(second.state.messages[0]!.answer).toEqual({ kind: "no", text: "rejected" });
});

test("a reply is saved as your words, and the message comes back still waiting", async () => {
  const store = new TaskStore(await mkdtemp(join(tmpdir(), "ratchet-thread-")));
  const first = createModel();
  first.onThread((id, e) => void store.thread(id, e));
  const card = { id: "T1-spec-1", taskId: "T1", stage: "spec" as const, from: "Spec agent", title: "T1 a - approve the spec", summary: "spec" };
  first.message(card);
  expect(recordReply(first, "T1", "shorter please")?.id).toBe("T1-spec-1");
  expect(first.waiting().map((x) => x.id)).toEqual(["T1-spec-1"]);
  await Bun.sleep(50);
  const saved = await store.threads();
  expect(saved["T1"]!.map((e) => e.kind)).toEqual(["message", "say"]);
  const second = createModel();
  second.loadThreads(saved);
  // Nothing marks it answered, so it isn't loaded as answered. The engine posts its card again, and it waits.
  expect(second.state.messages).toEqual([]);
  second.message(card);
  expect(second.waiting().map((x) => x.id)).toEqual(["T1-spec-1"]);
  expect(recordDecision(second, "T1-spec-1", "approve")?.id).toBe("T1-spec-1");
  expect(second.waiting()).toEqual([]);
});

const task = (status: TaskStatus, more: Partial<Task> = {}): Task => ({ id: "T4", title: "a", stage: "build", status, owned: [], ...more });
const move = (stage: Task["stage"], text = "Moved to " + stage): ThreadEvent => ({ kind: "move", at: 1, stage, text });
const moves = [move("build"), move("review"), move("build")];
const counts = { rounds: 2, reviews: 1, sentBack: 1 };
const history = "build → review → build, 2 fix rounds, 1 review, sent back 1× · ";

const cases: [TaskStatus, Partial<Task>, string][] = [
  ["queued", {}, "queued"],
  ["queued", { after: ["T2", "T3"] }, "queued after T2, T3"],
  ["working", {}, "working in build"],
  ["working", { step: "implement" }, "working in build (implement)"],
  ["needs-you", {}, "waiting on you"],
  ["blocked", {}, "blocked"],
  ["blocked", { note: "checks failed" }, "blocked: checks failed"],
  ["done", {}, "done"],
  ["done", { pr: "https://example.com/pr/1" }, "done PR https://example.com/pr/1"],
  ["dropped", {}, "dropped"],
  ["dropped", { note: "not needed" }, "dropped: not needed"],
];

for (const [status, more, stands] of cases) {
  test(`the status of a ${status} task reads "${stands}"`, () => {
    expect(taskStatus(task(status, { ...more, ...counts }), moves)).toBe(history + stands);
    expect(taskStatus(task(status, more), [])).toBe(stands);
  });
}

test("the status counts a stage once in a row, reads nothing said, and stays one line", () => {
  const events: ThreadEvent[] = [
    { kind: "brief", at: 1, text: "secret brief" },
    move("build"), move("build", "Escalated to claude/opus"), move("review"), move("build"),
    { kind: "say", at: 2, from: "orchestrator", text: "secret words" },
    { kind: "message", at: 3, message: { id: "m", taskId: "T4", stage: "build", from: "Ratchet", title: "secret title", summary: "secret summary", at: 3 } },
  ];
  expect(taskStatus(task("blocked", { note: "one\ntwo", reviews: 2 }), events)).toBe("build → review → build, 2 reviews · blocked: one two");
});

test("a narrow status keeps the cut marker for as long as it fits beside where the task stands", () => {
  const fit = (width: number) => fitStatus(task("needs-you"), moves, width);
  const stands = "waiting on you";
  expect(fit(stands.length + 4)).toBe("… · " + stands);
  expect(fit(stands.length + 3)).toBe("…· " + stands);
  expect(fit(stands.length + 2)).toBe(stands);
  expect(fit(8)).toBe("waiting…");
});

const ev = (e: object, at: number) => ({ ...e, at }) as ThreadEvent;
const stageParts = (events: ThreadEvent[], tokens?: Task["tokens"]) =>
  threadItems(events, [], [], undefined, true, tokens).flatMap((i) => (i.kind === "stage" ? [[i.stage, i.parts] as const] : []));
const tok = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0 });

test("a build stage line names the steps that handed in, and the latest line carries the stage's tokens", () => {
  const events = [
    ev({ kind: "move", stage: "build", text: "Moved to build" }, 1),
    ev({ kind: "result", stage: "build", role: "research", text: "r" }, 2),
    ev({ kind: "result", stage: "build", role: "design", text: "d" }, 3),
    ev({ kind: "result", stage: "build", role: "implement", text: "i" }, 4),
    ev({ kind: "move", stage: "review", text: "Moved to review" }, 5),
    ev({ kind: "move", stage: "build", text: "Moved to build" }, 6),
    ev({ kind: "result", stage: "build", role: "implement", text: "i" }, 7),
  ];
  const tokens = { research: tok(1000), design: tok(2000), implement: tok(30_000) };
  expect(stageParts(events, tokens)).toEqual([
    ["build", ["research, design, implement"]],
    ["review", []],
    ["build", ["implement", "round 2", "33k tokens"]],
  ]);
  // Without tokens, a stage with nothing to say has no parts.
  expect(stageParts(events.slice(0, 1))).toEqual([["build", []]]);
});

test("a review stage line gives each reviewer's verdict, the round, and its tokens only on the latest line", () => {
  const review = (reviewer: string, verdict: string, at: number) => ev({ kind: "result", stage: "review", role: "review", reviewer, verdict, risk: "low", text: "t" }, at);
  const events = [
    ev({ kind: "move", stage: "review", text: "Moved to review" }, 1),
    review("codex/gpt-6.2", "changes", 2), review("claude (opus)", "pass", 3),
    ev({ kind: "move", stage: "build", text: "Moved to build" }, 4),
    ev({ kind: "move", stage: "review", text: "Moved to review" }, 5),
    review("codex", "pass", 6), review("claude", "pass", 7),
    ev({ kind: "move", stage: "merge", text: "Moved to merge" }, 8),
    ev({ kind: "move", stage: "merge", text: "Done" }, 9),
  ];
  expect(stageParts(events, { review: tok(12_000), spec: tok(9) })).toEqual([
    ["review", ["codex changes, claude pass"]],
    ["build", []],
    ["review", ["codex pass, claude pass", "round 2", "12k tokens"]],
    ["merge", []],
    // Staying in a stage (Done) is the same round, and says what happened.
    ["merge", ["Done"]],
  ]);
});

test("an engine note sent as a move is its own line, and never a round or the latest line of a stage", () => {
  const events = [
    ev({ kind: "move", stage: "build", text: "Moved to build" }, 1),
    ev({ kind: "result", stage: "build", role: "implement", text: "i" }, 2),
    ev({ kind: "move", stage: "review", text: "Moved to review" }, 3),
    // The engine tags its notes "build", even mid-review.
    ev({ kind: "move", stage: "build", text: "Push failed, retrying" }, 4),
    ev({ kind: "move", stage: "build", text: "Dropped, but Ratchet couldn't close the PR" }, 4.5),
    ev({ kind: "move", stage: "merge", text: "Moved to merge" }, 5),
    ev({ kind: "move", stage: "merge", text: "Done: merged by hand" }, 6),
  ];
  const items = threadItems(events, [], [], undefined, true, { implement: tok(4000) });
  expect(items.map((i) => i.kind)).toEqual(["stage", "result", "stage", "progress", "progress", "stage", "stage"]);
  expect(items[3]).toMatchObject({ text: "Push failed, retrying", at: 4 });
  // The build line keeps its tokens and has no round, and the note doesn't take the review's results.
  expect(items[0]).toMatchObject({ stage: "build", parts: ["implement", "4k tokens"] });
  expect(items[2]).toMatchObject({ stage: "review", parts: [] });
  // Done keeps its note on the line, in the same round.
  expect(items[4]).toMatchObject({ text: "Dropped, but Ratchet couldn't close the PR" });
  expect(items[6]).toMatchObject({ stage: "merge", parts: ["Done: merged by hand"] });
});
