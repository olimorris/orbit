// What a thread keeps and shows: its history, stage headings, reviews and scrolling.
import { setFallbackLifecycle } from "../src/tui/stages.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { expect, test } from "bun:test";
import { type ThreadEvent } from "../src/tasks/thread.ts";
import { testRender as render } from "@opentui/solid";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { loadHeavyDemo } from "../src/tui/demo.ts";
import type { Task } from "../src/tui/model.ts";
import {
  closeRenders,
  testRender,
  BRIEF,
  setup,
  type Setup,
  toTasks,
  still,
  settle,
  askAgain,
  landOnSpec,
} from "./fixtures/tui.tsx";

closeRenders();

test("a revised spec can be approved, and has its own ID", () => {
  const m = createModel();
  m.openThread("T9");
  const card = {
    id: "T9-spec",
    taskId: "T9",
    stage: "spec" as const,
    from: "Orchestrator",
    title: "T9 x - approve the spec",
    summary: "",
  };
  m.message(card);
  m.handled("T9", "the orchestrator sent back: change it");
  m.message({ ...card, id: "T9-spec-2", title: "T9 x - approve the revised spec" });
  expect(m.waiting().length).toBe(1);
  expect(m.current()!.title).toContain("revised");
  m.answer("yes", "approved");
  expect(m.waiting().length).toBe(0);
  expect(m.state.messages.every((x) => x.answer)).toBe(true);
});

test("the task list shows each task once: waiting first, then running, queued, then done", () => {
  const m = createModel();
  const T = (id: string, status: Task["status"]): Task => ({ id, title: id, stage: "build", status, owned: [] });
  m.setTasks([
    T("T1", "done"),
    T("T2", "working"),
    T("T3", "blocked"),
    T("T4", "dropped"),
    T("T5", "needs-you"),
    T("T6", "queued"),
  ]);
  const base = { stage: "build" as const, from: "Orbit", summary: "" };
  // T3 was retried: it still shows once, and T5 has waited longest.
  m.message({ ...base, id: "T5-review-1", taskId: "T5", title: "x", at: 1 });
  m.message({ ...base, id: "T3-blocked-1", taskId: "T3", title: "y", at: 5 });
  m.handled("T3", "the orchestrator retried");
  m.message({ ...base, id: "T3-blocked-2", taskId: "T3", title: "y", at: 6 });
  const g = m.taskGroups();
  expect(g.waiting.map((x) => x.id)).toEqual(["T5", "T3"]);
  expect(g.running.map((x) => x.id)).toEqual(["T2"]);
  expect(g.queued.map((x) => x.id)).toEqual(["T6"]);
  expect(g.finished.map((x) => x.id)).toEqual(["T4", "T1"]);
  expect(m.waitingTasks()).toEqual(["T5", "T3"]);
});

test("a task's thread keeps the brief, messages, answers and moves in order, and saves each one", () => {
  const m = createModel();
  const saved: string[] = [];
  m.onThread((id, e) => saved.push(id + " " + e.kind));
  m.setTasks([{ id: "T1", title: "a", stage: "spec", status: "working", owned: [] }]);
  m.addThread("T1", { kind: "brief", text: "Do a." });
  m.message({
    id: "T1-spec-1",
    taskId: "T1",
    stage: "spec",
    from: "Spec agent",
    title: "T1 a - approve the spec",
    summary: "spec",
  });
  m.openThread("T1");
  m.answer("yes", "approved");
  m.upsertTask({ id: "T1", title: "a", stage: "build", status: "queued", owned: [] });
  m.upsertTask({ id: "T1", title: "a", stage: "build", status: "working", owned: [] });
  expect(m.state.threads["T1"]!.map((e) => e.kind)).toEqual(["brief", "message", "answer", "move"]);
  expect(saved).toEqual(["T1 brief", "T1 message", "T1 answer", "T1 move"]);
  expect(m.history("T1")).toContain("Brief: Do a.");
  expect(m.history("T1")).toContain("You approved");
});

test("the orchestrator's answer streams into the thread, and is saved when the turn ends", () => {
  const m = createModel();
  const saved: unknown[] = [];
  m.onThread((_, e) => saved.push(e));
  m.threadStream("T2", "It's ");
  m.threadStream("T2", "fine.");
  expect(saved).toEqual([]);
  m.threadEnd("T2");
  expect(m.state.threads["T2"]).toHaveLength(1);
  expect(saved).toMatchObject([{ kind: "say", from: "orchestrator", text: "It's fine." }]);
  // The chat heard nothing.
  expect(m.state.items).toEqual([]);
  m.threadStream("T2", "Next.");
  expect(m.state.threads["T2"]).toHaveLength(2);
});

