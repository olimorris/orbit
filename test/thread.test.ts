import { expect, test } from "bun:test";
import { join } from "node:path";
import { TaskStore, type Task, type TaskStatus } from "../src/tasks/store.ts";
import { taskStatus, type Message, type ThreadEvent } from "../src/tasks/thread.ts";
import { pathRuns, stageDivider, threadItems, type SpecItem, type ThreadItem } from "../src/tui/thread/thread.tsx";
import { setIcons } from "../src/tui/icons.ts";
import { diffSpec, parseSpec, specLabel } from "../src/tui/thread/spec.ts";
import { createModel, recordDecision, recordReply } from "../src/tui/model.ts";
import { tempDir } from "./temp.ts";

/** The thread's writes are fire-and-forget: this waits until n events are saved for the task, not a fixed time. */
const savedThreads = async (store: TaskStore, id: string, n: number) => {
  for (let i = 0; i < 200 && ((await store.threads())[id]?.length ?? 0) < n; i++) await Bun.sleep(10);
  return store.threads();
};

test("a thread's events are saved to thread.jsonl and read back into a new model, answers included", async () => {
  const store = new TaskStore(tempDir("orbit-thread-"));
  const first = createModel();
  first.onThread((id, e) => void store.thread(id, e));
  first.addThread("T1", { kind: "brief", text: "Do a." });
  first.message({
    id: "T1-spec-1",
    taskId: "T1",
    stage: "spec",
    from: "Spec agent",
    title: "T1 a - approve the spec",
    summary: "spec",
  });
  first.openThread("T1");
  recordDecision(first, "T1-spec-1", "reject");
  first.message({
    id: "T1-spec-2",
    taskId: "T1",
    stage: "spec",
    from: "Spec agent",
    title: "T1 a - approve the revised spec",
    summary: "spec 2",
  });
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
  const store = new TaskStore(tempDir("orbit-thread-"));
  const first = createModel();
  first.onThread((id, e) => void store.thread(id, e));
  first.addThread("T1", {
    kind: "brief",
    text: "Do a.",
    skills: [
      { name: "pdf", roles: ["worker"] },
      { name: "code-review", roles: ["reviewer"] },
    ],
  });
  first.addThread("T2", { kind: "brief", text: "Do b." });
  await savedThreads(store, "T1", 1);
  const second = createModel();
  second.loadThreads(await savedThreads(store, "T2", 1));
  const items = (id: string) => threadItems(second.state.threads[id]!, [], []);
  const spec = { kind: "stage" as const, stage: "spec" as const, at: expect.any(Number), parts: [] };
  expect(items("T1")).toEqual([
    spec,
    { kind: "brief", at: expect.any(Number), text: "Do a.", skills: "Skills: pdf (worker), code-review (reviewer)" },
  ]);
  expect(items("T2")).toEqual([spec, { kind: "brief", at: expect.any(Number), text: "Do b." }]);
  expect(second.history("T1")).toBe("Brief: Do a.\n\nSkills: pdf (worker), code-review (reviewer)");
});

test("a reply is saved as your words, and the message comes back still waiting", async () => {
  const store = new TaskStore(tempDir("orbit-thread-"));
  const first = createModel();
  first.onThread((id, e) => void store.thread(id, e));
  const card = {
    id: "T1-spec-1",
    taskId: "T1",
    stage: "spec" as const,
    from: "Spec agent",
    title: "T1 a - approve the spec",
    summary: "spec",
  };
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

const task = (status: TaskStatus, more: Partial<Task> = {}): Task => ({
  id: "T4",
  title: "a",
  stage: "build",
  status,
  owned: [],
  ...more,
});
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
    move("build"),
    move("build", "Escalated to claude/opus"),
    move("review"),
    move("build"),
    { kind: "say", at: 2, from: "orchestrator", text: "secret words" },
    {
      kind: "message",
      at: 3,
      message: {
        id: "m",
        taskId: "T4",
        stage: "build",
        from: "Orbit",
        title: "secret title",
        summary: "secret summary",
        at: 3,
      },
    },
  ];
  expect(taskStatus(task("blocked", { note: "one\ntwo", reviews: 2 }), events)).toBe(
    "build → review → build, 2 reviews · blocked: one two",
  );
});

