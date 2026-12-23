import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore, type Task, type TaskStatus } from "../src/tasks/store.ts";
import { taskStatus, type Message, type ThreadEvent } from "../src/tasks/thread.ts";
import { stageDivider, threadItems, type SpecItem } from "../src/tui/thread.tsx";
import { diffSpec, parseSpec, specFolded, specLabel } from "../src/tui/spec.ts";
import { createModel, recordDecision, recordReply } from "../src/tui/model.ts";

/** The thread's writes are fire-and-forget: this waits until n events are saved for the task, not a fixed time. */
const savedThreads = async (store: TaskStore, id: string, n: number) => {
  for (let i = 0; i < 200 && ((await store.threads())[id]?.length ?? 0) < n; i++) await Bun.sleep(10);
  return store.threads();
};

test("a thread's events are saved to thread.jsonl and read back into a new model, answers included", async () => {
  const store = new TaskStore(await mkdtemp(join(tmpdir(), "orbit-thread-")));
  const first = createModel();
  first.onThread((id, e) => void store.thread(id, e));
  first.addThread("T1", { kind: "brief", text: "Do a." });
  first.message({ id: "T1-spec-1", taskId: "T1", stage: "spec", from: "Spec agent", title: "T1 a - approve the spec", summary: "spec" });
  first.openThread("T1");
  recordDecision(first, "T1-spec-1", "reject");
  first.message({ id: "T1-spec-2", taskId: "T1", stage: "spec", from: "Spec agent", title: "T1 a - approve the revised spec", summary: "spec 2" });
  const saved = await savedThreads(store, "T1", 4);
  expect(saved["T1"]!.map((e) => e.kind)).toEqual(["brief", "message", "answer", "message"]);
  const second = createModel();
  second.loadThreads(saved);
  expect(second.state.threads["T1"]).toHaveLength(4);
  // The answered draft is back. The one still waiting comes back from the engine, as it did before threads.
  expect(second.state.messages.map((x) => x.id)).toEqual(["T1-spec-1"]);
  expect(second.state.messages[0]!.answer).toEqual({ kind: "no", text: "rejected" });
});

test("a brief's skills are saved with it, and read back into the same line", async () => {
  const store = new TaskStore(await mkdtemp(join(tmpdir(), "orbit-thread-")));
  const first = createModel();
  first.onThread((id, e) => void store.thread(id, e));
  first.addThread("T1", { kind: "brief", text: "Do a.", skills: [{ name: "pdf", roles: ["worker"] }, { name: "code-review", roles: ["reviewer"] }] });
  first.addThread("T2", { kind: "brief", text: "Do b." });
  await savedThreads(store, "T1", 1);
  const second = createModel();
  second.loadThreads(await savedThreads(store, "T2", 1));
  const items = (id: string) => threadItems(second.state.threads[id]!, [], []);
  expect(items("T1")).toEqual([{ kind: "brief", text: "Do a.", skills: "Skills: pdf (worker), code-review (reviewer)" }]);
  expect(items("T2")).toEqual([{ kind: "brief", text: "Do b." }]);
  expect(second.history("T1")).toBe("Brief: Do a.\n\nSkills: pdf (worker), code-review (reviewer)");
});

test("a reply is saved as your words, and the message comes back still waiting", async () => {
  const store = new TaskStore(await mkdtemp(join(tmpdir(), "orbit-thread-")));
  const first = createModel();
  first.onThread((id, e) => void store.thread(id, e));
  const card = { id: "T1-spec-1", taskId: "T1", stage: "spec" as const, from: "Spec agent", title: "T1 a - approve the spec", summary: "spec" };
  first.message(card);
  expect(recordReply(first, "T1", "shorter please")?.id).toBe("T1-spec-1");
  expect(first.waiting().map((x) => x.id)).toEqual(["T1-spec-1"]);
  const saved = await savedThreads(store, "T1", 2);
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
  ["working", { step: "build" }, "working in build"],
  ["working", { step: "research" }, "working in build (research)"],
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
    { kind: "message", at: 3, message: { id: "m", taskId: "T4", stage: "build", from: "Orbit", title: "secret title", summary: "secret summary", at: 3 } },
  ];
  expect(taskStatus(task("blocked", { note: "one\ntwo", reviews: 2 }), events)).toBe("build → review → build, 2 reviews · blocked: one two");
});

test("the header's third line says where the task ended up: the PR it merged as, what it waits on, why it stopped", async () => {
  const { neededLine } = await import("../src/tui/thread.tsx");
  expect(neededLine(task("done", { pr: "https://github.com/o/r/pull/109" }), undefined, 80)!.text).toBe("✓ Done · merged as PR #109");
  expect(neededLine(task("queued", { after: ["T3"] }), undefined, 80)).toBeUndefined();
  expect(neededLine(task("blocked", { note: "tests\nfail" }), undefined, 80)!.text).toBe("■ Blocked: tests fail");
});