test("a reply split by another event is saved whole, and loads in the order it showed", () => {
  const m = createModel();
  const saved: ThreadEvent[] = [];
  m.onThread((_, e) => saved.push(JSON.parse(JSON.stringify(e))));
  m.threadStream("T2", "A");
  m.addThread("T2", { kind: "move", stage: "review", text: "Moved to review" });
  m.threadStream("T2", "B");
  expect(saved.map((e) => e.kind)).toEqual(["move"]);
  m.threadEnd("T2");
  const read = (events: ThreadEvent[]) => events.map((e) => (e.kind === "say" || e.kind === "move" ? e.text : e.kind));
  expect(read(m.state.threads["T2"]!)).toEqual(["A", "Moved to review", "B"]);
  const second = createModel();
  second.loadThreads({ T2: saved });
  expect(read(second.state.threads["T2"]!)).toEqual(["A", "Moved to review", "B"]);
});

test("threads saved on disk come back, with the messages that were answered but not the ones still waiting", () => {
  const m = createModel();
  const msg = { taskId: "T1", stage: "spec" as const, from: "Spec agent", summary: "s" };
  m.loadThreads({
    T1: [
      { kind: "brief", at: 1, text: "b" },
      { kind: "message", at: 2, message: { ...msg, id: "T1-spec-a", title: "first", at: 2 } },
      { kind: "answer", at: 3, id: "T1-spec-a", answer: { kind: "reply", text: "change it" } },
      { kind: "message", at: 4, message: { ...msg, id: "T1-spec-b", title: "second", at: 4 } },
    ],
  });
  expect(m.state.threads["T1"]).toHaveLength(4);
  expect(m.state.messages.map((x) => x.id)).toEqual(["T1-spec-a"]);
  expect(m.waiting()).toEqual([]);
});

test("a thread is stage headings by round, answered messages as one line, and the message waiting on you last", async () => {
  const { threadItems } = await import("../src/tui/thread/thread.tsx");
  const msg = (id: string, at: number) => ({
    id,
    taskId: "T1",
    stage: "spec" as const,
    from: "Spec agent",
    title: id,
    summary: "s",
    at,
  });
  const a = msg("T1-spec-a", 2),
    b = msg("T1-review-a", 6);
  const events = [
    { kind: "brief", at: 1, text: "b" },
    { kind: "message", at: 2, message: a },
    { kind: "answer", at: 3, id: a.id, answer: { kind: "yes", text: "approved" } },
    { kind: "move", at: 4, stage: "build", text: "Moved to build" },
    { kind: "move", at: 5, stage: "review", text: "Moved to review" },
    { kind: "message", at: 6, message: b },
    { kind: "say", at: 7, from: "orchestrator", text: "hi" },
  ] as const;
  const messages = [{ ...a, answer: { kind: "yes" as const, text: "approved" } }, b];
  const feed = [{ kind: "tool" as const, id: "x", title: "Read a.ts", status: "completed" }];
  const items = threadItems([...events], messages, feed);
  expect(items.map((i) => i.kind)).toEqual([
    "stage",
    "brief",
    "answered",
    "stage",
    "stage",
    "orchestrator",
    "tool",
    "message",
  ]);
  expect(items[2]).toMatchObject({ text: "You approved the spec", at: 3 });
  expect(items[3]).toMatchObject({ kind: "stage", stage: "build", at: 4, parts: [] });
  expect(items.at(-1)).toEqual({ kind: "message", id: "T1-review-a" });
  // "new" goes above the first event after the last time you had the thread open, and only once.
  const marked = threadItems([...events], messages, feed, 4).map((i) => i.kind);
  expect(marked.filter((k) => k === "new")).toHaveLength(1);
  expect(marked.indexOf("new")).toBe(4);
  expect(threadItems([...events], messages, feed, 99).some((i) => i.kind === "new")).toBe(false);
  expect(threadItems([...events], messages, feed).some((i) => i.kind === "new")).toBe(false);
  // Folded, the tool calls become one fold item, and none means no item.
  const folded = threadItems([...events], messages, [...feed, ...feed], undefined, false);
  expect(folded.some((i) => i.kind === "tool")).toBe(false);
  expect(folded.filter((i) => i.kind === "fold")).toEqual([
    {
      kind: "fold",
      tools: [
        { title: "Read a.ts", status: "completed" },
        { title: "Read a.ts", status: "completed" },
      ],
    },
  ]);
  expect(threadItems([...events], messages, [], undefined, false).some((i) => i.kind === "fold")).toBe(false);
  // Shown, the last 12 are listed, under "↑ N earlier" when there are more.
  const many = Array.from({ length: 15 }, (_, i) => ({
    kind: "tool" as const,
    id: "m" + i,
    title: "Read f" + i + ".ts",
    status: "completed",
  }));
  const listed = threadItems([...events], messages, many, undefined, true);
  expect(listed.filter((i) => i.kind === "tool")).toHaveLength(12);
  expect(listed.filter((i) => i.kind === "earlier")).toEqual([{ kind: "earlier", n: 3 }]);
  expect(listed.findIndex((i) => i.kind === "earlier")).toBe(listed.findIndex((i) => i.kind === "tool") - 1);
  expect(threadItems([...events], messages, many.slice(0, 12), undefined, true).some((i) => i.kind === "earlier")).toBe(
    false,
  );

  // Quiet with an ask open is the last round's work and what was said since: the ask is in the dock.
  const withProgress = [
    ...events,
    { kind: "progress", at: 8, stage: "build", role: "implement", text: "working" },
    { kind: "result", at: 9, stage: "build", role: "implement", text: "Done." },
  ] as const;
  for (const showTools of [true, false]) {
    const kinds = threadItems([...withProgress], messages, feed, undefined, showTools, true).map((i) => i.kind);
    expect(kinds).toEqual(["stage", "orchestrator", "result"]);
    // With nothing open, quiet drops tool calls, the folded-tools line and progress lines, and keeps the rest.
    const answered = messages.map((m) => ({ ...m, answer: { kind: "yes" as const, text: "approved" } }));
    expect(threadItems([...withProgress], answered, feed, undefined, showTools, true).map((i) => i.kind)).toEqual([
      "stage",
      "brief",
      "answered",
      "stage",
      "stage",
      "orchestrator",
      "result",
    ]);
  }
  expect(threadItems([...withProgress], messages, feed).map((i) => i.kind)).toContain("progress");
});