test("the header's third line says where the task ended up: merged, what it waits on, why it stopped", async () => {
  const { neededLine } = await import("../src/tui/thread/thread.tsx");
  expect(neededLine(task("done", { pr: "https://github.com/o/r/pull/109" }), undefined, 80)!.text).toBe(
    "✓ Done · merged",
  );
  expect(neededLine(task("queued", { after: ["T3"] }), undefined, 80)).toBeUndefined();
  expect(neededLine(task("blocked", { note: "tests\nfail" }), undefined, 80)!.text).toBe("■ Blocked: tests fail");
});

const ev = (e: object, at: number) => ({ ...e, at }) as ThreadEvent;
const stageParts = (events: ThreadEvent[]) =>
  threadItems(events, [], []).flatMap((i) =>
    i.kind === "stage" ? [[i.stage, [...i.parts, ...(i.round ? ["round " + i.round] : [])]] as const] : [],
  );

test("a build stage heading names the steps that handed in, and the round", () => {
  const events = [
    ev({ kind: "move", stage: "build", text: "Moved to build" }, 1),
    ev({ kind: "result", stage: "build", role: "research", text: "r" }, 2),
    ev({ kind: "result", stage: "build", role: "design", text: "d" }, 3),
    ev({ kind: "result", stage: "build", role: "implement", text: "i" }, 4),
    ev({ kind: "move", stage: "review", text: "Moved to review" }, 5),
    ev({ kind: "move", stage: "build", text: "Moved to build" }, 6),
    ev({ kind: "result", stage: "build", role: "implement", text: "i" }, 7),
  ];
  expect(stageParts(events)).toEqual([
    ["build", ["research, design, implement"]],
    ["review", []],
    ["build", ["implement", "round 2"]],
  ]);
  // A stage with nothing to say has no parts.
  expect(stageParts(events.slice(0, 1))).toEqual([["build", []]]);
});

test("a review heading counts its reviewers, and gives the round", () => {
  const review = (reviewer: string, verdict: string, at: number) =>
    ev({ kind: "result", stage: "review", role: "review", reviewer, verdict, risk: "low", text: "t" }, at);
  const events = [
    ev({ kind: "move", stage: "review", text: "Moved to review" }, 1),
    review("codex/gpt-6.2", "changes", 2),
    review("claude (opus)", "pass", 3),
    ev({ kind: "move", stage: "build", text: "Moved to build" }, 4),
    ev({ kind: "move", stage: "review", text: "Moved to review" }, 5),
    review("codex", "pass", 6),
    review("claude", "pass", 7),
    ev({ kind: "move", stage: "merge", text: "Moved to merge" }, 8),
    ev({ kind: "move", stage: "merge", text: "Done" }, 9),
  ];
  expect(stageParts(events)).toEqual([
    ["review", ["2 reviewers"]],
    ["build", []],
    ["review", ["2 reviewers", "round 2"]],
    // Staying in a stage (Done) is the same section, so it's no heading: it ends the section with a line of its own.
    ["merge", []],
  ]);
  expect(threadItems(events, [], []).at(-1)).toMatchObject({ kind: "outcome", text: "Done", dropped: false });
});

test("an engine note sent as a move is its own line, and never a round", () => {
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
  const items = threadItems(events, [], []);
  expect(items.map((i) => i.kind)).toEqual(["stage", "result", "stage", "progress", "progress", "stage", "outcome"]);
  expect(items[3]).toMatchObject({ text: "Push failed, retrying", at: 4 });
  // The build line has no round, and the note doesn't take the review's results.
  expect(items[0]).toMatchObject({ stage: "build", parts: ["implement"] });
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
  const now = parseSpec(
    specText(["Stops at once when asked.", "Keeps going.", "Counts it."], ["src/a.ts", "src/c.ts"]),
  );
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
  expect(specLabel(1, undefined, true)).toBe("Spec v1 · replaced");
  expect(specLabel(2, d, true)).toBe("Spec v2 · 3 added, 3 removed · replaced");
});

test("a spec's owned paths and criteria are parsed out of its prose", () => {
  const s = parseSpec(specText(["One.", "Two."], ["src/a.ts"]));
  expect(s.criteria.map((c) => c.label + " " + c.text)).toEqual(["1. One.", "2. Two."]);
  expect(s.paths).toEqual(["src/a.ts"]);
  const prose = s.blocks
    .filter((b) => b.kind === "prose")
    .map((b) => (b as { text: string }).text)
    .join("\n");
  expect(prose).toContain("## What to build");
  expect(prose).toContain("## Out of scope");
  expect(prose).not.toContain("Owned paths");
});