const ev = (e: object, at: number) => ({ ...e, at }) as ThreadEvent;
const stageParts = (events: ThreadEvent[], tokens?: Task["tokens"]) =>
  threadItems(events, [], [], undefined, true, tokens).flatMap((i) => (i.kind === "stage" ? [[i.stage, [...i.parts, ...(i.round ? ["round " + i.round] : []), ...(i.tokens ? [i.tokens] : [])]] as const] : []));
const tok = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0 });

test("a build stage heading names the steps that handed in, and the latest line carries the stage's tokens", () => {
  const events = [
    ev({ kind: "move", stage: "build", text: "Moved to build" }, 1),
    ev({ kind: "result", stage: "build", role: "research", text: "r" }, 2),
    ev({ kind: "result", stage: "build", role: "design", text: "d" }, 3),
    ev({ kind: "result", stage: "build", role: "implement", text: "i" }, 4),
    ev({ kind: "move", stage: "review", text: "Moved to review" }, 5),
    ev({ kind: "move", stage: "build", text: "Moved to build" }, 6),
    ev({ kind: "result", stage: "build", role: "implement", text: "i" }, 7),
  ];
  const tokens = { research: tok(1000), design: tok(2000), build: tok(30_000) };
  expect(stageParts(events, tokens)).toEqual([
    ["build", ["research, design, implement"]],
    ["review", []],
    ["build", ["implement", "round 2", "33k tokens"]],
  ]);
  // Without tokens, a stage with nothing to say has no parts.
  expect(stageParts(events.slice(0, 1))).toEqual([["build", []]]);
});

test("a review heading counts its reviewers, gives the round, and its tokens only on the latest round", () => {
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
    ["review", ["2 reviewers"]],
    ["build", []],
    ["review", ["2 reviewers", "round 2", "12k tokens"]],
    // Staying in a stage (Done) is the same section, so it's no heading: it ends the section with a line of its own.
    ["merge", []],
  ]);
  expect(threadItems(events, [], []).at(-1)).toMatchObject({ kind: "outcome", text: "Done", dropped: false });
});

test("an engine note sent as a move is its own line, and never a round or the latest line of a stage", () => {
  const events = [
    ev({ kind: "move", stage: "build", text: "Moved to build" }, 1),
    ev({ kind: "result", stage: "build", role: "implement", text: "i" }, 2),
    ev({ kind: "move", stage: "review", text: "Moved to review" }, 3),
    // The engine tags its notes "build", even mid-review.
    ev({ kind: "move", stage: "build", text: "Push failed, retrying" }, 4),
    ev({ kind: "move", stage: "build", text: "Dropped, but Orbit couldn't close the PR" }, 4.5),
    ev({ kind: "move", stage: "merge", text: "Moved to merge" }, 5),
    ev({ kind: "move", stage: "merge", text: "Done: merged by hand" }, 6),
  ];
  const items = threadItems(events, [], [], undefined, true, { build: tok(4000) });
  expect(items.map((i) => i.kind)).toEqual(["stage", "result", "stage", "progress", "progress", "stage", "outcome"]);
  expect(items[3]).toMatchObject({ text: "Push failed, retrying", at: 4 });
  // The build line keeps its tokens and has no round, and the note doesn't take the review's results.
  expect(items[0]).toMatchObject({ stage: "build", parts: ["implement"], tokens: "4k tokens" });
  expect(items[2]).toMatchObject({ stage: "review", parts: [] });
  // Done ends its section with its note, in the same round.
  expect(items[4]).toMatchObject({ text: "Dropped, but Orbit couldn't close the PR" });
  expect(items[5]).toMatchObject({ stage: "merge", parts: [] });
  expect(items[6]).toMatchObject({ kind: "outcome", text: "Merged by hand", dropped: false });
});

const specText = (criteria: string[], paths: string[]) =>
  `# Task\n\n## What to build\nA thing.\n\n## Acceptance criteria\n${criteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}\n\n## Owned paths\n${paths.map((p) => `- \`${p}\``).join("\n")}\n\n## Out of scope\n- Nothing.\n`;