test("v switches threads between quiet and full, and ctrl+t still folds tool calls in full", async () => {
  const model = createModel({ planning: false });
  loadHeavyDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  expect(model.state.quiet).toBe(true);
  model.openThread("T24");
  const t = await render(
    () => <App model={model} agent="claude" agentFor={() => "claude"} onSubmit={() => {}} onQuit={() => {}} />,
    { width: 130, height: 50 },
  );
  try {
    await t.renderOnce();
    expect(t.captureCharFrame()).not.toMatch(/ctrl\+t|Read src\/tui\/panel\.tsx|track width was read/);
    t.mockInput.pressKey("f");
    await Bun.sleep(10);
    await t.renderOnce();
    expect(model.state.quiet).toBe(false);
    expect(t.captureCharFrame()).toMatch(/ · ctrl\+t/);
    expect(t.captureCharFrame()).toMatch(/track width was read/);
    t.mockInput.pressKey("f");
    await Bun.sleep(10);
    await t.renderOnce();
    expect(model.state.quiet).toBe(true);
  } finally {
    t.renderer.destroy();
  }
});

test("ctrl+t folds and shows tool calls, a title with newlines is one line, and ctrl+d scrolls while j still moves", async () => {
  const t = await setup(130);
  t.model.setQuiet(false);
  t.model.feed("T3", { kind: "tool", id: "a", title: "Run cat <<EOF\nbody line\n\n  more", status: "failed" });
  await toTasks(t);
  const f0 = t.captureCharFrame();
  expect(f0).toContain("✗ cat <<EOF ⏎ +3 lines · ctrl+t");
  expect(f0).not.toContain("body line");
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(t.model.state.showTools).toBe(true);
  const f1 = t.captureCharFrame();
  expect(f1).toMatch(/\d\d:\d\d ✗ cat <<EOF ⏎ \+3 lines/);
  expect(f1).not.toContain("ctrl+t");
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(t.captureCharFrame()).toContain("✗ cat <<EOF ⏎ +3 lines · ctrl+t");
  expect(t.model.state.thread).toBe("T3");
  t.mockInput.pressKey("j");
  await settle(t);
  expect(t.model.state.thread).not.toBe("T3");
});

test("opening a thread marks where it was last left, and saves when you were last in it", () => {
  const m = createModel();
  const saved: [string, number][] = [];
  m.onSeen((id, at) => saved.push([id, at]));
  m.setTasks([
    { id: "T1", title: "a", stage: "build", status: "working", owned: [] },
    { id: "T2", title: "b", stage: "build", status: "working", owned: [] },
  ]);
  m.loadSeen({ T1: 1000 });
  m.openThread("T1");
  expect(m.state.since["T1"]).toBe(1000);
  expect(m.state.seen["T1"]).toBeGreaterThan(1000);
  expect(saved.map((x) => x[0])).toEqual(["T1"]);
  // Opening it again, while it's open, keeps the marker.
  m.openThread("T1");
  expect(m.state.since["T1"]).toBe(1000);
  // A thread you never opened has no marker.
  m.moveTask(1);
  expect(m.state.since["T2"]).toBeUndefined();
  m.toggleScreen();
  expect(saved.map((x) => x[0])).toEqual(["T1", "T1", "T2", "T2"]);
});