test("a # line inside a nested fence splits no spec and starts no section", () => {
  for (const [outer, inner] of [
    ["````", "```"],
    ["~~~", "```"],
    ["- ````", "```"],
  ]) {
    const fence = [
      outer + "md",
      inner,
      "# Owned paths",
      "# Acceptance criteria",
      "1. Not one.",
      inner,
      "# Owned paths",
      outer!.replace("- ", ""),
    ];
    const s = parseSpec(["## What to build", ...fence, "Then this.", "## Acceptance criteria", "1. One."].join("\n"));
    expect(s.blocks).toEqual([
      { kind: "prose", text: ["## What to build", ...fence, "Then this."].join("\n") },
      { kind: "prose", text: "## Acceptance criteria" },
      { kind: "criteria", items: [{ label: "1.", text: "One." }] },
    ]);
  }
});

test("each spec result is a spec item numbered by version, and an older one says it was replaced", () => {
  const spec = (n: number, texts: string[], paths: string[]): ThreadEvent => ({
    kind: "result",
    at: n,
    stage: "spec",
    role: "spec",
    text: specText(texts, paths),
    owned: paths,
    checks: ["bun test"],
  });
  const items = threadItems(
    [spec(1, ["A.", "B."], ["src/a.ts"]), spec(2, ["A.", "C."], ["src/a.ts", "src/b.ts"])],
    [],
    [],
  );
  const specs = items.filter((i) => i.kind === "spec") as SpecItem[];
  expect(specs.map((s) => [s.version, s.latest, s.label])).toEqual([
    [1, false, "Spec v1 · replaced"],
    [2, true, "Spec v2 · 2 added, 1 removed"],
  ]);
  expect(specs[1]!.checks).toEqual(["bun test"]);
  // A thread with no spec event has no spec item, and an old event with no owned paths or checks still loads.
  expect(threadItems([], [], []).some((i) => i.kind === "spec")).toBe(false);
  const old = threadItems(
    [{ kind: "result", at: 1, stage: "spec", role: "spec", text: specText(["A."], ["src/a.ts"]) }],
    [],
    [],
  );
  expect(old.at(-1)).toMatchObject({ kind: "spec", version: 1, latest: true, checks: [] });
});

test("the row above a thread is the item at the top, when there is one, and the line range, right-aligned", async () => {
  const { stickyLine } = await import("../src/tui/thread/thread.tsx");
  const v = { from: 1, to: 21, total: 69, more: 48 };
  expect(stickyLine(v, 30)).toBe(" ".repeat(30 - "lines 1–21 of 69".length) + "lines 1–21 of 69");
  expect(stickyLine({ ...v, name: "Spec v1" }, 40)).toBe(
    " ".repeat(40 - "Spec v1 · lines 1–21 of 69".length) + "Spec v1 · lines 1–21 of 69",
  );
  expect(Bun.stringWidth(stickyLine({ ...v, name: "Spec v1" }, 10))).toBe(10);
});

const dividerLine = (says: Parameters<typeof stageDivider>[2], width: number, stage = "build") => {
  const d = stageDivider(stage, 1_000_000, says, width);
  return (
    "── " +
    d.name +
    d.said +
    " " +
    d.fill +
    (d.right ? " " + d.right : "") +
    d.end.slice(d.end ? d.right.length + 1 : 0)
  );
};

test("a stage divider fills the width: name, round and details at the left, the time at the right", () => {
  const line = dividerLine({ parts: ["implement"], round: 2 }, 80, "BUILD");
  expect(Bun.stringWidth(line)).toBe(80);
  expect(line).toMatch(/^── build · round 2 · implement ─+ \d\d:\d\d ──$/);
  expect(dividerLine({ parts: [] }, 60, "merge")).toMatch(/^── merge ─+ \d\d:\d\d ──$/);
});

test("a short divider cuts the details before the name, round or time", () => {
  const says = { parts: ["claude/opus ✓ approve", "medium risk"], round: 2 };
  for (const width of [60, 45, 36, 34]) {
    const line = dividerLine(says, width, "review");
    expect(Bun.stringWidth(line)).toBe(width);
    expect(line).toMatch(/^── review · round 2.* ─{2,} \d\d:\d\d ──$/);
  }
  expect(dividerLine(says, 45, "review")).toContain("…");
});