test("a spec diff compares criteria by text, ignoring number and spacing, and paths exactly", () => {
  const before = parseSpec(specText(["Keeps   going.", "Stops when asked.", "Logs it."], ["src/a.ts", "src/b.ts"]));
  // Criterion 1 moved to 2 (renumbered), "Stops when asked." is reworded, "Logs it." is gone, one is new. b.ts out, c.ts in.
  const now = parseSpec(specText(["Stops at once when asked.", "Keeps going.", "Counts it."], ["src/a.ts", "src/c.ts"]));
  const d = diffSpec(before, now);
  // Added: the reworded one and the new one. The renumbered, re-spaced one is the same criterion.
  expect(d.added.map((i) => now.criteria[i]!.text)).toEqual(["Stops at once when asked.", "Counts it."]);
  // Removed: the old wording of the reworded one, and the dropped one.
  expect(d.removed.map((c) => c.text)).toEqual(["Stops when asked.", "Logs it."]);
  expect(d.addedPaths).toEqual(["src/c.ts"]);
  expect(d.removedPaths).toEqual(["src/b.ts"]);
  expect(specLabel(2, d)).toBe("Spec v2 · 3 added, 3 removed");
  expect(specLabel(1)).toBe("Spec v1");
  expect(specLabel(3, diffSpec(now, now))).toBe("Spec v3 · no changes");
  expect(specFolded(1, before)).toBe("Spec v1 · 3 criteria · 2 paths · replaced");
});

test("a spec's owned paths and criteria are parsed out of its prose", () => {
  const s = parseSpec(specText(["One.", "Two."], ["src/a.ts"]));
  expect(s.criteria.map((c) => c.label + " " + c.text)).toEqual(["1. One.", "2. Two."]);
  expect(s.paths).toEqual(["src/a.ts"]);
  const prose = s.blocks.filter((b) => b.kind === "prose").map((b) => (b as { text: string }).text).join("\n");
  expect(prose).toContain("## What to build");
  expect(prose).toContain("## Out of scope");
  expect(prose).not.toContain("Owned paths");
});

test("each spec result is a spec item numbered by version, and only the latest is in full", () => {
  const spec = (n: number, texts: string[], paths: string[]): ThreadEvent => ({ kind: "result", at: n, stage: "spec", role: "spec", text: specText(texts, paths), owned: paths, checks: ["bun test"] });
  const items = threadItems([spec(1, ["A.", "B."], ["src/a.ts"]), spec(2, ["A.", "C."], ["src/a.ts", "src/b.ts"])], [], []);
  const specs = items.filter((i) => i.kind === "spec") as SpecItem[];
  expect(specs.map((s) => [s.version, s.latest, s.label])).toEqual([
    [1, false, "Spec v1 · 2 criteria · 1 path · replaced"],
    [2, true, "Spec v2 · 2 added, 1 removed"],
  ]);
  expect(specs[1]!.checks).toEqual(["bun test"]);
  // A thread with no spec event has no spec item, and an old event with no owned paths or checks still loads.
  expect(threadItems([], [], []).some((i) => i.kind === "spec")).toBe(false);
  const old = threadItems([{ kind: "result", at: 1, stage: "spec", role: "spec", text: specText(["A."], ["src/a.ts"]) }], [], []);
  expect(old[0]).toMatchObject({ kind: "spec", version: 1, latest: true, checks: [] });
});

test("the sticky line is only the line range, right-aligned", async () => {
  const { stickyLine } = await import("../src/tui/thread.tsx");
  const v = { from: 1, to: 21, total: 69, more: 48 };
  expect(stickyLine(v, 30)).toBe(" ".repeat(30 - "lines 1–21 of 69".length) + "lines 1–21 of 69");
  expect(stickyLine(v, 10)).not.toContain("Brief");
});

const dividerLine = (says: Parameters<typeof stageDivider>[2], width: number, stage = "build") => {
  const d = stageDivider(stage, 1_000_000, says, width);
  return "── " + d.name + d.said + " " + d.fill + (d.right ? " " + d.right : "") + d.end.slice(d.end ? d.right.length + 1 : 0);
};

test("a stage divider fills the width: name, round and details at the left, tokens and time at the right", () => {
  const line = dividerLine({ parts: ["implement"], round: 2, tokens: "89k tokens" }, 80, "BUILD");
  expect(Bun.stringWidth(line)).toBe(80);
  expect(line).toMatch(/^── build · round 2 · implement ─+ 89k tokens · \d\d:\d\d ──$/);
  expect(dividerLine({ parts: [] }, 60, "merge")).toMatch(/^── merge ─+ \d\d:\d\d ──$/);
});

test("a short divider cuts the details before the name, round, tokens or time", () => {
  const says = { parts: ["claude/opus ✓ approve", "medium risk", "3 notes"], round: 2, tokens: "89k tokens" };
  for (const width of [70, 55, 46, 44]) {
    const line = dividerLine(says, width, "review");
    expect(Bun.stringWidth(line)).toBe(width);
    expect(line).toMatch(/^── review · round 2.* ─{2,} 89k tokens · \d\d:\d\d ──$/);
  }
  expect(dividerLine(says, 55, "review")).toContain("…");
});