/** A frame with the spinner frozen, so a tick between two captures is no difference. */

test("ctrl+u and ctrl+d scroll the thread half a page", async () => {
  const t = await setup(130);
  askAgain(t.model);
  for (let i = 0; i < 60; i++) t.model.addThread("T3", { kind: "say", from: "orchestrator", text: "line " + i });
  // Nothing new in T3, so it opens at the bottom.
  t.model.loadSeen({ T3: Date.now() + 60_000 });
  await toTasks(t);
  const bottom = still(t.captureCharFrame());
  expect(bottom).toContain("line 59");
  t.mockInput.pressKey("u", { ctrl: true });
  await settle(t);
  const up = still(t.captureCharFrame());
  expect(up).not.toBe(bottom);
  expect(up).not.toContain("line 59");
  t.mockInput.pressKey("u", { ctrl: true });
  await settle(t);
  const up2 = still(t.captureCharFrame());
  expect(up2).not.toBe(up);
  t.mockInput.pressKey("d", { ctrl: true });
  await settle(t);
  expect(still(t.captureCharFrame())).toBe(up);
  expect(t.model.state.thread).toBe("T3");
});

const longThread = async (kitty = false) => {
  const t = await setup(130, 30, kitty);
  askAgain(t.model);
  for (let i = 0; i < 60; i++) t.model.addThread("T3", { kind: "say", from: "orchestrator", text: "line " + i });
  t.model.loadSeen({ T3: Date.now() + 60_000 });
  await toTasks(t);
  return t;
};
const shows = async (t: Setup) => {
  await settle(t);
  return t.captureCharFrame();
};

test("in a thread, cmd+up and cmd+down jump to the top and the bottom", async () => {
  const t = await longThread(true);
  t.mockInput.pressKey("END");
  expect(await shows(t)).toContain("line 59");
  t.mockInput.pressArrow("up", { super: true });
  const top = await shows(t);
  expect(top).toMatch(BRIEF);
  expect(top).not.toContain("line 59");
  t.mockInput.pressArrow("down", { super: true });
  const bottom = await shows(t);
  expect(bottom).toContain("line 59");
  expect(bottom).not.toMatch(BRIEF);
  expect(t.model.state.thread).toBe("T3");
});

test("in a thread, Home and End jump and PgUp and PgDn scroll a page", async () => {
  const t = await longThread();
  const bottom = still(await shows(t));
  t.mockInput.pressKey("\x1b[5~");
  const page = still(await shows(t));
  expect(page).not.toBe(bottom);
  expect(page).not.toContain("line 59");
  t.mockInput.pressKey("\x1b[6~");
  expect(still(await shows(t))).not.toBe(page);
  t.mockInput.pressKey("HOME");
  const top = await shows(t);
  expect(top).toMatch(BRIEF);
  expect(top).not.toContain("line 59");
  t.mockInput.pressKey("END");
  expect(await shows(t)).toContain("line 59");
  expect(t.model.state.thread).toBe("T3");
});

test("in the chat, cmd+up and cmd+down scroll with text in the input, and Home scrolls only while it's empty", async () => {
  const t = await setup(130, 20, true);
  for (let i = 0; i < 40; i++) t.model.notice("line " + i);
  expect(await shows(t)).toContain("line 39");
  await t.mockInput.typeText("draft");
  t.mockInput.pressArrow("up", { super: true });
  const top = await shows(t);
  expect(top).toContain("line 0");
  expect(top).not.toContain("line 39");
  expect(top).toContain("draft");
  t.mockInput.pressArrow("down", { super: true });
  expect(await shows(t)).toContain("line 39");
  // Home with text moves the cursor and leaves the chat at the bottom.
  t.mockInput.pressKey("HOME");
  expect(await shows(t)).toContain("line 39");
  t.mockInput.pressKey("END");
  for (let i = 0; i < 5; i++) t.mockInput.pressBackspace();
  await settle(t);
  t.mockInput.pressKey("HOME");
  expect(await shows(t)).not.toContain("line 39");
});