const say = (from: "you" | "orchestrator" | "worker", text: string, at: number) => ev({ kind: "say", from, text }, at);
const moveTo = (stage: string, at: number) => ev({ kind: "move", stage, text: "Moved to " + stage }, at);
const shown = (events: ThreadEvent[], since?: number, messages: Message[] = []) =>
  threadItems(events, messages, [], since).map((i) =>
    i.kind === "stage" ? "── " + i.stage : "text" in i ? i.text : i.kind,
  );
const held = (at: number) =>
  ev(
    {
      kind: "message",
      message: { id: "T4-merge-a", taskId: "T4", stage: "merge", from: "Orbit", title: "held", summary: "held", at },
    },
    at,
  );

test("a reply shows above the divider that started after your message, its later parts too", () => {
  for (const from of ["orchestrator", "worker"] as const) {
    const events = [
      moveTo("merge", 1),
      say("you", "question", 2),
      say(from, "part one", 3),
      moveTo("build", 4),
      say(from, "part two", 5),
      moveTo("review", 6),
      say(from, "part three", 7),
    ];
    expect(shown(events)).toEqual([
      "── merge",
      "question",
      "part one",
      "part two",
      "part three",
      "── build",
      "── review",
    ]);
  }
  // A reply to a written answer moves the same way, whole, when the stage started before its first word.
  const events = [
    ev({ kind: "answer", id: "a", answer: { kind: "reply", text: "question" } }, 1),
    moveTo("build", 2),
    say("orchestrator", "answer", 3),
  ];
  expect(shown(events)).toEqual(["question", "answer", "── build"]);
});

test("words after a result, a message to you or Done are news, and stay in their stage", () => {
  const ends = [
    ev({ kind: "result", stage: "build", role: "implement", text: "built" }, 5),
    held(5),
    ev({ kind: "move", stage: "build", text: "Done" }, 5),
  ];
  for (const end of ends) {
    const items = shown([
      say("you", "question", 1),
      say("orchestrator", "reply", 2),
      moveTo("build", 3),
      end,
      say("orchestrator", "news", 6),
    ]);
    expect(items.indexOf("reply")).toBeLessThan(items.indexOf("── build"));
    expect(items.indexOf("news")).toBeGreaterThan(items.indexOf("── build"));
  }
  // Your next message starts a new question, so its reply doesn't join the old one.
  expect(
    shown([
      say("you", "a", 1),
      say("orchestrator", "b", 2),
      moveTo("build", 3),
      say("you", "c", 4),
      say("orchestrator", "d", 5),
    ]),
  ).toEqual(["a", "b", "── build", "c", "d"]);
});

test("the send-back line is hidden when the orchestrator's reply has words after it", () => {
  const sentBack = ev(
    { kind: "answer", id: "T4-merge-a", answer: { kind: "handled", text: "the orchestrator sent back: tighten it" } },
    3,
  );
  const line = "The orchestrator sent back: tighten it";
  const before = [held(1), say("you", "question", 2), sentBack, moveTo("build", 4)];
  expect(shown([...before, say("orchestrator", "I've sent it back.", 5)])).not.toContain(line);
  expect(shown([...before, say("orchestrator", "I've sent it back.", 5)])).toContain("I've sent it back.");
  expect(shown(before)).toContain(line);
  // Words before the send-back only, the worker's words, or no message of yours: the line stays.
  expect(shown([held(1), say("you", "question", 2), say("orchestrator", "Looking.", 2.5), sentBack])).toContain(line);
  expect(shown([...before, say("worker", "On it.", 5)])).toContain(line);
  expect(shown([held(1), sentBack, say("orchestrator", "Sent it back.", 4)])).toContain(line);
  // One decided for you hides the same way, and its full line stays.
  const forYou = "Decided for you: Sent it back to the worker with the note: tighten it";
  const answer = ev(
    {
      kind: "answer",
      id: "T4-merge-a",
      answer: { kind: "handled", text: "the orchestrator sent it back to its worker" },
    },
    3,
  );
  const delegated = [
    held(1),
    say("you", "question", 2),
    ev({ kind: "move", stage: "merge", text: forYou }, 3),
    answer,
    moveTo("build", 4),
  ];
  expect(shown(delegated)).toContain("The orchestrator sent it back to its worker");
  const replied = shown([...delegated, say("orchestrator", "I've sent it back.", 5)]);
  expect(replied).not.toContain("The orchestrator sent it back to its worker");
  expect(replied).toContain(forYou);
});