const say = (from: "you" | "orchestrator" | "worker", text: string, at: number) => ev({ kind: "say", from, text }, at);
const moveTo = (stage: string, at: number) => ev({ kind: "move", stage, text: "Moved to " + stage }, at);
const shown = (events: ThreadEvent[], since?: number, messages: Message[] = []) =>
  threadItems(events, messages, [], since).map((i) => (i.kind === "stage" ? "── " + i.stage : "text" in i ? i.text : i.kind));
const held = (at: number) => ev({ kind: "message", message: { id: "T4-merge-a", taskId: "T4", stage: "merge", from: "Orbit", title: "held", summary: "held", at } }, at);

test("a reply shows above the divider that started after your message, its later parts too", () => {
  for (const from of ["orchestrator", "worker"] as const) {
    const events = [moveTo("merge", 1), say("you", "question", 2), say(from, "part one", 3), moveTo("build", 4), say(from, "part two", 5), moveTo("review", 6), say(from, "part three", 7)];
    expect(shown(events)).toEqual(["── merge", "question", "part one", "part two", "part three", "── build", "── review"]);
  }
  // A reply to a written answer moves the same way, whole, when the stage started before its first word.
  const events = [ev({ kind: "answer", id: "a", answer: { kind: "reply", text: "question" } }, 1), moveTo("build", 2), say("orchestrator", "answer", 3)];
  expect(shown(events)).toEqual(["question", "answer", "── build"]);
});

test("words after a result, a message to you or Done are news, and stay in their stage", () => {
  const ends = [
    ev({ kind: "result", stage: "build", role: "implement", text: "built" }, 5),
    held(5),
    ev({ kind: "move", stage: "build", text: "Done" }, 5),
  ];
  for (const end of ends) {
    const items = shown([say("you", "question", 1), say("orchestrator", "reply", 2), moveTo("build", 3), end, say("orchestrator", "news", 6)]);
    expect(items.indexOf("reply")).toBeLessThan(items.indexOf("── build"));
    expect(items.indexOf("news")).toBeGreaterThan(items.indexOf("── build"));
  }
  // Your next message starts a new question, so its reply doesn't join the old one.
  expect(shown([say("you", "a", 1), say("orchestrator", "b", 2), moveTo("build", 3), say("you", "c", 4), say("orchestrator", "d", 5)])).toEqual(["a", "b", "── build", "c", "d"]);
});

test("the send-back line is hidden when the orchestrator's reply has words after it", () => {
  const sentBack = ev({ kind: "answer", id: "T4-merge-a", answer: { kind: "handled", text: "the orchestrator sent back: tighten it" } }, 3);
  const line = "The orchestrator sent back: tighten it";
  const before = [held(1), say("you", "question", 2), sentBack, moveTo("build", 4)];
  expect(shown([...before, say("orchestrator", "I've sent it back.", 5)])).not.toContain(line);
  expect(shown([...before, say("orchestrator", "I've sent it back.", 5)])).toContain("I've sent it back.");
  expect(shown(before)).toContain(line);
  // Words before the send-back only, the worker's words, or no message of yours: the line stays.
  expect(shown([held(1), say("you", "question", 2), say("orchestrator", "Looking.", 2.5), sentBack])).toContain(line);
  expect(shown([...before, say("worker", "On it.", 5)])).toContain(line);
  expect(shown([held(1), sentBack, say("orchestrator", "Sent it back.", 4)])).toContain(line);
});

test("a new reply that moves up takes the marker with it, and what you've read below it stays read", () => {
  const events = [say("you", "question", 1), moveTo("build", 2), ev({ kind: "progress", stage: "build", role: "implement", text: "read" }, 3), say("orchestrator", "reply", 5), ev({ kind: "progress", stage: "build", role: "implement", text: "unread" }, 6)];
  const items = threadItems(events, [], [], 4);
  expect(items.map((i) => i.kind)).toEqual(["you", "new", "orchestrator", "stage", "progress", "progress"]);
  expect(items.map((i) => !!i.seen)).toEqual([false, false, false, true, true, false]);
});

test("a thread loaded from disk draws the reply above the divider", () => {
  const model = createModel({ planning: false });
  // Saved when the turn ended, so the reply's line comes after the move in the file.
  model.loadThreads({ T4: [say("you", "question", 1), moveTo("build", 3), say("orchestrator", "reply", 2), say("orchestrator", "more", 4)] });
  expect(shown(model.state.threads.T4!)).toEqual(["question", "reply", "more", "── build"]);
});