/** The thread's first row: the one under its header (two lines) and the sticky row. T3 has an ask open, so the dock says it, not the header. */
const threadTop = (frame: string) => {
  const rows = frame.split("\n");
  return rows[rows.findIndex((l) => /^ T\d+ /.test(l)) + 3]!;
};
/** T3 with 40 events you've seen and 40 you haven't. */
const unread = async () => {
  const t = await setup(130);
  const seen = Date.now() + 1000;
  for (let i = 0; i < 40; i++)
    t.model.addThread("T3", { kind: "say", from: "orchestrator", text: "old " + i, at: seen - 1 });
  for (let i = 0; i < 40; i++)
    t.model.addThread("T3", { kind: "say", from: "orchestrator", text: "fresh " + i, at: seen + 1 });
  t.model.loadSeen({ T3: seen });
  return t;
};
const atMarker = (t: Setup) => {
  const f = t.captureCharFrame();
  expect(t.model.state.thread).toBe("T3");
  // The first line you haven't seen is at the top, with its bar in the margin.
  expect(threadTop(f)).toMatch(/^ │/);
  expect(f).toContain("fresh 0");
  expect(f).not.toContain("fresh 39");
};

test("a thread with unread events opens with the new marker at the top on tab, and ctrl+d scrolls on from there", async () => {
  const t = await unread();
  await toTasks(t);
  await settle(t);
  atMarker(t);
  const opened = still(t.captureCharFrame());
  t.mockInput.pressKey("d", { ctrl: true });
  await settle(t);
  expect(still(t.captureCharFrame())).not.toBe(opened);
  expect(t.captureCharFrame()).toContain("fresh");
  expect(t.captureCharFrame()).not.toContain("old 39");
});

test("a thread with unread events opens with the new marker at the top on j/k", async () => {
  const t = await unread();
  t.model.openThread("T6");
  await settle(t);
  t.mockInput.pressKey("k");
  await settle(t);
  await settle(t);
  atMarker(t);
});

test("a thread with unread events opens with the new marker at the top on a click", async () => {
  const t = await unread();
  t.model.openThread("T6");
  await settle(t);
  const rows = t.captureCharFrame().split("\n");
  const row = rows.findIndex((l) => /│ \S T3 /.test(l));
  await t.mockMouse.click(rows[row]!.search(/T3 /), row);
  await settle(t);
  await settle(t);
  atMarker(t);
});

test("a thread with nothing new opens at the bottom, the first time and after", async () => {
  const t = await setup(130);
  for (let i = 0; i < 60; i++) t.model.addThread("T4", { kind: "say", from: "orchestrator", text: "line " + i });
  const check = async () => {
    t.model.openThread("T4");
    await settle(t);
    await settle(t);
    expect(t.captureCharFrame()).toContain("line 59");
    expect(t.captureCharFrame()).not.toMatch(/^ │ /m);
  };
  expect(t.model.state.seen.T4).toBeUndefined();
  await check();
  t.model.toggleScreen();
  await Bun.sleep(5);
  await settle(t);
  await check();
});

test("a task's skills show as one line under its brief, and a task with none has no line", async () => {
  for (const skills of [
    undefined,
    [
      { name: "pdf", roles: ["worker" as const] },
      { name: "code-review", roles: ["reviewer" as const] },
    ],
  ]) {
    const model = createModel({ planning: false });
    model.setTasks([{ id: "T1", title: "a", stage: "spec", status: "working", owned: [] }]);
    model.addThread("T1", { kind: "brief", text: "Do a.", ...(skills ? { skills } : {}) });
    model.openThread("T1");
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
      width: 100,
      height: 30,
    });
    await settle(t);
    const frame = t.captureCharFrame();
    t.renderer.destroy();
    expect(frame).toContain("Do a.");
    if (skills) expect(frame).toMatch(/Skills: pdf \(worker\), code-review \(reviewer\)/);
    else expect(frame).not.toContain("Skills:");
  }
});