test("a new reply that moves up takes the marker with it, and what you've read below it stays read", () => {
  const events = [
    say("you", "question", 1),
    moveTo("build", 2),
    ev({ kind: "progress", stage: "build", role: "implement", text: "read" }, 3),
    say("orchestrator", "reply", 5),
    ev({ kind: "progress", stage: "build", role: "implement", text: "unread" }, 6),
  ];
  const items = threadItems(events, [], [], 4);
  expect(items.map((i) => i.kind)).toEqual(["you", "new", "orchestrator", "stage", "progress", "progress"]);
  expect(items.map((i) => !!i.seen)).toEqual([false, false, false, true, true, false]);
});

test("a thread loaded from disk draws the reply above the divider", () => {
  const model = createModel({ planning: false });
  // Saved when the turn ended, so the reply's line comes after the move in the file.
  model.loadThreads({
    T4: [
      say("you", "question", 1),
      moveTo("build", 3),
      say("orchestrator", "reply", 2),
      say("orchestrator", "more", 4),
    ],
  });
  expect(shown(model.state.threads.T4!)).toEqual(["question", "reply", "more", "── build"]);
});

// The path a finished task took, under its outcome.
const to = (stage: string, at: number) => ev({ kind: "move", stage, text: "Moved to " + stage }, at);
const note = (stage: string, text: string, at: number) => ev({ kind: "move", stage, text }, at);
const builtAt = (at: number) => ev({ kind: "result", stage: "build", role: "implement", text: "Built." }, at);
const verdict = (v: string, at: number, text = "Reviewed.", reviewer = "claude/opus") =>
  ev({ kind: "result", stage: "review", role: "review", reviewer, verdict: v, risk: "low", text }, at);
const sentBack = (text: string, at: number) =>
  ev(
    { kind: "answer", id: "T4-merge-a", answer: { kind: "handled", text: "the orchestrator sent back: " + text } },
    at,
  );
const merged = (at: number) => note("merge", "Done: Merged by Orbit: the merge gate passed.", at);
type Outcome = Extract<ThreadItem, { kind: "outcome" }>;
const pathIn = (events: ThreadEvent[], status: TaskStatus = "done", quiet = false) => {
  const path = threadItems(events, [], [], undefined, true, quiet, task(status)).find(
    (i): i is Outcome => i.kind === "outcome",
  )?.path;
  return (
    path && {
      line: pathRuns(path.steps, 500)
        .map((r) => r.text)
        .join(""),
      reasons: path.reasons,
    }
  );
};
const FINDING =
  "Close, with one bug.\n\n- src/merge/forge.ts:186: stateChecks ignores the failed flag.\n- src/b.ts:2: Another.";
const reviewedTwice = [
  to("build", 1),
  note("build", "Network error, trying again in 30s (1 of 3): x", 2),
  note("build", "Orbit closed while this was at build. It carries on.", 3),
  builtAt(4),
  to("review", 5),
  verdict("changes", 6, FINDING),
  to("build", 7),
  builtAt(8),
  to("review", 9),
  verdict("approve", 10),
  to("merge", 11),
  merged(12),
];

test("a finished task's path has each stage once per visit, with the failing review's first finding as its reason", () => {
  for (const quiet of [false, true])
    expect(pathIn(reviewedTwice, "done", quiet)).toEqual({
      line: "spec → build → review ✗ → build → review ✓ → merge",
      reasons: [{ text: "src/merge/forge.ts:186: stateChecks ignores the failed flag.", round: 1 }],
    });
  // A saved move to spec isn't a second spec.
  expect(pathIn([to("spec", 0), ...reviewedTwice])!.line).toBe("spec → build → review ✗ → build → review ✓ → merge");
  for (const status of ["working", "needs-you", "blocked"] as const)
    expect(pathIn(reviewedTwice, status)).toBeUndefined();
});

test("a path's review passes only when every reviewer passed, and has no icon with no verdict", () => {
  const two = (b: string) =>
    pathIn([
      to("build", 1),
      builtAt(2),
      to("review", 3),
      verdict("approve", 4),
      verdict(b, 5, "The summary\nruns on.", "codex"),
      to("build", 6),
      builtAt(7),
      to("merge", 8),
      merged(9),
    ])!;
  expect(two("changes")).toEqual({
    line: "spec → build → review ✗ → build → merge",
    reasons: [{ text: "The summary runs on.", round: 1 }],
  });
  expect(two("pass").line).toBe("spec → build → review ✓ → build → merge");
  expect(two("pass").reasons).toEqual([]);
  expect(
    pathIn([to("build", 1), builtAt(2), to("review", 3), note("review", "Dropped: not needed", 4)], "dropped")!.line,
  ).toBe("spec → build → review");
  setIcons({ done: "Y", dropped: "N" });
  try {
    expect(pathIn(reviewedTwice)!.line).toBe("spec → build → review N → build → review Y → merge");
  } finally {
    setIcons();
  }
});

test("a retry of a stopped review adds no step to the path, and doesn't move the round its reason opens", () => {
  const retry = [to("build", 1), builtAt(2), to("review", 3), to("build", 4), to("review", 5)];
  expect(pathIn([...retry, verdict("approve", 6), to("merge", 7), merged(8)])).toEqual({
    line: "spec → build → review ✓ → merge",
    reasons: [],
  });
  // T229: the retry, then a review that did fail.
  expect(
    pathIn([
      ...retry,
      verdict("changes", 6, FINDING),
      to("build", 7),
      builtAt(8),
      to("review", 9),
      verdict("approve", 10),
      to("merge", 11),
      merged(12),
    ]),
  ).toEqual({
    line: "spec → build → review ✗ → build → review ✓ → merge",
    reasons: [{ text: "src/merge/forge.ts:186: stateChecks ignores the failed flag.", round: 1 }],
  });
  // A build that did hand in is a real visit, even after a review with no result.
  expect(
    pathIn([
      to("build", 1),
      builtAt(2),
      to("review", 3),
      to("build", 4),
      builtAt(5),
      to("review", 6),
      verdict("approve", 7),
      to("merge", 8),
      merged(9),
    ])!.line,
  ).toBe("spec → build → review → build → review ✓ → merge");
});

test("a return to build shows what sent it back: the last send-back's first line, before the review's finding", () => {
  const back = (...why: ThreadEvent[]) =>
    pathIn([
      to("build", 1),
      builtAt(2),
      to("review", 3),
      verdict("approve", 4),
      to("merge", 5),
      ...why,
      to("build", 7),
      builtAt(8),
      to("merge", 9),
      merged(10),
    ])!;
  const line = "spec → build → review ✓ → merge → build → merge";
  const failed = note("merge", "Sent back to the worker: check test failed again after a rerun.\n\nThe output.", 6);
  expect(back(failed)).toEqual({ line, reasons: [{ text: "check test failed again after a rerun." }] });
  expect(back(sentBack("Rename the flag.\nAnd its docs.", 6))).toEqual({
    line,
    reasons: [{ text: "Rename the flag." }],
  });
  expect(back(failed, sentBack("Rename the flag.", 6.5)).reasons).toEqual([{ text: "Rename the flag." }]);
  expect(back()).toEqual({ line, reasons: [] });
  // The note is the reason, and its line still opens the failed review.
  expect(
    pathIn([
      to("build", 1),
      builtAt(2),
      to("review", 3),
      verdict("changes", 4, FINDING),
      sentBack("Fix only the first.", 5),
      to("build", 6),
      builtAt(7),
      to("merge", 8),
      merged(9),
    ])!.reasons,
  ).toEqual([{ text: "Fix only the first.", round: 1 }]);
  // A note sent while it was still at build didn't bring it back there.
  expect(
    pathIn([
      to("build", 1),
      sentBack("Use the other file.", 2),
      builtAt(3),
      to("review", 4),
      verdict("approve", 5),
      to("merge", 6),
      merged(7),
    ])!.reasons,
  ).toEqual([]);
});