test("results and progress lines show under their round's stage heading", async () => {
  const { threadItems } = await import("../src/tui/thread/thread.tsx");
  const events = [
    { kind: "move", at: 1, stage: "build", text: "Moved to build" },
    { kind: "progress", at: 2, stage: "build", role: "implement", text: "Running the tests " + "and more ".repeat(40) },
    { kind: "result", at: 3, stage: "build", role: "implement", text: "Added **the hook**." },
    { kind: "move", at: 4, stage: "review", text: "Moved to review" },
    {
      kind: "result",
      at: 5,
      stage: "review",
      role: "review",
      reviewer: "codex",
      verdict: "changes",
      risk: "medium",
      text: "Close.",
    },
  ] as const;
  const items = threadItems([...events], [], []);
  expect(items.map((i) => i.kind)).toEqual(["stage", "progress", "result", "stage", "result"]);
  expect(items[4]).toMatchObject({ review: { who: "codex", verdict: "changes", risk: "medium" } });
  for (const width of [80, 100, 130, 170]) {
    const model = createModel({ planning: false, quiet: false });
    model.setTasks([{ id: "T1", title: "a", stage: "review", status: "working", owned: [] }]);
    for (const e of events) model.addThread("T1", e);
    model.openThread("T1");
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
      width,
      height: 40,
    });
    await t.renderOnce();
    await Bun.sleep(50);
    await t.renderOnce();
    const frame = t.captureCharFrame();
    t.renderer.destroy();
    // The build's summary needs no label under its divider. The review's verdict is in its heading, with its summary under it.
    expect(frame).not.toContain("Build summary");
    expect(frame).toMatch(/^ {3}Added the hook\./m);
    expect(frame).toMatch(/^ ── review · codex ✗ changes · medium risk ─+ \d\d:\d\d ──/m);
    expect(frame).not.toMatch(/^ {3}✗ codex/m);
    expect(frame).toMatch(/^ {3}Close\./m);
    expect(frame).not.toContain("**");
    const lines = frame.split("\n");
    const at = lines.findIndex((l) => l.includes("› Running the tests"));
    expect(lines[at]).toMatch(/… · \d\d:\d\d/);
    expect(lines[at + 1]).not.toContain("and more");
  }
});

test("an open spec's headings are bold in the plan colour", async () => {
  const model = createModel();
  loadHeavyDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  model.openThread("T24");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 40,
  });
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("Out of scope");
  await landOnSpec(t);
  const line = t.captureSpans().lines.find((l) => l.spans.some((s) => s.text.includes("Out of scope")))!;
  const span = line.spans.find((s) => s.text.includes("Out of scope"))!;
  const { parseColor } = await import("@opentui/core");
  const { stageColour } = await import("../src/tui/theme.ts");
  expect(span.fg.toInts()).toEqual(parseColor(stageColour.plan).toInts());
  expect(span.attributes & 1).toBe(1);
  t.renderer.destroy();
});

const reviewText = (summary: string, ...notes: string[]) =>
  summary + (notes.length ? "\n\n" + notes.map((n) => "- " + n).join("\n") : "");

async function reviewThread(reviews: { reviewer: string; verdict: string; risk: string; text: string }[], width = 80) {
  const model = createModel({ planning: false, quiet: false });
  model.setTasks([{ id: "T1", title: "a", stage: "review", status: "working", owned: [] }]);
  model.addThread("T1", { kind: "move", stage: "review", text: "Moved to review", at: 1 });
  for (const r of reviews) model.addThread("T1", { kind: "result", stage: "review", role: "review", at: 2, ...r });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width, height: 30 });
  await settle(t);
  return { t, model };
}

test("a review parses into its summary and notes, with each note's file:line", async () => {
  const { parseReview } = await import("../src/tui/thread/thread.tsx");
  expect(
    parseReview(
      reviewText(
        "Fine.\n\nSecond paragraph.",
        "src/a.ts:12 leaks a handle.",
        "Wrong in `src/b.ts:3-9`, see there.",
        "No place.",
      ),
    ),
  ).toEqual({
    summary: "Fine.\n\nSecond paragraph.",
    notes: [
      { ref: "src/a.ts:12", text: "leaks a handle." },
      { ref: "src/b.ts:3-9", text: "Wrong in `src/b.ts:3-9`, see there." },
      { ref: "", text: "No place." },
    ],
  });
  expect(parseReview("Just words.")).toEqual({ summary: "Just words.", notes: [] });
});

test("a folded review with one reviewer is a heading, three lines and a count of the rest", async () => {
  const long =
    "Meets the spec and nothing else, which is why this summary runs on for a good while so that it wraps. ".repeat(4);
  const { t } = await reviewThread([
    {
      reviewer: "claude/opus",
      verdict: "approve",
      risk: "medium",
      text: reviewText(long, "src/a.ts:1 one.", "src/b.ts:2 two.", "three."),
    },
  ]);
  const lines = t
    .captureCharFrame()
    .split("\n")
    .map((l) => l.split("│")[0]!.trimEnd());
  const at = lines.findIndex((l) => /── review · claude\/opus ✓ approve · medium risk ─+ \d\d:\d\d ──/.test(l));
  expect(at).toBeGreaterThan(-1);
  expect(lines[at + 1]).toBe("");
  expect(lines[at + 2]).toMatch(/^ {3}Meets the spec/);
  for (const n of [3, 4]) expect(lines[at + n]).toMatch(/^ {3}\S/);
  expect(lines[at + 5]).toMatch(/^ {3}▸ \d+ more lines$/);
  // The verdict isn't said again, and the notes aren't listed.
  expect(lines.filter((l) => l.includes("✓ claude/opus") && !l.includes("──"))).toEqual([]);
  expect(lines.join("\n")).not.toContain("src/a.ts:1");
  t.renderer.destroy();
});