test("a send-back decided for you gives its note as the path's reason, for a held PR and after a failed review", () => {
  const decided = "Decided for you: Sent it back to the worker with the note: ";
  const answer = ev(
    {
      kind: "answer",
      id: "T4-merge-a",
      answer: { kind: "handled", text: "the orchestrator sent it back to its worker" },
    },
    6.5,
  );
  const fromHeld = (...why: ThreadEvent[]) =>
    pathIn([
      to("build", 1),
      builtAt(2),
      to("review", 3),
      verdict("approve", 4),
      to("merge", 5),
      ...why,
      to("build", 7),
      builtAt(8),
      to("merge", 9),
      merged(10),
    ])!.reasons;
  const fromReview = (...why: ThreadEvent[]) =>
    pathIn([
      to("build", 1),
      builtAt(2),
      to("review", 3),
      verdict("changes", 4, FINDING),
      ...why,
      to("build", 7),
      builtAt(8),
      to("merge", 9),
      merged(10),
    ])!.reasons;
  for (const [saved, reason] of [
    ["Rename the flag.\nAnd its docs.", "Rename the flag."],
    // Threads saved before the note was there once have it again as its reason.
    ["Rename the flag.. Reason: Rename the flag.", "Rename the flag."],
    ["Rename the flag.\nAnd its docs.. Reason: Rename the flag.\nAnd its docs.", "Rename the flag."],
    // A note's own words about a reason are kept.
    ["Rename it. Reason: it clashes", "Rename it. Reason: it clashes"],
  ] as const) {
    // A task the orchestrator got first has no message waiting, so no answer either.
    for (const rest of [[], [answer]]) {
      expect(fromHeld(note("merge", decided + saved, 6), ...rest)).toEqual([{ text: reason }]);
      expect(fromReview(note("review", decided + saved, 6), ...rest)).toEqual([{ text: reason, round: 1 }]);
    }
  }
  // Another decision isn't why it went back.
  expect(fromReview(note("review", "Decided for you: Overruled codex. Reason: Wrong", 6))).toEqual([
    { text: "src/merge/forge.ts:186: stateChecks ignores the failed flag.", round: 1 },
  ]);
});

test("a dropped task's path stops where it was dropped, spec included", () => {
  expect(pathIn([to("build", 1), note("build", "Dropped: recreated", 2)], "dropped")!.line).toBe("spec → build");
  const atSpec = [ev({ kind: "brief", text: "Do a." }, 0), note("spec", "Dropped: the plan changed", 1)];
  expect(pathIn(atSpec, "dropped")).toEqual({ line: "spec", reasons: [] });
  expect(threadItems(atSpec, [], [], undefined, true, false, task("dropped")).at(-1)).toMatchObject({
    kind: "outcome",
    text: "The plan changed",
    dropped: true,
  });
});

test("quiet keeps a finished task's outcome and path when a warning is still open", () => {
  const message: Message = {
    id: "T4-warning-a",
    taskId: "T4",
    stage: "merge",
    from: "Orbit",
    title: "T4 a - the branch is still there",
    summary: "s",
    at: 13,
  };
  const items = threadItems(
    [...reviewedTwice, { kind: "message", at: 13, message }],
    [message],
    [],
    undefined,
    true,
    true,
    task("done"),
  );
  expect(items.find((i): i is Outcome => i.kind === "outcome")?.path?.steps).toHaveLength(6);
});

test("a path that's too long is cut at its end, inside the width", () => {
  const steps = [
    { stage: "spec" as const },
    { stage: "build" as const },
    { stage: "review" as const, passed: false },
    { stage: "build" as const },
  ];
  const full = "spec → build → review ✗ → build";
  for (let width = 1; width <= full.length + 1; width++) {
    const line = pathRuns(steps, width)
      .map((r) => r.text)
      .join("");
    expect(line).toBe(width >= full.length ? full : full.slice(0, width - 1) + "…");
  }
});

test("a build's found issues are an item under its summary, in quiet too, and a build with none has no such item", () => {
  const foundIssues = [{ file: "src/a.ts", problem: "It loses the last line." }];
  const events: ThreadEvent[] = [
    { kind: "move", at: 1, stage: "build", text: "Moved to build", what: "stage" },
    { kind: "result", at: 2, stage: "build", role: "implement", text: "First.", foundIssues },
    { kind: "result", at: 3, stage: "build", role: "implement", text: "Second." },
  ];
  const items = threadItems(events, [], []);
  expect(items.map((i) => i.kind)).toEqual(["stage", "result", "found-issues", "result"]);
  expect(items[2]).toMatchObject({ issues: foundIssues });
});