test("a review's heading says risk only when it's medium or high, and a short review has no fold line", async () => {
  const one = await reviewThread([
    { reviewer: "codex", verdict: "changes", risk: "low", text: reviewText("Close.", "src/a.ts:1 one.") },
  ]);
  expect(one.t.captureCharFrame()).toMatch(/── review · codex ✗ changes ─+ \d\d:\d\d ──/);
  expect(one.t.captureCharFrame()).toMatch(/src\/a\.ts:1 +one\./);
  expect(one.t.captureCharFrame()).not.toMatch(/more line|▾ less/);
  one.t.renderer.destroy();
  const none = await reviewThread([{ reviewer: "codex", verdict: "pass", risk: "high", text: "Fine." }]);
  expect(none.t.captureCharFrame()).toMatch(/── review · codex ✓ pass · high risk ─+ \d\d:\d\d ──/);
  expect(none.t.captureCharFrame()).not.toMatch(/more line|▾ less/);
  none.t.renderer.destroy();
});

test("several reviewers each have a verdict line and fold on their own", async () => {
  const { t } = await reviewThread([
    {
      reviewer: "claude/opus",
      verdict: "approve",
      risk: "medium",
      text: reviewText("Good.", "src/a.ts:1 x.", "src/b.ts:2 y."),
    },
    {
      reviewer: "codex/gpt",
      verdict: "changes",
      risk: "low",
      text: reviewText("Not yet.", "test/b.test.ts:3 another.", "one.", "two."),
    },
  ]);
  const f = t.captureCharFrame();
  expect(f).toMatch(/── review · 2 reviewers ─/);
  expect(f).toMatch(
    /^ {3}✓ claude\/opus · approve · medium risk *\n {5}Good\. *\n *\n {5}src\/a\.ts:1 +x\. *\n {5}▸ 1 more line *\n *\n {3}✗ codex\/gpt · changes *\n/m,
  );
  expect(f).toMatch(/^ {5}▸ 2 more lines *$/m);
  t.renderer.destroy();
});

/** A task sent back once: round 1 fails, round 2 was stopped with no verdict, and round 3 passes. Each summary has `lines` paragraphs. */
async function reviewRoundsThread({ quiet = false, ask = false, lines = 1, height = 40 } = {}) {
  const model = createModel({ planning: false, quiet });
  model.setTasks([{ id: "T1", title: "a", stage: "review", status: ask ? "needs-you" : "working", owned: [] }]);
  const at = (minute: number) => new Date(2026, 11, 22, 17, minute).getTime();
  const move = (stage: "build" | "review", minute: number) =>
    model.addThread("T1", { kind: "move", stage, text: "Moved to " + stage, at: at(minute) });
  const review = (minute: number, reviewer: string, verdict: string, words: string) =>
    model.addThread("T1", {
      kind: "result",
      stage: "review",
      role: "review",
      reviewer,
      verdict,
      risk: "low",
      at: at(minute),
      text: Array.from({ length: lines }, (_, i) => `${words} ${i + 1}.`).join("\n\n"),
    });
  move("build", 1);
  move("review", 9);
  review(10, "claude/opus", "approve", "Old opus");
  review(11, "codex/gpt", "changes", "Old codex");
  move("build", 12);
  move("review", 20);
  move("build", 21);
  move("review", 31);
  review(32, "claude/opus", "approve", "New opus");
  review(33, "codex/gpt", "approve", "New codex");
  if (ask)
    model.message({
      id: "T1-review-a",
      taskId: "T1",
      stage: "review",
      from: "Reviewers",
      title: "T1 a - review ready",
      summary: "Both pass.",
      actions: ["approve", "reject"],
    });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 90, height });
  await settle(t);
  const codes: Record<string, string> = {
    halfDown: "\x04",
    halfUp: "\x15",
    pageDown: "\x1b[6~",
    pageUp: "\x1b[5~",
    top: "\x1b[H",
    bottom: "\x1b[F",
    space: " ",
  };
  const press = async (key: string) => {
    if (key === "esc") {
      t.mockInput.pressEscape();
      await Bun.sleep(50);
    } else t.mockInput.pressKey(codes[key] ?? key);
    await settle(t);
  };
  /** The screen under the header, which spins while a task works. */
  const rows = () =>
    t
      .captureCharFrame()
      .split("\n")
      .slice(4)
      .map((l) => l.trim());
  return { t, model, press, rows };
}

test("a thread hidden behind a view for a while comes back with the same count of lines below", async () => {
  const { t, model, press, rows } = await reviewRoundsThread({ height: 16 });
  try {
    for (let i = 0; i < 30; i++) model.addThread("T1", { kind: "say", from: "you", text: "line " + i });
    await settle(t);
    await press("halfUp");
    const thread = rows();
    expect(thread.some((l) => /↓ \d+ more lines/.test(l))).toBe(true);
    // Longer than the thread's 100ms timer, which runs while it's hidden. Its next tick would hide a wrong count, so
    // the waits differ and the view closes at different points between ticks.
    for (const wait of [120, 140, 160, 180, 200]) {
      await press("c");
      expect(model.state.breakdown).toBe(true);
      await Bun.sleep(wait);
      await press("esc");
      expect(rows()).toEqual(thread);
    }
  } finally {
    t.renderer.destroy();
  }
});

test("a thread's key list has no v or o", async () => {
  const { t } = await reviewThread([{ reviewer: "codex", verdict: "pass", risk: "low", text: "Fine." }], 130);
  t.mockInput.pressKey("?");
  await settle(t);
  expect(t.captureCharFrame()).toContain("any key closes this");
  expect(t.captureCharFrame()).not.toMatch(/ [vo] {5,}\S/);
  t.renderer.destroy();
});

test("a build's screenshots are lines under its summary, a click opens the PNG, and they replay from thread.jsonl", async () => {
  const saved: ThreadEvent[] = [];
  const first = createModel();
  first.onThread((_, e) => saved.push(JSON.parse(JSON.stringify(e))));
  const shots = [
    { name: "thread folded", size: "130x36", path: "/state/T1/shots/a.png" },
    { name: "dock", path: "/state/T1/shots/b.png" },
  ];
  first.addThread("T1", { kind: "move", stage: "build", text: "Moved to build" });
  first.addThread("T1", { kind: "result", stage: "build", role: "implement", text: "Built it.", shots });
  // What thread.jsonl holds, read back by a new Orbit.
  const model = createModel();
  model.setTasks([{ id: "T1", title: "Title T1", stage: "build", status: "working", owned: ["src/tui"] }]);
  model.loadThreads({ T1: saved });
  model.openThread("T1");
  const opened: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} />,
    { width: 130, height: 40 },
  );
  await settle(t);
  const rows = () => t.captureCharFrame().split("\n");
  const at = rows().findIndex((l) => l.includes("thread folded · 130x36"));
  expect(at).toBeGreaterThan(rows().findIndex((l) => l.includes("Built it.")));
  expect(rows()[at + 1]).toContain("dock");
  expect(rows()[at + 1]).not.toContain("·");
  await t.mockMouse.click(rows()[at]!.indexOf("thread folded"), at);
  await settle(t);
  await t.mockMouse.click(rows()[at + 1]!.indexOf("dock"), at + 1);
  await settle(t);
  expect(opened).toEqual(["/state/T1/shots/a.png", "/state/T1/shots/b.png"]);
  t.renderer.destroy();
});

test("a build's found issues are listed in full under its summary, and replay from thread.jsonl", async () => {
  const saved: ThreadEvent[] = [];
  const first = createModel();
  first.onThread((_, e) => saved.push(JSON.parse(JSON.stringify(e))));
  const long = `Midnight shows as 24:00 ${"in every time zone ".repeat(8)}until the page reloads.`;
  const foundIssues = [
    { file: "src/parse.ts", problem: "It drops the last line." },
    { file: "src/clock.ts", problem: long },
  ];
  first.addThread("T1", { kind: "move", stage: "build", text: "Moved to build" });
  first.addThread("T1", { kind: "result", stage: "build", role: "implement", text: "Built it.", foundIssues });
  first.addThread("T1", { kind: "result", stage: "build", role: "implement", text: "Fixed it." });
  const model = createModel();
  model.setTasks([{ id: "T1", title: "Title T1", stage: "build", status: "working", owned: ["src/a.ts"] }]);
  model.loadThreads({ T1: saved });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 40,
  });
  await settle(t);
  const frame = t.captureCharFrame();
  const heading = "Found outside this task, not fixed";
  expect(frame.split(heading)).toHaveLength(2);
  const places = ["Built it.", heading, "- src/parse.ts It drops the last line.", "- src/clock.ts", "Fixed it."];
  const at = places.map((text) => frame.indexOf(text));
  expect(at).not.toContain(-1);
  expect(at).toEqual(at.toSorted((a, b) => a - b));
  expect(frame).toContain("until the page reloads.");
  // The orchestrator is given recent thread text with your reply, and it hears of issues in an update.
  expect(model.history("T1")).not.toContain("src/parse.ts");
  t.renderer.destroy();
});
