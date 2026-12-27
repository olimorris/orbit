import { mkdtemp, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { setFallbackLifecycle } from "../src/tui/stages.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import type { StartAgent } from "../src/tasks/engine.ts";
import { CliRenderEvents, RGBA, ScrollBoxRenderable, TextAttributes, TreeSitterClient, getTreeSitterClient } from "@opentui/core";
import type { JSX } from "solid-js";
import { afterEach, describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { type ThreadEvent } from "../src/tasks/thread.ts";
import { testRender as render } from "@opentui/solid";
import { KeyCodes, MouseButtons } from "@opentui/core/testing";
import { pollUntil, renderUntil } from "./poll.ts";

// Every test renderer is closed after its test, so they don't pile up listeners.
const open: { renderer: { destroy(): void } }[] = [];
const testRender: typeof render = async (...args) => { const t = await render(...args); open.push(t); return t; };
afterEach(() => { setFallbackLifecycle(defaultWorkflow.lifecycle); for (const t of open.splice(0)) t.renderer.destroy(); });
import { App, slashMatches } from "../src/tui/app.tsx";
import { setParsers } from "../src/tui/diff.tsx";
import { createParsers } from "../src/tui/parsers.ts";
import { createEditor, READ_ONLY } from "../src/tui/editor.ts";
import { handleRenderErrors } from "../src/tui/run.tsx";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { heldWarning } from "../src/tasks/engine.ts";
import { filePrompts, memoryPrompts, type Prompts } from "../src/tui/prompts.ts";
import { createModel, recordDecision, recordReply } from "../src/tui/model.ts";
import { loadDemo, loadHeavyDemo } from "../src/tui/demo.ts";
import type { Message, Task } from "../src/tui/model.ts";
import type { RailChoice } from "../src/tui/rail.ts";
import { colour, setColour } from "../src/tui/theme.ts";

/** The brief's label line, in the thread. */
const BRIEF = /^ [ │] Brief *(│|$)/m;

async function setup(width: number, height = 30, kitty = false) {
  // These tests read a thread's whole history, which is the full view. Quiet has tests of its own.
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const sent: string[] = [];
  const decided: string[] = [];
  const replies: string[] = [];
  const t = await testRender(() => (
    <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}}
      onDecide={(id, choice) => { decided.push(id + " " + choice); recordDecision(model, id, choice); }} onReply={(id, text) => { replies.push(id + ": " + text); recordReply(model, id, text); }} />
  ), { width, height, kittyKeyboard: kitty });
  await t.renderOnce();
  return { model, sent, decided, replies, ...t };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const toTasks = async (t: Pick<Setup, "mockInput" | "renderOnce" | "captureCharFrame">) => { t.mockInput.pressTab(); await settle(t); };
/** A frame with the spinners stilled: they turn on a timer, so two captures of the same screen can differ only there. */
const still = (f: string) => f.replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g, "⠋");
/**
 * Renders until the frame stops changing. One render can leave layout half done (a scroll box measuring its content),
 * which a loaded machine, like CI running files in parallel, catches more often.
 */
const settle = async (t: { renderOnce(): Promise<void>; captureCharFrame(): string }) => {
  await Bun.sleep(10);
  let last = "";
  for (let i = 0; i < 5; i++) {
    await t.renderOnce();
    const f = still(t.captureCharFrame());
    if (f === last) return;
    last = f;
  }
};

test("wide terminal shows chat, the rail and the key hint", async () => {
  const { captureCharFrame } = await setup(130);
  const f = captureCharFrame();
  expect(f).toContain("◆ Needs you  3");
  expect(f.split("\n")[0]).toContain("? keys");
  expect(f).toContain("Chat  Tasks ◆ 3");
  expect(f.split("\n")[0]).toContain("Tasks ◆ 3");
});

test("the logo shows until the conversation starts", async () => {
  const model = createModel();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 24 });
  await t.renderOnce();
  expect(t.captureCharFrame()).toContain("██████");
  model.say("hi");
  await t.renderOnce();
  expect(t.captureCharFrame()).not.toContain("██████");
});

test("the logo blends across the lifecycle", async () => {
  const { blend } = await import("../src/tui/app.tsx");
  expect(blend(["#000000", "#ffffff"], 0)).toBe("#000000");
  expect(blend(["#000000", "#ffffff"], 0.5)).toBe("#808080");
  expect(blend(["#000000", "#ff0000", "#ffffff"], 1)).toBe("#ffffff");
});

test("the rail is 36 columns from 126, where the chat keeps 90, and gone below", async () => {
  const edge = async (width: number) => (await setup(width)).captureCharFrame().split("\n")[1]!.indexOf("│");
  expect(130 - await edge(130)).toBe(36);
  expect(126 - await edge(126)).toBe(36);
  for (const width of [125, 110, 90]) {
    const f = (await setup(width)).captureCharFrame();
    expect(f).not.toContain("Needs you  ");
    expect(f.split("\n")[1]).not.toMatch(/[◆▸■]T\d+ [◆▸■]T\d+/);
  }
});

test("tab opens the Tasks tab: the thread on the left, the list on the right", async () => {
  const t = await setup(130, 60);
  await toTasks(t);
  const f = t.captureCharFrame();
  expect(t.model.state.screen).toBe("tasks");
  expect(t.model.state.thread).toBe("T3");
  expect(t.model.typing()).toBe(false);
  // The header: ID and title on line 1, then the ladder, with no stage or agent on line 1.
  expect(f).toContain("T3 ACP session wrapper");
  expect(f).toContain("✓ spec ── ✓ build ── ◆ review ── ○ merge");
  // The thread holds the brief, both spec drafts, your reply and the moves, then the message waiting on you.
  expect(f).toMatch(BRIEF);
  expect(f).toMatch(/You  \d\d:\d\d[^\n]*\n[^\n]*Also cover the case where initialize fails\./);
  expect(f).not.toContain("› Also cover");
  // Answered messages are one line with the answer and time. A stage move starts a section: its heading in capitals.
  expect(f).toMatch(/✓ You approved the spec  \d\d:\d\d/);
  expect(f).not.toContain("approve the revised spec");
  expect(f.split("\n").find((l) => /^ *── build .*\d\d:\d\d ──/.test(l))).toBeDefined();
  expect(f).not.toContain("Moved to");
  // The message waiting on you is last, set apart as "Needs you", with the time.
  expect(f).toMatch(/Needs you · From Reviewers · \d\d:\d\d · review/);
  expect(f).toContain("Both reviewers pass.");
  // You last had T3 open half an hour ago: the review round is new, so its lines have a bar in the margin.
  const stageLine = f.search(/^ ── review .*\d\d:\d\d ──/m);
  expect(stageLine).toBeGreaterThan(0);
  expect(f.slice(stageLine)).toMatch(/^ │ ✓ claude/m);
  expect(f.slice(0, stageLine)).not.toMatch(/^ │ /m);
  expect(stageLine).toBeLessThan(f.indexOf("Needs you ·"));
  // The keys have a blank row above them and their own row.
  const lines = f.split("\n").map((l) => l.slice(0, 90));
  const keys = lines.findIndex((l) => l.includes("a approve"));
  expect(lines[keys]).toMatch(/^ a approve   r reject   i reply to the orchestrator\s*$/);
  expect(lines[keys - 1]!.trim()).toBe("");
  expect(f).toContain("a approve");
  expect(f).toContain("i reply to the orchestrator");
  // The list sits where the rail was, waiting first, then running, then finished.
  expect(f).toContain("◆ Needs you  3");
  expect(f).toContain("Running  4");
  expect(f).toContain("Done  1");
  const row = f.split("\n").find((l) => l.includes("From Reviewers"))!;
  expect(row.indexOf("From Reviewers")).toBeLessThan(row.indexOf("◆ Needs you") === -1 ? 999 : row.indexOf("◆ Needs you"));
});

test("j and k move between tasks, and the thread follows", async () => {
  const t = await setup(130);
  await toTasks(t);
  t.mockInput.pressKey("j");
  await settle(t);
  expect(t.model.state.thread).toBe("T6");
  expect(t.captureCharFrame()).toContain("T6 Key bar and modes");
  t.mockInput.pressKey("j");
  await settle(t);
  expect(t.model.state.thread).toBe("T9");
  t.mockInput.pressKey("j");
  await settle(t);
  expect(t.model.state.thread).toBe("T2");
  t.mockInput.pressKey("k");
  t.mockInput.pressKey("k");
  t.mockInput.pressKey("k");
  t.mockInput.pressKey("k");
  await settle(t);
  expect(t.model.state.thread).toBe("T3");
});

test("a answers the latest waiting message in the thread, and moves on to the next waiting task", async () => {
  const t = await setup(130);
  await toTasks(t);
  t.mockInput.pressKey("a");
  await settle(t);
  expect(t.decided).toEqual(["T3-review approve"]);
  expect(t.model.waitingTasks()).toEqual(["T6", "T9"]);
  expect(t.model.state.thread).toBe("T6");
  expect(t.model.state.tasks.find((x) => x.id === "T3")?.status).toBe("working");
  t.model.openThread("T3");
  await settle(t);
  expect(t.captureCharFrame()).toContain("✓ You approved");
  t.mockInput.pressTab();
  await settle(t);
  t.mockInput.pressTab();
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("✓ You approved T3's review");
});

test("rejections show a cross in the chat", async () => {
  const t = await setup(130);
  await toTasks(t);
  t.mockInput.pressKey("r");
  await settle(t);
  t.mockInput.pressTab();
  await settle(t);
  t.mockInput.pressTab();
  await settle(t);
  expect(t.captureCharFrame()).toContain("✗ You rejected T3's review");
});

test("i writes a reply, which goes to the orchestrator, and the chat gets one line", async () => {
  const t = await setup(130);
  await toTasks(t);
  t.mockInput.pressKey("i");
  await settle(t);
  expect(t.model.typing()).toBe(true);
  expect(t.model.state.items.length).toBeGreaterThan(0);
  await t.mockInput.typeText("fix the leak first");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual(["T3: fix the leak first"]);
  expect(t.sent).toEqual([]);
  expect(t.model.typing()).toBe(false);
  expect(t.model.state.items.at(-1)).toMatchObject({ kind: "record", answer: "reply", text: "You replied about T3" });
  // The reply answers nothing: the view stays, and the message still waits with its rail and keys.
  expect(t.model.state.thread).toBe("T3");
  expect(t.model.waitingTasks()).toEqual(["T3", "T6", "T9"]);
  expect(t.model.current()?.id).toBe("T3-review");
  expect(t.model.taskGroups().waiting.map((x) => x.id)).toContain("T3");
  expect(t.model.state.threads["T3"]!.at(-1)).toMatchObject({ kind: "say", from: "you", text: "fix the leak first" });
  const f = t.captureCharFrame();
  expect(f).toMatch(/You  \d\d:\d\d[^\n]*\n[^\n]*fix the leak first/);
  expect(f).not.toContain("› fix the leak first");
  expect(f).toContain("Needs you · From Reviewers");
  expect(f).toContain("a approve   r reject");
});

test("a still answers a message after replies to it, and then moves on", async () => {
  const t = await setup(130);
  await toTasks(t);
  for (const text of ["fix the leak first", "and add a test"]) {
    t.mockInput.pressKey("i");
    await settle(t);
    await t.mockInput.typeText(text);
    t.mockInput.pressEnter();
    await settle(t);
  }
  t.mockInput.pressKey("a");
  await settle(t);
  expect(t.decided).toEqual(["T3-review approve"]);
  expect(t.model.state.messages.find((x) => x.id === "T3-review")?.answer).toEqual({ kind: "yes", text: "approved" });
  expect(t.model.state.thread).toBe("T6");
});

test("a reply with nothing waiting is still said in the thread", async () => {
  const t = await setup(130);
  t.model.openThread("T4");
  await settle(t);
  t.mockInput.pressKey("i");
  await settle(t);
  await t.mockInput.typeText("how is it going?");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual(["T4: how is it going?"]);
  expect(t.model.state.threads["T4"]!.at(-1)).toMatchObject({ kind: "say", from: "you", text: "how is it going?" });
});

test("the input's rule names the task a reply goes to, only on the Tasks tab", async () => {
  const { colour } = await import("../src/tui/theme.ts");
  const { RGBA } = await import("@opentui/core");
  const t = await setup(130);
  const label = () => t.captureSpans().lines.flatMap((l) => l.spans).find((x) => x.text.includes("reply to T"));
  expect(t.captureCharFrame()).not.toContain("reply to T");
  t.model.openThread("T3");
  await settle(t);
  expect(label()!.text).toContain(" reply to T3 ");
  expect(label()!.fg.toInts()).toEqual(RGBA.fromHex(colour.dim).toInts());
  expect(t.captureCharFrame()).toMatch(/─ reply to T3 ─.*tokens ─/);
  t.mockInput.pressKey("i");
  await settle(t);
  expect(label()!.text).toContain(" reply to T3 ");
  expect(label()!.fg.toInts()).toEqual(RGBA.fromHex(colour.needsYou).toInts());
  t.model.toggleScreen();
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("reply to T");
});

test("esc stops replying, and then goes back to the chat", async () => {
  const t = await setup(130);
  await toTasks(t);
  t.mockInput.pressKey("i");
  await settle(t);
  t.mockInput.pressEscape();
  await renderUntil(t, () => !t.model.state.replying);
  expect(t.model.state.replying).toBe(false);
  expect(t.model.state.screen).toBe("tasks");
  t.mockInput.pressEscape();
  await renderUntil(t, () => t.model.state.screen === "chat");
  expect(t.model.state.screen).toBe("chat");
});

test("tab cycles Chat, Tasks, Orbit and types nothing", async () => {
  const t = await setup(130);
  await t.mockInput.typeText("hi");
  t.mockInput.pressTab();
  await settle(t);
  expect(t.model.state.screen).toBe("tasks");
  t.mockInput.pressTab();
  await settle(t);
  expect(t.model.state.screen).toBe("orbit");
  t.mockInput.pressTab();
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.model.state.screen).toBe("chat");
  expect(t.sent).toEqual(["hi"]);
});

test("shift+tab cycles Chat, Orbit, Tasks from the input and types nothing", async () => {
  const t = await setup(130);
  await t.mockInput.typeText("hi");
  for (const screen of ["orbit", "tasks", "chat"] as const) {
    t.mockInput.pressTab({ shift: true });
    await settle(t);
    expect(t.model.state.screen).toBe(screen);
  }
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual(["hi"]);
});

test("shift+tab opens Tasks on the list in a narrow window, as tab does", async () => {
  const t = await setup(100);
  t.mockInput.pressTab({ shift: true });
  await settle(t);
  t.mockInput.pressTab({ shift: true });
  await settle(t);
  expect(t.model.state.screen).toBe("tasks");
  expect(t.model.state.listed).toBe(true);
});

test("Tasks opens on the task waiting longest the first time, then on the one you were last on", async () => {
  const t = await setup(130);
  await toTasks(t);
  expect(t.model.state.thread).toBe("T3");
  t.model.openThread("T2");
  for (const shift of [false, true]) {
    // Away to Orbit or Chat, and back the same way.
    t.mockInput.pressTab({ shift });
    await settle(t);
    expect(t.model.state.screen).not.toBe("tasks");
    t.mockInput.pressTab({ shift: !shift });
    await settle(t);
    expect(t.model.state.screen).toBe("tasks");
    expect(t.model.state.thread).toBe("T2");
  }
  for (const tab of ["Chat", "Orbit"]) {
    const click = async (label: string) => {
      await t.mockMouse.click(t.captureCharFrame().split("\n")[0]!.indexOf(label), 0);
      await settle(t);
    };
    await click(tab);
    expect(t.model.state.screen).toBe(tab.toLowerCase() as "chat" | "orbit");
    await click("Tasks");
    expect(t.model.state.thread).toBe("T2");
  }
  expect(t.captureCharFrame()).toContain("T2 ");
});

test("a task opened from the Orbit tab is the one Tasks goes back to, and a selection there isn't", async () => {
  const t = await setup(130);
  await toTasks(t);
  t.model.openTab("orbit");
  t.model.selectTask("T2");
  t.model.openTab("tasks");
  expect(t.model.state.thread).toBe("T3");
  t.model.openTab("orbit");
  t.model.selectTask("T2");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.model.state.thread).toBe("T2");
  t.model.openTab("chat");
  t.model.openTab("tasks");
  expect(t.model.state.thread).toBe("T2");
});

test("Tasks opens on the task waiting longest when the last one is gone", async () => {
  const t = await setup(130);
  t.model.openThread("T2");
  t.model.openTab("chat");
  t.model.setTasks(t.model.state.tasks.filter((x) => x.id !== "T2"));
  t.model.openTab("tasks");
  expect(t.model.state.thread).toBe("T3");
});

test("in a narrow window Tasks goes back to the row you were on in the list", async () => {
  const t = await setup(100);
  await toTasks(t);
  t.mockInput.pressKey("j");
  await settle(t);
  const row = t.model.state.selectedTask!;
  expect(row).toBe("T6");
  t.mockInput.pressTab();
  await settle(t);
  t.mockInput.pressTab({ shift: true });
  await settle(t);
  expect(t.model.state.listed).toBe(true);
  expect(t.model.state.selectedTask).toBe(row);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.model.state.thread).toBe(row);
});

test("a newer message about a task replaces the one waiting", async () => {
  const model = createModel();
  model.message({ id: "T1-blocked-1", taskId: "T1", stage: "build", from: "Orbit", title: "T1 a - blocked", summary: "x" });
  model.message({ id: "T1-blocked-2", taskId: "T1", stage: "build", from: "Orbit", title: "T1 a - still blocked", summary: "y" });
  expect(model.waiting().map((x) => x.title)).toEqual(["T1 a - still blocked"]);
  model.handled("T1", "the orchestrator sent back: try again");
  expect(model.waiting()).toEqual([]);
  expect(model.state.items.at(-1)).toMatchObject({ kind: "record", answer: "handled", text: "T1 a - still blocked - the orchestrator sent back: try again" });
});

test("i in a thread still replies, and on the Orbit tab it types to the orchestrator", async () => {
  const t = await setup(130, 70);
  t.model.openThread("T3");
  await settle(t);
  t.mockInput.pressKey("i");
  await settle(t);
  expect(t.model.state.screen).toBe("tasks");
  expect(t.model.typing()).toBe(true);
  t.model.openTab("orbit");
  await settle(t);
  t.model.setFocus("rail");
  await settle(t);
  t.mockInput.pressKey("i");
  await settle(t);
  expect(t.model.state.screen).toBe("orbit");
  expect(t.model.state.focus).toBe("input");
});

test("the chat follows new messages", async () => {
  const { model, renderOnce, captureCharFrame } = await setup(130, 20);
  for (let i = 0; i < 30; i++) model.notice("line " + i);
  await renderOnce();
  await renderOnce();
  expect(captureCharFrame()).toContain("line 29");
  model.stream("streamed reply");
  await renderOnce();
  await renderOnce();
  expect(captureCharFrame()).toContain("streamed reply");
});

test("a full chat still shows the Tasks count, and your message brings you back to the bottom", async () => {
  const { model, renderOnce, captureCharFrame, mockMouse } = await setup(130, 20);
  for (let i = 0; i < 30; i++) model.notice("line " + i);
  await renderOnce();
  await renderOnce();
  expect(captureCharFrame().split("\n")[0]).toContain("Tasks ◆ 3");
  for (let i = 0; i < 3; i++) { await mockMouse.scroll(20, 5, "up"); await renderOnce(); }
  model.say("my question");
  await renderOnce();
  await renderOnce();
  expect(captureCharFrame()).toContain("my question");
});

test("the chat stays put while you're scrolled up, and follows again at the bottom", async () => {
  const t = await setup(130, 20);
  for (let i = 0; i < 30; i++) t.model.notice("line " + i);
  await settle(t);
  for (let i = 0; i < 3; i++) await t.mockMouse.scroll(20, 5, "up");
  await settle(t);
  const read = t.captureCharFrame();
  expect(read).not.toContain("line 29");
  // The panel and the input's rule carry spinners, so only the chat's scrolled rows are compared.
  const rows = (f: string) => f.split("\n").map((l) => l.slice(0, 130 - 36)).filter((l) => /line \d+/.test(l));
  expect(rows(read)).not.toEqual([]);
  t.model.notice("a new notice");
  t.model.stream("streamed reply");
  t.model.stream("\n\nand more of it");
  t.model.tool("x1", "ls", "pending");
  t.model.warn("a warning");
  await settle(t);
  await settle(t);
  expect(rows(t.captureCharFrame())).toEqual(rows(read));
  for (let i = 0; i < 40; i++) await t.mockMouse.scroll(20, 5, "down");
  await settle(t);
  expect(t.captureCharFrame()).toContain("a warning");
  t.model.notice("followed again");
  await settle(t);
  await settle(t);
  expect(t.captureCharFrame()).toContain("followed again");
});

for (const how of ["ctrl+u", "the mouse wheel"] as const) {
  test(`a thread scrolled up with ${how} stays put, follows again at the bottom, and your reply jumps there`, async () => {
    const t = await setup(130);
    const add = (text: string) => t.model.addThread("T3", { kind: "say", from: "orchestrator", text });
    const shown = async () => { await settle(t); await settle(t); return t.captureCharFrame(); };
    const up = async () => {
      if (how === "ctrl+u") t.mockInput.pressKey("u", { ctrl: true });
      else for (let i = 0; i < 10; i++) await t.mockMouse.scroll(20, 8, "up");
      return shown();
    };
    askAgain(t.model);
    for (let i = 0; i < 60; i++) add("line " + i);
    t.model.loadSeen({ T3: Date.now() + 1000 });
    await toTasks(t);
    const read = await up();
    expect(read).not.toContain("line 59");
    add("a new event");
    // The header above the thread may change, so only the scrolled rows are compared.
    const rows = (f: string) => f.split("\n").map((l) => l.slice(0, 94)).filter((l) => /line \d+|a new event/.test(l));
    expect(rows(await shown())).toEqual(rows(read));
    for (let i = 0; i < 40; i++) await t.mockMouse.scroll(20, 8, "down");
    expect(await shown()).toContain("a new event");
    add("followed again");
    expect(await shown()).toContain("followed again");
    expect(await up()).not.toContain("followed again");
    t.mockInput.pressKey("i");
    await settle(t);
    await t.mockInput.typeText("my reply");
    t.mockInput.pressEnter();
    const replied = await shown();
    expect(t.replies).toEqual(["T3: my reply"]);
    expect(replied).toContain("my reply");
    add("after the reply");
    expect(await shown()).toContain("after the reply");
  });
}

test("background steps share one block, apart from what you read", async () => {
  const { groupItems } = await import("../src/tui/app.tsx");
  expect(groupItems(["you", "tool", "notice", "record", "orchestrator", "notice", "warning"]))
    .toEqual([{ activity: false, items: [0] }, { activity: true, items: [1, 2, 3] }, { activity: false, items: [4] }, { activity: true, items: [5] }, { activity: false, items: [6] }]);
});

test("? lists the keys for the screen you're on, and any key closes it", async () => {
  // Tall, so the list's blank cells don't show the thread's text behind them.
  const t = await setup(130, 80);
  await t.renderOnce();
  expect(t.captureCharFrame().split("\n")[0]).toContain("? keys");
  t.mockInput.pressKey("?");
  await settle(t);
  const chat = t.captureCharFrame();
  expect(chat).toContain("run a shell command");
  expect(chat).not.toContain("approve or reject");
  t.mockInput.pressKey("q");
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("any key closes this");
  await toTasks(t);
  t.mockInput.pressKey("?");
  await settle(t);
  const tasks = t.captureCharFrame();
  expect(tasks).toContain("approve or reject");
  expect(tasks).not.toContain("run a shell command");
});

// Each screen's own marker row, and the rows of the screens it must not show.
const KEY_MARKS = { chat: "scroll to latest", tasks: "approve or reject", orbit: "type to the orch" } as const;
for (const width of [80, 130]) for (const screen of ["chat", "tasks", "orbit"] as const) {
  test(`? on ${screen} at ${width}x24 shows its group and Anywhere, whole, with no row twice`, async () => {
    const t = await setup(width, 24);
    if (screen !== "chat") t.model.openTab(screen);
    await settle(t);
    t.mockInput.pressKey("?");
    await settle(t);
    const f = t.captureCharFrame();
    const lines = f.split("\n");
    // The whole box: its last line and its bottom border are on screen.
    // (The char frame keeps what's under the box in cells the box leaves blank, so the footer's own words can blur.)
    const bottom = lines.findIndex((l) => l.includes("└") && l.includes("┘"));
    expect(bottom).toBeGreaterThan(0);
    // The footer, read from the spans rather than the blurred char frame: the box's last line.
    const footer = t.captureSpans().lines[bottom - 1]!.spans.map((x) => x.text).join("");
    // Only the box's blank cells blur, so its letters are all there, in order.
    let at = 0;
    for (const ch of "anykeyclosesthis") at = footer.indexOf(ch, at) + 1 || Infinity;
    expect(at).toBeLessThan(Infinity);
    expect(f).toContain("Anywhere");
    // What's under the box can show through its blank cells, so any one character counts as a row's space.
    expect(f).toMatch(/ctrl\+c.{6}clear,.or.quit.x2/u);
    expect(f).not.toMatch(/q.{8,14}quit/u);
    for (const [name, mark] of Object.entries(KEY_MARKS)) expect(new RegExp(mark.replaceAll(" ", "."), "u").test(f), name).toBe(name === screen);
    // The rail has no keys.
    expect(f).not.toContain("go in, or");
    // No key and label pair twice.
    for (const row of [/\bd +done tasks/g, /\bl +Orbit/g, /next or previous task/g]) expect((f.match(row) ?? []).length).toBeLessThanOrEqual(1);
  });
}

/** The input's rule: the row just above the input. */
const ruleOf = (f: string) => { const rows = f.trimEnd().split("\n"); return rows[rows.length - 2]!; };

test("tokens sit on the input's rule, the keys hint in the header, and no running count", async () => {
  const wide = (await setup(130)).captureCharFrame();
  expect(wide.split("\n")[0]).toContain("? keys");
  // The header carries the run's tokens, and the rule the orchestrator's.
  expect(wide.split("\n")[0]).toContain("480k tokens");
  expect(ruleOf(wide)).toContain("0 tokens");
  expect(ruleOf(wide)).not.toContain("running");
  const narrow = (await setup(80)).captureCharFrame();
  expect(ruleOf(narrow)).not.toContain("running");
  expect(narrow.split("\n")[0]).not.toContain("running");
});

test("there's no status line: the input is the last thing on screen", async () => {
  const t = await setup(130);
  const rows = t.captureCharFrame().trimEnd().split("\n");
  expect(rows.at(-1)).toContain("Tell the orchestrator what to build");
});

test("a short rule drops the model first, and keeps tokens", async () => {
  const { ruleStatus, shortTokens } = await import("../src/tui/app.tsx");
  expect(shortTokens(950)).toBe("950");
  expect(shortTokens(45_200)).toBe("45k");
  expect(shortTokens(1_234_567)).toBe("1.2M");
  expect(shortTokens(1_234_567_890)).toBe("1.2B");
  expect(shortTokens(1_500_000_000_000)).toBe("1.5T");
  expect(shortTokens(1_000_000_000_000)).toBe("1.0T");
  const { shortTokens: fromDock } = await import("../src/tui/dock.ts");
  expect(fromDock).toBe(shortTokens);
  const a = "claude (opus)";
  expect(ruleStatus(80, 1_234_567, a)).toBe("claude (opus) · 1.2M tokens");
  expect(ruleStatus(32, 1_234_567, a)).toBe("claude (opus) · 1.2M tokens");
  expect(ruleStatus(20, 1_234_567, a)).toBe("1.2M tokens");
});

/** Where each of the words starts on screen. */
const columns = (frame: string, words: string[]) => words.map((w) => frame.split("\n").find((l) => l.includes(w))?.indexOf(w));

test("every line of your multi-line message lines up under the first, in the chat and a thread", async () => {
  const long = "wrapstart " + "word ".repeat(40) + "wrapend";
  const t = await setup(100, 60);
  t.model.say("first\nsecond\n\nthird");
  t.model.say(long);
  await settle(t);
  const check = () => {
    const f = t.captureCharFrame();
    const [first, second, third] = columns(f, ["first", "second", "third"]);
    // Under You, indented like every section.
    expect(f).toMatch(/^ {3}first/m);
    expect([second, third]).toEqual([first, first]);
  };
  check();
  const rows = t.captureCharFrame().split("\n");
  const start = rows.findIndex((l) => l.includes("wrapstart"));
  const end = rows.findIndex((l) => l.includes("wrapend"));
  expect(end).toBeGreaterThan(start);
  for (const row of rows.slice(start + 1, end + 1)) expect(row.search(/\S/)).toBe(rows[start]!.indexOf("wrapstart"));

  const thread = await setup(130, 60);
  await toTasks(thread);
  recordReply(thread.model, "T3", "alpha\nbravo\n\ncharlie");
  await settle(thread);
  const f = thread.captureCharFrame();
  const [alpha, bravo, charlie] = columns(f, ["alpha", "bravo", "charlie"]);
  expect(f).toMatch(/You  \d\d:\d\d/);
  expect(f).not.toContain("› alpha");
  expect([bravo, charlie]).toEqual([alpha, alpha]);
});

test("markdown renders", async () => {
  const { model, renderOnce, captureCharFrame } = await setup(130);
  model.stream("\n\n**Bold** and `code`");
  await renderOnce();
  const f = captureCharFrame();
  expect(f).toContain("Bold and code");
  expect(f).not.toContain("**Bold**");
});

test("ctrl+c twice quits", async () => {
  const model = createModel();
  let quit = false;
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => (quit = true)} />, { width: 100, height: 20, exitOnCtrlC: false });
  t.mockInput.pressKey("c", { ctrl: true });
  await t.renderOnce();
  expect(quit).toBe(false);
  expect(t.captureCharFrame()).toContain("ctrl+c again to quit");
  t.mockInput.pressKey("c", { ctrl: true });
  expect(quit).toBe(true);
});

test("q doesn't quit from a thread, the narrow task list or the Orbit tab", async () => {
  for (const [place, width] of [["thread", 130], ["list", 80], ["orbit", 130]] as const) {
    const model = createModel();
    model.setTasks([{ id: "T1", title: "Title T1", stage: "build", status: "working", owned: [] }]);
    let quit = false;
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => (quit = true)} />, { width, height: 24, exitOnCtrlC: false });
    if (place === "thread") model.openThread("T1");
    else if (place === "list") { model.openTab("tasks"); model.list(); }
    else model.openTab("orbit");
    await settle(t);
    // Nothing is being typed, so q reaches the place's own keys.
    expect(model.typing(), place).toBe(false);
    expect(model.state.screen, place).toBe(place === "orbit" ? "orbit" : "tasks");
    expect(model.state.listed, place).toBe(place === "list");
    t.mockInput.pressKey("q");
    await settle(t);
    expect(quit, place).toBe(false);
    t.renderer.destroy();
  }
});

test("ctrl+c clears an input with text and disarms quitting, then twice on the empty input quits", async () => {
  const model = createModel();
  let quit = false;
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => (quit = true)} />, { width: 100, height: 20, exitOnCtrlC: false });
  const ctrlC = async () => { t.mockInput.pressKey("c", { ctrl: true }); await settle(t); };
  // Armed first, so the press that clears has something to disarm.
  await ctrlC();
  await t.mockInput.typeText("half a thought");
  await ctrlC();
  expect(quit).toBe(false);
  expect(t.captureCharFrame()).not.toContain("half a thought");
  expect(t.captureCharFrame()).not.toContain("ctrl+c again to quit");
  await ctrlC();
  expect(quit).toBe(false);
  expect(t.captureCharFrame()).toContain("ctrl+c again to quit");
  await ctrlC();
  expect(quit).toBe(true);
});

test("ctrl+c drops the input's pasted images and long pastes", async () => {
  const t = await pasting([img(1), img(2)]);
  const long = Array.from({ length: 12 }, (_, i) => "pasted line " + i).join("\n");
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  expect(t.captureCharFrame()).toContain("[Image 1][Pasted Text #1]");
  t.mockInput.pressKey("c", { ctrl: true });
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("[Image 1]");
  // Typed by hand, the placeholders are only text.
  await t.mockInput.typeText("[Image 1] [Pasted Text #1]");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "[Image 1] [Pasted Text #1]", images: undefined }]);
});

test("ctrl+j adds a line and enter sends both", async () => {
  const { sent, mockInput, renderOnce } = await setup(130);
  await mockInput.typeText("one");
  mockInput.pressKey("j", { ctrl: true });
  await mockInput.typeText("two");
  mockInput.pressEnter();
  await renderOnce();
  expect(sent).toEqual(["one\ntwo"]);
});

test("typing sends to the orchestrator", async () => {
  const { sent, mockInput, renderOnce } = await setup(130);
  await mockInput.typeText("ship it");
  mockInput.pressEnter();
  await renderOnce();
  expect(sent).toEqual(["ship it"]);
});

test("bands step from the terminal's background toward its text, on light and dark themes", async () => {
  const { useBase, mix, colour } = await import("../src/tui/theme.ts");
  const lum = (h: string) => parseInt(h.slice(1, 3), 16);
  // One Dark Pro Light: a light background with dark text. The bands go darker than the background, not lighter.
  useBase("#fafafa", "#383a42");
  expect(colour.background).toBe("#fafafa");
  expect(lum(colour.you!)).toBeLessThan(lum("#fafafa"));
  expect(lum(colour.band!)).toBeLessThan(lum(colour.you!));
  expect(lum(colour.band!)).toBeGreaterThan(lum("#383a42"));
  useBase("#22252f", "#abb2bf");
  expect(lum(colour.you!)).toBeGreaterThan(lum("#22252f"));
  expect(lum(colour.band!)).toBeGreaterThan(lum(colour.you!));
  expect(mix("#000000", "#ffffff", 0.5)).toBe("#808080");
});

test("a light palette sets the key list's background and the bands from the terminal, not dark fallbacks", async () => {
  const { usePalette, useMode, colour } = await import("../src/tui/theme.ts");
  usePalette(Array.from({ length: 16 }, () => null), "#383a42", "#fafafa");
  expect(colour.background).toBe("#fafafa");
  expect(colour.text).toBe("#383a42");
  expect(colour.you).not.toBe("#fafafa");
  useMode("light");
  expect(colour.background).toBe("#fafafa");
  expect(parseInt(colour.you!.slice(1, 3), 16)).toBeLessThan(250);
});

test("the reply box has no placeholder", async () => {
  const t = await setup(130);
  await toTasks(t);
  t.mockInput.pressKey("i");
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("Reply about");
  expect(t.captureCharFrame()).not.toContain("The orchestrator acts on it");
});

test("a revised spec can be approved, and has its own ID", () => {
  const m = createModel();
  m.openThread("T9");
  const card = { id: "T9-spec", taskId: "T9", stage: "spec" as const, from: "Orchestrator", title: "T9 x - approve the spec", summary: "" };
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
  m.setTasks([T("T1", "done"), T("T2", "working"), T("T3", "blocked"), T("T4", "dropped"), T("T5", "needs-you"), T("T6", "queued")]);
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
  expect(g.finished.map((x) => x.id)).toEqual(["T1", "T4"]);
  expect(m.waitingTasks()).toEqual(["T5", "T3"]);
});

test("a task's thread keeps the brief, messages, answers and moves in order, and saves each one", () => {
  const m = createModel();
  const saved: string[] = [];
  m.onThread((id, e) => saved.push(id + " " + e.kind));
  m.setTasks([{ id: "T1", title: "a", stage: "spec", status: "working", owned: [] }]);
  m.addThread("T1", { kind: "brief", text: "Do a." });
  m.message({ id: "T1-spec-1", taskId: "T1", stage: "spec", from: "Spec agent", title: "T1 a - approve the spec", summary: "spec" });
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
  m.loadThreads({ T1: [
    { kind: "brief", at: 1, text: "b" },
    { kind: "message", at: 2, message: { ...msg, id: "T1-spec-a", title: "first", at: 2 } },
    { kind: "answer", at: 3, id: "T1-spec-a", answer: { kind: "reply", text: "change it" } },
    { kind: "message", at: 4, message: { ...msg, id: "T1-spec-b", title: "second", at: 4 } },
  ] });
  expect(m.state.threads["T1"]).toHaveLength(4);
  expect(m.state.messages.map((x) => x.id)).toEqual(["T1-spec-a"]);
  expect(m.waiting()).toEqual([]);
});

test("the rule ends with how full the context is, and drops it after the agent", async () => {
  const { ruleStatus } = await import("../src/tui/app.tsx");
  const a = "claude (opus)";
  const status = (room: number, context?: number) => ruleStatus(room, 45_000, a, context);
  expect(status(80, 38)).toBe("claude (opus) · 45k tokens (38%)");
  expect(status(80)).toBe("claude (opus) · 45k tokens");
  expect(status(80, 0)).toEndWith("45k tokens (0%)");
  expect(status(45, 38)).toBe("claude (opus) · 45k tokens (38%)");
  expect(status(30, 38)).toBe("45k tokens (38%)");
  expect(status(17, 38)).toBe("45k tokens");
  expect(status(5, 38)).toBe("45k tokens");
});

test("line 1 of the thread's header is the ID and title, then the position and counted tokens; it drops the position, then the tokens", async () => {
  const { threadHeader } = await import("../src/tui/thread.tsx");
  const tokens = { build: { input: 10_000, output: 20_000, cacheRead: 900_000, cacheWrite: 60_000 }, review: { input: 20_000, output: 10_000, cacheRead: 0, cacheWrite: 0 } };
  const task: Task = { id: "T2", title: "Add login to the app", stage: "build", status: "working", owned: [], tokens };
  const right = (width: number) => threadHeader(task, width, "2/12").right;
  expect(right(100)).toBe("2/12 · 120k tokens");
  expect(right(30)).toBe("120k tokens");
  expect(right(25)).toBe("");
  expect(threadHeader({ ...task, tokens: undefined }, 100).right).toBe("");
  expect(threadHeader({ ...task, tokens: undefined }, 100, "2/12").right).toBe("2/12");
});

test("an open thread's header follows the task's tokens as the engine adds to them", async () => {
  const model = createModel();
  const task: Task = { id: "T1", title: "Add login", stage: "build", status: "working", owned: [], tokens: { build: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 } } };
  model.upsertTask({ ...task });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 100, height: 30 });
  await t.renderOnce();
  expect(t.captureCharFrame()).toMatch(/T1 Add login {2,}1k tokens/);
  task.tokens!.build!.input = 120_000;
  model.upsertTask({ ...task });
  await t.renderOnce();
  expect(t.captureCharFrame()).toMatch(/T1 Add login {2,}120k tokens/);
  t.renderer.destroy();
});

test("line 1 never wraps: it cuts the title with …, then drops the position, then the tokens", async () => {
  const { threadHeader } = await import("../src/tui/thread.tsx");
  const task: Task = { id: "T12", title: "Rework the authentication middleware so session tokens rotate", stage: "review", status: "working", owned: [], tokens: { build: { input: 5000, output: 0, cacheRead: 0, cacheWrite: 0 } } };
  const line = (width: number) => { const h = threadHeader(task, width, "2/12"); return "T12 " + h.title + h.gap + h.right; };
  for (const width of [10, 12, 20, 30, 50, 80, 120]) expect(line(width).length).toBeLessThanOrEqual(width);
  expect(line(120)).toMatch(/…? {2,}2\/12 · 5k tokens$/);
  expect(line(120).length).toBe(120);
  // The title is cut first, with the right end whole.
  expect(line(50)).toMatch(/^T12 Rework.*… {2,}2\/12 · 5k tokens$/);
  // Then the position goes, then the tokens.
  expect(threadHeader(task, 30, "2/12").right).toBe("5k tokens");
  expect(threadHeader(task, 20, "2/12").right).toBe("");
  expect(threadHeader(task, 10, "2/12").title).toBe("Rewor…");
});

test("line 2 is the ladder: every stage with its glyph, the task's own in its status, later ones dim", async () => {
  const { ladder } = await import("../src/tui/thread.tsx");
  const { colour, stageColour } = await import("../src/tui/theme.ts");
  const { mark } = await import("../src/tui/panel.tsx");
  const text = (task: Task, agent: string | undefined, width: number) => ladder(task, agent, width).map((r) => r.text).join("");
  const base: Task = { id: "T2", title: "x", stage: "review", status: "working", owned: [] };
  // Working: the working mark on the stage, passed stages ✓, later ones ·.
  expect(text(base, undefined, 100)).toBe("✓ spec ── ✓ build ── ▸ review ── ○ merge");
  expect(text({ ...base, status: "needs-you" }, undefined, 100)).toBe("✓ spec ── ✓ build ── ◆ review ── ○ merge");
  expect(text({ ...base, status: "blocked", stage: "build" }, undefined, 100)).toBe("✓ spec ── ■ build ── ○ review ── ○ merge");
  expect(text({ ...base, status: "dropped", stage: "spec" }, undefined, 100)).toBe("✗ spec ── ○ build ── ○ review ── ○ merge");
  expect(text({ ...base, status: "done", stage: "merge" }, undefined, 100)).toBe("✓ spec ── ✓ build ── ✓ review ── ✓ merge");
  expect(mark.working).toBe("▸");
  // Colours: the stage's mark in its status colour and its name in the stage colour. Later stages and joiners are dim.
  const runs = ladder({ ...base, status: "needs-you" }, undefined, 100);
  expect(runs.find((r) => r.text === "◆")!.fg).toBe(colour.needsYou);
  expect(runs.find((r) => r.text === "review")!.fg).toBe(stageColour.review);
  expect(runs.find((r) => r.text === "merge")!.fg).toBe(colour.dim);
  expect(runs.filter((r) => r.text === " ── ").every((r) => r.fg === colour.dim)).toBe(true);
});

test("the ladder puts the agent at the right end, cuts it with …, then drops it, then shrinks without losing a glyph", async () => {
  const { ladder } = await import("../src/tui/thread.tsx");
  const { colour } = await import("../src/tui/theme.ts");
  const task: Task = { id: "T2", title: "x", stage: "review", status: "working", owned: [] };
  const line = (width: number, agent: string | null = "claude (opus), codex (gpt-6.2)") => ladder(task, agent ?? undefined, width).map((r) => r.text).join("");
  const full = "✓ spec ── ✓ build ── ▸ review ── ○ merge";
  const A = "claude (opus), codex (gpt-6.2)";
  // Right-aligned, at least two spaces from the ladder, dim.
  expect(line(100)).toBe(full + " ".repeat(100 - full.length - A.length) + A);
  expect(ladder(task, "claude", 100).at(-1)).toEqual({ text: "claude", fg: colour.dim });
  expect(line(full.length + 2 + A.length)).toEndWith("  claude (opus), codex (gpt-6.2)");
  // Cut with …, then dropped.
  expect(line(full.length + 2 + 10)).toBe(full + "  claude (o…");
  expect(line(full.length + 2 + 3)).toBe(full + "  cl…");
  expect(line(full.length + 2 + 2)).toBe(full);
  expect(line(full.length)).toBe(full);
  // No agent: nothing at the right.
  expect(line(100, null)).toBe(full);
  // Then the other stages lose their names, then the joiners lose their spaces, then the current name is cut.
  expect(line(full.length - 1)).toBe("✓ ── ✓ ── ▸ review ── ○");
  expect(line(23)).toBe("✓ ── ✓ ── ▸ review ── ○");
  expect(line(22)).toBe("✓─✓─▸ review─○");
  expect(line(14)).toBe("✓─✓─▸ review─○");
  expect(line(13)).toBe("✓─✓─▸ revi…─○");
  expect(line(9)).toBe("✓─✓─▸ …─○");
  for (let w = 1; w <= 120; w++) {
    const text = line(w);
    expect(Bun.stringWidth(text)).toBeLessThanOrEqual(w);
    // Anything below the glyphs' own width is cut with …, and above it every glyph stays.
    if (w >= 9) for (const g of ["✓", "▸", "○"]) expect(text).toContain(g);
  }
  expect(line(5)).toEndWith("…");
});

test("the header's second line names the waiting message, or else the task's state", async () => {
  const { neededLine } = await import("../src/tui/thread.tsx");
  const { colour, stageColour } = await import("../src/tui/theme.ts");
  const task: Task = { id: "T2", title: "Add login", stage: "merge", status: "needs-you", owned: [] };
  const message = { id: "T2-review-a", taskId: "T2", stage: "merge" as const, from: "Orbit", title: "T2 Add login - pr held for you", summary: "", at: 0 };
  expect(neededLine(task, message, 80)).toEqual({ text: "◆ Needs you - pr held for you", colour: colour.needsYou });
  expect(neededLine(task, message, 20)!.text).toBe("◆ Needs you - pr he…");
  // A working task has no row: the ladder names its stage.
  const states = (["plan", "spec", "build", "review", "merge"] as const).map((stage) => neededLine({ ...task, stage, status: "working" }, undefined, 80));
  expect(states).toEqual([undefined, undefined, undefined, undefined, undefined]);
  expect(neededLine({ ...task, status: "queued", after: ["T3"] }, undefined, 80)).toBeUndefined();
  const others = (["blocked", "done", "dropped"] as const).map((status) => neededLine({ ...task, status }, undefined, 80));
  expect(others.map((x) => x!.text)).toEqual(["■ Blocked", "✓ Done", "✗ Dropped"]);
  expect(others.map((x) => x!.colour)).toEqual([colour.blocked, stageColour.merge, colour.blocked]);
});

test("the header's first line has no band, the ID and title bold in the foreground, and the tokens dim", async () => {
  const { colour, stageColour, useMode } = await import("../src/tui/theme.ts");
  useMode("dark");
  const model = createModel();
  model.upsertTask({ id: "T1", title: "Add login", stage: "build", status: "blocked", owned: [], tokens: { build: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 } } });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 30 });
  await t.renderOnce();
  const spans = t.captureSpans().lines[1]!.spans;
  const find = (text: string) => spans.find((x) => x.text.includes(text))!;
  const ints = (hex: string) => RGBA.fromHex(hex).toInts();
  expect(find("T1").fg.toInts()).toEqual(ints(colour.text!));
  for (const text of ["T1", "Add login"]) expect(find(text).attributes & TextAttributes.BOLD).toBeTruthy();
  expect(find("1k tokens").fg.toInts()).toEqual(ints(colour.dim));
  // The active tab on the row above has the band. The header doesn't, so the two don't run together.
  for (const text of ["T1", "Add login", "1k tokens"]) expect(find(text).bg.toInts()).not.toEqual(ints(colour.band!));
  t.renderer.destroy();
});

test("a warning on a done task sits under Needs you with dismiss alone, and a removes it", async () => {
  const model = createModel();
  model.upsertTask({ id: "T1", title: "Add login", stage: "merge", status: "done", owned: [] });
  model.message({ id: "T1-warning-a", taskId: "T1", stage: "merge", from: "Orbit", title: "T1 Add login - your edits are in a git stash", summary: "`src/login.ts` conflicted when put back.", actions: ["dismiss"] });
  model.openThread("T1");
  const decided: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onDecide={(id, choice) => { decided.push(choice); recordDecision(model, id, choice); }} />, { width: 130, height: 30 });
  await settle(t);
  const f = t.captureCharFrame();
  for (const text of ["Needs you", "your edits are in a git stash", "src/login.ts", "a dismiss"]) expect(f).toContain(text);
  expect(f).not.toContain("r reject");
  t.mockInput.pressKey("r");
  await settle(t);
  expect(decided).toEqual([]);
  t.mockInput.pressKey("a");
  await settle(t);
  expect(decided).toEqual(["approve"]);
  expect(t.captureCharFrame()).not.toContain("a dismiss");
});

test("! runs a shell command and shows it in the chat's dimmed block, and the orchestrator hears of it with your next message", async () => {
  const model = createModel();
  const sent: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} />, { width: 130, height: 24 });
  await t.renderOnce();
  await t.mockInput.typeText("!echo orbit-shell");
  await settle(t);
  t.mockInput.pressEnter();
  await renderUntil(t, (f) => f.includes("! echo orbit-shell") && f.split("orbit-shell").length > 2);
  expect(sent).toEqual([]);
  const f = t.captureCharFrame();
  expect(f).toContain("! echo orbit-shell");
  expect(f).toContain("orbit-shell");
  const msg = model.withShell("what next?");
  expect(msg).toContain("$ echo orbit-shell\norbit-shell");
  expect(msg.endsWith("what next?")).toBe(true);
  expect(model.withShell("again")).toBe("again");
});

test("! turns the input rule's labels yellow, and clearing it turns them dim again", async () => {
  const { colour } = await import("../src/tui/theme.ts");
  const model = createModel();
  model.upsertTask({ id: "T1", title: "Add login", stage: "build", status: "blocked", owned: [], tokens: { build: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 } } });
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 24 });
  await t.renderOnce();
  const tokens = () => t.captureSpans().lines.flatMap((l) => l.spans).filter((x) => x.text.includes("tokens")).at(-1)!.fg.toInts();
  const ints = (hex: string) => RGBA.fromHex(hex).toInts();
  expect(tokens()).toEqual(ints(colour.dim));
  await t.mockInput.typeText("!");
  await settle(t);
  expect(tokens()).toEqual(ints(colour.needsYou!));
  t.mockInput.pressBackspace();
  await settle(t);
  expect(tokens()).toEqual(ints(colour.dim));
  t.renderer.destroy();
});

test("a command's output shows its last 20 lines", async () => {
  const { shellTail } = await import("../src/tui/app.tsx");
  const out = Array.from({ length: 30 }, (_, i) => "line " + (i + 1)).join("\n") + "\n";
  const lines = shellTail(out).split("\n");
  expect(lines.length).toBe(20);
  expect(lines[0]).toBe("line 11");
  expect(lines[19]).toBe("line 30");
});

test("! shows in the key list", async () => {
  const t = await setup(130);
  t.mockInput.pressKey("?");
  await settle(t);
  expect(t.captureCharFrame()).toContain("run a shell command");
});

test("colours follow the terminal palette", async () => {
  const { usePalette, stageColour, colour } = await import("../src/tui/theme.ts");
  const p = Array.from({ length: 16 }, (_, i) => "#0000" + i.toString(16).padStart(2, "0"));
  usePalette(p);
  expect(stageColour.plan).toBe(p[5]!);
  expect(stageColour.review).toBe(p[13]!);
  expect(colour.needsYou).toBe(p[3]!);
});

test("colours follow the terminal when it switches light or dark", async () => {
  const { colour, stageColour } = await import("../src/tui/theme.ts");
  const t = await setup(100);
  const palette = (c: string) => Array.from({ length: 16 }, () => c);
  const switchTo = async (mode: "light" | "dark", bg: string, fg: string, c: string) => {
    (t.renderer as any).getPalette = async () => ({ palette: palette(c), defaultForeground: fg, defaultBackground: bg });
    t.renderer.emit("theme_mode", mode);
    await settle(t);
  };
  await switchTo("dark", "#1e1e1e", "#abb2bf", "#112233");
  const dark = { band: colour.band, you: colour.you, plan: stageColour.plan };
  await switchTo("light", "#fafafa", "#383a42", "#445566");
  expect(colour.band).not.toBe(dark.band);
  expect(colour.you).not.toBe(dark.you);
  expect(stageColour.plan).toBe("#445566");
  expect(colour.background).toBe("#fafafa");
  // A terminal that won't give its palette falls back on the mode.
  (t.renderer as any).getPalette = async () => { throw new Error("no palette"); };
  t.renderer.emit("theme_mode", "dark");
  await settle(t);
  expect(colour.background).toBe("#1e1e1e");
});

test("the input's cursor is the colour of the text, in light and dark", async () => {
  const t = await setup(100);
  const switchTo = async (mode: "light" | "dark", bg: string, fg: string) => {
    (t.renderer as any).getPalette = async () => ({ palette: Array.from({ length: 16 }, () => "#445566"), defaultForeground: fg, defaultBackground: bg });
    t.renderer.emit("theme_mode", mode);
    await settle(t);
  };
  const cursor = () => (t.renderer.currentFocusedRenderable as unknown as { cursorColor: RGBA }).cursorColor.toInts();
  await switchTo("light", "#fafafa", "#383a42");
  expect(cursor()).toEqual([0x38, 0x3a, 0x42, 255]);
  await switchTo("dark", "#1e1e1e", "#abb2bf");
  expect(cursor()).toEqual([0xab, 0xb2, 0xbf, 255]);
});

test("a reload with no palette reply keeps the colours the terminal gave before", async () => {
  const { colour, setColour, stageColour, setStageColour, rainbow, setRainbow, fileColours } = await import("../src/tui/theme.ts");
  const dir = await mkdtemp(join(tmpdir(), "orbit-"));
  const builtIn = () => {
    setColour({ dim: "#6b7280", faint: "#9ca3af", text: undefined, background: undefined, you: undefined, band: undefined });
    setStageColour("plan", "#8b5cf6");
    setRainbow(0, "#ef4444");
  };
  const seen = () => ({ ...colour, plan: stageColour.plan, rainbow: [...rainbow] });
  const run = async (reloaded: boolean, reply?: object) => {
    builtIn();
    const t = await testRender(() => <App model={createModel({ planning: false })} colours={fileColours(dir, reloaded)} onSubmit={() => {}} onQuit={() => {}} />, { width: 100, height: 16 });
    (t.renderer as any).getPalette = async () => { if (!reply) throw new Error("timed out"); return reply; };
    // The launch's own query has no terminal to answer it. A mode report asks again.
    await settle(t);
    t.renderer.emit("theme_mode", "dark");
    await settle(t);
    return t;
  };
  const palette = Array.from({ length: 16 }, (_, i) => "#4455" + i.toString(16).padStart(2, "0"));
  await run(false, { palette, defaultForeground: "#c0caf5", defaultBackground: "#222435" });
  const before = seen();
  expect(before.faint).toBe(palette[8]!);

  const t = await run(true);
  expect(seen()).toEqual(before);
  const spans = t.captureSpans().lines.flatMap((l) => l.spans);
  const fg = (text: string) => spans.find((x) => x.text.includes(text))!.fg.toInts();
  const saved = RGBA.fromHex(palette[8]!).toInts();
  expect(fg("────")).toEqual(saved);
  expect(fg("0 tokens")).toEqual(saved);

  // A reply that has the background but not the ANSI colours takes the rest from before.
  await run(true, { palette: [], defaultForeground: "#c0caf5", defaultBackground: "#222435" });
  expect(seen()).toEqual(before);

  // A start that isn't a reload may be in another terminal, so it falls back as a first launch does.
  await run(false);
  expect(colour.faint).toBe("#9ca3af");
  expect(colour.background).toBe("#1e1e1e");
});

test("the rail groups tasks, each with a cell per stage", async () => {
  const t = await setup(130, 40);
  const f = t.captureCharFrame();
  const rail = f.split("\n").map((l) => l.slice(96)).join("\n");
  // Groups in order: Needs you, Running, Done folded to its count.
  expect(rail.indexOf("◆ Needs you  3")).toBeGreaterThan(-1);
  expect(rail.indexOf("◆ Needs you")).toBeLessThan(rail.indexOf("Running  4"));
  expect(rail.indexOf("Running  4")).toBeLessThan(rail.indexOf("Done  1 · d to show"));
  expect(rail).toContain("Queued  1");
  // T3 is in review and needs you. T6 is blocked in build. T7 is being drafted in spec.
  expect(rail).toMatch(/◆ T3 +━━◆○ *\n  ACP session wrapper/);
  expect(rail).toMatch(/■ T6 +━■○○ *\n  Key bar and modes/);
  // Every running row's lead mark is the spinner, a spec-stage one too. The track cell keeps the still ▸.
  expect(rail).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] T7 +▸○○○ *\n  Task drawer *\n  spec/);
  expect(rail.match(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] T\d/gm)?.length).toBe(4);
  // A task that needs you says what it wants on a second dim line.
  expect(rail).toMatch(/T3 .*\n.*\n +review ready/);
  expect(rail).toMatch(/T6 .*\n.*\n +blocked/);
  // Done is folded: T1 has no row until d.
  expect(rail).not.toContain("T1 ");
});

test("Queued tasks say what they wait on, and a tall rail shows every row", async () => {
  const t = await setup(130, 60);
  const mk = (id: string, status: Task["status"], extra: Partial<Task> = {}): Task => ({ id, title: "Title " + id, stage: "build", status, owned: [], ...extra });
  t.model.setTasks([
    ...[21, 22, 23, 24, 25, 26, 27, 28].map((n) => mk("T" + n, "working")),
    mk("T31", "queued", { after: ["T21", "T20"] }), mk("T32", "queued"), mk("T33", "queued"), mk("T12", "done"),
  ]);
  await settle(t);
  const rail = t.captureCharFrame().split("\n").map((l) => l.slice(96)).join("\n");
  expect(rail).toContain("Running  8");
  expect(rail).toContain("Title T28");
  expect(rail).toContain("Queued  3");
  // T20 isn't a task here, so only T21 holds T31 back.
  expect(rail).toMatch(/T31 +━◌○○ *\n  Title T31 *\n +waits on T21/);
  expect(rail).toContain("Title T33");
  expect(rail).not.toContain("more");
});

test("a short rail folds into + N more, Queued first", async () => {
  const t = await setup(130, 24);
  const mk = (id: string, status: Task["status"]): Task => ({ id, title: "Title " + id, stage: "build", status, owned: [] });
  t.model.setTasks([
    ...[21, 22, 23, 24, 25, 26, 27, 28].map((n) => mk("T" + n, "working")),
    mk("T31", "queued"), mk("T32", "queued"), mk("T33", "queued"), mk("T12", "done"),
  ]);
  await settle(t);
  const rail = t.captureCharFrame().split("\n").map((l) => l.slice(96)).join("\n");
  expect(rail).toMatch(/\+ \d+ more T\d+/);
  expect(rail).toContain("Done  1");
});

test("a task's PR number follows its ID in the rail, and its third line has only the stage or the ask", async () => {
  const model = createModel();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 40 });
  const pr = (n: number) => "https://github.com/o/r/pull/" + n;
  const mk = (id: string, status: Task["status"], extra: Partial<Task> = {}): Task => ({ id, title: "Title " + id, stage: "review", status, owned: [], ...extra });
  const rail = () => t.captureCharFrame().split("\n").map((l) => l.slice(96)).join("\n");
  model.setTasks([mk("T2", "working", { pr: pr(147) }), mk("T3", "needs-you", { pr: pr(148) }), mk("T4", "working", { pr: "https://github.com/o/r/pulls" })]);
  model.message({ id: "T3-review", taskId: "T3", stage: "review", from: "Reviewers", title: "T3 Title T3 - review ready", summary: "", actions: ["approve", "reject"], at: Date.now() });
  await settle(t);
  expect(rail()).toMatch(/T2 \(#147\) .*\n.*\n  review *\n/);
  expect(rail()).toMatch(/T3 \(#148\) .*\n.*\n  review ready *\n/);
  // No number to read, no suffix.
  expect(rail()).toMatch(/T4 +━.*\n.*\n  review *\n/);

  model.message({ id: "T3-review", taskId: "T3", stage: "review", from: "Orbit", title: "T3 Title T3 - a question far too long for the rail to hold", summary: "", actions: ["approve", "reject"], at: Date.now() });
  await settle(t);
  expect(rail()).toMatch(/T3 \(#148\) .*\n.*\n  a question far too[^\n]*… *\n/);
});

test("clicking the PR number in the rail opens the PR, and the rest of the row opens the task", async () => {
  const model = createModel();
  const urls: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => urls.push(u)} onCopy={() => {}} />, { width: 130, height: 40 });
  const pr = "https://github.com/o/r/pull/147";
  model.setTasks([{ id: "T2", title: "Title T2", stage: "review", status: "working", owned: [], pr }]);
  await settle(t);
  const click = async (text: string, offset = 0) => {
    const rows = t.captureCharFrame().split("\n");
    const row = rows.findIndex((l) => l.includes(text));
    await t.mockMouse.click(rows[row]!.indexOf(text) + offset, row);
    await settle(t);
  };
  // Both ends of "#147".
  await click("#147");
  await click("#147", 3);
  expect(urls).toEqual([pr, pr]);
  expect(model.state.screen).toBe("chat");
  expect(model.state.thread).not.toBe("T2");
  expect(model.state.focus).not.toBe("rail");

  await click("Title T2");
  expect(model.state.thread).toBe("T2");
  expect(model.state.screen).toBe("tasks");
  // The rest of the row is the task's: the name either side of the number, and the third line.
  for (const [text, offset] of [["T2 (#", 0], ["(#147)", 0], ["(#147)", 5]] as const) {
    model.openTab("chat");
    await settle(t);
    await click(text, offset);
    expect(model.state.screen).toBe("tasks");
  }
  expect(urls).toEqual([pr, pr]);
});

test("a notice takes the rule's place for a moment", async () => {
  const model = createModel();
  const t = await testRender(() => <App model={model} agent="claude (opus)" onSubmit={() => {}} onQuit={() => {}} />, { width: 100, height: 16 });
  await t.renderOnce();
  expect(ruleOf(t.captureCharFrame())).toContain("claude (opus) · 0 tokens");
  t.mockInput.pressKey("c", { ctrl: true });
  await t.renderOnce();
  expect(ruleOf(t.captureCharFrame())).toContain("ctrl+c again to quit");
  expect(ruleOf(t.captureCharFrame())).not.toContain("tokens");
});

test("the key list comes from the keymap's own bindings", async () => {
  const { keyList } = await import("../src/tui/app.tsx");
  const groups = keyList([{ enabled: () => true, bindings: [
    { key: "j", cmd: () => {}, desc: "next or previous", group: "Orbit" },
    { key: "k", cmd: () => {}, desc: "next or previous", group: "Orbit" },
    { key: "down", cmd: () => {} },
  ] }], { Chat: [["enter", "send"]] });
  expect(groups.find((g) => g.title === "Orbit")!.keys).toEqual([["j/k", "next or previous"]]);
  expect(groups.find((g) => g.title === "Chat")!.keys).toEqual([["enter", "send"]]);
});

test("a long line grows the input instead of scrolling out of sight", async () => {
  const t = await setup(100);
  await t.mockInput.typeText("word ".repeat(40));
  await settle(t);
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("word word");
  expect(f.split("\n").filter((l) => l.includes("word")).length).toBeGreaterThan(1);
});

test("? types once the input has text", async () => {
  const { sent, mockInput, renderOnce } = await setup(130);
  await mockInput.typeText("why?");
  mockInput.pressEnter();
  await renderOnce();
  expect(sent).toEqual(["why?"]);
});

test("Orbit's lines in the chat mark good outcomes with a check and bad ones with a cross", async () => {
  const t = await setup(130, 40);
  t.model.notice("T9 merged: https://example.com/pull/1", "good");
  t.model.notice("T8 is blocked at build. It's waiting in its thread.", "bad");
  t.model.notice("The spec agent is drafting T7's spec.");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toMatch(/✓ T9 \(#\d+\) merged/);
  expect(f).toContain("✗ T8 is blocked at build");
  expect(f).toContain("· The spec agent is drafting T7's spec.");
});

test("a notice that wraps keeps its later rows under its first word", async () => {
  const t = await setup(60, 30);
  t.model.notice("The spec agent drafted T168's spec. It's queued: waiting for T162, which owns some of the same paths.");
  await settle(t);
  const rows = t.captureCharFrame().split("\n");
  const i = rows.findIndex((r) => r.includes("· The spec agent"));
  expect(i).toBeGreaterThanOrEqual(0);
  const first = rows[i]!.indexOf("The spec agent");
  expect(first).toBeGreaterThan(0);
  const next = rows[i + 1]!;
  expect(next.trim().length).toBeGreaterThan(0);
  expect(next.length - next.trimStart().length).toBe(first);
});

test("clicking Chat or Tasks in the header moves between them", async () => {
  const t = await setup(130);
  const header = () => t.captureCharFrame().split("\n")[0]!;
  await t.mockMouse.click(header().indexOf("Tasks") + 1, 0);
  await settle(t);
  expect(t.model.state.screen).toBe("tasks");
  await t.mockMouse.click(header().indexOf("Tasks") + 1, 0);
  await settle(t);
  expect(t.model.state.screen).toBe("tasks");
  await t.mockMouse.click(header().indexOf("Chat") + 1, 0);
  await settle(t);
  expect(t.model.state.screen).toBe("chat");
});

test("clicking a task opens it", async () => {
  const t = await setup(130);
  const row = t.captureCharFrame().split("\n").findIndex((l) => l.includes("T5 "));
  const col = t.captureCharFrame().split("\n")[row]!.indexOf("T5");
  await t.mockMouse.click(col, row);
  await settle(t);
  expect(t.model.state.thread).toBe("T5");
  expect(t.model.state.screen).toBe("tasks");
});

test("the tab you're on sits on a band in the header, and a click switches", async () => {
  const { colour } = await import("../src/tui/theme.ts");
  const { RGBA } = await import("@opentui/core");
  const t = await setup(130);
  const band = RGBA.fromHex(colour.band ?? colour.faint).toInts();
  const span = (text: string) => t.captureSpans().lines.flatMap((l) => l.spans).find((s) => s.text.includes(text))!;
  expect(span("Chat").bg.toInts()).toEqual(band);
  expect(span("Tasks").bg.toInts()).not.toEqual(band);
  const rows = t.captureCharFrame().split("\n");
  await t.mockMouse.click(rows[0]!.indexOf("Tasks") + 2, 0);
  await settle(t);
  expect(t.model.state.screen).toBe("tasks");
  expect(span("Tasks").bg.toInts()).toEqual(band);
});

test("the chat rail has no band, and a blocked task's ID is red", async () => {
  const { colour } = await import("../src/tui/theme.ts");
  const { RGBA } = await import("@opentui/core");
  const t = await setup(130);
  const spans = t.captureSpans();
  const at = (id: string) => spans.lines.flatMap((l) => l.spans).find((s) => s.text.includes(id));
  // The chat's rail has no selection: no row sits on the band.
  expect(at("T3")!.bg.toInts()).not.toEqual(RGBA.fromHex(colour.band ?? colour.faint).toInts());
  expect(at("T6")!.fg.toInts()).toEqual(RGBA.fromHex(colour.blocked).toInts());
  expect(at("T6")!.bg.toInts()).not.toEqual(RGBA.fromHex(colour.band ?? colour.faint).toInts());
});

test("on Tasks, the open thread's row sits on the band, and j moves it", async () => {
  const { colour } = await import("../src/tui/theme.ts");
  const { RGBA } = await import("@opentui/core");
  const band = RGBA.fromHex(colour.band ?? colour.faint).toInts();
  const t = await setup(130);
  await toTasks(t);
  const at = (id: string) => t.captureSpans().lines.flatMap((l) => l.spans).find((s) => s.text.includes(id) && s.bg.toInts().join() === band.join());
  expect(t.model.state.thread).toBe("T3");
  expect(t.captureCharFrame()).toContain("◆ Needs you  3");
  expect(at("T3")).toBeDefined();
  t.mockInput.pressKey("j");
  await settle(t);
  expect(t.model.state.thread).toBe("T6");
  expect(at("T6")).toBeDefined();
  expect(at("T3")).toBeUndefined();
});

test("a thread is stage headings by round, answered messages as one line, and the message waiting on you last", async () => {
  const { threadItems } = await import("../src/tui/thread.tsx");
  const msg = (id: string, at: number) => ({ id, taskId: "T1", stage: "spec" as const, from: "Spec agent", title: id, summary: "s", at });
  const a = msg("T1-spec-a", 2), b = msg("T1-review-a", 6);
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
  expect(items.map((i) => i.kind)).toEqual(["stage", "brief", "answered", "stage", "stage", "orchestrator", "tool", "message"]);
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
  expect(folded.filter((i) => i.kind === "fold")).toEqual([{ kind: "fold", tools: [{ title: "Read a.ts", status: "completed" }, { title: "Read a.ts", status: "completed" }] }]);
  expect(threadItems([...events], messages, [], undefined, false).some((i) => i.kind === "fold")).toBe(false);
  // Shown, the last 12 are listed, under "↑ N earlier" when there are more.
  const many = Array.from({ length: 15 }, (_, i) => ({ kind: "tool" as const, id: "m" + i, title: "Read f" + i + ".ts", status: "completed" }));
  const listed = threadItems([...events], messages, many, undefined, true);
  expect(listed.filter((i) => i.kind === "tool")).toHaveLength(12);
  expect(listed.filter((i) => i.kind === "earlier")).toEqual([{ kind: "earlier", n: 3 }]);
  expect(listed.findIndex((i) => i.kind === "earlier")).toBe(listed.findIndex((i) => i.kind === "tool") - 1);
  expect(threadItems([...events], messages, many.slice(0, 12), undefined, true).some((i) => i.kind === "earlier")).toBe(false);

  // Quiet with an ask open is the last round's work and what was said since: the ask is in the dock.
  const withProgress = [...events, { kind: "progress", at: 8, stage: "build", role: "implement", text: "working" }, { kind: "result", at: 9, stage: "build", role: "implement", text: "Done." }] as const;
  for (const showTools of [true, false]) {
    const kinds = threadItems([...withProgress], messages, feed, undefined, showTools, true).map((i) => i.kind);
    expect(kinds).toEqual(["stage", "orchestrator", "result"]);
    // With nothing open, quiet drops tool calls, the folded-tools line and progress lines, and keeps the rest.
    const answered = messages.map((m) => ({ ...m, answer: { kind: "yes" as const, text: "approved" } }));
    expect(threadItems([...withProgress], answered, feed, undefined, showTools, true).map((i) => i.kind)).toEqual(["stage", "brief", "answered", "stage", "stage", "orchestrator", "result"]);
  }
  expect(threadItems([...withProgress], messages, feed).map((i) => i.kind)).toContain("progress");
});

test("v switches threads between quiet and full, and ctrl+t still folds tool calls in full", async () => {
  const model = createModel({ planning: false });
  loadHeavyDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  expect(model.state.quiet).toBe(true);
  model.openThread("T24");
  const t = await render(() => <App model={model} agent="claude" agentFor={() => "claude"} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 50 });
  try {
    await t.renderOnce();
    expect(t.captureCharFrame()).not.toMatch(/ctrl\+t|Read src\/tui\/panel\.tsx|track width was read/);
    t.mockInput.pressKey("f");
    await Bun.sleep(10); await t.renderOnce();
    expect(model.state.quiet).toBe(false);
    expect(t.captureCharFrame()).toMatch(/ · ctrl\+t/);
    expect(t.captureCharFrame()).toMatch(/track width was read/);
    t.mockInput.pressKey("f");
    await Bun.sleep(10); await t.renderOnce();
    expect(model.state.quiet).toBe(true);
  } finally { t.renderer.destroy(); }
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
  m.setTasks([{ id: "T1", title: "a", stage: "build", status: "working", owned: [] }, { id: "T2", title: "b", stage: "build", status: "working", owned: [] }]);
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

test("the task list groups waiting, running, queued and done under their own titles", async () => {
  const model = createModel();
  const T = (id: string, status: Task["status"]): Task => ({ id, title: "task " + id, stage: "build", status, owned: [] });
  model.setTasks([T("T1", "done"), T("T2", "working"), T("T3", "queued"), T("T4", "dropped")]);
  model.toggleScreen();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 30 });
  await t.renderOnce();
  const f = t.captureCharFrame();
  for (const g of ["Running  1", "Queued  1", "Done  2"]) expect(f).toContain(g);
  expect(f.indexOf("Running")).toBeLessThan(f.indexOf("Queued"));
  expect(f.indexOf("Queued")).toBeLessThan(f.indexOf("Done"));
  expect(f.indexOf("T3")).toBeGreaterThan(f.indexOf("Queued"));
  expect(f.indexOf("T3")).toBeLessThan(f.indexOf("Done"));
});

test("answering a message moves on to the next task that needs you, wrapping, and stays when none do", () => {
  const m = createModel();
  const T = (id: string): Task => ({ id, title: id, stage: "build", status: "needs-you", owned: [] });
  m.setTasks([T("T1"), T("T2"), T("T3")]);
  const base = { stage: "build" as const, from: "Orbit", summary: "" };
  m.message({ ...base, id: "T1-m", taskId: "T1", title: "a", at: 1 });
  m.message({ ...base, id: "T2-m", taskId: "T2", title: "b", at: 2 });
  m.message({ ...base, id: "T3-m", taskId: "T3", title: "c", at: 3 });
  const answer = () => { const id = m.state.thread!; const before = m.waitingTasks(); m.answer("yes", "approved"); m.advance(id, before); };
  m.openThread("T2");
  answer();
  expect(m.state.thread).toBe("T3");
  answer();
  expect(m.state.thread).toBe("T1");
  answer();
  expect(m.state.thread).toBe("T1");
});

test("pressing a opens the next waiting task's thread", async () => {
  const t = await setup(130);
  await toTasks(t);
  const first = t.model.state.thread!;
  const others = t.model.waitingTasks().filter((x) => x !== first);
  expect(others.length).toBeGreaterThan(0);
  t.mockInput.pressKey("a");
  await settle(t);
  expect(t.model.state.thread).toBe(others[0]!);
});

/** A new message in T3, so orchestrator words added next are its reply and stay at the end, not an older one's. */
const askAgain = (model: ReturnType<typeof createModel>) => model.addThread("T3", { kind: "say", from: "you", text: "go on" });

/** A frame with the spinner frozen, so a tick between two captures is no difference. */

test("ctrl+u and ctrl+d scroll the thread half a page", async () => {
  const t = await setup(130);
  askAgain(t.model);
  for (let i = 0; i < 60; i++) t.model.addThread("T3", { kind: "say", from: "orchestrator", text: "line " + i });
  // Nothing new in T3, so it opens at the bottom.
  t.model.loadSeen({ T3: Date.now() + 1000 });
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
  t.model.loadSeen({ T3: Date.now() + 1000 });
  await toTasks(t);
  return t;
};
const shows = async (t: Setup) => { await settle(t); return t.captureCharFrame(); };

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
const threadTop = (frame: string) => { const rows = frame.split("\n"); return rows[rows.findIndex((l) => /^ T\d+ /.test(l)) + 3]!; };
/** T3 with 40 events you've seen and 40 you haven't. */
const unread = async () => {
  const t = await setup(130);
  const seen = Date.now() + 1000;
  for (let i = 0; i < 40; i++) t.model.addThread("T3", { kind: "say", from: "orchestrator", text: "old " + i, at: seen - 1 });
  for (let i = 0; i < 40; i++) t.model.addThread("T3", { kind: "say", from: "orchestrator", text: "fresh " + i, at: seen + 1 });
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

test("a wide-character tool title is cut with … inside the row", async () => {
  const { clip } = await import("../src/tui/app.tsx");
  const c = clip("日本語のとても長いタイトル", 9);
  expect(c.endsWith("…")).toBe(true);
  expect(Bun.stringWidth(c)).toBeLessThanOrEqual(9);
});

test("a long multiline tool title in the chat is one line ending with …", async () => {
  const t = await setup(80);
  t.model.toggleTools();
  t.model.tool("long1", "Run cat <<EOF\nbody line\n\n  " + "x".repeat(200), "completed");
  await settle(t);
  const rows = t.captureCharFrame().split("\n").filter((l) => l.includes("cat <<EOF"));
  expect(rows).toHaveLength(1);
  // The heredoc shows its first line and how many follow.
  expect(rows[0]).toMatch(/\d\d:\d\d ✓ cat <<EOF ⏎ \+3 lines\s*$/);
  expect(t.captureCharFrame()).not.toContain("body line");
  // A command with no heredoc is cut in the middle, and keeps its end.
  t.model.tool("long2", "Run cd /tmp/work && bun test " + "x".repeat(200), "failed");
  await settle(t);
  const cut = t.captureCharFrame().split("\n").find((l) => l.includes("bun test"))!;
  expect(cut).toMatch(/\d\d:\d\d ✗ bun test x+…x+\s*$/);
});

test("a done task's mark is dim in the rail, and a blocked task's mark keeps its red", async () => {
  const { colour } = await import("../src/tui/theme.ts");
  const { RGBA } = await import("@opentui/core");
  const ints = (hex: string) => RGBA.fromHex(hex).toInts();
  const find = (t: Setup, text: string) => t.captureSpans().lines.flatMap((l) => l.spans).find((s) => s.text.includes(text));
  const t = await setup(130);
  expect(find(t, "■")!.fg.toInts()).toEqual(ints(colour.blocked));
  expect(find(t, "Done")!.fg.toInts()).toEqual(ints(colour.dim));
});

test("a wide-character task title in the Tasks list stays inside its row", async () => {
  const t = await setup(130);
  t.model.setTasks([{ id: "T1", title: "日本語のとても長いタイトルです日本語のとても長いタイトルです日本語のとても長いタイトルです", owned: [], stage: "build", status: "working" }]);
  await toTasks(t);
  await settle(t);
  const lines = t.captureCharFrame().split("\n");
  const at = lines.findIndex((l) => /│ \S T1 /.test(l));
  expect(Bun.stringWidth(lines[at]!)).toBeLessThanOrEqual(130);
  // The title is alone on line 2: cut with …, inside the row.
  expect(Bun.stringWidth(lines[at + 1]!)).toBeLessThanOrEqual(130);
  expect(lines[at + 1]).toContain("…");
});

test("clip never splits a grapheme such as a flag or a family emoji", async () => {
  const { clip } = await import("../src/tui/app.tsx");
  for (const n of [3, 4, 5, 6, 7]) {
    const c = clip("🇬🇧🇬🇧🇬🇧🇬🇧 👨‍👩‍👧‍👦👨‍👩‍👧‍👦 tail", n);
    expect(Bun.stringWidth(c)).toBeLessThanOrEqual(n);
    expect(c.replace(/…$/, "")).toMatch(/^((🇬🇧)|(👨‍👩‍👧‍👦)| )*$/u);
  }
});

test("/ lists the commands, and a one-word match runs the first; anything else is a message", async () => {
  expect(slashMatches("/").map((c) => c.name)).toEqual(["reload", "restart", "new", "clear", "model", "agents", "resume", "setup", "halt", "summary", "mcp", "keys", "quit"]);
  expect(slashMatches("/re").map((c) => c.name)).toEqual(["reload", "restart", "resume"]);
  expect(slashMatches("/reload now")).toEqual([]);
  expect(slashMatches("/src/app.tsx")).toEqual([]);
  expect(slashMatches("hi")).toEqual([]);

  const model = createModel();
  const sent: string[] = [];
  const commands: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n) => commands.push(n)} />, { width: 130, height: 30 });
  await t.renderOnce();
  await t.mockInput.typeText("/re");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("/reload");
  expect(f).not.toContain("/summary");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual(["reload"]);
  expect(sent).toEqual([]);
  expect(t.captureCharFrame()).not.toContain("/reload");
  // Tab completes the top command, and the chat stays open.
  await t.mockInput.typeText("/su");
  t.mockInput.pressTab();
  await settle(t);
  expect(model.state.screen).toBe("chat");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual(["reload", "summary"]);
  await t.mockInput.typeText("/new");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual(["reload", "summary", "new"]);
  await t.mockInput.typeText("/clear");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual(["reload", "summary", "new", "clear"]);
  expect(sent).toEqual([]);
  // With no command listed, tab still goes round Tasks and Orbit and back.
  t.mockInput.pressTab();
  await settle(t);
  expect(model.state.screen).toBe("tasks");
  t.mockInput.pressTab();
  await settle(t);
  t.mockInput.pressTab();
  await settle(t);
  await t.mockInput.typeText("/nope is a message");
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent).toEqual(["/nope is a message"]);
});

test("the empty chat points to /setup on one line, only while the hint is on, and it goes once the chat starts", async () => {
  const hint = "/setup plans this repo's config with you.";
  for (const width of [60, 80, 130]) {
    const model = createModel();
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width, height: 30 });
    await settle(t);
    expect(t.captureCharFrame()).toContain("Plan with the orchestrator.");
    expect(t.captureCharFrame()).not.toContain("/setup");
    model.setSetupHint(true);
    await settle(t);
    expect(t.captureCharFrame()).toContain(hint);
    const span = t.captureSpans().lines.flatMap((l) => l.spans).find((s) => s.text.includes(hint))!;
    expect(span.fg.toInts()).toEqual(RGBA.fromHex(colour.dim).toInts());
    model.say("hello");
    await settle(t);
    expect(t.captureCharFrame()).not.toContain(hint);
    t.renderer.destroy();
  }
});

test("/resume and /new show in the / menu, and Orbit's win over the agent's own", async () => {
  const model = createModel();
  model.setCommands([{ name: "resume", desc: "agent's resume" }, { name: "new", desc: "agent's new" }, { name: "clear", desc: "agent's clear" }, { name: "compact", desc: "agent's compact" }]);
  const commands: [string, string | undefined][] = [];
  const sent: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n, a) => commands.push([n, a])} />, { width: 130, height: 30 });
  await t.renderOnce();
  await t.mockInput.typeText("/");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("start a fresh orchestrator conversation");
  expect(f).toContain("pick a past orchestrator conversation to resume");
  expect(f).not.toContain("agent's resume");
  expect(f).not.toContain("agent's new");
  expect(f).toContain("empty the chat and start a fresh conversation");
  // Orbit's own commands fill the list, so the agent's show once you narrow it.
  await t.mockInput.typeText("c");
  await settle(t);
  const narrowed = t.captureCharFrame();
  expect(narrowed).toContain("empty the chat and start a fresh conversation");
  expect(narrowed).toContain("agent's compact");
  expect(narrowed).not.toContain("agent's clear");
  t.mockInput.pressBackspace();
  await t.mockInput.typeText("resume");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual([["resume", undefined]]);
  expect(sent).toEqual([]);
});

test("the /resume picker moves with ↑/↓, enter resumes the row, esc closes without resuming", async () => {
  const model = createModel();
  const picked: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onResume={(a) => picked.push(a)} />, { width: 80, height: 24 });
  await t.renderOnce();
  model.openResumePicker([{ acp: "a1", at: Date.UTC(2026, 11, 14, 12, 0), first: "first thing" }, { acp: "a2", at: Date.UTC(2026, 11, 13, 12, 0), first: "second thing " + "x".repeat(120) }]);
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("Resume a conversation");
  expect(f).toContain("Past conversations, newest first");
  expect(f).toContain("1. ");
  expect(f).toContain("first thing");
  expect(f).toContain("…");
  expect(f).toMatch(/↑\/↓ move · enter.resume · esc cancel/);
  t.mockInput.pressKey("ARROW_DOWN");
  await settle(t);
  expect(model.state.resumePicker!.row).toBe(1);
  t.mockInput.pressEscape();
  await renderUntil(t, () => model.state.resumePicker === undefined);
  expect(model.state.resumePicker).toBeUndefined();
  expect(picked).toEqual([]);
  model.openResumePicker([{ acp: "a1", at: 1, first: "one" }, { acp: "a2", at: 0, first: "two" }]);
  await settle(t);
  t.mockInput.pressKey("ARROW_DOWN");
  t.mockInput.pressEnter();
  await settle(t);
  expect(picked).toEqual(["a2"]);
  expect(model.state.resumePicker).toBeUndefined();
});

test("the /resume picker with nothing to resume says so", async () => {
  const model = createModel();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 80, height: 24 });
  await t.renderOnce();
  model.openResumePicker([]);
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/No past.conversations.to resume\./);
  expect(t.captureCharFrame()).toContain("esc close");
});

test("/mcp with arguments is a command, never a message, and / lists it", async () => {
  const model = createModel();
  const sent: string[] = [];
  const commands: [string, string | undefined][] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n, a) => commands.push([n, a])} />, { width: 130, height: 30 });
  await t.renderOnce();
  await t.mockInput.typeText("/");
  await settle(t);
  expect(t.captureCharFrame()).toContain("list or add the orchestrator's MCP servers");
  expect(t.captureCharFrame()).toContain("agent on|off");
  await t.mockInput.typeText("mcp add docs https://example.com/mcp");
  t.mockInput.pressEnter();
  await settle(t);
  await t.mockInput.typeText("/mcp");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual([["mcp", "add docs https://example.com/mcp"], ["mcp", undefined]]);
  expect(sent).toEqual([]);
  await t.mockInput.typeText("/quit now");
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent).toEqual(["/quit now"]);
});

test("/restart is a command, and /restart cancel is the same command with cancel", async () => {
  const model = createModel();
  const sent: string[] = [];
  const commands: [string, string | undefined][] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n, a) => commands.push([n, a])} />, { width: 130, height: 30 });
  await t.renderOnce();
  await t.mockInput.typeText("/restart");
  t.mockInput.pressEnter();
  await settle(t);
  await t.mockInput.typeText("/restart cancel");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual([["restart", undefined], ["restart", "cancel"]]);
  expect(sent).toEqual([]);
});

/** An app whose pastes read from `queue`, one image per paste with no text (what a terminal sends for an image), and that records what it's sent. */
async function pasting(queue: { data: string; mimeType: string }[]) {
  const model = createModel();
  const sent: { text: string; images?: unknown[] }[] = [];
  const replies: { text: string; images?: unknown[] }[] = [];
  const t = await testRender(() => (
    <App model={model} onQuit={() => {}} onSubmit={(text, images) => sent.push({ text, images })} onReply={(_, text, images) => replies.push({ text, images })}
      pasteImage={async () => queue.shift()} />
  ), { width: 100, height: 24 });
  await t.renderOnce();
  return { model, sent, replies, ...t };
}
const img = (n: number) => ({ data: `ZGF0YQ${n}`, mimeType: "image/png" });

test("pasting an image puts [Image N] in the input, numbered across the session, and sending hands the images over", async () => {
  const t = await pasting([img(1), img(2), img(3)]);
  await t.mockInput.typeText("see ");
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  await t.mockInput.typeText(" and ");
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  expect(t.captureCharFrame()).toContain("see [Image 1] and [Image 2]");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "see [Image 1] and [Image 2]", images: [img(1), img(2)] }]);
  // The next message carries on from 3.
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  expect(t.captureCharFrame()).toContain("[Image 3]");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent[1]).toEqual({ text: "[Image 3]", images: [img(3)] });
});

test("an image whose placeholder was deleted isn't sent, and its number isn't used again", async () => {
  const t = await pasting([img(1), img(2)]);
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  // Delete the first placeholder (9 characters), then paste another.
  for (let i = 0; i < 9; i++) t.mockInput.pressBackspace();
  await settle(t);
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "[Image 2]", images: [img(2)] }]);
});

test("ctrl+v reads the clipboard for an image, and a message with no image sends none", async () => {
  const t = await pasting([img(1)]);
  t.mockInput.pressKey("v", { ctrl: true });
  await settle(t);
  expect(t.captureCharFrame()).toContain("[Image 1]");
  t.mockInput.pressEnter();
  await settle(t);
  await t.mockInput.typeText("plain");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "[Image 1]", images: [img(1)] }, { text: "plain", images: undefined }]);
});

test("a paste that holds text goes in as text, with no clipboard read", async () => {
  const queue = [img(1)];
  const t = await pasting(queue);
  await t.mockInput.pasteBracketedText("some words");
  await settle(t);
  expect(t.captureCharFrame()).toContain("some words");
  expect(t.captureCharFrame()).not.toContain("[Image");
  expect(queue.length).toBe(1);
});

test("thread replies and the chat share one image count", async () => {
  const t = await pasting([img(1), img(2), img(3), img(4)]);
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  t.model.setTasks([{ id: "T1", title: "x", stage: "build", status: "working", owned: [], risk: "low" } as never]);
  t.model.openThread("T1");
  await settle(t);
  t.mockInput.pressKey("i");
  await settle(t);
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual([{ text: "[Image 3]", images: [img(3)] }]);
  expect(t.model.nextImage()).toBe(4);
});

test("pasting an image in a thread reply sends it with the reply", async () => {
  const t = await pasting([img(1)]);
  t.model.setTasks([{ id: "T1", title: "x", stage: "build", status: "working", owned: [], risk: "low" } as never]);
  t.model.openThread("T1");
  await settle(t);
  t.mockInput.pressKey("i");
  await settle(t);
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual([{ text: "[Image 1]", images: [img(1)] }]);
});

/** An app whose clipboard read finishes only when the test says so. */
async function slowPaste() {
  const model = createModel();
  const sent: { text: string; images?: unknown[] }[] = [];
  let finish = () => {};
  const t = await testRender(() => (
    <App model={model} onQuit={() => {}} onSubmit={(text, images) => sent.push({ text, images })}
      pasteImage={() => new Promise((resolve) => { finish = () => resolve(img(1)); })} />
  ), { width: 100, height: 24 });
  await t.renderOnce();
  return { sent, finish: () => finish(), ...t };
}

test("a slow paste lands where the cursor was, and typing carries on after it", async () => {
  const t = await slowPaste();
  await t.mockInput.typeText("a ");
  await t.mockInput.pasteBracketedText("");
  await t.mockInput.typeText(" b");
  t.finish();
  await settle(t);
  await t.mockInput.typeText("c");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "a [Image 1] bc", images: [img(1)] }]);
});

test("a paste that finishes after its message was sent is dropped", async () => {
  const t = await slowPaste();
  await t.mockInput.typeText("first");
  await t.mockInput.pasteBracketedText("");
  t.mockInput.pressEnter();
  await settle(t);
  t.finish();
  await settle(t);
  await t.mockInput.typeText("second");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "first", images: undefined }, { text: "second", images: undefined }]);
});

test("c opens a task's tokens and models by stage, and c or esc brings the thread back", async () => {
  const t = await setup(130);
  t.model.openThread("T3");
  await settle(t);
  // The spinners turn on a timer, so frames are compared with them stilled.
  const thread = still(t.captureCharFrame());
  expect(thread).not.toContain("cache reads");
  t.mockInput.pressKey("c");
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/build +120k +1\.4M  claude\/sonnet, claude\/opus/);
  expect(t.captureCharFrame()).toMatch(/total +176k +1\.6M/);
  t.mockInput.pressKey("c");
  await settle(t);
  expect(still(t.captureCharFrame())).toBe(thread);
  t.mockInput.pressKey("c");
  await settle(t);
  t.mockInput.pressKey(KeyCodes.ESCAPE);
  await renderUntil(t, (f) => t.model.state.screen === "tasks" && !f.includes("cache reads"));
  await settle(t);
  expect(t.model.state.screen).toBe("tasks");
  expect(t.captureCharFrame()).not.toContain("cache reads");
  t.mockInput.pressKey(KeyCodes.ESCAPE);
  await renderUntil(t, () => t.model.state.screen === "chat");
  await settle(t);
  expect(t.model.state.screen).toBe("chat");
});

test("the breakdown closes when you move to another task or start a reply, and ? lists c", async () => {
  const t = await setup(130, 40);
  t.model.openThread("T3");
  for (const key of ["c", "j"]) t.mockInput.pressKey(key);
  await settle(t);
  expect(t.model.state.breakdown).toBe(false);
  for (const key of ["c", "i"]) t.mockInput.pressKey(key);
  await settle(t);
  expect(t.model.state.breakdown).toBe(false);
  t.model.setReplying(false);
  t.mockInput.pressKey("?");
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/c +tokens and models/);
});

test("the breakdown has a row per step that used tokens, in lifecycle order, and a total that matches spent()", async () => {
  const { breakdownRows } = await import("../src/tui/thread.tsx");
  const { spent } = await import("../src/tasks/store.ts");
  const x = (input: number, cacheRead: number) => ({ input, output: 100, cacheRead, cacheWrite: 900 });
  // Saved out of order, and spec and design ran before models were recorded.
  const task = { tokens: { review: x(2000, 30_000), design: x(1000, 0), build: x(4000, 0), spec: x(3000, 5000) }, models: { build: ["claude/sonnet"], review: ["claude/opus", "codex"] } };
  expect(breakdownRows(task)).toEqual([
    { step: "spec", kind: "spec", tokens: "4k", cache: "5k", models: "-" },
    { step: "design", kind: "report", tokens: "2k", cache: "0", models: "-" },
    { step: "build", kind: "build", tokens: "5k", cache: "0", models: "claude/sonnet" },
    { step: "review", kind: "review", tokens: "3k", cache: "30k", models: "claude/opus, codex" },
    { step: "total", tokens: "14k", cache: "35k", models: "" },
  ]);
  expect(spent(task)).toBe(14_000);
  expect(breakdownRows({})).toEqual([]);
});

async function chat() {
  const model = createModel();
  const sent: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} />, { width: 130, height: 40 });
  await t.renderOnce();
  return { model, sent, decided: [] as string[], replies: [] as string[], ...t };
}
const folds = (f: string) => [...f.matchAll(/^ *│? ?(.+?) · ctrl\+t/gm)].map((x) => x[1]);

test("the chat folds each turn's tool calls into one line, counting live, and keeps the rest of the block", async () => {
  const t = await chat();
  t.model.say("go");
  t.model.setBusy(true);
  t.model.tool("a", "Read a.ts", "completed");
  await settle(t);
  expect(folds(t.captureCharFrame())).toEqual(["✓ 1 tool call"]);
  t.model.notice("T1 started");
  t.model.shell("ls", "shell output", 0);
  // A message sent mid-turn doesn't start a new turn.
  t.model.setBusy(true);
  t.model.tool("b", "Read b.ts", "completed");
  t.model.stream("Here is what I found.");
  t.model.tool("c", "Read c.ts", "completed");
  t.model.setBusy(false);
  // A wake-up turn: no message of yours, only tool calls.
  t.model.setBusy(true);
  t.model.tool("d", "Read d.ts", "completed");
  t.model.tool("e", "Read e.ts", "completed");
  t.model.setBusy(false);
  await settle(t);
  const f = t.captureCharFrame();
  expect(folds(f)).toEqual(["✓ 3 tool calls", "✓ 2 tool calls"]);
  expect(f).not.toContain("Read a.ts");
  expect(f.indexOf("✓ 3 tool calls")).toBeLessThan(f.indexOf("T1 started"));
  expect(f.indexOf("T1 started")).toBeLessThan(f.indexOf("shell output"));
  expect(f.indexOf("shell output")).toBeLessThan(f.indexOf("Here is what I found."));
});

test("ctrl+t shows and folds tool calls from the chat's input and the rail, without typing", async () => {
  const t = await chat();
  t.model.say("go");
  t.model.setBusy(true);
  t.model.tool("a", "Read a.ts", "completed");
  t.model.tool("b", "Read b.ts", "completed");
  t.model.setBusy(false);
  await settle(t);
  await t.mockInput.typeText("hi");
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(t.model.state.showTools).toBe(true);
  const f = t.captureCharFrame();
  expect(f).toMatch(/\d\d:\d\d ✓ Read a\.ts/);
  expect(f).toMatch(/\d\d:\d\d ✓ Read b\.ts/);
  expect(folds(f)).toEqual([]);
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(folds(t.captureCharFrame())).toEqual(["✓ 2 tool calls"]);
  // Plain t only types.
  t.mockInput.pressKey("t");
  await settle(t);
  expect(t.model.state.showTools).toBe(false);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual(["hit"]);
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(t.model.state.showTools).toBe(true);
});

test("ctrl+t toggles on a thread and in its reply input, and plain t doesn't", async () => {
  const t = await setup(130, 40);
  await toTasks(t);
  t.mockInput.pressKey("t");
  await settle(t);
  expect(t.model.state.showTools).toBe(false);
  t.mockInput.pressKey("i");
  await settle(t);
  expect(t.model.state.replying).toBe(true);
  await t.mockInput.typeText("not");
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(t.model.state.showTools).toBe(true);
  t.mockInput.pressKey("t");
  await settle(t);
  expect(t.model.state.showTools).toBe(true);
  expect(t.captureCharFrame()).toContain("nott");
});

test("the chat and threads share the tool-call toggle, both ways", async () => {
  const t = await setup(130, 40);
  t.model.setQuiet(false);
  t.model.setBusy(true);
  t.model.tool("chat1", "Read chat.ts", "completed");
  t.model.setBusy(false);
  t.model.feed("T3", { kind: "tool", id: "f1", title: "Read thread.ts", status: "completed" });
  await settle(t);
  // Shown from the chat's panel, so threads list them too.
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/\d\d:\d\d ✓ Read chat\.ts/);
  t.model.openThread("T3");
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/\d\d:\d\d ✓ Read thread\.ts/);
  // Folded from the thread, so the chat folds too.
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(t.captureCharFrame()).not.toMatch(/\d\d:\d\d ✓ Read thread\.ts/);
  t.model.openTab("chat");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).not.toMatch(/\d\d:\d\d ✓ Read chat\.ts/);
  expect(f).toContain("✓ 1 tool call · ctrl+t");
});

test("the header's title and ladder stay put in the cost view and as the thread scrolls", async () => {
  const t = await setup(130, 24);
  t.model.answer("yes", "approved", t.model.waiting().find((x) => x.taskId === "T3")!.id);
  for (let i = 0; i < 30; i++) t.model.addThread("T3", { kind: "say", from: "you", text: "line " + i });
  await toTasks(t);
  t.model.openThread("T3");
  await settle(t);
  const top = () => t.captureCharFrame().split("\n").slice(1, 3);
  const before = top();
  expect(before[0]).toContain("T3 ACP session wrapper");
  expect(before[1]).toMatch(/spec .*build/);
  t.mockInput.pressKey("u", { ctrl: true });
  await settle(t);
  expect(top()).toEqual(before);
  t.mockInput.pressKey("c");
  await settle(t);
  expect(t.captureCharFrame()).toContain("cache reads");
  expect(top()).toEqual(before);
});

test("a task's skills show as one line under its brief, and a task with none has no line", async () => {
  for (const skills of [undefined, [{ name: "pdf", roles: ["worker" as const] }, { name: "code-review", roles: ["reviewer" as const] }]]) {
    const model = createModel({ planning: false });
    model.setTasks([{ id: "T1", title: "a", stage: "spec", status: "working", owned: [] }]);
    model.addThread("T1", { kind: "brief", text: "Do a.", ...(skills ? { skills } : {}) });
    model.openThread("T1");
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 100, height: 30 });
    await settle(t);
    const frame = t.captureCharFrame();
    t.renderer.destroy();
    expect(frame).toContain("Do a.");
    if (skills) expect(frame).toMatch(/Skills: pdf \(worker\), code-review \(reviewer\)/);
    else expect(frame).not.toContain("Skills:");
  }
});

test("results and progress lines show under their round's stage heading", async () => {
  const { threadItems } = await import("../src/tui/thread.tsx");
  const events = [
    { kind: "move", at: 1, stage: "build", text: "Moved to build" },
    { kind: "progress", at: 2, stage: "build", role: "implement", text: "Running the tests " + "and more ".repeat(40) },
    { kind: "result", at: 3, stage: "build", role: "implement", text: "Added **the hook**." },
    { kind: "move", at: 4, stage: "review", text: "Moved to review" },
    { kind: "result", at: 5, stage: "review", role: "review", reviewer: "codex", verdict: "changes", risk: "medium", text: "Close." },
  ] as const;
  const items = threadItems([...events], [], []);
  expect(items.map((i) => i.kind)).toEqual(["stage", "progress", "result", "stage", "result"]);
  expect(items[4]).toMatchObject({ review: { who: "codex", verdict: "changes", risk: "medium" } });
  for (const width of [80, 100, 130, 170]) {
    const model = createModel({ planning: false, quiet: false });
    model.setTasks([{ id: "T1", title: "a", stage: "review", status: "working", owned: [] }]);
    for (const e of events) model.addThread("T1", e);
    model.openThread("T1");
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width, height: 40 });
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

test("the orchestrator's thread history skips progress lines, and labels and trims results", () => {
  const m = createModel();
  m.addThread("T1", { kind: "brief", text: "Do a." });
  m.addThread("T1", { kind: "result", stage: "review", role: "review", reviewer: "codex", verdict: "changes", risk: "medium", text: "x".repeat(2000) });
  for (let i = 0; i < 20; i++) m.addThread("T1", { kind: "progress", stage: "build", role: "implement", text: "Step " + i });
  const history = m.history("T1");
  expect(history).toBe("Brief: Do a.\n\nReview from codex · changes · medium risk:\n" + "x".repeat(1500) + "…");
});

test("/ lists Orbit's commands then the agent's, and a later list replaces it", async () => {
  const model = createModel({ planning: false });
  const sent: string[] = [];
  const commands: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n) => commands.push(n)} />, { width: 100, height: 30 });
  await t.renderOnce();
  /** The listed rows, each marked with › when highlighted. */
  const rows = () => t.captureCharFrame().split("\n").flatMap((l) => { const x = /^\s*?(›| )\/([\w:-]+)\s{2,}[a-zA-Z]/.exec(l); return x ? [(x[1] === "›" ? "›" : "") + x[2]] : []; });
  const type = async (text: string) => { await t.mockInput.typeText(text); await settle(t); };
  const enter = async () => { t.mockInput.pressEnter(); await settle(t); };

  await type("/");
  expect(rows()).toEqual(["›reload", "restart", "new", "clear", "model", "agents", "resume", "setup", "halt", "summary", "mcp", "keys", "quit"]);
  // The list arrives while you're typing.
  model.setCommands([{ name: "review", desc: "review\na PR" }, { name: "halt", desc: "the agent's halt" }, { name: "re", desc: "short" }]);
  await settle(t);
  // Orbit's own fill the list, so the agent's are below it.
  expect(rows()).toEqual(["›reload", "restart", "new", "clear", "model", "agents", "resume", "setup", "halt", "summary", "mcp", "keys", "quit"]);
  expect(t.captureCharFrame()).toContain("… 2 more");
  t.mockInput.pressArrow("up");
  await settle(t);
  expect(rows()).toEqual(["restart", "new", "clear", "model", "agents", "resume", "setup", "halt", "summary", "mcp", "keys", "quit", "review", "›re"].slice(-13));
  expect(t.captureCharFrame()).toContain("review a PR");
  expect(t.captureCharFrame()).not.toContain("the agent's halt");
  t.mockInput.pressArrow("down");
  await settle(t);
  await type("rel");
  expect(rows()).toEqual(["›reload"]);
  await enter();
  expect(commands).toEqual(["reload"]);

  await type("/halt");
  await enter();
  expect(commands).toEqual(["reload", "halt"]);
  expect(sent).toEqual([]);

  // A name typed in full is highlighted, even below one that starts with it.
  await type("/re");
  expect(rows()).toEqual(["reload", "restart", "resume", "review", "›re"]);
  await enter();
  await type("/rev");
  expect(rows()).toEqual(["›review"]);
  t.mockInput.pressTab();
  await settle(t);
  await type(" 12");
  expect(rows()).toEqual(["›review"]);
  // Tab keeps the arguments and stays on the chat.
  t.mockInput.pressTab();
  await settle(t);
  expect(model.state.screen).toBe("chat");
  await enter();
  await type("/revi");
  await enter();
  expect(sent).toEqual(["/re", "/review 12", "/review"]);

  model.setCommands([{ name: "compact", desc: "shrink" }]);
  await type("/");
  t.mockInput.pressArrow("up");
  await settle(t);
  expect(rows()).toEqual(["restart", "new", "clear", "model", "agents", "resume", "setup", "halt", "summary", "mcp", "keys", "quit", "›compact"]);
});

test("up and down move through the / list, which scrolls to the highlight", async () => {
  const model = createModel({ planning: false });
  model.setCommands(Array.from({ length: 10 }, (_, i) => ({ name: `extra${i}`, desc: "more" })));
  const commands: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onCommand={(n) => commands.push(n)} />, { width: 100, height: 20 });
  await t.renderOnce();
  const rows = () => t.captureCharFrame().split("\n").flatMap((l) => { const x = /^\s*?(›| )\/([\w:-]+)\s{2,}[a-zA-Z]/.exec(l); return x ? [(x[1] === "›" ? "›" : "") + x[2]] : []; });
  const on = () => rows().filter((r) => r.startsWith("›"));
  const type = async (text: string) => { await t.mockInput.typeText(text); await settle(t); };
  const press = async (...keys: ("up" | "down")[]) => { for (const k of keys) t.mockInput.pressArrow(k); await settle(t); };
  const enter = async () => { t.mockInput.pressEnter(); await settle(t); };

  // 23 commands, 6 rows.
  await type("/");
  expect(rows()).toEqual(["›reload", "restart", "new", "clear", "model", "agents"]);
  await press("down");
  expect(on()).toEqual(["›restart"]);
  await press("up");
  expect(on()).toEqual(["›reload"]);
  // Before the first wraps to the last, and past the last to the first.
  await press("up");
  expect(rows()).toEqual(["extra4", "extra5", "extra6", "extra7", "extra8", "›extra9"]);
  expect(t.captureCharFrame()).toContain("… 17 more");
  await press("down");
  expect(rows()).toEqual(["›reload", "restart", "new", "clear", "model", "agents"]);
  await press("down", "down", "down", "down", "down", "down", "down", "down", "down", "down", "down", "down");
  expect(rows()).toEqual(["setup", "halt", "summary", "mcp", "keys", "›quit"]);
  expect(t.captureCharFrame()).toContain("… 17 more");

  // Typing puts the highlight back on the first row.
  await type("h");
  expect(rows()).toEqual(["›halt"]);
  t.mockInput.pressBackspace();
  await settle(t);
  expect(on()).toEqual(["›reload"]);
  await press("down", "down", "down", "down", "down", "down", "down", "down");
  await enter();
  expect(commands).toEqual(["halt"]);

  // Tab completes the moved highlight.
  await type("/");
  await press("down", "down", "down", "down", "down", "down", "down", "down", "down");
  t.mockInput.pressTab();
  await settle(t);
  expect(model.state.screen).toBe("chat");
  expect(rows()).toEqual(["›summary"]);
  await enter();
  expect(commands).toEqual(["halt", "summary"]);
});

test("a long / list is capped and cut to fit", async () => {
  const model = createModel();
  model.setCommands(Array.from({ length: 40 }, (_, i) => ({ name: `plugin-name:a-very-long-command-name-${i}`, desc: "long ".repeat(60) })));
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 60, height: 30 });
  await t.renderOnce();
  await t.mockInput.typeText("/");
  await settle(t);
  expect(t.captureCharFrame()).toContain("… 40 more, type to narrow");
  await t.mockInput.typeText("p");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("… 27 more, type to narrow");
  expect(f).toMatch(/\/plugin-name:a-very-long\S*… +long/);
});

test("the rule's tokens are the latest context reading, not the run's total", async () => {
  const { startRuntime } = await import("../src/runtime.ts");
  const { TaskStore } = await import("../src/tasks/store.ts");
  const dir = await mkdtemp(join(tmpdir(), "orbit-"));
  await $`git init -q -b main`.cwd(dir);
  new TaskStore(dir).addOrchestratorTokens({ input: 900_000, output: 0, cacheRead: 0, cacheWrite: 0 });
  let emit!: Parameters<StartAgent>[0]["onEvent"];
  const orchestrator: StartAgent = async (o) => { emit = o.onEvent; return { async prompt() {}, async cancel() {}, close() {} }; };
  const r = await startRuntime({ cwd: dir, demo: false, agents: { orchestrator } });
  try {
    const t = await testRender(() => <App model={r.model} onSubmit={() => {}} onQuit={() => {}} />, { width: 100, height: 16 });
    const rule = async () => { await t.renderOnce(); return ruleOf(t.captureCharFrame()); };
    expect(await rule()).toContain("0 tokens");
    expect(await rule()).not.toContain("%");
    emit({ kind: "usage", used: 45_000, size: 1_000_000 });
    expect(await rule()).toContain("45k tokens (5%)");
    emit({ kind: "tokens", input: 100, output: 50, cacheRead: 0, cacheWrite: 0 });
    r.model.upsertTask({ id: "T1", title: "Add login", stage: "build", status: "working", owned: [] });
    expect(await rule()).toContain("45k tokens (5%)");
    expect((await new TaskStore(dir).orchestratorTokens()).input).toBe(900_100);
    emit({ kind: "usage", used: 12_000, size: 0 });
    expect(await rule()).toContain("12k tokens (5%)");
  } finally { r.stop(); }
});

const doneSetup = async () => {
  const model = createModel();
  const T = (id: string, status: Task["status"]): Task => ({ id, title: "task " + id, stage: "build", status, owned: [] });
  model.setTasks([T("T1", "done"), T("T2", "working"), T("T3", "queued"), T("T4", "dropped")]);
  model.toggleScreen();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 30 });
  await t.renderOnce();
  const press = async (key: string) => { t.mockInput.pressKey(key); await settle(t); };
  return { model, press, ...t };
};

test("done and dropped tasks fold into their header, and d shows and folds them", async () => {
  const t = await doneSetup();
  expect(t.captureCharFrame()).toContain("Done  2 · d to show");
  expect(t.captureCharFrame()).not.toContain("Task T1");
  expect(t.captureCharFrame()).not.toContain("Task T4");
  await t.press("d");
  expect(t.captureCharFrame()).toContain("Done  2 · d to hide");
  expect(t.captureCharFrame()).toContain("Task T1");
  expect(t.captureCharFrame()).toContain("Task T4");
  await t.press("d");
  expect(t.captureCharFrame()).toContain("Done  2 · d to show");
  expect(t.captureCharFrame()).not.toContain("Task T1");
});

test("d in a reply types a d", async () => {
  const t = await doneSetup();
  await t.press("i");
  await t.press("d");
  expect(t.model.state.showDone).toBe(false);
  expect(t.captureCharFrame()).toContain("Done  2 · d to show");
});

test("j and k skip folded tasks, and a folded open thread stays open", async () => {
  const t = await doneSetup();
  for (const key of ["j", "j", "j"]) await t.press(key);
  expect(t.model.state.thread).toBe("T3");
  await t.press("d");
  await t.press("j");
  await t.press("j");
  expect(t.model.state.thread).toBe("T4");
  await t.press("d");
  expect(t.model.state.thread).toBe("T4");
  expect(t.captureCharFrame()).toContain("T4 task T4");
  // Tab away and back keeps it.
  t.model.openTab("chat");
  t.model.openTab("tasks");
  expect(t.model.state.thread).toBe("T4");
  await t.press("k");
  expect(t.model.state.thread).toBe("T3");
  t.model.openThread("T4");
  await t.press("j");
  expect(t.model.state.thread).toBe("T2");
});

test("a folded open task has no position, never 0", async () => {
  const t = await doneSetup();
  t.model.openThread("T1");
  t.renderer.resize(80, 30);
  await settle(t);
  expect(t.captureCharFrame()).toContain("T1 task T1");
  expect(t.captureCharFrame()).not.toMatch(/\d\/2/);
  t.model.openThread("T2");
  await settle(t);
  expect(t.captureCharFrame()).toContain("1/2");
});

// Narrow terminals: the header's run state, the full-width list and the minimum size.

const T = (id: string, status: Task["status"]): Task => ({ id, title: "task " + id, stage: "build", status, owned: [] });
const headerOf = (f: string) => f.split("\n")[0]!;

async function narrowApp(width: number, height: number, prepare?: (m: ReturnType<typeof createModel>) => void) {
  const model = createModel();
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  prepare?.(model);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width, height });
  await t.renderOnce();
  return { model, ...t };
}

test("the header has no running or queued count, only the run's tokens against its budget and ? keys", async () => {
  const t = await narrowApp(130, 30, (m) => { m.setTasks([T("T1", "working"), T("T2", "working"), T("T3", "queued")]); m.setRun(1_234_567, 5_000_000); });
  const head = headerOf(t.captureCharFrame());
  expect(head).toMatch(/Chat {2}Tasks.* 1\.2M \/ 5M tokens {2}\? keys $/);
  expect(head).not.toMatch(/running|queued/);
});

const stateCases: [string, (m: ReturnType<typeof createModel>) => void, RegExp][] = [
  ["halted", (m) => m.setHalted(true), /■ halted/],
  ["out of run budget", (m) => m.setRun(5_000_000, 5_000_000), /■ budget spent/],
  ["reloading", (m) => m.setReloading(true), /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] reloading/],
  ["a supervisor out of date", (m) => m.setOutOfDate(true), /◆ supervisor out of date/],
];
for (const [name, set, want] of stateCases) {
  test(`${name} shows in the header beside the run state`, async () => {
    const t = await narrowApp(130, 30, (m) => { m.setTasks([T("T1", "working"), T("T3", "queued")]); set(m); });
    const head = headerOf(t.captureCharFrame());
    expect(head).toMatch(want);
    expect(head).not.toContain("running");
    expect(head).toContain("? keys");
  });
}

test("a state that stops work keeps its glyph and colour, and goes short before it goes", async () => {
  const { headerRun } = await import("../src/tui/header.tsx");
  const { colour } = await import("../src/tui/theme.ts");
  const base = { tokens: 100, halted: false, reloading: false, outOfDate: true, spinner: "⠋" };
  const full = headerRun(80, base);
  expect(full[0]).toEqual({ text: "◆ supervisor out of date", fg: colour.needsYou });
  expect(headerRun(20, base).map((p) => p.text).join("")).toBe("◆ restart");
  expect(headerRun(10, base).map((p) => p.text).join("")).toBe("◆ restart");
  expect(headerRun(4, base)).toEqual([]);
  expect(headerRun(80, { ...base, outOfDate: false, halted: true })[0]).toEqual({ text: "■ halted", fg: colour.blocked });
});

test("a stopping state sits beside the tokens, which drop first as room shrinks, then it goes short, then nothing", async () => {
  const { headerRun } = await import("../src/tui/header.tsx");
  const s = { tokens: 1_234_567, budget: 5_000_000, halted: false, reloading: false, outOfDate: true, spinner: "⠋" };
  const text = (room: number, o = {}) => headerRun(room, { ...s, ...o }).map((p) => p.text).join("");
  expect(text(90)).toBe("◆ supervisor out of date · 1.2M / 5M tokens");
  expect(text(30)).toBe("◆ supervisor out of date");
  expect(text(20)).toBe("◆ restart");
  expect(text(4)).toBe("");
  expect(text(100, { halted: true })).toStartWith("■ halted · 1.2M");
  expect(text(100, { halted: true, reloading: true })).toStartWith("⠋ reloading · 1.2M");
});

test("a budget of a trillion tokens reads 1T in the header", async () => {
  const { headerRun } = await import("../src/tui/header.tsx");
  const s = { tokens: 2_100_000, budget: 1_000_000_000_000, halted: false, reloading: false, outOfDate: false, spinner: "⠋" };
  expect(headerRun(120, s).map((p) => p.text).join("")).toContain("2.1M / 1T tokens");
});

test("the header drops tokens first, with nothing else but a stop state, and keeps the tabs and ? keys", async () => {
  const { headerRun } = await import("../src/tui/header.tsx");
  const s = { tokens: 1_234_567, budget: 5_000_000, halted: false, reloading: false, outOfDate: false, spinner: "⠋" };
  const text = (room: number) => headerRun(room, s).map((p) => p.text).join("");
  expect(text(60)).toBe("1.2M / 5M tokens");
  expect(text(10)).toBe("");
  // And on screen: at 60 columns the heavy demo has lost its tokens and kept its tabs and ? keys on the one line.
  const model = createModel();
  loadHeavyDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 60, height: 30 });
  await t.renderOnce();
  const head = headerOf(t.captureCharFrame());
  expect(head).toMatch(/Chat {2}Tasks ◆ 8 .*\? keys $/);
  expect(head).not.toContain("running");
});

test("under 126 columns no line lists tasks as mark and ID, and the line under the header is the chat", async () => {
  const model = createModel();
  loadHeavyDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  for (const width of [110, 125]) {
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width, height: 30 });
    await t.renderOnce();
    for (const tab of [0, 1]) {
      if (tab) { t.mockInput.pressTab(); await settle(t); }
      expect(t.captureCharFrame().split("\n").some((l) => /◆T6 ◆T2/.test(l))).toBe(false);
    }
  }
});

test("narrow: Tasks opens on the full-width list, enter opens a thread, esc goes back to the list, then the chat", async () => {
  const t = await narrowApp(80, 30);
  await toTasks(t);
  // The list: groups as the rail has them, no thread yet.
  let f = t.captureCharFrame();
  expect(f).toContain("◆ Needs you  3");
  expect(f).toContain("Running  4");
  expect(f).not.toMatch(BRIEF);
  expect(t.model.state.screen).toBe("tasks");
  // j moves the selection, enter opens that task's thread full width.
  t.mockInput.pressKey("j");
  await settle(t);
  expect(t.model.state.selectedTask).toBe("T6");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.model.state.thread).toBe("T6");
  f = t.captureCharFrame();
  expect(f).not.toContain("◆ Needs you  3");
  expect(f).toContain("T6 Key bar and modes");
  // esc in the thread goes back to the list, on the same task.
  t.mockInput.pressEscape();
  await renderUntil(t, (f) => f.includes("◆ Needs you  3"));
  expect(t.model.state.screen).toBe("tasks");
  expect(t.model.state.selectedTask).toBe("T6");
  // esc on the list goes back to the chat.
  t.mockInput.pressEscape();
  await renderUntil(t, () => t.model.state.screen === "chat");
  expect(t.model.state.screen).toBe("chat");
});

test("under 60 columns or 16 rows the screen only asks for a bigger terminal, and the normal view comes back unchanged", async () => {
  const t = await narrowApp(80, 24);
  await toTasks(t);
  t.mockInput.pressKey("j");
  await settle(t);
  const before = { screen: t.model.state.screen, selected: t.model.state.selectedTask, items: t.model.state.items.length };
  for (const [w, h] of [[59, 30], [80, 15]] as const) {
    t.renderer.resize(w, h);
    await settle(t);
    const rows = t.captureCharFrame().split("\n");
    const lines = rows.filter((l) => l.trim());
    expect(lines).toHaveLength(1);
    expect(lines[0]!.trim()).toBe("Make the terminal at least 60 × 16");
    // Centred, both ways.
    const at = lines[0]!.indexOf("Make");
    expect(Math.abs(at - (w - 34) / 2)).toBeLessThanOrEqual(1);
    expect(Math.abs(rows.indexOf(lines[0]!) - (h - 1) / 2)).toBeLessThanOrEqual(1);
  }
  t.renderer.resize(80, 24);
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("◆ Needs you  3");
  expect(f).not.toContain("Make the terminal");
  expect({ screen: t.model.state.screen, selected: t.model.state.selectedTask, items: t.model.state.items.length }).toEqual(before);
});

// The dock: the open ask and its evidence, built from what the task record and thread hold.
import { dockOf, heldReasons, liveParts, liveText, midCut, onStep, movedAt, specDiff, withoutReasons } from "../src/tui/dock.ts";
import { heldText } from "../src/merge/gate.ts";

const msg = (id: string, stage: "spec" | "build" | "review" | "merge", title: string, summary = "x") => ({ id, taskId: "T1", stage, from: "Orbit", title, summary, at: 1 });
const base = { id: "T1", title: "Add a", stage: "review" as const, status: "needs-you" as const, owned: ["src/a.ts"] };

test("a review ask with no PR shows only the rows it has data for", () => {
  const events = [{ kind: "result" as const, at: 1, stage: "review" as const, role: "review" as const, reviewer: "codex/gpt-6", verdict: "changes", risk: "medium", text: "" }];
  const d = dockOf({ ...base }, msg("T1-review-a", "review", "T1 Add a - reviewers still want changes"), events)!;
  expect(d.ask).toBe("reviewers still want changes");
  expect(d.rows.map((r) => r.label)).toEqual(["reviews"]);
  // The model leads, then its verdict and its own risk rating, behind a ✗ for changes.
  expect(d.rows[0]!.text).toBe("codex/gpt-6  changes · medium risk");
  expect(d.rows[0]!.mark).toEqual({ text: "✗", tone: "fail" });
});

test("a held PR's dock shows its size, checks and risk, and no reasons", () => {
  const task = { ...base, stage: "merge" as const, risk: "low" as const, gate: { files: 2, lines: 950, checks: [{ name: "ci", state: "fail" as const }, { name: "lint", state: "pass" as const }], reasons: [{ why: "max-risk" as const, risk: "low" as const, max: "low" as const }, { why: "user-merges" as const }] } };
  const d = dockOf(task, msg("T1-merge-a", "merge", "T1 Add a - PR held for you"))!;
  expect(d.rows.map((r) => [r.label, r.text])).toEqual([
    ["size", "2 files · 950 lines"], ["checks", "1 passed · 1 failed (ci)"], ["risk", "low"],
  ]);
  // Why it's held is in the thread.
  expect(d.lead).toBeUndefined();
  expect(heldReasons(task)).toEqual(['Its risk is low (merge.maxRisk is "low").', 'merge.maxRisk is "none", so you merge every PR.']);
  expect(heldReasons({ ...task, status: "done" })).toEqual([]);
});

test("the dock says the reviews came before the latest changes, only with commits no reviewer saw", () => {
  const review = (reviewer: string) => ({ kind: "result" as const, at: 1, stage: "review" as const, role: "review" as const, reviewer, verdict: "approve", risk: "low", text: "" });
  const task = { ...base, stage: "merge" as const, pr: "https://github.com/o/r/pull/116", gate: { reasons: [], checks: [], commits: ["3f9c2ab fix"] } };
  const m = msg("T1-merge-a", "merge", "T1 Add a - PR held for you");
  const reviews = (t: typeof task, events: ReturnType<typeof review>[]) => dockOf(t, m, events)!.rows.filter((r) => r.label === "reviews" || r.text.includes("approve") || r.text === "before the latest changes");
  expect(reviews(task, [review("a")]).map((r) => r.note)).toEqual(["before the latest changes"]);
  expect(reviews(task, [review("a"), review("b")]).map((r) => r.text)).toEqual(["a  approve · low risk", "b  approve · low risk", "before the latest changes"]);
  for (const commits of [[], undefined]) {
    const rows = reviews({ ...task, gate: { ...task.gate, commits: commits as string[] } }, [review("a")]);
    expect(rows.map((r) => [r.text, r.note])).toEqual([["a  approve · low risk", undefined]]);
  }
  expect(dockOf(task, m)!.rows.find((r) => r.label === "PR")).toEqual({ label: "PR", text: "↗\u00a0#116", tone: "dim", urls: [task.pr] });
});

test("a held message loses only its Held because section", () => {
  const text = heldText({ reasons: [{ why: "user-merges" }, { why: "overruled", note: "one\n### not a heading" }], checks: [{ name: "ci", state: "pass" }], verdicts: [], waivers: [] });
  const left = withoutReasons(text);
  expect(left).not.toContain("Held because");
  expect(left).not.toContain("not a heading");
  expect(left.startsWith("### Not re-reviewed")).toBe(true);
  expect(left).toContain("### Checks\n- ci: pass");
  expect(left).toContain("### What to try");
});

test("a block shows the command, 3 errors, rounds and owned paths, and counts the rest", () => {
  const task = { ...base, stage: "build" as const, status: "blocked" as const, rounds: 2, owned: ["a", "b", "c", "d", "e"], failure: { cmd: "bun test", lines: ["e1", "e2", "e3", "e4", "e5"], cause: "1 file outside the owned paths: x" } };
  const d = dockOf(task, msg("T1-blocked-a", "build", "T1 Add a - blocked"))!;
  expect(d.tone).toBe("blocked");
  expect(d.rows.map((r) => [r.label, r.text])).toEqual([
    ["command", "bun test"], ["errors", "e1"], ["", "e2"], ["", "e3"], ["", "+ 2 more · l for the full log"],
    ["rounds", "2/2"], ["owned", "a"], ["", "b"], ["", "c"], ["", "+ 2 more · l for the full log"], ["cause", "1 file outside the owned paths: x"],
  ]);
  // Checks that still fail come as a needs-you, but have the block's evidence, in the needs-you colour.
  const still = dockOf({ ...task, status: "needs-you" }, msg("T1-review-b", "build", "T1 Add a - checks still fail after 2 rounds"))!;
  expect(still.tone).toBe("needsYou");
  expect(still.rows[0]!.label).toBe("command");
});

test("a spec ask says it is the first version, or what changed since the last", () => {
  const first = msg("T1-spec-a", "spec", "T1 Add a - approve the spec", "## A\nline one\nline two");
  const events = [{ kind: "message" as const, at: 1, message: first }];
  const d1 = dockOf({ ...base, stage: "spec" }, first, events)!;
  expect(d1.rows.map((r) => [r.label, r.text])).toEqual([["size", "3 lines · 6 words"], ["changes", "first version"]]);
  const second = msg("T1-spec-b", "spec", "T1 Add a - approve the revised spec", "## A\nline one\nline 2\nline three");
  const d2 = dockOf({ ...base, stage: "spec" }, second, [...events, { kind: "message" as const, at: 2, message: second }])!;
  expect(d2.rows.map((r) => r.text)).toEqual(["4 lines · 8 words", "+2 −1 lines since the last version", "+ line 2", "+ line three", "− line two"]);
  expect(specDiff("a\nb\nb", "b\nc")).toEqual({ added: ["c"], removed: ["a", "b"] });
});

test("an answered or missing message has no dock", () => {
  expect(dockOf(base, undefined)).toBeUndefined();
  expect(dockOf(base, { ...msg("T1-blocked-a", "build", "x"), answer: { kind: "yes", text: "ok" } })).toBeUndefined();
});

test("the live line has the round and time on the step, with the step only when it isn't the stage, and no file", () => {
  const task = { ...base, stage: "build" as const, status: "working" as const, step: "research", rounds: 1, stepAt: 1000 };
  expect(liveParts(task, 1000 + 192_000)).toEqual(["research", "round 2", "3m12s"]);
  expect(liveParts({ ...task, step: "build" }, 1000 + 192_000)).toEqual(["round 2", "3m12s"]);
  expect(liveParts({ ...task, step: undefined, rounds: undefined, stepAt: undefined }, 5)).toEqual(["round 1"]);
  expect([onStep(8000), onStep(192_000), onStep(3_900_000)]).toEqual(["8s", "3m12s", "1h05m"]);
  expect(midCut("src/tui/deeply/nested/render.tsx", 20)).toBe("src/…/render.tsx");
  expect(midCut("src/a.ts", 20)).toBe("src/a.ts");
});

test("the live line starts with the agent, which is cut before the round and time", () => {
  const task = { ...base, stage: "review" as const, status: "working" as const, stepAt: 1000 };
  const line = (width: number, agent?: string) => liveText(task, 23_000, agent, width);
  expect(line(80, "claude (opus-5.6)")).toBe("claude (opus-5.6) · round 1 · 22s");
  expect(line(80, "claude (opus-5.6), codex (gpt-6.2)")).toBe("claude (opus-5.6), codex (gpt-6.2) · round 1 · 22s");
  expect(liveText({ ...task, step: "research", rounds: 1 }, 193_000, "claude (opus-5.6)", 80)).toBe("claude (opus-5.6) · research · round 2 · 3m12s");
  expect(line(26, "claude (opus-5.6)")).toBe("claude (o… · round 1 · 22s");
  expect(line(17, "claude (opus-5.6)")).toBe("round 1 · 22s");
  expect(line(10, "claude (opus-5.6)")).toBe("round 1 ·…");
  expect(line(80)).toBe("round 1 · 22s");
});

test("the agent is on the live line while it shows, and on the header's ladder otherwise", async () => {
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const agent = "claude (opus-5.6), codex (gpt-6.2)";
  const t = await render(() => <App model={model} agentFor={() => agent} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 40 });
  try {
    const rows = () => t.captureCharFrame().split("\n");
    const named = () => rows().filter((r) => r.includes(agent));
    model.openThread("T4");
    await until(t, "▸ " + agent + " · round 2");
    expect(named()).toHaveLength(1);
    expect(rows().find((r) => r.includes("── "))).not.toContain("claude");
    // An open ask: no live line, so the ladder names it.
    model.openThread("T6");
    await until(t, "┃ rounds");
    expect(named()).toHaveLength(1);
    expect(named()[0]).toContain("── ");
  } finally { t.renderer.destroy(); }
});

/** Renders until the frame has the text, so a loaded machine can't beat the first render. */
const until = (t: { renderOnce(): Promise<void>; captureCharFrame(): string }, text: string) => renderUntil(t, (f) => f.includes(text));

test("a task's thread pins the ask above the keys, and a working task gets the live line", async () => {
  const t = await setup(130, 40);
  t.model.openThread("T6");
  await until(t, "┃ rounds");
  const f = t.captureCharFrame();
  expect(f).toMatch(/┃ blocked · from Orbit/);
  expect(f).toMatch(/┃ errors {4}src\/tui\/keys\.ts:41:7/);
  expect(f).toMatch(/┃ rounds {4}2\/2/);
  // The dock sits just above the keys.
  expect(f.indexOf("┃ rounds")).toBeLessThan(f.indexOf("a retry"));
  t.model.setQuiet(false);
  t.model.openThread("T4");
  await until(t, "▸ round 2 · 3m");
  const g = t.captureCharFrame();
  expect(g).toMatch(/▸ round 2 · 3m\d\ds(?! ·)/);
  expect(g).not.toContain("editing");
  expect(g).not.toContain("┃");
});

test("a thread with two spec versions folds both, and the latest opens in full with what changed", async () => {
  const t = await setup(130, 70);
  t.model.setQuiet(false);
  t.model.openThread("T3");
  await settle(t);
  expect(t.captureCharFrame().match(/more lines?/g)!.length).toBeGreaterThan(1);
  t.model.setOpen("T3/spec:2", true);
  await settle(t);
  const f = t.captureCharFrame();
  const rows = f.split("\n").map((l) => l.split("│")[0]!.trimEnd());
  // The earlier version folds under its label, and the latest has its label with the counts.
  expect(rows).toContain("   Spec v1 · replaced");
  expect(rows).toContain("   Spec v2 · 3 added, 2 removed");
  expect(f).not.toContain("A failed call comes back as one AgentError.\n\n## Owned paths");
  // Added criteria carry +, removed ones -, and the unchanged one neither.
  expect(rows).toContain("     1. prompt streams text and tool calls.");
  expect(rows).toContain("   + 2. close stops the process, also when initialize fails.");
  expect(rows).toContain("   + 3. A test starts a fake agent and checks both.");
  expect(rows).toContain("   - 2. close stops the process.");
  expect(rows).toContain("   - 3. A failed call comes back as one AgentError.");
  // Owned paths one per line, the added one with +. Then the checks one per line.
  const paths = rows.indexOf("   Owned paths");
  expect(rows.slice(paths + 1, paths + 3)).toEqual(["     src/acp/session.ts", "   + test/session.test.ts"]);
  const checks = rows.indexOf("   Checks");
  expect(rows.slice(checks + 1, checks + 3)).toEqual(["     bun test", "     bun run typecheck"]);
  // The prose stays, and the spec shows once: the old v1 text isn't drawn in full.
  expect(rows).toContain("   One class that owns an agent process and its session.");
  expect(f.match(/Acceptance criteria/g)).toHaveLength(1);
  expect(rows).toContain("   ▾ less");
});

test("a spec message's card leaves its body out when the thread holds a spec version, and keeps it otherwise", async () => {
  const t = await setup(130, 70);
  const waiting = (taskId: string) => t.model.message({ id: taskId + "-spec-x", taskId, stage: "spec", from: "Spec agent", title: `${taskId} thing - approve the spec`, actions: ["approve", "reject"], summary: "THE SPEC BODY" });
  waiting("T3");
  waiting("T6");
  t.model.openThread("T3");
  await settle(t);
  // The dock may quote the spec's lines, so only the card's own rows count: its body sits behind the card's rail.
  const inCard = () => t.captureCharFrame().split("\n").some((l) => /^ +│ THE SPEC BODY/.test(l));
  expect(t.captureCharFrame()).toContain("Needs you · From Spec agent");
  expect(inCard()).toBe(false);
  t.model.openThread("T6");
  await settle(t);
  expect(inCard()).toBe(true);
});

test("a scrolled thread gives its lines at the top and counts the lines below, which only the bottom leaves out", async () => {
  const t = await setup(130, 40);
  askAgain(t.model);
  for (let i = 0; i < 60; i++) t.model.addThread("T3", { kind: "say", from: "orchestrator", text: "line " + i });
  t.model.loadSeen({ T3: Date.now() + 1000 });
  await toTasks(t);
  const frame = async () => { await settle(t); return t.captureCharFrame().split("\n").map((l) => l.split("│")[0]!.trimEnd()); };
  const sticky = (rows: string[]) => rows.find((l) => /lines \d+–\d+ of \d+/.test(l));
  const more = (rows: string[]) => rows.find((l) => /↓ \d+ more lines?$/.test(l));
  const bottom = await frame();
  const [, shown, all] = /lines \d+–(\d+) of (\d+)$/.exec(sticky(bottom)!)!;
  expect(shown).toBe(all!);
  expect(more(bottom)).toBeUndefined();
  for (let i = 0; i < 6; i++) await t.mockMouse.scroll(20, 8, "up");
  const up = await frame();
  // Only the range, right-aligned: no item that folds is at the top.
  expect(sticky(up)).toMatch(/^ +lines \d+–\d+ of \d+$/);
  expect(sticky(up)!.length).toBeGreaterThan(80);
  const [from, to, total] = /lines (\d+)–(\d+) of (\d+)/.exec(sticky(up)!)!.slice(1).map(Number) as [number, number, number];
  expect(to).toBeGreaterThan(from);
  expect(to).toBeLessThan(total);
  // Below the body, right-aligned, and it counts what the view leaves out.
  const row = more(up)!;
  expect(row).toMatch(/^ *↓ \d+ more lines$/);
  expect(row.length).toBeGreaterThan(80);
  expect(Number(/↓ (\d+)/.exec(row)![1])).toBe(total - to);
  // The sticky row is the one above the body, so the body is where it was at the bottom.
  for (let i = 0; i < 40; i++) await t.mockMouse.scroll(20, 8, "down");
  const end = await frame();
  expect(end).toEqual(bottom);
  expect(more(end)).toBeUndefined();
});

test("the live line is the thread's last line: it scrolls away, comes back at the bottom, and never moves a scrolled thread", async () => {
  const t = await setup(130, 30);
  for (let i = 0; i < 60; i++) t.model.addThread("T4", { kind: "say", from: "orchestrator", text: "line " + i });
  t.model.loadSeen({ T4: Date.now() + 1000 });
  t.model.openThread("T4");
  const frame = async () => { await Bun.sleep(150); await settle(t); return t.captureCharFrame().split("\n").map((l) => l.split("│")[0]!.trimEnd()); };
  const liveAt = (rows: string[]) => rows.findIndex((l) => /^ +▸ round 2 · /.test(l));
  const lastLine = (rows: string[], text: string) => rows.findIndex((l) => l.trim() === text);
  const range = (rows: string[]) => /lines (\d+)–(\d+) of (\d+)/.exec(rows.join("\n"))!.slice(1).map(Number) as [number, number, number];
  const below = (rows: string[]) => Number(/↓ (\d+) more lines?/.exec(rows.join("\n"))![1]);
  const body = (rows: string[]) => rows.filter((l) => /^ +line \d+$/.test(l));

  // At the bottom, under the newest message and the running tool call's line, and it stays there as work arrives.
  const start = await frame();
  expect(liveAt(start)).toBe(lastLine(start, "line 59") + 4);
  t.model.addThread("T4", { kind: "say", from: "orchestrator", text: "line 60" });
  const grown = await frame();
  expect(liveAt(grown)).toBe(lastLine(grown, "line 60") + 4);

  for (let i = 0; i < 6; i++) await t.mockMouse.scroll(20, 8, "up");
  const up = await frame();
  expect(liveAt(up)).toBe(-1);
  const [from, to, total] = range(up);
  expect(below(up)).toBe(total - to);

  // It goes, then comes back: the lines in view hold still, and the count below changes by its row and the blank above it.
  t.model.upsertTask({ ...t.model.state.tasks.find((x) => x.id === "T4")!, status: "queued" });
  const gone = await frame();
  expect(range(gone)).toEqual([from, to, total - 2]);
  expect(below(gone)).toBe(below(up) - 2);
  expect(body(gone)).toEqual(body(up));
  t.model.upsertTask({ ...t.model.state.tasks.find((x) => x.id === "T4")!, status: "working" });
  // Longer than a second, so it ticks too.
  await Bun.sleep(1100);
  const back = await frame();
  expect(range(back)).toEqual([from, to, total]);
  expect(body(back)).toEqual(body(up));

  for (let i = 0; i < 40; i++) await t.mockMouse.scroll(20, 8, "down");
  const end = await frame();
  expect(liveAt(end)).toBe(lastLine(end, "line 60") + 4);
  expect(end.join("\n")).not.toMatch(/↓ \d+ more line/);
});

// ---- Overflow: one-line tool calls, the fold line, code blocks, pasted text and the input's growth ----
import { codeRows, fitText, foldSpans, helperText, mdBlocks, pathCut, shellTarget, shortenPaths, splitTool, toolLine, toolText } from "../src/tui/tools.ts";

test("a path is cut in the middle: as many leading folders as fit, then …, then the file", () => {
  expect(pathCut("src/tui/deeply/nested/file3.ts", 40)).toBe("src/tui/deeply/nested/file3.ts");
  expect(pathCut("src/tui/deeply/nested/file3.ts", 20)).toBe("src/tui/…/file3.ts");
  expect(pathCut("src/tui/deeply/nested/file3.ts", 25)).toBe("src/tui/deeply/…/file3.ts");
  // The first folder always stays, then the file's own end when even that is too long.
  expect(pathCut("src/tui/deeply/nested/file3.ts", 14)).toBe("src/…/file3.ts");
  expect(pathCut("src/a/very-long-file-name.ts", 14)).toBe("…-file-name.ts");
  // An absolute path keeps its first folder.
  expect(pathCut("/Users/oli/work/orbit/src/app.tsx", 24)).toBe("/Users/oli/…/app.tsx");
  for (const n of [8, 14, 20, 30]) expect(Bun.stringWidth(pathCut("src/tui/deeply/nested/file3.ts", n))).toBeLessThanOrEqual(n);
});

test("a tool call is a verb and a target, and a shell target is one line", () => {
  expect(splitTool("Read src/a.ts")).toEqual({ verb: "Read", target: "src/a.ts" });
  expect(splitTool("Compact")).toEqual({ verb: "Compact", target: "" });
  expect(shellTarget("cd /work/tree && bun   test\n  --bail")).toEqual({ text: "bun test --bail", more: 0 });
  expect(shellTarget("cd '/my dir' && ls")).toEqual({ text: "ls", more: 0 });
  expect(shellTarget("cat <<EOF > a.md\nline\n\nend\nEOF")).toEqual({ text: "cat <<EOF > a.md", more: 4 });
  expect(shellTarget("cd x && cat > p.ts <<'EOF'\nbody\nEOF\nbun p.ts")).toEqual({ text: "cat > p.ts <<'EOF'", more: 3 });
});

const WT = "/Users/me/repo/.orbit/state/worktrees/T7";

test("a tool call's text drops the cd, and its paths are relative to the worktree or start with ~", () => {
  const o = { task: "T7", home: "/Users/me" };
  expect(toolText(`Run cd ${WT} && bun test test/prune.test.ts`, o)).toBe("bun test test/prune.test.ts");
  expect(toolText(`Run cd ${WT}; bun test test/prune.test.ts`, o)).toBe("bun test test/prune.test.ts");
  expect(toolText(`Read ${WT}/src/tui/tools.ts`, o)).toBe("Read src/tui/tools.ts");
  expect(toolText(`Run ls ${WT}`, o)).toBe("ls .");
  expect(toolText("Read /Users/me/notes/a.md", o)).toBe("Read ~/notes/a.md");
  // Another task's worktree is just a path under home.
  expect(shortenPaths("Read /Users/me/repo/.orbit/state/worktrees/T70/a.ts", o)).toBe("Read ~/repo/.orbit/state/worktrees/T70/a.ts");
  expect(toolText("Run cat <<EOF\na\nb", o)).toBe("cat <<EOF ⏎ +2 lines");
});

test("a row too long cuts its paths in the middle, longest first, then the middle of the text, never the end", () => {
  const read = "Read src/tui/deeply/nested/file3.ts";
  expect(fitText(read, 40)).toBe(read);
  expect(fitText(read, 25)).toBe("Read src/tui/…/file3.ts");
  const two = "diff src/tui/deeply/nested/a.ts src/x.ts";
  expect(fitText(two, 36)).toBe("diff src/tui/deeply/…/a.ts src/x.ts");
  const cmd = "bun test --bail --timeout 20000 --coverage --reporter=junit test/queue.test.ts";
  const cut = fitText(cmd, 40);
  expect(Bun.stringWidth(cut)).toBeLessThanOrEqual(40);
  expect(cut).toContain("…");
  expect(cut.endsWith("queue.test.ts")).toBe(true);
});

test("a tool line is time, status, tool, with no right-aligned result", () => {
  const at = new Date(2026, 0, 2, 9, 5).getTime();
  const l = toolLine({ title: "Read src/tui/tools.ts", status: "completed", at }, 60);
  expect(l).toEqual({ time: "09:05 ", state: "ok", text: "Read src/tui/tools.ts" });
  expect(toolLine({ title: "Run x", status: "failed", at }, 60).state).toBe("fail");
  expect(toolLine({ title: "Run x", status: "in_progress", at }, 60).state).toBe("run");
  expect(toolLine({ title: "Run ls" }, 30).time).toBe("");
  const long = toolLine({ title: "Run " + "x".repeat(100), status: "failed", at }, 40);
  expect(Bun.stringWidth(long.time + "✗ " + long.text)).toBe(40);
});

test("the fold line is a running call, a count, or the failed latest call, then the hint", () => {
  const text = (t: ReturnType<typeof foldSpans>) => t.map((s) => s.text).join("");
  const done = [{ title: "Read a.ts", status: "completed" }, { title: "Run bun test test/prune.test.ts", status: "completed" }];
  expect(text(foldSpans(done, 80))).toBe("✓ 2 tool calls · ctrl+t");
  expect(foldSpans(done, 80)[0]).toEqual({ text: "✓", tone: "ok" });
  expect(foldSpans(done, 80).slice(1).every((s) => !s.tone)).toBe(true);
  expect(text(foldSpans(done.slice(1), 80))).toBe("✓ 1 tool call · ctrl+t");
  // Every call counts, not only the ones ctrl+t lists.
  expect(text(foldSpans(Array.from({ length: 40 }, () => done[0]!), 80))).toBe("✓ 40 tool calls · ctrl+t");
  const bad = foldSpans([...done, { title: "Run bun test", status: "failed" }], 80);
  expect(text(bad)).toBe("✗ bun test · ctrl+t");
  expect(bad[0]).toEqual({ text: "✗", tone: "fail" });
  const running = foldSpans([...done, { title: "Run bun test", status: "in_progress" }], 80, { spin: "⠹" });
  expect(text(running)).toBe("⠹ bun test · ctrl+t");
  expect(running.every((s) => !s.tone)).toBe(true);
  // The latest running call shows, though later calls have finished or failed.
  const side = [{ title: "Run a", status: "in_progress" }, { title: "Run b", status: "pending" }, { title: "Run c", status: "completed" }, { title: "Run d", status: "failed" }];
  expect(text(foldSpans(side, 80))).toBe("⠋ b · ctrl+t");
  // An earlier failure followed by a completed call shows the count.
  expect(text(foldSpans([{ title: "Run a", status: "failed" }, { title: "Run c", status: "completed" }], 80))).toBe("✓ 2 tool calls · ctrl+t");
});

test("the fold line never passes its width, and keeps ' · ctrl+t' whole wherever it fits", () => {
  const text = (t: ReturnType<typeof foldSpans>) => t.map((s) => s.text).join("");
  const long = "Run " + "x".repeat(60);
  for (const status of ["completed", "failed", "in_progress"]) {
    for (let w = 1; w <= 40; w++) {
      const out = text(foldSpans([{ title: long, status }], w));
      expect(Bun.stringWidth(out)).toBeLessThanOrEqual(w);
      expect(out).not.toContain("\n");
      if (w >= Bun.stringWidth(" · ctrl+t")) expect(out.endsWith(" · ctrl+t")).toBe(true);
    }
  }
  expect(text(foldSpans([{ title: long, status: "failed" }], 30))).toMatch(/^✗ x+…x+ · ctrl\+t$/);
});

test("a leading cd goes from a call with or without Run in its title", () => {
  for (const run of ["", "Run "]) {
    for (const sep of [";", " &&"]) {
      const title = `${run}cd /some/dir${sep} grep -rn x src`;
      expect(toolText(title)).toBe("grep -rn x src");
      expect(toolLine({ title }, 60).text).toBe("grep -rn x src");
      expect(foldSpans([{ title, status: "failed" }], 60).map((s) => s.text).join("")).toBe("✗ grep -rn x src · ctrl+t");
    }
  }
  // Only a leading cd goes.
  expect(toolText("ls; cd /some/dir && pwd")).toBe("ls; cd /some/dir && pwd");
});

test("the chat and a thread draw the same fold line for the same calls", async () => {
  const model = createModel({ quiet: false });
  model.setTasks([{ id: "T7", title: "Title T7", stage: "build", status: "working", owned: [] }]);
  const calls: [string, string, string][] = [["a", "Read a.ts", "completed"], ["b", "cd /some/dir; grep -rn x src", "in_progress"]];
  model.setBusy(true);
  for (const [id, title, status] of calls) {
    model.tool(id, title, status);
    model.feed("T7", { kind: "tool", id, title, status });
  }
  model.setBusy(false);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 30 });
  try {
    const fold = async () => { await settle(t); return t.captureCharFrame().split("\n").find((l) => l.includes("· ctrl+t"))!; };
    const both = async (want: RegExp) => {
      model.openTab("chat");
      expect(await fold()).toMatch(want);
      model.openThread("T7");
      expect(await fold()).toMatch(want);
    };
    await both(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] grep -rn x src · ctrl\+t/);
    expect(toolTickRunning()).toBe(true);
    const done = (status: string) => { model.tool("b", "", status); model.feed("T7", { kind: "tool", id: "b", title: "", status }); };
    done("failed");
    await both(/✗ grep -rn x src · ctrl\+t/);
    expect(toolTickRunning()).toBe(false);
    done("completed");
    await both(/✓ 2 tool calls · ctrl\+t/);
  } finally { t.renderer.destroy(); }
});

test("the fold line's spinner turns on the shared timer, which stops with the last running call", async () => {
  const [status, setStatus] = createSignal("in_progress");
  const t = await testRender(() => <ActivityLine item={{ kind: "fold", tools: [{ title: "Run bun run typecheck", status: status() }] }} width={60} />, { width: 60, height: 3 });
  try {
    const mark = async () => { await t.renderOnce(); return t.captureCharFrame().trimStart()[0]!; };
    await settle(t);
    const first = await mark();
    expect("⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏").toContain(first);
    let next = first;
    for (let i = 0; i < 40 && next === first; i++) { await Bun.sleep(20); next = await mark(); }
    expect(next).not.toBe(first);
    setStatus("completed");
    await settle(t);
    expect(toolTickRunning()).toBe(false);
    expect(t.captureCharFrame()).toContain("✓ 1 tool call · ctrl+t");
  } finally { t.renderer.destroy(); }
});

test("markdown splits at fenced code blocks, and a block shows 8 lines, or 6 and the rest counted", () => {
  expect(mdBlocks("a\n\n```ts\nx\ny\n```\n\nb")).toEqual([{ kind: "prose", text: "a\n" }, { kind: "code", lines: ["x", "y"], lang: "ts" }, { kind: "prose", text: "\nb" }]);
  // The info string stays as the block's language. A block with none has no `lang`.
  expect(mdBlocks("```diff\n+a\n```")).toEqual([{ kind: "code", lines: ["+a"], lang: "diff" }]);
  expect(mdBlocks("```\n+a\n```")).toEqual([{ kind: "code", lines: ["+a"] }]);
  // A fence that never closes, as in a streaming reply, runs to the end.
  expect(mdBlocks("go\n```\nx")).toEqual([{ kind: "prose", text: "go" }, { kind: "code", lines: ["x"] }]);
  expect(mdBlocks("no code here")).toEqual([{ kind: "prose", text: "no code here" }]);
  const lines = (n: number) => Array.from({ length: n }, (_, i) => "line " + i + " " + "x".repeat(50));
  // However long, a line counts once and is whole.
  expect(codeRows(lines(8))).toEqual({ rows: lines(8), more: 0 });
  expect(codeRows(lines(9))).toEqual({ rows: lines(6), more: 3 });
  expect(codeRows(["a", "", ""])).toEqual({ rows: ["a"], more: 0 });
});

test("a code block in the orchestrator's reply wraps its lines and shows 6 of a long one", async () => {
  const t = await setup(80, 40);
  t.model.stream("Look:\n\n```\n" + Array.from({ length: 12 }, (_, i) => "row " + i + " " + "y".repeat(120)).join("\n") + "\n```\n\nDone.");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f.match(/│ row \d y+/g)).toHaveLength(6);
  expect(f.match(/y/g)!.length).toBeGreaterThanOrEqual(6 * 120);
  expect(f).not.toContain("y…");
  expect(f).toContain("│ … 6 more lines");
  expect(f).toContain("Done.");
});

test("copying a code block leaves out the gutter and keeps indentation and blank lines", async () => {
  const model = createModel({ quiet: false });
  const copied: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onCopy={(x) => copied.push(x)} />, { width: 80, height: 30 });
  const lines = ["jobs:", "  test:", "", "    run: bun test │ tee log"];
  model.stream("Look:\n\n```yaml\n" + lines.join("\n") + "\n```\n\nDone.");
  await settle(t);
  const frame = t.captureCharFrame().split("\n");
  const top = frame.findIndex((l) => l.includes("│ jobs:"));
  const left = frame[top]!.indexOf("│ jobs:");
  expect(frame[top + 1]!.slice(left)).toStartWith("│   test:");
  expect(frame[top + 2]![left]).toBe("│");
  // From the gutter, and from the first character of the code.
  for (const from of [left, left + 2]) {
    await t.mockMouse.drag(from, top, 70, top + lines.length - 1);
    await settle(t);
    expect(copied.pop()).toBe(lines.join("\n"));
  }
  // Prose around the block copies as shown.
  const done = frame.findIndex((l) => l.includes("Done."));
  const at = frame[done]!.indexOf("Done.");
  await t.mockMouse.drag(at, done, at + 5, done);
  await settle(t);
  expect(copied.pop()).toBe("Done.");
});

const block = (tag: string, n: number) => "```\n" + Array.from({ length: n }, (_, i) => `${tag}${i}`).join("\n") + "\n```";

test.each([60, 130])("the warning's restore command is all on screen at %i columns, and copies as one line", async (width) => {
  const files = Array.from({ length: 8 }, (_, i) => `src/components/settings/panel-${i}.tsx`);
  const sha = "4f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39";
  const summary = heldWarning("main", { ref: "stash@{0}", sha, files, message: "orbit: your changes, set aside to update main (T1 1798000000000)" });
  const command = `git diff 4f2a9c1e8b7d^1 4f2a9c1e8b7d -- ${files.join(" ")} | git apply --3way`;
  const model = createModel();
  model.upsertTask({ id: "T1", title: "Add login", stage: "merge", status: "done", owned: [] });
  model.message({ id: "T1-warning-a", taskId: "T1", stage: "merge", from: "Orbit", title: "T1 Add login - your edits are in a git stash", summary, actions: ["dismiss"] });
  model.openThread("T1");
  const copied: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onCopy={(x) => copied.push(x)} />, { width, height: 60 });
  await settle(t);
  t.mockInput.pressKey("x");
  await settle(t);
  const frame = t.captureCharFrame().split("\n");
  // The dock's copy is the last one: the thread above it has its own.
  const top = frame.findLastIndex((l) => l.includes("git diff"));
  // Wrapped, so the last row may hold only the end of the last word.
  const bottom = frame.findLastIndex((l) => l.includes("3way"));
  const left = frame[top]!.indexOf("git diff");
  await t.mockMouse.drag(left, top, frame[bottom]!.indexOf("3way") + "3way".length, bottom);
  await settle(t);
  expect(copied.pop()?.trim()).toBe(command);
});

test("only the newest folded code block in the chat names ctrl+o, and ctrl+o opens it whole and c copies it", async () => {
  const model = createModel({ quiet: false });
  const copied: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onCopy={(x) => copied.push(x)} />, { width: 100, height: 60 });
  model.stream("First:\n\n" + block("old", 10));
  model.say("next");
  model.stream("Second:\n\n" + block("new", 12));
  await settle(t);
  let f = t.captureCharFrame();
  expect(f).toMatch(/… 4 more lines *\n/);
  expect(f).toContain("… 6 more lines · ctrl+o open");
  expect(f.match(/ctrl\+o open/g)).toHaveLength(1);
  // Typing in the input stays as it was.
  t.mockInput.pressKey("o", { ctrl: true });
  await settle(t);
  f = t.captureCharFrame();
  expect(f).toContain("c copy · esc close");
  for (let i = 0; i < 12; i++) expect(f).toContain("new" + i);
  t.mockInput.pressKey("c");
  await settle(t);
  expect(copied).toEqual([Array.from({ length: 12 }, (_, i) => "new" + i).join("\n")]);
  expect(t.captureCharFrame()).toContain("copied");
  t.mockInput.pressKey("x");
  await settle(t);
  expect(t.captureCharFrame()).toContain("c copy · esc close");
  t.mockInput.pressEscape();
  await renderUntil(t, (fr) => !fr.includes("c copy · esc close"));
});

test("ctrl+o does nothing with no folded code block, and leaves typed text alone; unfocused it opens too", async () => {
  const model = createModel({ quiet: false });
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 100, height: 40 });
  model.stream("Short:\n\n" + block("s", 5));
  await settle(t);
  await t.mockInput.typeText("hello");
  t.mockInput.pressKey("o", { ctrl: true });
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).not.toContain("c copy");
  expect(f).toContain("hello");
  expect(f).not.toContain("ctrl+o open");
  model.stream("\n\n" + block("big", 9));
  await settle(t);
  model.setFocus("rail");
  await settle(t);
  t.mockInput.pressKey("o", { ctrl: true });
  await settle(t);
  expect(t.captureCharFrame()).toContain("c copy · esc close");
});

test("the Chat's key list shows ctrl+o", async () => {
  const t = await setup(130, 40);
  t.mockInput.pressKey("?");
  await settle(t);
  expect(t.captureCharFrame()).toContain("ctrl+o");
});

test("pasting over 10 lines puts [Pasted Text #N] in the input, and sending hands the whole text over", async () => {
  const t = await pasting([]);
  const long = Array.from({ length: 12 }, (_, i) => "pasted line " + i).join("\n");
  await t.mockInput.typeText("see ");
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("see [Pasted Text #1]");
  expect(f).not.toContain("pasted line 3");
  await t.mockInput.typeText(" please");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "see " + long + " please", images: undefined }]);
  // Ten lines or fewer go in as typed.
  const short = Array.from({ length: 10 }, (_, i) => "short " + i).join("\n");
  await t.mockInput.pasteBracketedText(short);
  await settle(t);
  expect(t.captureCharFrame()).toContain("short 9");
  expect(t.captureCharFrame()).not.toContain("[Pasted");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent.at(-1)).toEqual({ text: short, images: undefined });
});

test("two long pastes each come back where their placeholder is, and a reply in a thread gets the full text too", async () => {
  const t = await pasting([]);
  const a = Array.from({ length: 11 }, (_, i) => "a" + i).join("\n");
  const b = Array.from({ length: 13 }, (_, i) => "b" + i).join("\n");
  await t.mockInput.pasteBracketedText(a);
  await t.mockInput.typeText(" & ");
  await t.mockInput.pasteBracketedText(b);
  await settle(t);
  expect(t.captureCharFrame()).toContain("[Pasted Text #1] & [Pasted Text #2]");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent.at(-1)!.text).toBe(a + " & " + b);
  // In a thread, the reply carries it.
  t.model.setTasks([{ id: "T1", title: "One", stage: "build", status: "working", owned: [] }]);
  t.model.openThread("T1");
  t.mockInput.pressKey("i");
  await settle(t);
  await t.mockInput.pasteBracketedText(b);
  await settle(t);
  // Sending started the numbers again.
  expect(t.captureCharFrame()).toContain("[Pasted Text #1]");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual([{ text: b, images: undefined }]);
});

test("clearing the input starts the long paste numbers again, and an unknown number sends as typed", async () => {
  const t = await pasting([]);
  const long = Array.from({ length: 11 }, (_, i) => "c" + i).join("\n");
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  for (const _ of "[Pasted Text #1]") t.mockInput.pressBackspace();
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("[Pasted");
  await t.mockInput.pasteBracketedText(long);
  await t.mockInput.typeText(" [Pasted Text #7]");
  await settle(t);
  expect(t.captureCharFrame()).toContain("[Pasted Text #1] [Pasted Text #7]");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: long + " [Pasted Text #7]", images: undefined }]);
});

const longText = (word: string) => Array.from({ length: 12 }, (_, i) => `${word} ${i}`).join("\n");

test("pasting the same long text again swaps its placeholder for the text, which is then ordinary input", async () => {
  const t = await pasting([]);
  const long = longText("line");
  // Wide characters before it, as the input counts places in cells.
  await t.mockInput.typeText("日本 see  end");
  for (const _ of " end") t.mockInput.pressArrow("left");
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  expect(t.captureCharFrame()).toContain("see [Pasted Text #1] end");
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("[Pasted");
  expect(t.captureCharFrame()).toContain("line 11 end");
  // The cursor is at the text's end, and the text can be edited.
  t.mockInput.pressBackspace();
  await t.mockInput.typeText("X");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: `日本 see ${long.slice(0, -1)}X end`, images: undefined }]);
});

test("a thread's reply swaps the placeholder for the text too", async () => {
  const t = await pasting([]);
  const long = longText("line");
  t.model.setTasks([{ id: "T1", title: "One", stage: "build", status: "working", owned: [] }]);
  t.model.openThread("T1");
  t.mockInput.pressKey("i");
  await settle(t);
  await t.mockInput.pasteBracketedText(long);
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  expect(t.captureCharFrame()).toContain("line 11");
  expect(t.captureCharFrame()).not.toContain("[Pasted");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual([{ text: long, images: undefined }]);
});

test("other long text, or the same text away from its placeholder, adds a new placeholder", async () => {
  const t = await pasting([]);
  const a = longText("a");
  const b = longText("b");
  await t.mockInput.pasteBracketedText(a);
  await t.mockInput.pasteBracketedText(b);
  await t.mockInput.pasteBracketedText(a);
  await t.mockInput.typeText(" ");
  await t.mockInput.pasteBracketedText(a);
  await settle(t);
  expect(t.captureCharFrame()).toContain("[Pasted Text #1][Pasted Text #2][Pasted Text #3] [Pasted Text #4]");
  // Only the placeholder at the cursor is swapped. The rest still send their own text.
  await t.mockInput.pasteBracketedText(a);
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: `${a}${b}${a} ${a}`, images: undefined }]);
});

test("expanded text that mentions placeholders is sent as pasted, beside real ones with the same numbers", async () => {
  const t = await pasting([]);
  const a = longText("a");
  const b = longText("b");
  const c = longText("c");
  const log = `${longText("log")}\n[Pasted Text #1] [Pasted Text #2] [Pasted Text #3] [Pasted Text #4]`;
  await t.mockInput.pasteBracketedText(a);
  await t.mockInput.typeText(" ");
  await t.mockInput.pasteBracketedText(log);
  await t.mockInput.typeText(" ");
  await t.mockInput.pasteBracketedText(b);
  for (const _ of " [Pasted Text #3]") t.mockInput.pressArrow("left");
  await t.mockInput.pasteBracketedText(log);
  // A paste after it takes a number the text doesn't mention.
  await t.mockInput.pasteBracketedText(c);
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: `${a} ${log}${c} ${b}`, images: undefined }]);
});

test("the input grows to 6 lines then scrolls, and the rule never shows a line count", async () => {
  const t = await setup(100, 30);
  await settle(t);
  expect(t.captureCharFrame()).not.toMatch(/\d+ lines/);
  await t.mockInput.typeText("one");
  t.mockInput.pressKey("j", { ctrl: true });
  await t.mockInput.typeText("two");
  await settle(t);
  expect(t.captureCharFrame()).not.toMatch(/\d+ lines/);
  expect(t.captureCharFrame()).toMatch(/─ [^─]*tokens ─/);
  for (const w of ["three", "four", "five", "six", "seven", "eight"]) { t.mockInput.pressKey("j", { ctrl: true }); await t.mockInput.typeText(w); }
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).not.toMatch(/\d+ lines/);
  // Six rows of text under the rule, then the screen's end: the first lines have scrolled out of view.
  const rows = f.split("\n");
  const rule = rows.findIndex((r) => /tokens ─/.test(r));
  expect(rows.slice(rule + 1).filter((r) => r.trim()).length).toBeLessThanOrEqual(6);
  expect(f).toContain("eight");
  expect(f).not.toMatch(/^ one +/m);
});

test("a task waiting on you shows ◆ in the rail, whatever it's doing, and the header's ask drops an old title", async () => {
  const model = createModel();
  loadHeavyDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 80, height: 30 });
  await t.renderOnce();
  const { neededLine } = await import("../src/tui/thread.tsx");
  const task = model.state.tasks.find((x) => x.id === "T7")!;
  expect(neededLine(task, { id: "T7-spec-b", taskId: "T7", stage: "spec", from: "Spec agent", title: "T7 Queue engine rewrite - approve the spec", summary: "", at: 0 } as Parameters<typeof neededLine>[1], 80)!.text).toBe("◆ Needs you - approve the spec");
});

test("a run of the same notice for different tasks is one line, and a different one starts a new line", async () => {
  const m = createModel({ planning: false });
  m.notice("The spec agent drafted T1's spec. A worker is starting.");
  for (const id of ["T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12"]) m.notice(`The spec agent drafted ${id}'s spec. It's queued: waiting for a free worker. 2 are busy.`);
  m.notice("T5 merged: https://x/pull/5", "good");
  expect(m.state.items.map((x) => x.kind === "notice" ? x.ids?.length ?? 1 : 0)).toEqual([1, 11, 1]);
  const t = await testRender(() => <App model={m} onSubmit={() => {}} onQuit={() => {}} />, { width: 80, height: 20 });
  await t.renderOnce();
  const rows = t.captureCharFrame().split("\n").filter((l) => l.includes("spec agent drafted"));
  expect(rows).toHaveLength(2);
  expect(rows[1]).toMatch(/· T2 T3 .* \+\d+ · The spec agent drafted its spec\. It's queued/);
});



test("a working task's header has no stage word row", async () => {
  const model = createModel();
  loadHeavyDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  model.openThread("T24");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 40 });
  try {
    await settle(t);
    expect(model.state.tasks.find((x) => x.id === "T24")?.status).toBe("working");
    expect(t.captureCharFrame()).not.toMatch(/▸ (Building|Writing the spec|Reviewing|Merging|Planning)/);
  } finally { t.renderer.destroy(); }
});

test("an open spec's headings are bold in the plan colour", async () => {
  const model = createModel();
  loadHeavyDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  model.openThread("T24");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 40 });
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

test("the chat is in sections by turn: YOU, ORCHESTRATOR with its reply's tokens, and ORBIT between them", async () => {
  const t = await chat();
  t.model.say("go");
  t.model.shell("ls", "a.ts", 0);
  t.model.setBusy(true);
  t.model.stream("On it.\n\n- one\n\n- two");
  t.model.replyTokens(2_150);
  t.model.setBusy(false);
  t.model.notice("T1 merged: https://x/pull/1", "good");
  await settle(t);
  const main = () => t.captureCharFrame().split("\n").map((l) => l.split("│")[0]!.trimEnd()).join("\n");
  const f = main();
  expect(f).toMatch(/^ YOU {2}\d\d:\d\d$/m);
  // Your ! command sits under YOU, its output under it.
  expect(f).toMatch(/^ {3}go\n\n {3}! ls\n {5}a\.ts/m);
  expect(f).toMatch(/^ ORCHESTRATOR {2}\d\d:\d\d · 2k tokens$/m);
  // A loose list reads tight.
  expect(f).toMatch(/^ {3}- one\n {3}- two/m);
  expect(f).toMatch(/^ ORBIT {2}\d\d:\d\d\n {3}✓ T1 merged/m);
  // The orchestrator thinking: its own section, with the spinner under it.
  t.model.setBusy(true);
  await settle(t);
  expect(still(main())).toMatch(/^ ORCHESTRATOR\n {3}⠋ thinking/m);
});

test("a reply's tokens show once, on the last section of its turn", async () => {
  const t = await chat();
  t.model.setBusy(true);
  t.model.stream("First.");
  t.model.notice("T1 started");
  t.model.tool("a", "Read a.ts", "completed");
  t.model.stream("Second.");
  t.model.replyTokens(41_800);
  t.model.setBusy(false);
  await settle(t);
  const heads = t.captureCharFrame().split("\n").filter((l) => /ORCHESTRATOR/.test(l));
  expect(heads).toHaveLength(2);
  expect(heads[0]).not.toContain("tokens");
  expect(heads[1]).toContain("42k tokens");
});

test("a record, notice or warning that lands mid-reply goes below the reply, which keeps every line under its heading", async () => {
  const t = await chat();
  const para = (i: number) => `Paragraph ${i}: pressing a letter sends it as your reply.`;
  const text = Array.from({ length: 40 }, (_, i) => para(i)).join("\n\n");
  // Cut mid-word, as a streamed chunk can be.
  const cut = text.indexOf(para(30)) + "Paragraph 30: press".length;
  t.model.say("go");
  t.model.setBusy(true);
  t.model.stream(text.slice(0, cut));
  await settle(t);
  t.model.record("yes", "You approved T1's spec");
  t.model.notice("T1 started");
  t.model.warn("a warning");
  const before = Date.now();
  await Bun.sleep(2);
  t.model.stream(text.slice(cut));
  // Headless reads get the reply again, since it grew.
  expect(t.model.chatSince(before).map((x) => x.kind)).toEqual(["orchestrator"]);
  t.model.setBusy(false);
  await settle(t);
  expect(t.captureCharFrame()).not.toContain(para(0));
  const lines = () => t.captureCharFrame().split("\n").map((l) => l.split("│")[0]!.trim());
  for (let i = 0; i < 100; i++) await t.mockMouse.scroll(20, 5, "up");
  await settle(t);
  for (let i = 0; i < 100 && !lines().some((l) => l.startsWith("ORCHESTRATOR")); i++) await t.mockMouse.scroll(20, 5, "down");
  const head = lines().findIndex((l) => l.startsWith("ORCHESTRATOR"));
  expect(lines()[head + 1]).toBe(para(0));
  const seen: string[] = [];
  for (let i = 0; i < 100; i++) {
    for (const l of lines()) if (l && !seen.includes(l)) seen.push(l);
    await t.mockMouse.scroll(20, 5, "down");
    await settle(t);
  }
  expect(seen.filter((l) => l.startsWith("Paragraph"))).toEqual(Array.from({ length: 40 }, (_, i) => para(i)));
  // Scrolled to the bottom: what landed mid-reply is below its last line.
  expect(lines().join("\n")).toMatch(/Paragraph 39.*\n\nORBIT.*\n.*You approved T1's spec\n.*T1 started\n.*a warning/);
});

test("a new turn's reply doesn't join the last one across a notice", async () => {
  const t = await chat();
  t.model.setBusy(true);
  t.model.stream("First.");
  t.model.setBusy(false);
  t.model.notice("T1 started");
  t.model.setBusy(true);
  t.model.stream("Second.");
  expect(t.model.state.items.map((x) => x.kind)).toEqual(["orchestrator", "notice", "orchestrator"]);
});

test("the chat records your answers in plain words, naming the task", async () => {
  const { answerWordsFor } = await import("../src/tui/model.ts");
  expect(answerWordsFor("merge", "T96-merge-1", "T96")).toBe("approved T96's merge");
  expect(answerWordsFor("approved", "T3-spec-1", "T3")).toBe("approved T3's spec");
  expect(answerWordsFor("retry", "T3-blocked-1", "T3")).toBe("retried T3");
  expect(answerWordsFor("leave it", "T3-merge-1", "T3")).toBe("left T3's PR for you to merge");
  expect(answerWordsFor("ship", "T3-x-1", "T3")).toBe("ship T3");
});

test("moving through a long task list works out the task groups once per move, not once per row", async () => {
  const m = createModel({ planning: false });
  m.setTasks(Array.from({ length: 120 }, (_, i) => ({ id: "T" + (i + 1), title: "Task " + i, stage: "build" as const, status: (i % 3 ? "done" : "working") as "done" | "working", owned: [] })));
  let reads = 0;
  const real = m.taskGroups;
  m.taskGroups = () => { reads++; return real(); };
  const t = await testRender(() => <App model={m} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 40 });
  m.toggleDone();
  m.openThread("T1");
  await t.renderOnce();
  reads = 0;
  for (const id of ["T2", "T3", "T4", "T5"]) { m.openThread(id); await t.renderOnce(); }
  expect(reads).toBeLessThan(20);
  t.renderer.destroy();
});

/** A thread open on a question with these options, and the replies sent from it. */
async function openQuestion(options: string[], width = 130) {
  const model = createModel();
  model.upsertTask({ ...base });
  const summary = ["What should happen?", ...options.map((o, i) => `${String.fromCharCode(97 + i)}) ${o}`)].join("\n");
  model.message({ id: "T1-question-a", taskId: "T1", stage: "review", from: "Orchestrator", title: "T1 Add a - question", summary });
  model.openThread("T1");
  const replies: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onReply={(id, text) => { replies.push(id + ": " + text); recordReply(model, id, text); }} />, { width, height: 40 });
  await settle(t);
  const press = async (key: string) => { t.mockInput.pressKey(key); await settle(t); };
  return { model, replies, press, ...t };
}

test("an option's letter answers a question as a typed reply does", async () => {
  const t = await openQuestion(["keep it", "warn", "remove it"]);
  await t.press("b");
  expect(t.replies).toEqual(["T1: b"]);
  expect(t.model.waiting()).toEqual([]);
  expect(t.model.state.threads.T1!.at(-1)).toMatchObject({ kind: "answer", id: "T1-question-a", answer: { kind: "reply", text: "b" } });
  expect(t.model.state.replying).toBe(false);
  t.renderer.destroy();
});

test("c and d answer a question that has them, instead of their usual jobs", async () => {
  for (const key of ["c", "d"]) {
    const t = await openQuestion(["one", "two", "three", "four"]);
    await t.press(key);
    expect(t.replies).toEqual(["T1: " + key]);
    expect(t.model.state.breakdown).toBe(false);
    expect(t.model.state.showDone).toBe(false);
    t.renderer.destroy();
  }
});

test("the letter after a question's options moves to the row you write on, in place of its job", async () => {
  const t = await openQuestion(["keep it", "warn"]);
  await t.press("c");
  expect(t.model.state.breakdown).toBe(false);
  expect(t.captureCharFrame()).toContain("› c) ▏");
  expect(t.replies).toEqual([]);
  t.renderer.destroy();
});

test("a letter past a question's rows answers nothing and keeps its job", async () => {
  // b is the row you write on, so c and d are past it.
  const t = await openQuestion(["keep it"]);
  await t.press("e");
  await t.press("r");
  await t.press("d");
  expect(t.model.state.showDone).toBe(true);
  await t.press("c");
  expect(t.model.state.breakdown).toBe(true);
  expect(t.replies).toEqual([]);
  expect(t.model.waiting().length).toBe(1);
  t.renderer.destroy();
});

test("i, j, k and q never answer a question: j and k move, i writes, and enter picks the row", async () => {
  const t = await openQuestion("abcdefghijklmnopq".split("").map((x) => "option " + x));
  for (const key of ["j", "k", "j"]) await t.press(key);
  expect(t.replies).toEqual([]);
  expect(t.captureCharFrame()).toMatch(/› b\) option b/);
  await t.press("i");
  expect(t.model.state.replying).toBe(false);
  expect(t.captureCharFrame()).toMatch(/› .*▏/);
  for (const key of ["q", "j", "i"]) await t.press(key);
  expect(t.captureCharFrame()).toContain("qji▏");
  expect(t.replies).toEqual([]);
  t.mockInput.pressEscape();
  await renderUntil(t, (f) => !f.includes("qji▏"));
  // Esc left the row for the last option, whose letter may not answer by itself. Enter picks it.
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual(["T1: q) option q"]);
  t.renderer.destroy();
});

test("a question's key row shows the picker's keys, and shortens to fit", async () => {
  const row = async (options: string[], width: number) => {
    const t = await openQuestion(options, width);
    const line = t.captureCharFrame().split("\n").find((l) => /↑\/↓ move/.test(l))!.trim();
    t.renderer.destroy();
    return line;
  };
  expect(await row(["keep it", "warn", "remove it"], 130)).toStartWith("↑/↓ move   enter pick   a/b/c answer   i write your own");
  expect(await row(["keep it", "warn", "remove it", "rename it", "drop it"], 130)).toStartWith("↑/↓ move   enter pick   a-e answer   i write your own");
  expect(await row(["keep it", "warn", "remove it"], 60)).toStartWith("↑/↓ move   enter pick   a/b/c answer   i write");
  // Short of room, the forms drop their words and then the move key.
  const message = { id: "T1-question-a", taskId: "T1", stage: "build", from: "x", title: "x", summary: "Which?\na) one\nb) two" } as Message;
  expect(answerKeys({ message }, 44).map(([k]) => k)).toEqual(["↑/↓", "enter", "a/b", "i"]);
  expect(answerKeys({ message }, 40).map(([k]) => k)).toEqual(["enter", "a/b", "i"]);
  expect(answerKeys({ message, writing: true }, 80)).toEqual([["enter", "send"], ["esc", "back"], ["↑/↓", "move"]]);
});

test("a question has no a and r choices, and the dock shows it in full", async () => {
  const summary = "The old flag is still read.\nTwo scripts pass it.\nWhat should happen?\na) keep it\nb) warn\nc) remove it\nd) rename it";
  const model = createModel();
  model.upsertTask({ ...base });
  model.message({ id: "T1-question-a", taskId: "T1", stage: "review", from: "Orchestrator", title: "T1 Add a - question", summary });
  model.openThread("T1");
  const decided: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onDecide={(id, choice) => decided.push(id + " " + choice)} />, { width: 130, height: 40 });
  await settle(t);
  const frame = t.captureCharFrame();
  for (const line of summary.split("\n")) expect(frame).toContain(line);
  expect(frame).toContain("i write your own");
  expect(frame).not.toContain("a approve");
  expect(frame).not.toContain("r reject");
  t.mockInput.pressKey("a");
  t.mockInput.pressKey("r");
  await settle(t);
  expect(decided).toEqual([]);
  expect(model.waiting().length).toBe(1);
  t.renderer.destroy();
});

/** A chat with an empty input, and what you do in it. */
async function promptChat(props: { prompts?: Prompts } = {}) {
  const model = createModel({ planning: false });
  const sent: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} {...props} />, { width: 100, height: 24 });
  await t.renderOnce();
  const input = () => t.renderer.currentFocusedEditor!;
  const type = async (text: string) => { await t.mockInput.typeText(text); await settle(t); };
  const press = async (...keys: ("up" | "down")[]) => { for (const k of keys) { t.mockInput.pressArrow(k); await settle(t); } };
  const enter = async () => { t.mockInput.pressEnter(); await settle(t); };
  const send = async (text: string) => { await type(text); await enter(); };
  const newline = async () => { t.mockInput.pressKey("j", { ctrl: true }); await settle(t); };
  return { ...t, model, sent, input, text: () => input().plainText, type, press, enter, send, newline };
}

test("up and down step through the prompts you sent", async () => {
  const c = await promptChat();
  await c.type("?");
  expect(c.captureCharFrame()).toMatch(/↑\/↓\s+past prompts/);
  c.mockInput.pressEnter();
  await settle(c);
  await c.press("up");
  expect(c.text()).toBe("");
  await c.send("first prompt");
  await c.send("second prompt");
  await c.press("up");
  expect(c.text()).toBe("second prompt");
  await c.press("up");
  expect(c.text()).toBe("first prompt");
  // The oldest is the end of the line.
  await c.press("up");
  expect(c.text()).toBe("first prompt");
  await c.press("down");
  expect(c.text()).toBe("second prompt");
  await c.press("down");
  expect(c.text()).toBe("");
});

test("down past the newest prompt puts back your draft", async () => {
  const c = await promptChat();
  await c.send("sent");
  await c.type("half typed");
  await c.press("up");
  expect(c.text()).toBe("sent");
  await c.press("down");
  expect(c.text()).toBe("half typed");
  // Down again is the input's own.
  await c.press("down");
  expect(c.text()).toBe("half typed");
});

test("an edited prompt is the new draft, and sending it records it as the newest", async () => {
  const c = await promptChat();
  await c.send("one");
  await c.send("two");
  await c.press("up", "up");
  await c.type(" more");
  await c.press("down");
  expect(c.text()).toBe("one more");
  await c.press("up");
  expect(c.text()).toBe("two");
  await c.press("down");
  expect(c.text()).toBe("one more");
  await c.enter();
  expect(c.sent).toEqual(["one", "two", "one more"]);
  await c.press("up");
  expect(c.text()).toBe("one more");
});

test("with the / list open, up and down move its highlight, not through prompts", async () => {
  const c = await promptChat();
  await c.send("earlier");
  await c.type("/");
  await c.press("down", "down");
  expect(c.captureCharFrame()).toContain("›/new");
  await c.press("up", "up");
  expect(c.captureCharFrame()).toContain("›/reload");
  await c.press("up");
  expect(c.text()).toBe("/");
});

test("a recalled / or ! line doesn't stop you going further back", async () => {
  const c = await promptChat();
  await c.send("hello");
  await c.send("/keys");
  c.mockInput.pressEscape();
  await Bun.sleep(30);
  await settle(c);
  await c.press("up");
  expect(c.text()).toBe("/keys");
  await c.press("up");
  expect(c.text()).toBe("hello");
});

test("up moves the cursor until it's on the input's first line", async () => {
  const c = await promptChat();
  await c.send("earlier");
  await c.type("top");
  await c.newline();
  await c.type("bottom");
  await c.press("up");
  expect(c.text()).toBe("top\nbottom");
  expect(c.input().logicalCursor.row).toBe(0);
  await c.press("up");
  expect(c.text()).toBe("earlier");
  await c.press("down");
  expect(c.text()).toBe("top\nbottom");
});

test("a wrapped line counts as several: up moves the cursor first", async () => {
  const c = await promptChat();
  await c.send("earlier");
  const long = "word ".repeat(40).trim();
  await c.type(long);
  await c.press("up");
  expect(c.text()).toBe(long);
});

test("replies in a task's thread aren't recorded, and up there recalls nothing", async () => {
  const added: string[] = [];
  const t = await setupPrompts(memoryPrompts(["from the chat"], (x) => added.push(x)));
  await toTasks(t);
  await t.mockInput.typeText("i");
  await settle(t);
  await t.mockInput.typeText("a reply");
  t.mockInput.pressArrow("up");
  await settle(t);
  expect(t.renderer.currentFocusedEditor!.plainText).toBe("a reply");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual(["a reply"]);
  expect(added).toEqual([]);
});

async function setupPrompts(prompts: Prompts) {
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const replies: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} prompts={prompts} onReply={(_id, text) => replies.push(text)} />, { width: 130, height: 30 });
  await t.renderOnce();
  return { ...t, replies };
}

test("prompts are kept one JSON string per line under .orbit/state, and read back", async () => {
  const repo = await mkdtemp(join(tmpdir(), "prompts-"));
  const path = join(repo, ".orbit/state/prompts.jsonl");
  const c = await promptChat({ prompts: filePrompts(repo) });
  await c.send("hello");
  await c.type("two");
  await c.newline();
  await c.send("lines");
  await c.send("two");
  await c.send("two");
  expect(await Bun.file(path).text()).toBe('"hello"\n"two\\nlines"\n"two"\n');
  expect(filePrompts(repo).all()).toEqual(["hello", "two\nlines", "two"]);

  // A line cut short is skipped, and the next prompt gets a line of its own.
  await Bun.write(path, '"kept"\n"cut');
  filePrompts(repo).add("next");
  expect(filePrompts(repo).all()).toEqual(["kept", "next"]);
});

test("a checks stop has a third key, e, which answers it and does nothing on other messages", async () => {
  const model = createModel();
  model.upsertTask({ ...base, stage: "build" });
  model.message({ ...msg("T1-spec-a", "spec", "T1 Add a - approve the spec"), actions: ["approve", "reject"] });
  model.openThread("T1");
  const decided: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onDecide={(id, choice) => { decided.push(id + " " + choice); recordDecision(model, id, choice); }} />, { width: 130, height: 40 });
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("run checks again");
  t.mockInput.pressKey("e");
  await settle(t);
  expect(decided).toEqual([]);
  model.message({ ...msg("T1-review-b", "build", "T1 Add a - checks still fail after 2 rounds"), actions: ["open PR anyway", "stop", "run checks again"] });
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/a open PR anyway +r stop +e run checks again/);
  t.mockInput.pressKey("e");
  await settle(t);
  expect(decided).toEqual(["T1-review-b again"]);
  expect(model.state.messages.find((m) => m.id === "T1-review-b")?.answer).toEqual({ kind: "yes", text: "run checks again" });
  expect(JSON.stringify(model.chatSince())).toContain("You ran T1's checks again");
  expect(t.captureCharFrame()).toContain("You ran the checks again");
  t.renderer.destroy();
});

const planText = "Ship export as one feature?\nI recommend a.\na) one feature\nb) two features";

/** A plan question open beside one task that needs you, and the chat messages sent, which answer it as the runtime does. */
async function withPlan(width = 130) {
  const model = createModel();
  model.upsertTask({ ...base, status: "needs-you" });
  model.setPlan({ id: "plan-question-a", text: planText, at: Date.now() });
  const sent: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(text) => { sent.push(text); model.answerPlan(text); }} onQuit={() => {}} />, { width, height: 30 });
  await settle(t);
  return { model, sent, ...t };
}

test("a plan question shows whole in the chat, waiting on you, and not in the Tasks tab or its count", async () => {
  const wide = await withPlan();
  const frame = wide.captureCharFrame();
  expect(frame).toContain("◆ Plan question");
  for (const line of planText.split("\n")) expect(frame).toContain(line);
  expect(frame).toContain("─ plan question open ─");
  expect(frame).toContain("Tasks ◆ 1");
  expect(frame).toContain("◆ Needs you  1");
  expect(frame).not.toContain("◆ Plan T");
  expect(frame).not.toContain("question for you");
  // Once: the chat, and nowhere in the rail.
  expect(frame.split("Ship export").length).toBe(2);
  await toTasks(wide);
  expect(wide.captureCharFrame()).not.toContain("Ship export");
  expect(wide.captureCharFrame()).not.toContain("plan question open");

  const narrow = await withPlan(70);
  expect(narrow.captureCharFrame()).toContain("Tasks ◆ 1");
  expect(narrow.captureCharFrame()).toContain("b) two features");
});

test("what you send in the chat answers the plan question, and shows under it", async () => {
  for (const answer of ["b", "Ship it as two, but keep the old flag"]) {
    const t = await withPlan();
    // What you type, a letter too, waits for enter.
    await t.mockInput.typeText(answer);
    await settle(t);
    expect(t.sent).toEqual([]);
    t.mockInput.pressEnter();
    await settle(t);
    expect(t.sent).toEqual([answer]);
    expect(t.model.state.plan).toBeUndefined();
    const after = t.captureCharFrame();
    expect(after.indexOf(answer, after.indexOf("b) two features") + 15)).toBeGreaterThan(0);
    expect(after).toContain("Plan question");
    expect(after).not.toContain("◆ Plan question");
    expect(after).not.toContain("plan question open");
  }
});

/** A written lifecycle at its longest: 8 stages, with reports and two reviews. */
const written = ([["spec", "spec"], ["research", "report"], ["threat-model", "report"], ["build", "build"], ["notes", "report"], ["security", "review"], ["review", "review"], ["merge", "merge"]] as const)
  .map(([name, kind]) => ({ name, kind })) as NonNullable<Task["lifecycle"]>;
const eight: Task = { id: "T1", title: "Add login", stage: "review", step: "security", status: "needs-you", owned: [], lifecycle: written };

test("the track and ladder draw the task's own stages, up to 8, with no plan cell", async () => {
  const { track } = await import("../src/tui/panel.tsx");
  const { ladder } = await import("../src/tui/thread.tsx");
  const { stageColour } = await import("../src/tui/theme.ts");
  const text = (task: Task, width: number) => ladder(task, undefined, width).map((r) => r.text).join("");
  expect(track(eight, "◆")).toBe("━━━━━◆○○");
  // The step says which report is running while the task's stage is build.
  expect(track({ ...eight, stage: "build", step: "threat-model" }, "▸")).toBe("━━▸○○○○○");
  // Queued for its build with no step yet: the first stage after spec. Back for a fix after a review: the build.
  expect(track({ ...eight, stage: "build", step: undefined }, "◌")).toBe("━◌○○○○○○");
  expect(track({ ...eight, stage: "build", step: "review" }, "▸")).toBe("━━━▸○○○○");
  expect(text(eight, 200)).toBe("✓ spec ── ✓ research ── ✓ threat-model ── ✓ build ── ✓ notes ── ◆ security ── ○ review ── ○ merge");
  for (let w = 38; w <= 80; w++) {
    expect(Bun.stringWidth(text(eight, w))).toBeLessThanOrEqual(w);
    expect(text(eight, w)).toContain("◆ security");
  }
  const colourOf = (task: Task, name: string) => ladder(task, undefined, 200).find((r) => r.text === name)!.fg;
  expect(colourOf(eight, "security")).toBe(stageColour.review);
  expect(colourOf({ ...eight, stage: "build", step: "threat-model" }, "threat-model")).toBe(stageColour.report);
});

test("a task saved with no stage list draws the default one, or the repo's once it's read", async () => {
  const { track } = await import("../src/tui/panel.tsx");
  const old: Task = { id: "T1", title: "a", stage: "review", status: "working", owned: [] };
  expect(track(old, "▸")).toBe("━━▸○");
  try {
    setFallbackLifecycle(written);
    expect(track(old, "▸")).toBe("━━━━━━▸○");
  } finally { setFallbackLifecycle(defaultWorkflow.lifecycle); }
});

test("a written stage's heading is its name in its kind's colour, and shows no tokens", async () => {
  const { stageColour } = await import("../src/tui/theme.ts");
  const model = createModel({ planning: false, quiet: false });
  const x = { input: 2000, output: 0, cacheRead: 0, cacheWrite: 0 };
  model.setTasks([{ ...eight, status: "working", tokens: { research: x, build: x, security: x } }]);
  for (const stage of ["research", "threat-model", "build", "security"]) model.addThread("T1", { kind: "move", stage, text: "Moved to " + stage });
  model.addThread("T1", { kind: "result", stage: "security", role: "review", reviewer: "codex", verdict: "pass", risk: "low", text: "Fine." });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 40 });
  await t.renderOnce();
  await Bun.sleep(50);
  await t.renderOnce();
  const f = t.captureCharFrame();
  expect(f).toMatch(/── threat-model .*\d\d:\d\d ──/);
  expect(f).toMatch(/── build ─+ \d\d:\d\d ──/);
  expect(f).toMatch(/── security · codex ✓ pass ─+ \d\d:\d\d ──/);
  const spans = t.captureSpans().lines.flatMap((l) => l.spans);
  for (const [name, kind] of [["threat-model", "report"], ["build", "build"], ["security", "review"]] as const)
    expect(spans.find((s) => s.text.trim() === name)!.fg.toInts()).toEqual(RGBA.fromHex(stageColour[kind]).toInts());
});

test("the breakdown names an 8-stage task's rows by stage, and keeps tokens under old keys", async () => {
  const { breakdownRows } = await import("../src/tui/thread.tsx");
  const x = { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 };
  const rows = breakdownRows({ lifecycle: written, tokens: { security: x, "threat-model": x, spec: x, notes: x } });
  expect(rows.map((r) => [r.step, r.kind])).toEqual([["spec", "spec"], ["threat-model", "report"], ["notes", "report"], ["security", "review"], ["total", undefined]]);
  expect(breakdownRows({ tokens: { implement: x, design: x, research: x, spec: x } }).map((r) => [r.step, r.kind]))
    .toEqual([["spec", "spec"], ["research", "report"], ["design", "report"], ["implement", "build"], ["total", undefined]]);
});

test("the rail puts the series prefix beside the track and the rest of the title on its own line", async () => {
  for (const [width, offset] of [[130, 96]] as const) {
    const model = createModel();
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width, height: 40 });
    const mk = (id: string, title: string, status: Task["status"], extra: Partial<Task> = {}): Task => ({ id, title, stage: "build", status, owned: [], ...extra });
    const long = "x".repeat(80);
    model.setTasks([
      mk("T184", "Lifecycles 5: turn on lifecycles", "working"),
      mk("T185", "no series here, just a title", "queued", { after: ["T184"] }),
      mk("T186", "Series 2: " + long, "working", { pr: "https://github.com/o/r/pull/9" }),
    ]);
    await settle(t);
    const rail = t.captureCharFrame().split("\n").map((l) => l.slice(offset));
    const at = (id: string) => rail.findIndex((l) => new RegExp("^\\S " + id + " ").test(l));
    // 1: prefix on the ID line beside the track, the rest alone below.
    expect(rail[at("T184")]).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] T184 {6}Lifecycles 5 +━▸○○/);
    expect(rail[at("T184") + 1]!.trimEnd()).toBe("  Turn on lifecycles");
    // Line 2 is italic, with and without a series.
    await t.renderOnce();
    const italic = (row: number, text: string) => {
      const sp = t.captureSpans().lines[row]!.spans.find((x) => x.text.includes(text))!;
      return (sp.attributes & TextAttributes.ITALIC) !== 0;
    };
    expect(italic(at("T184") + 1, "Turn on")).toBe(true);
    expect(italic(at("T185") + 1, "No series")).toBe(true);
    expect(italic(at("T184"), "Lifecycles 5")).toBe(false);
    // 2: no prefix, the ID and track on line 1 and the whole title below, capitalised.
    expect(rail[at("T185")]).toMatch(/^◌ T185 +━◌○○/);
    expect(rail[at("T185") + 1]).toMatch(/^  No series here, just a title|^  No series here/);
    // 3: a long title ends in …, and the ID and track stay whole.
    expect(rail[at("T186")]).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] T186 \(#9\) Series 2 +━▸○○/);
    expect(rail[at("T186") + 1]).toMatch(/^  Xxxx|^  xxx/);
    expect(rail[at("T186") + 1]).toContain("…");
    // 4: the status line is line 3.
    expect(rail[at("T184") + 2]!.trimEnd()).toBe("  build");
    expect(rail[at("T185") + 2]!.trimEnd()).toBe("  waits on T184");
    expect(rail[at("T186") + 2]!.trimEnd()).toBe("  build");
    t.renderer.destroy();
  }
});

// A reply's recipient (ADR 0024): the rule and key row say the worker at hands-on on a build stage.
import type { Autonomy } from "../src/config/autonomy.ts";
import { recipientOf } from "../src/tui/recipient.ts";
import { answerKeys } from "../src/tui/thread.tsx";

async function openAt(autonomy: Autonomy | undefined, patch: Partial<Task>, width = 130, question = false) {
  const model = createModel({ quiet: false });
  model.upsertTask({ id: "T3", title: "Add a", stage: "build", step: "build", status: "working", owned: [], ...patch });
  if (question) model.message({ id: "T3-question-a", taskId: "T3", stage: "build", from: "Orchestrator", title: "T3 Add a - question", summary: "Which?\na) one\nb) two" });
  model.openThread("T3");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} autonomy={() => autonomy} />, { width, height: 30 });
  await settle(t);
  return { model, ...t };
}

test("at hands-on on a build stage, the rule and key row say the worker", async () => {
  const t = await openAt("hands-on", {});
  const f = t.captureCharFrame();
  expect(f).toMatch(/─ reply to T3's worker ─/);
  expect(f).toContain("i reply to the worker");
  t.renderer.destroy();
});

test("the key row shortens to i reply when short of room, and the rule's label is never cut", async () => {
  const model = createModel({ quiet: false });
  model.upsertTask({ id: "T3", title: "Add a", stage: "build", step: "build", status: "needs-you", owned: [] });
  model.message({ id: "T3-build-a", taskId: "T3", stage: "build", from: "Orbit", title: "T3 Add a - blocked", summary: "x", actions: ["approve with a long label", "reject with a long label"] });
  model.openThread("T3");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} autonomy={() => "hands-on"} />, { width: 60, height: 30 });
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).not.toContain("reply to the worker");
  expect(f).toMatch(/i reply\s*$/m);
  expect(f).toContain("reply to T3's worker");
  t.renderer.destroy();
});

for (const [name, autonomy, patch, question, label, keys] of [
  ["a spec stage", "hands-on", { stage: "spec", step: "spec" }, false, "reply to T3 ", "i reply to the spec agent"],
  ["a review stage", "hands-on", { stage: "review", step: "review" }, false, "reply to T3 ", "i reply to the orchestrator"],
  ["balanced", "balanced", {}, false, "reply to T3 ", "i reply to the orchestrator"],
  ["hands-off", "hands-off", {}, false, "reply to T3 ", "i reply to the orchestrator"],
  ["a halted task", "hands-on", { halted: true }, false, "reply to T3 ", "i reply to the orchestrator"],
  ["an open orchestrator question", "hands-on", {}, true, "reply to T3 ", "i write your own"],
] as [string, Autonomy, Partial<Task>, boolean, string, string][]) {
  test(`${name} keeps the recipient as it was`, async () => {
    const t = await openAt(autonomy, patch, 130, question);
    const f = t.captureCharFrame();
    expect(f).toContain("─ " + label + "─");
    expect(f).toContain(keys);
    expect(f).not.toContain("worker");
    t.renderer.destroy();
  });
}

test("recipientOf picks one recipient for the rule and the key row", () => {
  const task = { stage: "build", step: "build", status: "working", halted: false } as Task;
  expect(recipientOf(task, "hands-on")).toBe("worker");
  expect(recipientOf(task, undefined)).toBe("orchestrator");
  expect(recipientOf(task, "hands-on", true)).toBe("orchestrator");
  expect(recipientOf({ ...task, status: "done" }, "hands-on")).toBe("orchestrator");
  expect(recipientOf({ ...task, stage: "spec" }, "hands-on", true)).toBe("spec agent");
});

test("a worker's reply is its own Worker item in the build colour, and quiet keeps it", async () => {
  const { stageColour } = await import("../src/tui/theme.ts");
  const events: ThreadEvent[] = [
    { kind: "brief", at: 1, text: "Build it" },
    { kind: "move", at: 2, stage: "build", text: "Moved to build" },
    { kind: "say", at: 3, from: "you", text: "use a map" },
    { kind: "say", at: 4, from: "worker", text: "Done, it's a map now." },
  ];
  const { threadItems } = await import("../src/tui/thread.tsx");
  expect(threadItems(events, [], [], undefined, true, false).map((i) => i.kind)).toContain("worker");
  expect(threadItems(events, [], [], undefined, true, true).map((i) => i.kind)).toEqual(expect.arrayContaining(["you", "worker"]));
  // Kept with an ask open too.
  const ask = { id: "T3-review", taskId: "T3", stage: "review", from: "Reviewers", title: "x", summary: "y" } as never;
  const withAsk = [...events.slice(0, 2), { kind: "message", at: 5, message: ask } as ThreadEvent, ...events.slice(2)];
  expect(threadItems(withAsk, [ask], [], undefined, true, true).map((i) => i.kind)).toEqual(expect.arrayContaining(["you", "worker"]));

  const t = await openAt("hands-on", {});
  for (const e of events.slice(2)) t.model.addThread("T3", e as never);
  await settle(t);
  const spans = t.captureSpans().lines.flatMap((l) => l.spans);
  const label = spans.find((s) => s.text.includes("Worker"));
  expect(label).toBeDefined();
  expect(label!.fg.toInts()).toEqual(RGBA.fromHex(stageColour.build).toInts());
  const f = t.captureCharFrame();
  expect(f).toContain("Done, it's a map now.");
  expect(f).not.toContain("Orchestrator");
  expect(f).toContain("use a map");
  t.renderer.destroy();
});

const reviewText = (summary: string, ...notes: string[]) => summary + (notes.length ? "\n\n" + notes.map((n) => "- " + n).join("\n") : "");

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
  const { parseReview } = await import("../src/tui/thread.tsx");
  expect(parseReview(reviewText("Fine.\n\nSecond paragraph.", "src/a.ts:12 leaks a handle.", "Wrong in `src/b.ts:3-9`, see there.", "No place."))).toEqual({
    summary: "Fine.\n\nSecond paragraph.",
    notes: [{ ref: "src/a.ts:12", text: "leaks a handle." }, { ref: "src/b.ts:3-9", text: "Wrong in `src/b.ts:3-9`, see there." }, { ref: "", text: "No place." }],
  });
  expect(parseReview("Just words.")).toEqual({ summary: "Just words.", notes: [] });
});

test("a folded review with one reviewer is a heading, three lines and a count of the rest", async () => {
  const long = "Meets the spec and nothing else, which is why this summary runs on for a good while so that it wraps. ".repeat(4);
  const { t } = await reviewThread([{ reviewer: "claude/opus", verdict: "approve", risk: "medium", text: reviewText(long, "src/a.ts:1 one.", "src/b.ts:2 two.", "three.") }]);
  const lines = t.captureCharFrame().split("\n").map((l) => l.split("│")[0]!.trimEnd());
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
  const one = await reviewThread([{ reviewer: "codex", verdict: "changes", risk: "low", text: reviewText("Close.", "src/a.ts:1 one.") }]);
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
    { reviewer: "claude/opus", verdict: "approve", risk: "medium", text: reviewText("Good.", "src/a.ts:1 x.", "src/b.ts:2 y.") },
    { reviewer: "codex/gpt", verdict: "changes", risk: "low", text: reviewText("Not yet.", "test/b.test.ts:3 another.", "one.", "two.") },
  ]);
  const f = t.captureCharFrame();
  expect(f).toMatch(/── review · 2 reviewers ─/);
  expect(f).toMatch(/^ {3}✓ claude\/opus · approve · medium risk *\n {5}Good\. *\n *\n {5}src\/a\.ts:1 +x\. *\n {5}▸ 1 more line *\n *\n {3}✗ codex\/gpt · changes *\n/m);
  expect(f).toMatch(/^ {5}▸ 2 more lines *$/m);
  t.renderer.destroy();
});


/** A task sent back once: round 1 fails, round 2 was stopped with no verdict, and round 3 passes. Each summary has `lines` paragraphs. */
async function reviewRoundsThread({ quiet = false, ask = false, lines = 1, height = 40 } = {}) {
  const model = createModel({ planning: false, quiet });
  model.setTasks([{ id: "T1", title: "a", stage: "review", status: ask ? "needs-you" : "working", owned: [] }]);
  const at = (minute: number) => new Date(2026, 11, 22, 17, minute).getTime();
  const move = (stage: "build" | "review", minute: number) => model.addThread("T1", { kind: "move", stage, text: "Moved to " + stage, at: at(minute) });
  const review = (minute: number, reviewer: string, verdict: string, words: string) => model.addThread("T1", {
    kind: "result", stage: "review", role: "review", reviewer, verdict, risk: "low", at: at(minute),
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
  if (ask) model.message({ id: "T1-review-a", taskId: "T1", stage: "review", from: "Reviewers", title: "T1 a - review ready", summary: "Both pass.", actions: ["approve", "reject"] });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 90, height });
  await settle(t);
  const codes: Record<string, string> = { halfDown: "\x04", halfUp: "\x15", pageDown: "\x1b[6~", pageUp: "\x1b[5~", top: "\x1b[H", bottom: "\x1b[F", space: " " };
  const press = async (key: string) => {
    if (key === "esc") { t.mockInput.pressEscape(); await Bun.sleep(50); }
    else t.mockInput.pressKey(codes[key] ?? key);
    await settle(t);
  };
  /** The screen under the header, which spins while a task works. */
  const rows = () => t.captureCharFrame().split("\n").slice(4).map((l) => l.trim());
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
  } finally { t.renderer.destroy(); }
});


test("a thread's key list has no v or o", async () => {
  const { t } = await reviewThread([{ reviewer: "codex", verdict: "pass", risk: "low", text: "Fine." }], 130);
  t.mockInput.pressKey("?");
  await settle(t);
  expect(t.captureCharFrame()).toContain("any key closes this");
  expect(t.captureCharFrame()).not.toMatch(/ [vo] {5,}\S/);
  t.renderer.destroy();
});

async function convo(width: number, height = 40) {
  const model = createModel({ quiet: false });
  model.upsertTask({ id: "T3", title: "Add a", stage: "merge", status: "needs-you", owned: [], pr: "https://github.com/you/repo/pull/222" });
  model.addThread("T3", { kind: "move", stage: "build", text: "Moved to build", at: 1 });
  model.addThread("T3", { kind: "say", at: 2, from: "you", text: "use a map" });
  model.addThread("T3", { kind: "say", at: 3, from: "orchestrator", text: "Sure, **a map** it is." });
  model.addThread("T3", { kind: "say", at: 4, from: "orchestrator", text: "Second orchestrator line." });
  model.addThread("T3", { kind: "say", at: 5, from: "worker", text: "Done, it's a map now." });
  model.message({ id: "T3-merge-a", taskId: "T3", stage: "merge", from: "Orbit", title: "T3 Add a - PR held for you", summary: "held" });
  model.openThread("T3");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} autonomy={() => "hands-on"} onReply={(id, text) => recordReply(model, id, text)} />, { width, height });
  await settle(t);
  return { model, ...t };
}

for (const width of [130, 80]) {
  test(`a thread's speakers are plain names with the time, at ${width} columns`, async () => {
    const { stageColour } = await import("../src/tui/theme.ts");
    const t = await convo(width);
    const f = t.captureCharFrame();
    expect(f).toMatch(/You  \d\d:\d\d[^\n]*\n[^\n]*use a map/);
    expect(f).not.toContain("› use a map");
    expect(f.match(/Orchestrator  \d\d:\d\d/g)).toHaveLength(1);
    expect(f).toContain("Second orchestrator line.");
    expect(f).toMatch(/Worker  \d\d:\d\d/);
    expect(f).toContain("Done, it's a map now.");
    const spans = t.captureSpans().lines.flatMap((l) => l.spans);
    const fg = (name: string) => spans.find((s) => s.text.includes(name))!.fg.toInts();
    expect(fg("You")).toEqual(RGBA.fromHex(stageColour.spec).toInts());
    expect(fg("Orchestrator")).toEqual(RGBA.fromHex(stageColour.review).toInts());
    expect(fg("Worker")).toEqual(RGBA.fromHex(stageColour.build).toInts());
    t.renderer.destroy();
  });

  test(`the dock folds to one line while you reply, and comes back on esc and goes on send, at ${width} columns`, async () => {
    const t = await convo(width);
    const dockLines = () => t.captureCharFrame().split("\n").filter((l) => l.includes("┃"));
    expect(dockLines().length).toBeGreaterThan(1);
    t.mockInput.pressKey("i");
    await settle(t);
    expect(t.model.state.replying).toBe(true);
    const folded = dockLines();
    expect(folded).toHaveLength(1);
    expect(folded[0]).toContain("◆ PR held for you · #222");
    if (width >= 100) expect(folded[0]).toMatch(/a approve {3}r reject/);
    else expect(folded[0]!.trimEnd().length).toBeLessThanOrEqual(width);
    t.mockInput.pressEscape();
    await Bun.sleep(50);
    await t.renderOnce();
    expect(t.model.state.replying).toBe(false);
    expect(dockLines().length).toBeGreaterThan(1);
    t.mockInput.pressKey("i");
    await settle(t);
    expect(dockLines()).toHaveLength(1);
    await t.mockInput.typeText("hello");
    t.mockInput.pressEnter();
    await settle(t);
    expect(t.model.state.replying).toBe(false);
    // Sending takes it away. The ask is in the thread, and its keys stay.
    expect(dockLines()).toEqual([]);
    expect(t.captureCharFrame().match(/PR held for you · from Orbit/g)).toHaveLength(1);
    expect(t.captureCharFrame()).toMatch(/a (approve|merge)/);
    t.renderer.destroy();
  });
}

test("a folded dock is one line for a block and a question too, cut with … when narrow", async () => {
  const q = await openQuestion(["keep it", "warn"], 60);
  q.model.setReplying(true);
  await settle(q);
  const lines = q.captureCharFrame().split("\n").filter((l) => l.includes("┃"));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/◆ .*enter pick/);
  q.renderer.destroy();

  const model = createModel({ quiet: false });
  model.upsertTask({ ...base, status: "blocked", failure: { cmd: "bun test", lines: ["boom"] } } as never);
  model.message({ id: "T1-blocked-a", taskId: "T1", stage: "build", from: "Orbit", title: "T1 Add a - blocked, with a very long ask that will not fit in a narrow dock at all", summary: "x" });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 60, height: 40 });
  await settle(t);
  t.mockInput.pressKey("i");
  await settle(t);
  const b = t.captureCharFrame().split("\n").filter((l) => l.includes("┃"));
  expect(b).toHaveLength(1);
  expect(b[0]).toContain("■ ");
  expect(b[0]).toContain("…");
  t.renderer.destroy();
});

// The dock's lead folds to 3 lines (x), and a folded review has one blank row before its hint.
const LONG_NOTE = "The worker stopped because the build fails in a way it cannot fix alone, so it needs a decision from you before it goes on. " + "More detail follows here about the failing step and why it matters to this task. ".repeat(4);

async function blockedLead(width: number, note = LONG_NOTE) {
  const model = createModel({ quiet: false });
  model.upsertTask({ id: "T3", title: "Add a", stage: "build", step: "build", status: "blocked", owned: [], note });
  model.message({ id: "T3-blocked-a", taskId: "T3", stage: "build", from: "Orbit", title: "T3 Add a - blocked", summary: "x" });
  model.openThread("T3");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width, height: 40 });
  await settle(t);
  const press = async (key: string) => { t.mockInput.pressKey(key); await settle(t); };
  return { model, press, ...t };
}

for (const width of [100, 60]) {
  test(`a long block reason folds to 3 lines at ${width} columns, and x expands and folds it`, async () => {
    const { wrapAll } = await import("../src/tui/dock.ts");
    const t = await blockedLead(width);
    const hidden = (n: number) => `+ ${n} more lines · x expand`;
    const frame = () => t.captureCharFrame().split("\n").map((l) => l.trimEnd());
    let f = frame();
    const at = f.findIndex((l) => l.includes("· x expand"));
    expect(at).toBeGreaterThan(3);
    const n = Number(/\+ (\d+) more lines · x expand/.exec(f[at]!)![1]);
    expect(f[at]).toContain(hidden(n));
    // Three lead lines sit above the hint, each cut at a word.
    const lead = f.slice(at - 3, at).map((l) => l.replace(/^\s*┃?\s*/, ""));
    expect(lead[0]).toMatch(/^The worker stopped/);
    for (const l of lead.slice(0, 2)) expect(l).toMatch(/\S$/);
    expect(f[at - 4]).not.toMatch(/^\s*(Moved|The worker|More detail)/);
    expect(n).toBeGreaterThan(0);
    expect(wrapAll(LONG_NOTE, 40).length).toBeGreaterThan(3);
    await t.press("x");
    expect(t.model.state.leadOpen).toBe("T3-blocked-a");
    f = frame();
    expect(f.join("\n")).not.toContain("x expand");
    expect(f.join("\n")).toContain("x fold");
    expect(f.join("\n")).toContain("why it matters to this task.");
    await t.press("x");
    f = frame();
    expect(f.join("\n")).toContain(hidden(n));
    expect(f.join("\n")).not.toContain("x fold");
    t.renderer.destroy();
  });

  test(`a lead of 3 lines or fewer has no hint, and x does nothing at ${width} columns`, async () => {
    const t = await blockedLead(width, "Short reason.");
    await t.press("x");
    const f = t.captureCharFrame();
    expect(f).toContain("Short reason.");
    expect(f).not.toContain("x expand");
    expect(f).not.toContain("x fold");
    expect(t.model.state.leadOpen).toBeUndefined();
    t.renderer.destroy();
  });

  test(`a new open message folds the lead again at ${width} columns`, async () => {
    const t = await blockedLead(width);
    await t.press("x");
    expect(t.captureCharFrame()).toContain("x fold");
    t.model.message({ id: "T3-blocked-b", taskId: "T3", stage: "build", from: "Orbit", title: "T3 Add a - blocked", summary: "y" });
    await settle(t);
    expect(t.captureCharFrame()).toContain("x expand");
    expect(t.captureCharFrame()).not.toContain("x fold");
    t.renderer.destroy();
  });
}

test("moving to another task starts the lead folded", async () => {
  const t = await blockedLead(100);
  t.model.upsertTask({ id: "T4", title: "Other", stage: "build", step: "build", status: "blocked", owned: [], note: LONG_NOTE });
  t.model.message({ id: "T4-blocked-a", taskId: "T4", stage: "build", from: "Orbit", title: "T4 Other - blocked", summary: "x" });
  await t.press("x");
  expect(t.captureCharFrame()).toContain("x fold");
  t.model.openThread("T4");
  await settle(t);
  expect(t.captureCharFrame()).toContain("x expand");
  t.renderer.destroy();
});

test("a question's lead never folds, and x is not one of its letters", async () => {
  const { NEVER_ANSWER, questionOptions } = await import("../src/tui/model.ts");
  expect(NEVER_ANSWER).toContain("x");
  const opts = Array.from({ length: 24 }, (_, i) => `option number ${i} with some words`);
  const t = await openQuestion(opts, 60);
  const f = t.captureCharFrame();
  expect(f).not.toContain("x expand");
  expect(f).toContain("a) option number 0");
  await t.press("x");
  expect(t.model.state.leadOpen).toBeUndefined();
  expect(questionOptions(t.model.current()).map(([k]) => k)).not.toContain("x");
  t.renderer.destroy();
});

test("the ? list shows x", async () => {
  const t = await blockedLead(100);
  t.mockInput.pressKey("?");
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/x\s+full dock text/);
  t.renderer.destroy();
});

test("a build's screenshots are lines under its summary, a click opens the PNG, and they replay from thread.jsonl", async () => {
  const saved: ThreadEvent[] = [];
  const first = createModel();
  first.onThread((_, e) => saved.push(JSON.parse(JSON.stringify(e))));
  const shots = [{ name: "thread folded", size: "130x36", path: "/state/T1/shots/a.png" }, { name: "dock", path: "/state/T1/shots/b.png" }];
  first.addThread("T1", { kind: "move", stage: "build", text: "Moved to build" });
  first.addThread("T1", { kind: "result", stage: "build", role: "implement", text: "Built it.", shots });
  // What thread.jsonl holds, read back by a new Orbit.
  const model = createModel();
  model.setTasks([{ id: "T1", title: "Title T1", stage: "build", status: "working", owned: ["src/tui"] }]);
  model.loadThreads({ T1: saved });
  model.openThread("T1");
  const opened: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} />, { width: 130, height: 40 });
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

test("a folded dock's … is not bold when the ask is cut, and the ask's own words are", async () => {
  const model = createModel({ quiet: false });
  model.upsertTask({ ...base, status: "blocked", failure: { cmd: "bun test", lines: ["boom"] } } as never);
  model.message({ id: "T1-blocked-a", taskId: "T1", stage: "build", from: "Orbit", title: "T1 Add a - blocked, with a very long ask that will not fit in a narrow dock at all", summary: "x" });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 60, height: 40 });
  await settle(t);
  t.mockInput.pressKey("i");
  await settle(t);
  const row = t.captureSpans().lines.find((l) => l.spans.some((s) => s.text.includes("blocked")))!;
  const cut = row.spans.find((s) => s.text.includes("…"))!;
  expect(cut.text).toBe("…");
  expect(cut.attributes & 1).toBe(0);
  const ask = row.spans.find((s) => s.text.includes("blocked"))!;
  expect(ask.attributes & 1).toBe(1);
  t.renderer.destroy();
});

test("opening another thread folds the lead again when you come back", async () => {
  const t = await blockedLead(100);
  t.model.upsertTask({ id: "T4", title: "Other", stage: "build", step: "build", status: "blocked", owned: [], note: LONG_NOTE });
  t.model.message({ id: "T4-blocked-a", taskId: "T4", stage: "build", from: "Orbit", title: "T4 Other - blocked", summary: "x" });
  await t.press("x");
  expect(t.model.state.leadOpen).toBe("T3-blocked-a");
  t.model.openThread("T4");
  expect(t.model.state.leadOpen).toBeUndefined();
  t.model.openThread("T3");
  await settle(t);
  expect(t.captureCharFrame()).toContain("x expand");
  expect(t.captureCharFrame()).not.toContain("x fold");
  t.renderer.destroy();
});

test("+ N more lines counts the rows the expanded Markdown lead shows, not plain wrapped text", async () => {
  const { mdRows, foldedLead } = await import("../src/tui/thread.tsx");
  const { wrapAll } = await import("../src/tui/dock.ts");
  // A code block's fences aren't drawn, so Markdown takes fewer rows than the plain lines.
  const lead = "The **worker** stopped because\nthe build fails in a way it\ncannot fix alone, so it\nneeds a `decision` from you.\n\n```\nbun test\nfailed: 2\n```\n\nBefore it goes on.";
  const width = 78;
  expect(wrapAll(lead, width).length).toBeGreaterThan(mdRows(lead, width).length);
  expect(foldedLead(lead, width).hidden).toBe(mdRows(lead, width).length - 3);

  const model = createModel({ quiet: false });
  model.upsertTask({ id: "T3", title: "Add a", stage: "merge", status: "needs-you", owned: [], pr: "https://github.com/you/repo/pull/222" });
  model.message({ id: "T3-note-a", taskId: "T3", stage: "merge", from: "Orbit", title: "T3 Add a - needs a look", summary: lead });
  model.openThread("T3");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} autonomy={() => "hands-on"} />, { width: width + 2, height: 40 });
  await settle(t);
  const rows = () => t.captureCharFrame().split("\n").map((l) => l.trimEnd());
  const hint = rows().find((l) => l.includes("more lines · x expand"));
  expect(hint).toBeDefined();
  const n = Number(/\+ (\d+) more lines/.exec(hint!)![1]);
  t.mockInput.pressKey("x");
  await settle(t);
  const after = rows();
  const start = after.findLastIndex((l) => l.includes("The worker stopped"));
  const end = after.findIndex((l) => l.includes("x fold"));
  expect(start).toBeGreaterThan(-1);
  expect(end - start).toBe(3 + n);
  t.renderer.destroy();
});

test.each([60, 120])("+ N more lines counts the rows a long code line wraps to at %i columns", async (width) => {
  const lead = "The worker stopped because of this:\n\n```\n" + "bun test --only some/long/path.ts ".repeat(8) + "\n\n日本語 " + "日本語".repeat(30) + "\n```\n\nBefore it goes on.";
  const model = createModel({ quiet: false });
  model.upsertTask({ id: "T3", title: "Add a", stage: "merge", status: "needs-you", owned: [], pr: "https://github.com/you/repo/pull/222" });
  model.message({ id: "T3-note-a", taskId: "T3", stage: "merge", from: "Orbit", title: "T3 Add a - needs a look", summary: lead });
  model.openThread("T3");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} autonomy={() => "hands-on"} />, { width, height: 60 });
  await settle(t);
  const rows = () => t.captureCharFrame().split("\n");
  const n = Number(/\+ (\d+) more lines · x expand/.exec(rows().join("\n"))![1]);
  t.mockInput.pressKey("x");
  await settle(t);
  const start = rows().findLastIndex((l) => l.includes("The worker stopped"));
  const end = rows().findIndex((l) => l.includes("x fold"));
  expect(end - start).toBe(3 + n);
  t.renderer.destroy();
});

test("a speaker's run keeps one heading across the unread marker, and the lines after it keep their bar", async () => {
  const { speakerGroups } = await import("../src/tui/thread.tsx");
  const kinds = ["move", "orchestrator", "new", "orchestrator", "you"];
  const groups = speakerGroups([{ activity: true, items: [0] }, { activity: false, items: [1] }, { activity: false, items: [2] }, { activity: false, items: [3] }, { activity: false, items: [4] }], kinds);
  expect(groups.filter((g) => g.voice === "orchestrator").map((g) => !!g.continued)).toEqual([false, true]);
  expect(groups.filter((g) => g.voice === "you").map((g) => !!g.continued)).toEqual([false]);

  const model = createModel({ quiet: false });
  model.upsertTask({ id: "T3", title: "Add a", stage: "merge", status: "needs-you", owned: [], pr: "https://github.com/you/repo/pull/222" });
  model.addThread("T3", { kind: "move", stage: "build", text: "Moved to build", at: 1 });
  model.addThread("T3", { kind: "say", at: 2, from: "orchestrator", text: "Seen before." });
  model.addThread("T3", { kind: "say", at: 3, from: "orchestrator", text: "Unread after." });
  model.message({ id: "T3-merge-a", taskId: "T3", stage: "merge", from: "Orbit", title: "T3 Add a - PR held for you", summary: "held" });
  // The thread was last open after the first line.
  model.loadSeen({ T3: 2 });
  model.openThread("T3");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} autonomy={() => "hands-on"} />, { width: 100, height: 40 });
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("Seen before.");
  expect(f).toContain("Unread after.");
  expect(f.match(/Orchestrator  \d\d:\d\d/g)).toHaveLength(1);
  t.renderer.destroy();
});

test("chat scroll keys: ctrl+u/d and End when the input is empty, PgUp/PgDn always", async () => {
  const t = await setup(130);
  for (let i = 0; i < 60; i++) t.model.notice("note " + i);
  await settle(t);
  const bottom = still(t.captureCharFrame());
  expect(bottom).toContain("note 59");
  t.mockInput.pressKey("u", { ctrl: true });
  await settle(t);
  const up = still(t.captureCharFrame());
  expect(up).not.toBe(bottom);
  t.mockInput.pressKey("d", { ctrl: true });
  await settle(t);
  expect(still(t.captureCharFrame())).toBe(bottom);
  t.mockInput.pressKey("\x1b[5~");
  await settle(t);
  const page = still(t.captureCharFrame());
  expect(page).not.toContain("note 59");
  // A new message doesn't move a chat scrolled up.
  t.model.notice("note 60");
  await settle(t);
  expect(still(t.captureCharFrame())).toBe(page);
  t.mockInput.pressKey(KeyCodes.END);
  await settle(t);
  expect(still(t.captureCharFrame())).toContain("note 60");
  // PgUp works with text, and leaves the text alone.
  await t.mockInput.typeText("hello");
  t.mockInput.pressKey("\x1b[5~");
  await settle(t);
  expect(still(t.captureCharFrame())).not.toContain("note 60");
  expect(still(t.captureCharFrame())).toContain("hello");
  t.mockInput.pressKey("\x1b[6~");
  await settle(t);
  expect(still(t.captureCharFrame())).toContain("note 60");
  // With text, ctrl+u deletes to line start and the chat stays put.
  t.mockInput.pressKey("\x1b[5~");
  await settle(t);
  const held = still(t.captureCharFrame());
  t.mockInput.pressKey("u", { ctrl: true });
  await settle(t);
  const f = still(t.captureCharFrame());
  expect(f).not.toContain("hello");
  expect(f.split("\n").slice(0, 10)).toEqual(held.split("\n").slice(0, 10));
});

test("resumeLine pads the number so 10+ rows keep their columns", async () => {
  const { resumeLine, when } = await import("../src/tui/resume.ts");
  const c = { acp: "a", at: Date.UTC(2026, 11, 14, 12, 0), first: "hello" };
  const d = when(c.at);
  expect(resumeLine(c, 0, 80, 12)).toBe(` 1. ${d}  hello`);
  expect(resumeLine(c, 9, 80, 12)).toBe(`10. ${d}  hello`);
  expect(resumeLine(c, 0, 80, 9)).toBe(`1. ${d}  hello`);
  expect(resumeLine(c, 0, 80)).toBe(`1. ${d}  hello`);
});

test("one task working in its spec stage counts in no header, and the rule shows no running", async () => {
  const model = createModel({ quiet: false });
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  model.setTasks([{ id: "T1", title: "a", stage: "spec", status: "working", owned: [] }]);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onDecide={() => {}} onReply={() => {}} />, { width: 80, height: 30 });
  await t.renderOnce();
  const f = t.captureCharFrame();
  expect(f.split("\n")[0]).not.toContain("running");
  expect(ruleOf(f)).not.toContain("running");
});

test("a mid-line /word lists only agent commands, and tab completes just that word", async () => {
  const agent = [{ name: "worthwhile-tests", desc: "tests" }, { name: "reload-skill", desc: "x" }];
  expect(slashMatches("please use /wor", agent).map((c) => c.name)).toEqual(["worthwhile-tests"]);
  expect(slashMatches("fix this /reload", agent).map((c) => c.name)).toEqual(["reload-skill"]);
  expect(slashMatches("fix this /reload", []).length).toBe(0);
  expect(slashMatches("a /wor b", agent, 1)).toEqual([]);
  expect(slashMatches("a /wor b", agent, 6).map((c) => c.name)).toEqual(["worthwhile-tests"]);

  const model = createModel();
  model.setCommands(agent);
  const sent: string[] = [];
  const commands: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n) => commands.push(n)} />, { width: 100, height: 24 });
  await t.renderOnce();
  await t.mockInput.typeText("please use /wor");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("/worthwhile-tests");
  expect(f).not.toContain("/reload ");
  t.mockInput.pressTab();
  await settle(t);
  expect(t.captureCharFrame()).toContain("please use /worthwhile-tests");
  await t.mockInput.typeText(" now");
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent).toEqual(["please use /worthwhile-tests now"]);

  await t.mockInput.typeText("fix this /reload");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent[1]).toBe("fix this /reload-skill");
  expect(commands).toEqual([]);
  await t.mockInput.typeText("and /restart");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent[2]).toBe("and /restart");
  expect(commands).toEqual([]);
});

test("a ! shell line's /word isn't completed, and a long paste before a mid-line /word doesn't shift the completion", async () => {
  const agent = [{ name: "readme", desc: "r" }, { name: "worthwhile-tests", desc: "tests" }];
  expect(slashMatches("!ls /", agent)).toEqual([]);
  const model = createModel();
  model.setCommands(agent);
  const sent: string[] = [];
  const ran: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onShell={async (c) => { ran.push(c); return { code: 0, output: "" }; }} />, { width: 100, height: 24 });
  await t.renderOnce();
  await t.mockInput.typeText("!ls /");
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("/readme");
  t.mockInput.pressEnter();
  await settle(t);
  expect(ran).toEqual(["ls /"]);
  expect(sent).toEqual([]);

  const long = Array.from({ length: 12 }, (_, i) => `pasted /wor${i}`).join("\n");
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  await t.mockInput.typeText(" use /wor");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent).toEqual([`${long} use /worthwhile-tests`]);
});

test("two orchestrator replies from different turns don't run together", async () => {
  const { model, renderOnce, captureCharFrame } = await setup(130, 20);
  model.setBusy(true);
  model.stream("...agentMcpServers: false");
  model.setBusy(false);
  model.setBusy(true);
  model.stream("Night. I'll keep the tasks moving");
  await renderOnce();
  await renderOnce();
  const lines = captureCharFrame().split("\n");
  expect(lines.join("\n")).not.toContain("falseNight");
  expect(lines.some((l) => l.includes("Night.") && !l.includes("false"))).toBe(true);
});

// The rail's stage line says "review fixes" while a worker fixes review findings.
import { stageLine } from "../src/tui/panel.tsx";

test("the rail's stage line reads review fixes in a fix round, by the stage's kind", () => {
  const base: Task = { id: "T1", title: "x", stage: "build", status: "working", owned: [] };
  const lifecycle = [
    { name: "spec", kind: "spec" }, { name: "implement", kind: "build" },
    { name: "security", kind: "review" }, { name: "merge", kind: "merge" },
  ] as Task["lifecycle"];
  expect(stageLine({ ...base, lifecycle, step: "security" })).toBe("build · review fixes");
  expect(stageLine({ ...base, step: "review" })).toBe("build · review fixes");
  expect(stageLine({ ...base, lifecycle, step: "implement" })).toBe("build · implement");
  expect(stageLine({ ...base, lifecycle, stage: "review", step: "security" })).toBe("review · security");
  expect(stageLine({ ...base, lifecycle, stage: "review", step: "review" })).toBe("review");
});

for (const [width, height] of [[80, 24], [130, 36]] as const) {
  test("a screenshot line is '  ↗ label' with only the label underlined, and a click opens it at " + width + " columns", async () => {
    const model = createModel();
    const label = "thread folded · 130x36 " + "very long ".repeat(12);
    model.setTasks([{ id: "T1", title: "Title T1", stage: "build", status: "working", owned: [] }]);
    model.addThread("T1", { kind: "move", stage: "build", text: "Moved to build" });
    model.addThread("T1", { kind: "result", stage: "build", role: "implement", text: "Built it.", shots: [{ name: "thread folded", size: "130x36", path: "/s/a.png" }, { name: label, path: "/s/b.png" }] });
    model.openThread("T1");
    const opened: string[] = [];
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} />, { width, height });
    await settle(t);
    const rows = t.captureCharFrame().split("\n");
    const at = rows.findIndex((l) => l.includes("↗ thread folded"));
    expect(rows[at]).toMatch(/^ *↗ thread folded/);
    const spans = t.captureSpans().lines[at]!.spans;
    const link = spans.find((s) => s.text.includes("thread folded"))!;
    expect(link.attributes & TextAttributes.UNDERLINE).toBeTruthy();
    expect(link.text).not.toContain("↗");
    const mark = spans.filter((s) => s.text.includes("↗") || /^ +$/.test(s.text));
    for (const s of mark) expect(s.attributes & TextAttributes.UNDERLINE).toBe(0);
    // A click on the ↗ opens it too.
    await t.mockMouse.click(rows[at]!.indexOf("↗"), at);
    await settle(t);
    expect(opened).toEqual(["/s/a.png"]);
    // The long label is cut with … and never wraps.
    const long = rows.findIndex((l, i) => i > at && l.includes("↗"));
    expect(rows[long]).toContain("…");
    const edge = rows[long]!.indexOf("│");
    const line = edge < 0 ? rows[long]!.trimEnd() : rows[long]!.slice(0, edge).trimEnd();
    expect(line.endsWith("…")).toBe(true);
    expect(Bun.stringWidth(line)).toBeLessThanOrEqual(edge < 0 ? width : Bun.stringWidth(rows[long]!.slice(0, edge)));
    t.renderer.destroy();
  });
}

test("the rail's name is 'T2 (#N)' with only #N underlined, and no row runs past the rail, whatever the status", async () => {
  const model = createModel();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 40 });
  const pr = "https://github.com/o/r/pull/147";
  model.toggleDone();
  for (const status of ["queued", "working", "needs-you", "blocked", "done", "dropped"] as const) {
    model.setTasks([
      { id: "T12345", title: "A prefix far too long for the rail: the rest", stage: "review", status, step: "a step far too long to fit the rail at all", owned: [], pr: pr + "890" },
      { id: "T2", title: "Two: the rest", stage: "review", status, owned: [], pr },
      { id: "T3", title: "Three: the rest", stage: "review", status, owned: [] },
    ] as Task[]);
    await settle(t);
    const rail = t.captureCharFrame().split("\n").map((l) => l.slice(94));
    const row = (id: string) => rail.findIndex((l) => l.includes(id + " "));
    expect(rail[row("T12345")]).toMatch(/ T12345 \(#147890\) A.*… ━/);
    // Titles line up after the longest name.
    expect(rail[row("T2")]).toContain(" T2 (#147) " + " ".repeat(7) + "Two ");
    expect(rail[row("T3")]).toContain(" T3 " + " ".repeat(14) + "Three ");
    // Every track ends at the rail's last column.
    expect(new Set(["T12345", "T2", "T3"].map((id) => Bun.stringWidth(rail[row(id)]!.trimEnd()))).size).toBe(1);
    for (const l of rail) expect(l).not.toContain("↗");
    const spans = t.captureSpans().lines[row("T2")]!.spans;
    expect(spans.filter((s) => s.attributes & TextAttributes.UNDERLINE).map((s) => s.text)).toEqual(["#147"]);
  }
  t.renderer.destroy();
});

test("a merging task's rail line ends in how its PR's checks are going, and no other task's does", async () => {
  const model = createModel();
  const urls: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => urls.push(u)} />, { width: 130, height: 60 });
  const pr = (n: number) => "https://github.com/o/r/pull/" + n;
  const [passed, failed, running] = [{ passed: 5, failed: 0, total: 5 }, { passed: 1, failed: 1, total: 5 }, { passed: 3, failed: 0, total: 5 }];
  const mk = (n: number, status: Task["status"], prChecks?: Task["prChecks"], extra: Partial<Task> = {}): Task => ({ id: "T" + n, title: "Title T" + n, stage: "merge", status, owned: [], pr: pr(n), prChecks, ...extra });
  const line = (n: number) => t.captureCharFrame().split("\n").findIndex((l) => l.slice(96).includes("(#" + n + ")"));
  const textOf = (n: number) => t.captureCharFrame().split("\n")[line(n) + 2]!.slice(96).trim();
  const ask = (n: number, what: string) => model.message({ id: `T${n}-merge`, taskId: "T" + n, stage: "merge", from: "Orbit", title: `T${n} Title T${n} - ${what}`, summary: "", actions: ["approve", "reject"], at: Date.now() });
  try {
    model.setTasks([
      mk(41, "working", passed), mk(42, "working", failed), mk(43, "working", running), mk(44, "working"),
      mk(45, "needs-you", passed), mk(46, "blocked", failed), mk(47, "working", passed, { stage: "build" }), mk(49, "blocked", failed, { halted: true }),
    ]);
    ask(45, "merge held by a rule far too long for the rail");
    ask(46, "blocked");
    await renderUntil(t, () => textOf(41) === "merge · ✓" && textOf(49) === "stopped by the halt");
    expect([41, 42, 43, 44, 46, 47].map(textOf)).toEqual(["merge · ✓", "merge · ✗", "merge · 3/5", "merge", "blocked · ✗", "build"]);
    expect(textOf(45)).toMatch(/^merge held[^\n]*… · ✓$/);
    expect(textOf(49)).toBe("stopped by the halt");
    const span = (n: number, text: string, row = 2) => t.captureSpans().lines[line(n) + row]!.spans.find((s) => s.text.includes(text))!;
    for (const [n, text, fg] of [[41, "✓", stageColour.merge], [42, "✗", colour.blocked], [43, "3/5", colour.dim]] as const) {
      expect(span(n, text).fg.toInts()).toEqual(RGBA.fromHex(fg).toInts());
      expect(span(n, text).attributes & TextAttributes.UNDERLINE).toBe(0);
      expect(span(n, "#" + n, 0).attributes & TextAttributes.UNDERLINE).toBeTruthy();
    }
    // Only the number opens the PR.
    const at = t.captureCharFrame().split("\n")[line(43)]!;
    await t.mockMouse.click(at.indexOf("#43") + 2, line(43));
    expect(urls).toEqual([pr(43)]);
    // The click has the renderer draw by itself, and the screen can't be read until it's done.
    await renderUntil(t, () => textOf(43) === "merge · 3/5");
    await t.mockMouse.click(t.captureCharFrame().split("\n")[line(43) + 2]!.indexOf("3/5"), line(43) + 2);
    await renderUntil(t, () => model.state.thread === "T43");
    expect(urls).toEqual([pr(43)]);
    expect(model.state.thread).toBe("T43");

    // A done task shows none.
    model.toggleDone();
    model.upsertTask(mk(41, "done", passed));
    model.upsertTask(mk(42, "dropped", failed));
    await renderUntil(t, (f) => f.includes("Done  2"));
    expect(line(41)).toBeGreaterThan(-1);
    for (const n of [41, 42]) expect(t.captureCharFrame().split("\n").slice(line(n), line(n) + 2).join("\n")).not.toMatch(/ · [✓✗]/);
    model.toggleDone();

    setIcons({ done: "OK", dropped: "NO", link: "->" });
    model.setTasks([mk(45, "needs-you", passed), mk(43, "working", failed)]);
    await renderUntil(t, () => textOf(43) === "merge · NO");
    expect(textOf(45)).toMatch(/^merge held[^\n]*… · OK$/);
    expect(textOf(43)).toBe("merge · NO");
    expect(Bun.stringWidth(t.captureCharFrame().split("\n")[line(45) + 2]!.slice(96).trimEnd())).toBeLessThanOrEqual(36);
  } finally { setIcons(); t.renderer.destroy(); }
});

test("a click on the rail or the chat history leaves the input focused, and typing lands in it", async () => {
  const t = await setup(130, 40);
  expect(t.model.state.focus).toBe("input");
  const editor = () => t.renderer.currentFocusedEditor;
  // The Needs you heading in the rail, then a row in the chat history.
  await t.mockMouse.click(t.renderer.width - 4, 1);
  await settle(t);
  await t.mockMouse.click(20, 4);
  await settle(t);
  expect(t.model.state.focus).toBe("input");
  expect(t.model.state.screen).toBe("chat");
  t.mockInput.pressKey("h");
  t.mockInput.pressKey("i");
  await settle(t);
  expect(editor()!.plainText).toBe("hi");
});

// T157: leftovers.
import { holdToolTick, toolTickRunning, ActivityLine } from "../src/tui/app.tsx";
import { markLinks } from "../src/tui/tools.ts";
import { icons, setIcons } from "../src/tui/icons.ts";
import { Rail } from "../src/tui/panel.tsx";
import { createSignal } from "solid-js";
import { stageColour } from "../src/tui/theme.ts";

test("markLinks puts ↗ before a link's text and leaves code, images and marked links alone", () => {
  expect(markLinks("see [docs](https://x.y/z) now")).toBe("see ↗ [docs](https://x.y/z) now");
  expect(markLinks("`[a](b)` and [c](d)")).toBe("`[a](b)` and ↗ [c](d)");
  expect(markLinks("![img](a.png)")).toBe("![img](a.png)");
  expect(markLinks("[↗ done](u)")).toBe("[↗ done](u)");
  expect(markLinks("↗ [done](u)")).toBe("↗ [done](u)");
});

test("a Markdown link shows ↗ in the chat and in a thread, and inline code is unchanged", async () => {
  const model = createModel({ quiet: false });
  model.setTasks([{ id: "T1", title: "Title T1", stage: "build", status: "working", owned: [] }]);
  model.addThread("T1", { kind: "say", from: "orchestrator", text: "Thread link [thread docs](https://x.y/t) and `[code](c)`." });
  model.setBusy(true);
  model.stream("Chat link [chat docs](https://x.y/c) and `[code](c)`.");
  model.setBusy(false);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 30 });
  try {
    await settle(t);
    const chat = t.captureCharFrame();
    expect(chat).toContain("↗ chat docs");
    expect(chat).toContain("[code](c)");
    expect(chat).not.toContain("↗ code");
    model.openThread("T1");
    await settle(t);
    const thread = t.captureCharFrame();
    expect(thread).toContain("↗ thread docs");
    expect(thread).toContain("[code](c)");
  } finally { t.renderer.destroy(); }
});

test("the Tasks tab says d shows the done tasks when every task is done and Done is folded", async () => {
  const model = createModel();
  model.setTasks([{ id: "T1", title: "Title T1", stage: "merge", status: "done", owned: [] }]);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 30 });
  try {
    model.openTab("tasks");
    await settle(t);
    const f = t.captureCharFrame();
    expect(f).toContain("d shows the done tasks");
    expect(f).not.toContain("Pick a task");
    // With a task still running, the plain line stays.
    model.setTasks([{ id: "T1", title: "Title T1", stage: "merge", status: "done", owned: [] }, { id: "T2", title: "Title T2", stage: "build", status: "working", owned: [] }]);
    await settle(t);
    expect(t.captureCharFrame()).not.toContain("d shows the done tasks");
  } finally { t.renderer.destroy(); }
});

test("foldSpans keeps ' · ctrl+t' whole when the room before it is under 4 columns", () => {
  const text = (x: ReturnType<typeof foldSpans>) => x.map((s) => s.text).join("");
  const done = [{ title: "Run bun test test/prune.test.ts", status: "completed" }];
  const running = [{ title: "Run bun test test/prune.test.ts", status: "in_progress" }];
  for (const w of [9, 10, 11, 12, 13]) {
    const out = text(foldSpans(done, w));
    expect(out.endsWith(" · ctrl+t")).toBe(true);
    expect(Bun.stringWidth(out)).toBeLessThanOrEqual(w);
  }
  // Running, with room for the status but not the tool: the status goes before the hint does.
  for (const w of [9, 14, 17, 19]) {
    const out = text(foldSpans(running, w));
    expect(out.endsWith(" · ctrl+t")).toBe(true);
    expect(Bun.stringWidth(out)).toBeLessThanOrEqual(w);
  }
});

test("a click on the rail's PR number opens the PR where the name fills the row", async () => {
  const model = createModel();
  const pr = "https://github.com/o/r/pull/147";
  const task = { id: "T2", title: "Title T2", stage: "review", status: "working", step: "a step", owned: [], pr } as Task;
  model.setTasks([task]);
  const opened: string[] = [];
  const t = await testRender(() => <box width={12}><Rail groups={model.taskGroups()} tasks={[task]} asks={{}} showDone={false} width={12} wide={true} onOpen={() => {}} onOpenUrl={(u) => opened.push(u)} /></box>, { width: 12, height: 10 });
  try {
    await settle(t);
    const rows = t.captureCharFrame().split("\n");
    const at = rows.findIndex((l) => l.includes("#147"));
    expect(at).toBeGreaterThan(-1);
    await t.mockMouse.click(rows[at]!.indexOf("#147") + 1, at);
    await settle(t);
    expect(opened).toEqual([pr]);
  } finally { t.renderer.destroy(); }
});

test("no tool-line timer runs for a finished row, and one timer serves every running row", async () => {
  expect(toolTickRunning()).toBe(false);
  const [a, setA] = createSignal<{ kind: "tool"; id: string; title: string; status: string; at: number }>({ kind: "tool", id: "a", title: "Run ls", status: "in_progress", at: 1 });
  const done = { kind: "tool", id: "b", title: "Run pwd", status: "completed", at: 2 } as const;
  const t = await testRender(() => <box flexDirection="column"><ActivityLine item={a() as never} width={40} /><ActivityLine item={a() as never} width={40} /><ActivityLine item={done as never} width={40} /></box>, { width: 40, height: 5 });
  try {
    await settle(t);
    expect(toolTickRunning()).toBe(true);
    setA({ ...a(), status: "completed" });
    await settle(t);
    expect(toolTickRunning()).toBe(false);
  } finally { t.renderer.destroy(); }
  expect(toolTickRunning()).toBe(false);
  const stop = holdToolTick();
  expect(toolTickRunning()).toBe(true);
  stop(); stop();
  expect(toolTickRunning()).toBe(false);
});

test("a rail row in a fix round reads 'build · review fixes' in build's colour", async () => {
  const { stageColour } = await import("../src/tui/theme.ts");
  const model = createModel();
  model.setTasks([{ id: "T3", title: "Title T3", stage: "build", status: "working", step: "review", owned: [] }]);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 30 });
  try {
    await settle(t);
    const rows = t.captureCharFrame().split("\n");
    const at = rows.findIndex((l) => l.includes("build · review fixes"));
    expect(at).toBeGreaterThan(-1);
    const span = t.captureSpans().lines[at]!.spans.find((s) => s.text.includes("build · review fixes"))!;
    expect(span.fg.toInts()).toEqual(RGBA.fromHex(stageColour.build).toInts());
  } finally { t.renderer.destroy(); }
});

// ---- Diff blocks: a ```diff fence draws its lines in colour ----
const DIFF = ["--- a.json", "+++ b.json", "@@ -1,3 +1,3 @@", " {", "-  \"autonomy\": \"balanced\"", "+  \"autonomy\": \"hands-off\"", " }"];
const diffText = "Change it?\n\n```diff\n" + DIFF.join("\n") + "\n```\n\nDone.";

const fgOf = (t: { captureSpans: () => { lines: { spans: { text: string; fg: { toInts: () => number[] } }[] }[] } }, needle: string) =>
  t.captureSpans().lines.flatMap((l) => l.spans).find((x) => x.text.includes(needle))?.fg.toInts();

async function expectDiffColours(t: Awaited<ReturnType<typeof setup>>) {
  const { colour, stageColour } = await import("../src/tui/theme.ts");
  const is = (hex: string) => RGBA.fromHex(hex).toInts();
  expect(fgOf(t, "+  \"autonomy\"")).toEqual(is(stageColour.merge));
  expect(fgOf(t, "-  \"autonomy\"")).toEqual(is(colour.blocked));
  for (const h of ["@@ -1,3", "--- a.json", "+++ b.json"]) expect(fgOf(t, h)).toEqual(is(colour.dim));
  expect(fgOf(t, " }")).toEqual(is(colour.dim));
}

test("a diff block in the chat colours its + and - lines, dims its headers, and leaves context as code", async () => {
  const t = await setup(80, 40);
  t.model.stream(diffText);
  await settle(t);
  expect(t.captureCharFrame()).toContain("│ +  \"autonomy\": \"hands-off\"");
  await expectDiffColours(t);
});

test("a diff block in a task thread is coloured too", async () => {
  const t = await setup(100, 40);
  t.model.addThread("T3", { kind: "say", from: "orchestrator", text: diffText });
  t.model.openThread("T3");
  await settle(t);
  await settle(t);
  await expectDiffColours(t);
});

test("a block with no language or another language stays dim", async () => {
  const { colour } = await import("../src/tui/theme.ts");
  for (const info of ["", "ts"]) {
    const t = await setup(80, 40);
    t.model.stream("Look:\n\n```" + info + "\n+ added\n- removed\n```");
    await settle(t);
    expect(fgOf(t, "+ added")).toEqual(RGBA.fromHex(colour.dim).toInts());
    expect(fgOf(t, "- removed")).toEqual(RGBA.fromHex(colour.dim).toInts());
  }
});

test("a long diff block folds, ctrl+o opens it coloured, and c copies the plain diff", async () => {
  const model = createModel({ quiet: false });
  const copied: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onCopy={(x) => copied.push(x)} />, { width: 100, height: 60 });
  const lines = ["--- a", "+++ b", "@@ -1,9 +1,9 @@", ...Array.from({ length: 5 }, (_, i) => ` ctx${i}`), "-gone", "+came", " tail"];
  model.stream("Diff:\n\n```diff\n" + lines.join("\n") + "\n```");
  await settle(t);
  expect(t.captureCharFrame()).toContain("… 5 more lines · ctrl+o open");
  t.mockInput.pressKey("o", { ctrl: true });
  await settle(t);
  const { colour, stageColour } = await import("../src/tui/theme.ts");
  expect(t.captureCharFrame()).toContain("c copy · esc close");
  expect(fgOf(t, "+came")).toEqual(RGBA.fromHex(stageColour.merge).toInts());
  expect(fgOf(t, "-gone")).toEqual(RGBA.fromHex(colour.blocked).toInts());
  t.mockInput.pressKey("c");
  await settle(t);
  expect(copied).toEqual([lines.join("\n")]);
});

// ---- A plan question's long blocks show as one line ----

/** A write_files diff of a new file, its lines named `tag N`. */
const newFile = (path: string, tag: string, n: number) =>
  "```diff\n" + ["--- /dev/null", "+++ " + path, `@@ -0,0 +1,${n} @@`, ...Array.from({ length: n }, (_, i) => `+${tag} ${i + 1}`)].join("\n") + "\n```";
const writeAsk = (...files: [string, string, number][]) =>
  ["Write these files outside the repo?", ...files.map(([path, tag, n], i) => `${i + 1}. \`${path}\` (new file)\n\n${newFile(path, tag, n)}`)].join("\n\n") + "\na) yes\nb) no";

async function withQuestion(text: string, width = 100, height = 50) {
  const model = createModel({ quiet: false });
  const sent: string[] = [], copied: string[] = [];
  model.setPlan({ id: "plan-question-long", text, at: Date.now() });
  const t = await testRender(() => <App model={model} onSubmit={(x) => { sent.push(x); model.answerPlan(x); }} onCopy={(x) => copied.push(x)} onQuit={() => {}} />, { width, height });
  await settle(t);
  await settle(t);
  return { model, sent, copied, ...t };
}

test("a long new file in a plan question is one line under its path, with yes and no on screen", async () => {
  const text = writeAsk(["/tmp/demo/ai.lua", "row", 118]);
  const t = await withQuestion(text, 100, 30);
  const f = t.captureCharFrame();
  expect(f).toContain("1. /tmp/demo/ai.lua (new file)");
  expect(f).toContain("│ 118 added, 0 removed · ctrl+o open");
  expect(f).not.toContain("row 1");
  expect(f).not.toContain("@@");
  expect(f).toContain("a) yes");
  expect(f).toContain("b) no");
  // Only the drawing collapses: the saved question keeps the whole diff.
  expect(t.model.state.plan!.text).toBe(text);
  t.renderer.destroy();
});

test("a plan question's short config diff stays whole and wraps, and a 20 line block is the last to", async () => {
  const long = "+  \"note\": \"" + "word ".repeat(30) + "end-of-line\"";
  const short = "Change .orbit/workflow.yaml?\n\n```diff\n--- a\n+++ b\n@@ -1 +1 @@\n-  \"note\": \"\"\n" + long + "\n```\na) yes\nb) no";
  const t = await withQuestion(short, 80);
  let f = t.captureCharFrame();
  expect(f).toContain("@@ -1 +1 @@");
  expect(f).toContain("end-of-line");
  expect(f).not.toContain("ctrl+o");
  t.mockInput.pressKey("o", { ctrl: true });
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("esc close");
  t.renderer.destroy();

  for (const n of [20, 21]) {
    const q = await withQuestion("Run this?\n\n```\n" + Array.from({ length: n }, (_, i) => `step-${i}.`).join("\n") + "\n```\na) yes\nb) no");
    f = q.captureCharFrame();
    if (n === 20) { for (let i = 0; i < n; i++) expect(f).toContain(`step-${i}.`); }
    else { expect(f).toContain("21 lines · ctrl+o open"); expect(f).not.toContain("step-"); }
    q.renderer.destroy();
  }
});

test("ctrl+o opens all of a plan question's long blocks, wrapped, c copies them unbroken, and esc goes back", async () => {
  const wide = "+" + "long ".repeat(30) + "the-very-end";
  const second = "```diff\n--- /dev/null\n+++ /tmp/b.lua\n@@ -1,3 +0,30 @@\n--- a lua comment\n" + Array.from({ length: 30 }, (_, i) => `+beta ${i + 1}`).join("\n") + "\n" + wide + "\n```";
  const text = "Write these 2 files outside the repo?\n\n1. `/tmp/a.lua` (new file)\n\n" + newFile("/tmp/a.lua", "alpha", 25) + "\n\n2. `/tmp/b.lua`\n\n" + second + "\na) yes\nb) no";
  const t = await withQuestion(text, 100, 100);
  // The newer chat block doesn't take the key while the question is open.
  t.model.stream("Meanwhile:\n\n" + block("chat", 12));
  await settle(t);
  let f = t.captureCharFrame();
  expect(f).toContain("25 added, 0 removed · ctrl+o open");
  expect(f).toContain("31 added, 1 removed · ctrl+o open");
  expect(f.match(/ctrl\+o open/g)).toHaveLength(2);
  t.mockInput.pressKey("ARROW_DOWN");
  await settle(t);
  expect(t.captureCharFrame()).toContain("› b) no");

  for (const left of [false, true]) {
    if (left) { t.model.setFocus("rail"); await settle(t); }
    t.mockInput.pressKey("o", { ctrl: true });
    await renderUntil(t, (fr) => fr.includes("c copy"));
    f = t.captureCharFrame();
    expect(f).toContain("2 blocks · ");
    expect(f).toContain("1. /tmp/a.lua (new file)");
    expect(f).toContain("+alpha 1");
    expect(f).toContain("+alpha 25");
    expect(f).toContain("2. /tmp/b.lua");
    expect(f).toContain("+beta 30");
    expect(f).toContain("the-very-end");
    t.mockInput.pressEscape();
    await renderUntil(t, (fr) => !fr.includes("c copy"));
    // With the input left the picker marks no row, so go back to see it kept its place.
    t.model.setFocus("input");
    await settle(t);
    expect(t.captureCharFrame()).toContain("› b) no");
  }
  t.mockInput.pressKey("o", { ctrl: true });
  await renderUntil(t, (fr) => fr.includes("c copy"));
  t.mockInput.pressKey("c");
  await settle(t);
  expect(t.copied).toHaveLength(1);
  expect(t.copied[0]).toStartWith("1. /tmp/a.lua (new file)\n--- /dev/null\n+++ /tmp/a.lua\n");
  expect(t.copied[0]).toContain("\n\n2. /tmp/b.lua\n--- /dev/null");
  expect(t.copied[0]!.split("\n")).toContain(wide);
  expect(t.sent).toEqual([]);
  t.renderer.destroy();
});

test("an answered plan question stays collapsed, and names ctrl+o only while the key would open it", async () => {
  const t = await withQuestion(writeAsk(["/tmp/demo/ai.lua", "row", 40]));
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual(["a) yes"]);
  let f = t.captureCharFrame();
  expect(f).toContain("40 added, 0 removed · ctrl+o open");
  expect(f).not.toContain("row 1");
  t.mockInput.pressKey("o", { ctrl: true });
  await renderUntil(t, (fr) => fr.includes("c copy"));
  expect(t.captureCharFrame()).toContain("+row 1");
  t.mockInput.pressEscape();
  await renderUntil(t, (fr) => !fr.includes("c copy"));
  t.model.stream("Newer:\n\n" + block("newer", 12));
  await settle(t);
  f = t.captureCharFrame();
  expect(f).toContain("… 6 more lines · ctrl+o open");
  expect(f).toMatch(/40 added, 0 removed *\n/);
  t.renderer.destroy();
});

test("a plan question's collapsed line names a changed openCode key", () => withKeys({ openCode: "ctrl+e" }, async () => {
  const t = await withQuestion(writeAsk(["/tmp/demo/ai.lua", "row", 40]));
  expect(t.captureCharFrame()).toContain("40 added, 0 removed · ctrl+e open");
  t.mockInput.pressKey("e", { ctrl: true });
  await renderUntil(t, (fr) => fr.includes("c copy"));
  t.renderer.destroy();
}));

/** The chat's rows, as drawn left of the panel, with the notice lines only. */
const chatRows = (f: string, w: number) => f.split("\n").map((l) => l.slice(0, w).trimEnd()).filter((l) => /line \d+/.test(l));

test("the chat stays at the bottom through a resize, and still follows new content", async () => {
  const t = await setup(100, 30);
  for (let i = 0; i < 40; i++) t.model.notice("line " + i + " with enough words to wrap when the terminal gets narrow, so heights change, and a good deal more of them again so it wraps twice");
  await settle(t);
  expect(t.captureCharFrame()).toContain("line 39");
  for (const [w, h] of [[70, 24], [100, 30], [60, 20], [100, 30], [60, 16], [140, 40]] as const) {
    t.renderer.resize(w, h);
    await t.renderOnce();
    expect(t.captureCharFrame()).toContain("line 39");
    await settle(t);
    expect(t.captureCharFrame()).toContain("line 39");
  }
  t.model.notice("after the resizes");
  await settle(t);
  await settle(t);
  expect(t.captureCharFrame()).toContain("after the resizes");
});

test("a chat scrolled up keeps the same line at the top through a resize", async () => {
  const t = await setup(100, 30);
  // Fits one row at 100 columns and wraps at 70, so a resize changes the height of every line.
  const long = " and then a good many more words so this line wraps when narrow";
  for (let i = 0; i < 60; i++) t.model.notice("line " + i + long);
  await settle(t);
  for (let i = 0; i < 4; i++) await t.mockMouse.scroll(20, 5, "up");
  await settle(t);
  // The chat's first row is the one under the tab bar. A notice shows as "· line N ...".
  const top = (f: string) => f.split("\n")[1]!.match(/line (\d+) and then/)?.[1];
  const at = top(t.captureCharFrame());
  expect(at).toBeDefined();
  expect(at).not.toBe("59");
  for (const [w, h] of [[70, 24], [100, 30], [70, 24], [100, 30]] as const) {
    t.renderer.resize(w, h);
    await settle(t);
    await settle(t);
    expect(top(t.captureCharFrame())).toBe(at);
  }
});

test("a chat scrolled up doesn't move for updates you didn't cause", async () => {
  const t = await setup(100, 20);
  for (let i = 0; i < 40; i++) t.model.notice("line " + i);
  await settle(t);
  for (let i = 0; i < 3; i++) await t.mockMouse.scroll(20, 5, "up");
  await settle(t);
  const read = chatRows(t.captureCharFrame(), 64);
  expect(read).not.toEqual([]);
  for (let i = 0; i < 5; i++) {
    t.model.stream("streamed " + i + " ");
    t.model.notice("later notice " + i);
    t.model.tool("x" + i, "ls", "pending");
    t.model.tool("x" + i, "ls", "completed");
    t.model.warn("warn " + i);
    await settle(t);
    expect(chatRows(t.captureCharFrame(), 64)).toEqual(read);
  }
});

test("a chat scrolled up doesn't move as turns, tool calls and the spinner come and go", async () => {
  const t = await setup(100, 20);
  for (let i = 0; i < 12; i++) {
    t.model.setBusy(true);
    t.model.tool("h" + i, "read file " + i, "completed");
    t.model.stream("reply number " + i + " with enough words that it wraps over a couple of rows in a narrow chat view, again and again");
    t.model.setBusy(false);
    t.model.notice("line " + i);
  }
  await settle(t);
  for (let i = 0; i < 5; i++) await t.mockMouse.scroll(20, 5, "up");
  await settle(t);
  const rows = (f: string) => f.split("\n").map((l) => l.slice(0, 64).trimEnd()).filter((l) => /reply number|line \d+/.test(l));
  const read = rows(t.captureCharFrame());
  expect(read).not.toEqual([]);
  for (let i = 0; i < 4; i++) {
    t.model.setBusy(true);
    await settle(t);
    expect(rows(t.captureCharFrame())).toEqual(read);
    t.model.tool("n" + i, "ls", "pending");
    t.model.stream("new reply " + i + " ".repeat(1) + "which is long enough to wrap in the narrow chat view and grow while it streams in");
    t.model.tool("n" + i, "ls", "completed");
    await settle(t);
    expect(rows(t.captureCharFrame())).toEqual(read);
    t.model.setBusy(false);
    t.model.notice("later " + i);
    await settle(t);
    expect(rows(t.captureCharFrame())).toEqual(read);
  }
});

test("a chat scrolled up doesn't move when code blocks and diffs above it are drawn or grow", async () => {
  const t = await setup(100, 24);
  const code = (i: number) => "reply " + i + "\n\n```ts\n" + Array.from({ length: 6 }, (_, j) => "const a" + j + " = " + i + ";").join("\n") + "\n```\n\n```diff\n@@ -1,2 +1,2 @@\n-old " + i + "\n+new " + i + "\n```\n";
  for (let i = 0; i < 8; i++) { t.model.setBusy(true); t.model.stream(code(i)); t.model.setBusy(false); t.model.notice("line " + i); }
  await settle(t);
  for (let i = 0; i < 5; i++) await t.mockMouse.scroll(20, 5, "up");
  await settle(t);
  const rows = (f: string) => f.split("\n").map((l) => l.slice(0, 64).trimEnd());
  const read = rows(t.captureCharFrame());
  for (let i = 0; i < 4; i++) {
    t.model.setBusy(true);
    t.model.stream("new " + i + "\n\n```ts\nlet x = 1;\nlet y = 2;\n```\n");
    await t.renderOnce();
    expect(rows(t.captureCharFrame())).toEqual(read);
    await t.renderOnce();
    expect(rows(t.captureCharFrame())).toEqual(read);
    t.model.setBusy(false);
    await settle(t);
    expect(rows(t.captureCharFrame())).toEqual(read);
  }
});

test("a chat scrolled up with a plan question open stays put when you visit the Tasks tab and come back", async () => {
  const t = await withPlan();
  for (let i = 0; i < 40; i++) t.model.notice("row " + i);
  await settle(t);
  for (let i = 0; i < 4; i++) await t.mockMouse.scroll(20, 5, "up");
  await settle(t);
  const rows = (f: string) => f.split("\n").map((l) => l.slice(0, 64).trimEnd()).filter((l) => l.includes("row "));
  const read = rows(t.captureCharFrame());
  expect(read).not.toEqual([]);
  await toTasks(t);
  t.model.openTab("chat");
  await settle(t);
  await settle(t);
  expect(rows(t.captureCharFrame())).toEqual(read);
});

/** A long chat of turns whose every word names its turn, so any row says which line it's part of. It wraps differently at each width. */
async function longApp(width: number, choice: RailChoice = {}, turns = 60, words = 40) {
  const t = await railApp(width, choice);
  for (let i = 0; i < turns; i++) {
    t.model.say("ask" + i);
    t.model.setBusy(true);
    t.model.stream(Array.from({ length: words }, (_, j) => "m" + i + "w" + (j % 10)).join(" "));
    t.model.setBusy(false);
  }
  await settle(t);
  /** The first line of the chat in view: "ask12" or "m12". */
  const top = () => t.captureCharFrame().split("\n").slice(1).map((l) => l.match(/\b(ask\d+|m\d+)(?:w\d)?\b/)?.[1]).find(Boolean);
  const up = async (n: number) => { for (let i = 0; i < n; i++) await t.mockMouse.scroll(20, 8, "up"); await settle(t); await settle(t); };
  const go = async (tab: "chat" | "tasks" | "orbit") => { t.model.openTab(tab); await settle(t); await settle(t); };
  return { ...t, top, up, go };
}

/** The chat's rows after each of the next frames, joined, so a view that moves by itself shows as more than one. */
async function framesOf(t: { renderOnce(): Promise<void>; captureCharFrame(): string }, n = 4) {
  const seen = new Set<string>();
  for (let i = 0; i < n; i++) { await t.renderOnce(); seen.add(t.captureCharFrame().split("\n").slice(1, 20).map((l) => l.trimEnd()).join("\n")); await Bun.sleep(2); }
  return seen;
}

test("after a resize, reading back over turns not drawn at the new width doesn't jump", async () => {
  for (const [from, to] of [[130, 80], [80, 130]] as const) {
    const t = await railApp(from, { wide: false });
    // One word longer than the chat is wide fills each row, so the estimate is exact at the width it's made for.
    for (let i = 0; i < 60; i++) { t.model.say(("m" + i + "-").repeat(80).slice(0, 300)); t.model.notice("n" + i); }
    await settle(t);
    for (let i = 0; i < 8; i++) await t.mockMouse.scroll(20, 8, "up");
    await settle(t);
    t.resize(to, 30);
    await settle(t);
    await settle(t);
    for (let i = 0; i < 25; i++) {
      await t.mockMouse.scroll(20, 8, "up");
      expect((await framesOf(t)).size).toBe(1);
    }
  }
});

test("a chat scrolled up into a long message keeps that message at the top through a resize", async () => {
  const t = await longApp(100, {}, 40, 150);
  for (const n of [6, 3]) {
    await t.up(n);
    const at = t.top();
    for (const w of [150, 100, 70, 100]) {
      t.resize(w, 30);
      await settle(t);
      await settle(t);
      expect(t.top()).toBe(at);
    }
  }
});

test("a chat scrolled up is on the same line after Tasks, whatever width it comes back at", async () => {
  const t = await longApp(130);
  for (const n of [6, 25, 13]) {
    await t.up(n);
    const at = t.top();
    // ctrl+r on Tasks hides the rail, then shows it.
    for (let i = 0; i < 2; i++) {
      await t.go("tasks");
      await t.press();
      await t.go("chat");
      expect(t.top()).toBe(at);
    }
    for (const w of [170, 130]) {
      await t.go("tasks");
      t.resize(w, 30);
      await settle(t);
      await t.go("chat");
      expect(t.top()).toBe(at);
    }
  }
});

test("a chat left at the bottom is still there after Tasks, whatever width it comes back at", async () => {
  const t = await longApp(130);
  for (let i = 0; i < 2; i++) {
    await t.go("tasks");
    await t.press();
    t.model.notice("said while away " + i);
    await t.go("chat");
    expect(t.captureCharFrame()).toContain("said while away " + i);
  }
  t.model.notice("said after");
  await settle(t);
  expect(t.captureCharFrame()).toContain("said after");
});

test("a chat scrolled up doesn't move for a visit to Orbit with the task panel shown, and isn't anchored for it", async () => {
  const t = await longApp(130);
  expect(t.shown()).toBe(true);
  const anchor = spyOn(ScrollBoxRenderable.prototype, "anchor");
  onTestFinished(() => anchor.mockRestore());
  for (const n of [6, 25]) {
    await t.up(n);
    const before = still(t.captureCharFrame());
    await t.go("orbit");
    await t.go("chat");
    expect(still(t.captureCharFrame())).toBe(before);
  }
  expect(anchor).not.toHaveBeenCalled();
  const at = t.top();
  await t.go("orbit");
  t.resize(170, 30);
  await settle(t);
  await t.go("chat");
  expect(t.top()).toBe(at);
});

test("a message sent from Orbit takes a chat scrolled up back to the bottom", async () => {
  const t = await longApp(130);
  await t.up(13);
  await t.go("orbit");
  t.model.say("sent from orbit");
  await t.go("chat");
  expect(t.captureCharFrame()).toContain("sent from orbit");
});

test("a chat scrolled up keeps its line when the terminal gets too small to draw and grows again", async () => {
  const t = await longApp(130);
  await t.up(13);
  const at = t.top();
  t.resize(50, 10);
  await settle(t);
  t.resize(130, 30);
  await settle(t);
  await settle(t);
  expect(t.top()).toBe(at);
});

test("a chat left at the bottom with a plan question open comes back at the bottom", async () => {
  const t = await withPlan();
  for (let i = 0; i < 40; i++) t.model.notice("row " + i);
  await settle(t);
  for (let i = 0; i < 40; i++) await t.mockMouse.scroll(20, 5, "down");
  await settle(t);
  expect(t.captureCharFrame()).toContain("row 39");
  for (const tab of ["tasks", "orbit"] as const) {
    t.model.openTab(tab);
    await settle(t);
    t.model.openTab("chat");
    await settle(t);
    await settle(t);
    expect(t.captureCharFrame()).toContain("row 39");
  }
});

/** A plan question with chat after it, on real colours, so what's drawn over the chat covers it. */
async function pinnable(o: { width?: number; height?: number; text?: string; before?: number; after?: number } = {}) {
  const { colour, setColour } = await import("../src/tui/theme.ts");
  const was = { text: colour.text, background: colour.background };
  setColour({ text: "#ffffff", background: "#000000" });
  onTestFinished(() => setColour(was));
  const model = createModel();
  // Turns with code blocks, whose drawn height isn't what's guessed before they're mounted.
  const talk = (name: string, n: number) => { for (let i = 0; i < n; i++) { model.say(name + " " + i + "."); model.stream("Reply\n\n```ts\nlet x = 1;\n```\n\n- one\n- two\n"); } };
  talk("before", o.before ?? 0);
  model.setPlan({ id: "plan-question-a", text: o.text ?? planText, at: Date.now() });
  const sent: string[] = [];
  const width = o.width ?? 130;
  const t = await testRender(() => <App model={model} onSubmit={(text) => { sent.push(text); model.answerPlan(text); }} onQuit={() => {}} />, { width, height: o.height ?? 30 });
  onTestFinished(() => t.renderer.destroy());
  await settle(t);
  talk("after", o.after ?? 20);
  await settle(t);
  const find = (node: any): any => (node instanceof ScrollBoxRenderable ? node : node.getChildren().map(find).find(Boolean));
  const box = find(t.renderer.root);
  const chatRows = () => t.captureCharFrame().split("\n").slice(1).map((l) => (width >= 126 ? l.slice(0, width - 37) : l).trimEnd());
  const settled = async () => { await settle(t); await settle(t); };
  const scrollTo = async (top: number) => { box.scrollTo(top); await settled(); };
  const click = async (button: 0 | 1 | 2 = MouseButtons.LEFT) => { await t.mockMouse.click(10, 1, button); await settled(); };
  return { ...t, model, sent, box, chatRows, pin: () => chatRows()[0]!, settled, scrollTo, click };
}
const PIN = " ◆ Ship export as one feature? I recommend a.";

test("a plan question scrolled out of view is one line at the top of the chat, cut to fit", async () => {
  const long = "Ship **export** as `one` feature, " + "with every format it needs ".repeat(8) + "?\n\n```diff\n+ a line\n```\na) one feature\nb) two features";
  for (const width of [80, 130]) {
    const t = await pinnable({ width });
    await t.scrollTo(Infinity);
    expect(t.pin()).toBe(PIN);
    expect(t.chatRows()[1]).not.toContain("a) one feature");
    const line = t.captureSpans().lines[1]!.spans.find((x) => x.text.includes("◆"))!;
    expect(line.fg.equals(RGBA.fromHex(colour.needsYou))).toBe(true);

    const cut = await pinnable({ width, text: long });
    await cut.scrollTo(Infinity);
    expect(cut.pin()).toMatch(/^ ◆ Ship export as one feature, with every .*…$/);
    expect(Bun.stringWidth(cut.pin())).toBeLessThanOrEqual((width >= 126 ? width - 36 : width) - 1);
    expect(cut.chatRows()[1]).not.toContain("format it needs");
  }
});

test("the pin comes and goes at the question's edge, and moves no chat line", async () => {
  const t = await pinnable({ before: 20 });
  await t.scrollTo(Infinity);
  await t.click();
  const block = () => t.box.findDescendantById("plan-question");
  const top = t.box.scrollTop + block().y - t.box.viewport.y;
  const end = top + block().height;
  const view = t.box.viewport.height;
  // Its last row is the chat's top row, then its first row is the chat's last.
  await t.scrollTo(end - 1);
  expect(t.pin()).not.toContain("◆");
  expect(t.pin()).toContain("Write your own…");
  const seen = t.chatRows();
  await t.scrollTo(end);
  expect(t.pin()).toBe(PIN);
  // One row on, and no line moved by more than that.
  expect(t.chatRows().slice(1, view - 1)).toEqual(seen.slice(2, view));
  // It stays the same however many frames are drawn.
  const frame = t.captureCharFrame();
  for (let i = 0; i < 5; i++) { await t.renderOnce(); expect(t.captureCharFrame()).toBe(frame); }
  await t.scrollTo(top - view + 1);
  expect(t.pin()).not.toContain("◆");
  expect(t.chatRows()[view - 1]).toContain("◆ Plan question");
  await t.scrollTo(top - view);
  expect(t.pin()).toBe(PIN);
});

test("the wheel scrolls the chat over the pin, and a page keeps the line the pin covers", async () => {
  const t = await pinnable();
  await t.scrollTo(Infinity);
  const from = t.box.scrollTop;
  await t.mockMouse.scroll(10, 1, "up");
  await t.settled();
  expect(t.box.scrollTop).toBeLessThan(from);
  const page = async (key: string) => { t.mockInput.pressKey(key); await t.settled(); };
  // Once there and back, so every height on the way is measured.
  await page("\x1b[5~");
  await page("\x1b[6~");
  const top = t.box.scrollTop;
  await page("\x1b[5~");
  expect(top - t.box.scrollTop).toBe(t.box.viewport.height - 1);
});

for (const width of [80, 130]) {
  test(`a click on the pin goes to the question, near or far, and the picker answers it (${width} columns)`, async () => {
    for (const after of [4, 60]) {
      const t = await pinnable({ width, before: 60, after });
      await t.scrollTo(Infinity);
      // Far away it isn't drawn at all.
      if (after === 60) expect(t.box.findDescendantById("plan-question")).toBeUndefined();
      t.mockInput.pressEscape();
      await t.settled();
      expect(t.model.typing()).toBe(false);
      await t.click(MouseButtons.RIGHT);
      expect(t.pin()).toBe(PIN);
      await t.click();
      expect(t.pin()).toContain("◆ Plan question");
      for (const row of ["a) one feature", "b) two features", "Write your own…"]) expect(t.chatRows().join("\n")).toContain(row);
      expect(t.model.typing()).toBe(true);
      // Later output leaves it there.
      t.model.stream("More output\n\n".repeat(20));
      await t.settled();
      expect(t.pin()).toContain("◆ Plan question");
      t.mockInput.pressArrow("down");
      await t.settled();
      t.mockInput.pressEnter();
      await t.settled();
      expect(t.sent).toEqual(["b) two features"]);
      expect(t.captureCharFrame()).not.toContain("◆ Ship export");
    }
  });
}

test("a click on the pin works from above the question, and after you've chatted past it", async () => {
  const t = await pinnable({ before: 60, after: 0 });
  t.model.say("something else");
  await t.settled();
  await t.scrollTo(0);
  expect(t.pin()).toBe(PIN);
  await t.click();
  expect(t.chatRows().join("\n")).toContain("Write your own…");
  t.model.stream("More output\n\n".repeat(40));
  await t.settled();
  expect(t.chatRows().join("\n")).toContain("Write your own…");
});

test("a click on the pin shows the options of a question taller than the chat, and keeps a draft", async () => {
  const t = await pinnable({ height: 24, text: "Ship it?\n\n" + Array.from({ length: 30 }, (_, i) => "Point " + i + ".").join("\n\n") + "\n\na) yes\nb) no" });
  await t.scrollTo(Infinity);
  await t.mockInput.typeText("a draft");
  await t.settled();
  await t.click();
  for (const row of ["a) yes", "b) no", "Write your own…"]) expect(t.chatRows().join("\n")).toContain(row);
  expect(t.pin()).not.toContain("◆");
  expect(t.captureCharFrame()).toContain("a draft");
  expect(t.sent).toEqual([]);
});

test("a plan question with no options is pinned, and a click goes to it to type the answer", async () => {
  const t = await pinnable({ text: "What should export be called?", before: 40, after: 40 });
  await t.scrollTo(Infinity);
  expect(t.pin()).toBe(" ◆ What should export be called?");
  t.mockInput.pressEscape();
  await t.settled();
  await t.click();
  expect(t.pin()).toContain("◆ Plan question");
  await t.mockInput.typeText("Dump");
  t.mockInput.pressEnter();
  await t.settled();
  expect(t.sent).toEqual(["Dump"]);
});

test("the pin goes when the question is answered or closed, and never shows on Tasks or Orbit", async () => {
  for (const end of ["answered", "closed"]) {
    const t = await pinnable();
    await t.scrollTo(Infinity);
    expect(t.pin()).toBe(PIN);
    for (const tab of ["tasks", "orbit"] as const) {
      t.model.openTab(tab);
      await t.settled();
      expect(t.captureCharFrame()).not.toContain("Ship export");
      t.model.openTab("chat");
      await t.settled();
      expect(t.pin()).toBe(PIN);
    }
    if (end === "answered") t.model.answerPlan("a");
    else t.model.closePlan();
    await t.settled();
    expect(t.captureCharFrame()).not.toContain("◆ Ship export");
  }
});

test("a held PR offers w, which opens its walkthrough in the thread's place until w or esc", async () => {
  const t = await setup(130, 40);
  t.model.openThread("T9");
  await renderUntil(t, (f) => f.includes("w walkthrough"));
  const thread = t.captureCharFrame();
  expect(thread).toContain("w walkthrough");
  expect(thread).not.toContain("Keep shared docs out of the overlap check");
  t.mockInput.pressKey("w");
  // The walkthrough's last line, with the dock gone.
  await renderUntil(t, (f) => f.includes("src/tui/spinner.tsx") && !f.includes("┃"));
  const open = t.captureCharFrame();
  const at = ["1. Say why a task waits", "A queued task sat in the list", "src/engine/queue.ts", "return tasks.find", "for (const t of tasks) {", "2. Keep shared docs out of the overlap check", "3. Show the reason in the task list", "src/tui/spinner.tsx"].map((x) => open.indexOf(x));
  expect(at.every((x) => x >= 0)).toBe(true);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  // The dock and the thread are gone.
  expect(open).not.toContain("┃");
  expect(open).not.toMatch(BRIEF);
  t.mockInput.pressKey("w");
  await renderUntil(t, (f) => !t.model.state.walkOpen && !f.includes("Keep shared docs out"));
  expect(t.model.state.walkOpen).toBe(false);
  t.mockInput.pressKey("w");
  await renderUntil(t, (f) => f.includes("Keep shared docs out"));
  // A lone esc counts only once the terminal has had time to send the rest of a longer key.
  t.mockInput.pressEscape();
  await renderUntil(t, (f) => !t.model.state.walkOpen && !f.includes("Keep shared docs out"));
  expect(t.model.state.walkOpen).toBe(false);
  expect(t.captureCharFrame()).not.toContain("Keep shared docs out");
});

test("w does nothing with no walkthrough, and the view closes when the PR stops being held", async () => {
  const t = await setup(130, 40);
  t.model.openThread("T3");
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("w walkthrough");
  t.mockInput.pressKey("w");
  await settle(t);
  expect(t.model.state.walkOpen).toBe(false);
  t.model.openThread("T9");
  await settle(t);
  t.mockInput.pressKey("w");
  await settle(t);
  t.model.upsertTask({ ...t.model.state.tasks.find((x) => x.id === "T9")!, status: "working", walkthrough: undefined });
  await settle(t);
  expect(t.model.state.walkOpen).toBe(false);
  expect(t.captureCharFrame()).not.toContain("w walkthrough");
});

test("a walkthrough's removed -- line is red and its added ++ line green, not dim like a file header", async () => {
  const { colour, stageColour, mix, useMode } = await import("../src/tui/theme.ts");
  useMode("dark");
  const t = await setup(130, 40);
  const task = t.model.state.tasks.find((x) => x.id === "T9")!;
  t.model.upsertTask({ ...task, walkthrough: [{ title: "Count", why: "Up.", blocks: [{ path: "a.sql", lines: ["--- old comment", "+++i;"] }] }] });
  t.model.openThread("T9");
  await settle(t);
  t.mockInput.pressKey("w");
  await settle(t);
  // The sign and the row's background carry the colour. The code is in the text colour, as this type has no parser.
  const spans = (text: string) => t.captureSpans().lines.find((l) => l.spans.map((x) => x.text).join("").includes(text))!.spans;
  for (const [line, tone] of [["--- old comment", colour.blocked], ["+++i;", stageColour.merge]] as const) {
    const sign = spans(line).find((x) => x.text.endsWith("│ " + line[0]))!;
    expect(sign.fg.toInts()).toEqual(RGBA.fromHex(tone).toInts());
    expect(sign.bg.toInts()).toEqual(RGBA.fromHex(mix(colour.background!, tone, 0.18)).toInts());
    expect(spans(line).find((x) => x.text.includes(line.slice(1)))!.fg.toInts()).toEqual(RGBA.fromHex(colour.text!).toInts());
  }
});

/** The walkthrough of T9 with these blocks, open, and a wait until its syntax colours are in. */
async function walkthroughWith(blocks: { path: string; lines: string[]; numbers?: number[] }[], coloured: string) {
  const { useMode, syntaxColour } = await import("../src/tui/theme.ts");
  useMode("dark");
  const t = await setup(130, 40);
  t.model.upsertTask({ ...t.model.state.tasks.find((x) => x.id === "T9")!, walkthrough: [{ title: "Change", why: "Why.", blocks }] });
  t.model.openThread("T9");
  await settle(t);
  t.mockInput.pressKey("w");
  const spans = () => t.captureSpans().lines.flatMap((l) => l.spans);
  // A string and an added line's sign are the same green, so a capture can join the two.
  const find = (text: string) => spans().find((x) => x.text === text) ?? spans().find((x) => x.text.endsWith("+" + text));
  const is = (text: string, group: string) => String(find(text)?.fg.toInts()) === String(RGBA.fromHex(syntaxColour[group]!).toInts());
  for (let i = 0; i < 100 && !is(coloured, "keyword") && !is(coloured, "string"); i++) { await Bun.sleep(50); await settle(t); }
  await settle(t);
  return { ...t, find, is, rows: () => t.captureCharFrame().split("\n").map((l) => l.trimEnd()) };
}

test("a walkthrough's diff has line numbers, full-width backgrounds, syntax colours and the changed words", async () => {
  const { colour, stageColour, mix, readable } = await import("../src/tui/theme.ts");
  const t = await walkthroughWith([{ path: "a.ts", lines: [" const a = 1;", "-const total = count(first);", "+const total = count(second);"], numbers: [8, 9, 120] }], "const");
  expect(t.is("const", "keyword")).toBe(true);
  const rows = t.rows().filter((r) => r.includes("const")).map((r) => r.slice(r.indexOf("│ ")));
  expect(rows.map((r) => r.slice(0, 7))).toEqual(["│   8  ", "│   9 -", "│ 120 +"]);
  const bg = (hex: string) => String(RGBA.fromHex(hex).toInts());
  for (const [word, tone] of [["first", colour.blocked], ["second", stageColour.merge]] as const) {
    const strong = mix(colour.background!, tone, 0.45);
    expect(String(t.find(word)!.bg.toInts())).toBe(bg(strong));
    expect(String(t.find(word)!.fg.toInts())).toBe(bg(readable(colour.text!, strong)));
    // The rest of the line, to the diff's last column, is the lighter tint.
    const line = t.captureSpans().lines.find((l) => l.spans.some((s) => s.text === word))!.spans;
    const tinted = line.filter((s) => String(s.bg.toInts()) === bg(mix(colour.background!, tone, 0.18)));
    expect(tinted.some((s) => s.text.includes("count"))).toBe(true);
    expect(tinted.at(-1)!.text.length).toBeGreaterThan(30);
  }
});

for (const [path, line, keyword] of [
  ["a.tsx", "const a = <b>x</b>;", "const"], ["a.js", "const a = 1;", "const"],
  ["a.zig", "const a = 1;", "const"],
  // Markdown colours the code fenced inside it.
  ["a.md", "```ts\nconst a = 1;\n```", "const"],
] as const) {
  test(`a walkthrough's ${path} diff has syntax colours`, async () => {
    const t = await walkthroughWith([{ path, lines: line.split("\n").map((l) => "+" + l) }], keyword);
    expect(t.is(keyword, "keyword")).toBe(true);
    // A walkthrough saved before lines had numbers draws with everything else.
    expect(t.rows().some((r) => r.includes("│ +" + line.split("\n")[0]))).toBe(true);
  });
}

test("a changed word keeps a contrast of 4.5 on its tint, a string on an added line included, in light and dark", async () => {
  const { colour, contrast, usePalette, syntaxColour, stageColour } = await import("../src/tui/theme.ts");
  const before = { colour: { ...colour }, syntax: { ...syntaxColour }, stage: { ...stageColour } };
  const { setColour, setSyntaxColour, setStageColour } = await import("../src/tui/theme.ts");
  onTestFinished(() => { setColour(before.colour); setSyntaxColour(before.syntax); setStageColour(before.stage); });
  const t = await walkthroughWith([{ path: "a.ts", lines: ["-const total = count('first');", "+const total = count('second');"] }], "const");
  const palette = (red: string, green: string) => Array.from({ length: 16 }, (_, i) => (i === 1 ? red : i === 2 ? green : null));
  const hex = (c: { toInts(): number[] }) => "#" + c.toInts().slice(0, 3).map((n) => n.toString(16).padStart(2, "0")).join("");
  // One Light, then One Dark.
  for (const [red, green, fg, bg] of [["#e45649", "#50a14f", "#383a42", "#fafafa"], ["#e06c75", "#98c379", "#abb2bf", "#282c34"]] as const) {
    usePalette(palette(red, green), fg, bg);
    await settle(t);
    for (const word of ["first", "second"]) expect(contrast(hex(t.find(word)!.fg), hex(t.find(word)!.bg))).toBeGreaterThanOrEqual(4.5);
  }
});

test("with downloads off, a walkthrough's Lua and Python diffs have everything but syntax colours, and make no request", async () => {
  const request = spyOn(globalThis, "fetch");
  onTestFinished(() => { request.mockRestore(); });
  const { colour, stageColour, mix, useMode } = await import("../src/tui/theme.ts");
  useMode("dark");
  const t = await setup(130, 40);
  const blocks = [{ path: "a.lua", lines: ["+local a = 1"], numbers: [7] }, { path: "a.py", lines: ["+def f(): pass"], numbers: [9] }];
  t.model.upsertTask({ ...t.model.state.tasks.find((x) => x.id === "T9")!, walkthrough: [{ title: "Change", why: "Why.", blocks }] });
  t.model.openThread("T9");
  await settle(t);
  t.mockInput.pressKey("w");
  await settle(t);
  for (const [number, code] of [["7", "local a = 1"], ["9", "def f(): pass"]] as const) {
    const line = t.captureSpans().lines.find((l) => l.spans.map((s) => s.text).join("").includes(`│ ${number} +${code}`))!.spans;
    const drawn = line.find((s) => s.text.includes(code))!;
    expect(drawn.fg.toInts()).toEqual(RGBA.fromHex(colour.text!).toInts());
    expect(drawn.bg.toInts()).toEqual(RGBA.fromHex(mix(colour.background!, stageColour.merge, 0.18)).toInts());
  }
  expect(request).not.toHaveBeenCalled();
});

/**
 * Turns parser downloads on, with a fake network that answers once `answer` is called. JavaScript's parser, which
 * OpenTUI ships, stands in for Python's, so the code in these tests is read as JavaScript.
 */
async function fakeDownloads(status = 200) {
  const assets = join(import.meta.resolve("@opentui/core").replace("file://", ""), "../assets/javascript");
  const wasm = await readFile(join(assets, "tree-sitter-javascript.wasm")), query = await readFile(join(assets, "highlights.scm"));
  const sum = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
  const root = await mkdtemp(join(tmpdir(), "orbit-parsers-"));
  const client = new TreeSitterClient({ dataPath: join(root, "data") });
  const gate = Promise.withResolvers<void>();
  const urls: string[] = [];
  const parsers = createParsers(join(root, "_assets"), {
    list: { python: { repo: "o/tree-sitter-python", tag: "v1", wasm: sum(wasm), highlights: sum(query) } },
    fetch: (async (url: string) => { urls.push(url); await gate.promise; return new Response(url.endsWith(".wasm") ? wasm : query, { status }); }) as unknown as typeof fetch,
    client: () => client,
  });
  setParsers(parsers);
  onTestFinished(async () => { setParsers(undefined); await client.destroy(); });
  return { urls, answer: () => gate.resolve(), done: () => parsers("python") };
}

/** The foreground of the first span with this text. */
const inkOf = (t: Pick<Setup, "captureSpans">, text: string) => String(t.captureSpans().lines.flatMap((l) => l.spans).find((s) => s.text.includes(text))?.fg.toInts());

async function openWalkthrough(t: Setup, blocks: { path: string; lines: string[]; numbers?: number[] }[]) {
  t.model.upsertTask({ ...t.model.state.tasks.find((x) => x.id === "T9")!, walkthrough: [{ title: "Change", why: "Why.", blocks }] });
  t.model.openThread("T9");
  await settle(t);
  t.mockInput.pressKey("w");
  await settle(t);
}

test("an open diff gains its syntax colours when its parser is ready, with no key press, from one download", async () => {
  const { syntaxColour, useMode } = await import("../src/tui/theme.ts");
  useMode("dark");
  const net = await fakeDownloads();
  const t = await setup(130, 40);
  await openWalkthrough(t, [{ path: "arrives.py", lines: ["+return first"], numbers: [1] }, { path: "too.py", lines: ["+return second"], numbers: [1] }]);
  const text = String(RGBA.fromHex(colour.text!).toInts()), keyword = String(RGBA.fromHex(syntaxColour.keyword!).toInts());
  // Both files are asked for only after some file work of the parsers' own.
  await renderUntil(t, (f) => f.includes("+return first") && net.urls.length === 2);
  expect(inkOf(t, "return first")).toBe(text);
  expect(net.urls).toHaveLength(2);
  net.answer();
  // Only rendering from here on: no key is pressed.
  const inks = () => t.captureSpans().lines.flatMap((l) => l.spans).filter((s) => s.text.trim() === "return").map((s) => String(s.fg.toInts()));
  await renderUntil(t, () => inks().length === 2);
  expect(inks()).toEqual([keyword, keyword]);
  expect(net.urls).toHaveLength(2);
});

test("a failed parser download leaves the diff as it was and shows nothing", async () => {
  const net = await fakeDownloads(500);
  const t = await setup(130, 40);
  await openWalkthrough(t, [{ path: "fails.py", lines: ["+return third"], numbers: [1] }]);
  const spans = () => JSON.stringify(t.captureSpans().lines.filter((l) => l.spans.some((s) => s.text.includes("return third"))));
  const before = { frame: still(t.captureCharFrame()), spans: spans() };
  net.answer();
  expect(await net.done()).toBeUndefined();
  await settle(t);
  expect(still(t.captureCharFrame())).toBe(before.frame);
  expect(spans()).toBe(before.spans);
});

test("a fenced Python block in the chat gains its colours when Python's parser is downloaded, and nothing else moves", async () => {
  const { syntaxColour, useMode } = await import("../src/tui/theme.ts");
  useMode("dark");
  const net = await fakeDownloads();
  const model = createModel();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 30 });
  // py and python are one language, so one download colours both. foo has no parser.
  model.say("Mine:\n\n```py\nreturn mine\n```");
  model.stream("Here:\n\n```python\nreturn chat\n```\n\n```foo\nreturn unknown\n```\n\nEnd.");
  await renderUntil(t, (f) => f.includes("return chat") && f.includes("End."));
  await settle(t);
  const before = still(t.captureCharFrame());
  const dim = String(RGBA.fromHex(colour.dim).toInts()), keyword = String(RGBA.fromHex(syntaxColour.keyword!).toInts());
  for (const code of ["return mine", "return chat", "return unknown"]) expect(inkOf(t, code)).toBe(dim);
  net.answer();
  await renderUntil(t, () => codeInk(t, "return mine", "return") === keyword && codeInk(t, "return chat", "return") === keyword);
  expect(codeInk(t, "return chat", "chat")).toBe(String(RGBA.fromHex(colour.text!).toInts()));
  expect(inkOf(t, "return unknown")).toBe(dim);
  expect(still(t.captureCharFrame())).toBe(before);
  expect(net.urls).toHaveLength(2);
  // The client the chat's markdown uses never got the parser.
  expect((await getTreeSitterClient().highlightOnce("return 1", "python")).highlights).toBeUndefined();
});

test("a fenced block whose parser fails to download stays dim", async () => {
  const net = await fakeDownloads(500);
  const model = createModel();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 100, height: 30 });
  model.say("```python\nreturn failed\n```");
  await renderUntil(t, (f) => f.includes("return failed"));
  net.answer();
  expect(await net.done()).toBeUndefined();
  await Bun.sleep(20);
  await settle(t);
  expect(inkOf(t, "return failed")).toBe(String(RGBA.fromHex(colour.dim).toInts()));
});

// ---- Fenced code in the chat: your messages and agents' replies ----

type Spans = Pick<Setup, "captureSpans">;
/** The colour of `word` in the first line that holds `line`. Neighbours in one colour are one span, so it's looked up by column. */
function codeInk(t: Spans, line: string, word: string): string | undefined {
  for (const l of t.captureSpans().lines) {
    const text = l.spans.map((s) => s.text).join("");
    const from = text.indexOf(line);
    if (from < 0) continue;
    let at = text.indexOf(word, from);
    for (const s of l.spans) { if (at < s.text.length) return String(s.fg.toInts()); at -= s.text.length; }
  }
  return undefined;
}
const hexInk = (hex: string) => String(RGBA.fromHex(hex).toInts());

/** A chat of its own, in dark colours, with what it copied and sent, and the code the shared highlighter was given. */
async function codeChat(width = 100, height = 60) {
  const theme = await import("../src/tui/theme.ts");
  theme.useMode("dark");
  const spy = spyOn(getTreeSitterClient(), "highlightOnce");
  onTestFinished(() => { spy.mockRestore(); });
  const model = createModel({ quiet: false });
  const copied: string[] = [], sent: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => { sent.push(x); model.say(x); }} onQuit={() => {}} onCopy={(x) => copied.push(x)} />, { width, height });
  const rows = () => still(t.captureCharFrame()).split("\n").map((l) => l.trimEnd());
  const keyword = hexInk(theme.syntaxColour.keyword!);
  return { ...t, model, copied, sent, rows, keyword, theme, calls: (code: string) => spy.mock.calls.filter(([c]) => c.includes(code)).length,
    coloured: (line: string, word = "const") => renderUntil(t, () => codeInk(t, line, word) === keyword) };
}

test("typedBlocks keeps your message as typed around its fenced blocks", async () => {
  const { typedBlocks } = await import("../src/tui/tools.ts");
  const prose = (text: string) => ({ kind: "prose" as const, text });
  for (const text of ["", "hi", "\n\n- a\n\n- b\n\n", "```npm test``` then this", "```\n```", "```", "a\n~~~\n\n~~~"]) expect(typedBlocks(text)).toEqual([prose(text)]);
  expect(typedBlocks("\n- a\n\n- b\n\n\n```ts\nx\n```\n\n\n  # c\n\nd\n")).toEqual([prose("\n- a\n\n- b"), { kind: "code", lines: ["x"], lang: "ts" }, prose("  # c\n\nd\n")]);
  expect(typedBlocks("~~~py\na\n~~~\n\n````\n```\n````\nend\n```\nnever closed\n")).toEqual([{ kind: "code", lines: ["a"], lang: "py" }, { kind: "code", lines: ["```"] }, prose("end"), { kind: "code", lines: ["never closed", ""] }]);
});

test("a fenced block in your message is a code block, the rest shows as typed, and what's sent is what you typed", async () => {
  const t = await codeChat(80);
  const typed = "# Not a heading\n**bold** and `ticks`\n\n- one\n\n- two\n\n\n```ts\nconst mine = 1;\n\n  return mine; // " + "y".repeat(90) + "\n```\nafter\n```npm test``` stays";
  await t.mockInput.pasteBracketedText(typed.split("\n").slice(0, 8).join("\n") + "\n");
  await t.mockInput.pasteBracketedText(typed.split("\n").slice(8).join("\n"));
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([typed]);
  expect(t.model.state.items.find((x) => x.kind === "you")).toMatchObject({ text: typed });
  await t.coloured("const mine");
  const rows = t.rows();
  const from = rows.findIndex((l) => l.includes("# Not a heading"));
  expect(rows.slice(from, from + 15).map((l) => l.slice(3))).toEqual([
    "# Not a heading", "**bold** and `ticks`", "", "- one", "", "- two", "",
    "│ const mine = 1;", "│", expect.stringMatching(/^│   return mine; \/\/ y+$/), expect.stringMatching(/^│ y+$/), "",
    "after", "```npm test``` stays", "",
  ]);
  expect(codeInk(t, "**bold**", "bold")).toBe(hexInk(colour.text!));
  expect(codeInk(t, "const mine", "mine")).toBe(hexInk(colour.text!));
  // The comment's colour runs on to the wrapped row.
  expect(codeInk(t, "return mine", "yyy")).toBe(hexInk(t.theme.syntaxColour.comment!));
  expect(codeInk(t, "│ yyy", "yyy")).toBe(hexInk(t.theme.syntaxColour.comment!));
});

test("ts, js and typescript blocks take syntax colours in the chat and in a thread, whoever wrote them, and only colours change", async () => {
  const t = await codeChat(100, 70);
  const text = (tag: string) => ["ts", "js", "typescript"].map((lang) => "```" + lang + "\nconst " + tag + "_" + lang + " = 1;\n```").join("\n") + "\n\n```\nconst " + tag + "_plain = 1;\n```\n\n```nope\nconst " + tag + "_nope = 1;\n```\nend " + tag;
  const drawn = async (tags: string[]) => {
    await t.renderOnce();
    await renderUntil(t, (f) => tags.every((tag) => f.includes("end " + tag)));
    const before = t.rows();
    for (const tag of tags) for (const lang of ["ts", "js", "typescript"]) await t.coloured(`const ${tag}_${lang} `);
    for (const tag of tags) for (const lang of ["plain", "nope"]) expect(codeInk(t, `const ${tag}_${lang} `, "const")).toBe(hexInk(colour.dim));
    expect(t.rows()).toEqual(before);
  };
  t.model.say(text("mine"));
  t.model.stream(text("theirs"));
  await drawn(["mine", "theirs"]);
  t.model.upsertTask({ id: "T1", title: "Add login", stage: "build", status: "working", owned: [] });
  t.model.addThread("T1", { kind: "say", from: "you", text: text("asked") });
  t.model.addThread("T1", { kind: "say", from: "worker", text: text("worker") });
  t.model.openThread("T1");
  await drawn(["asked", "worker"]);
});

test("a brief's code block stays dim, and so does a diff block's plain text", async () => {
  const t = await codeChat();
  t.model.upsertTask({ id: "T1", title: "Add login", stage: "build", status: "working", owned: [] });
  t.model.addThread("T1", { kind: "brief", text: "```ts\nconst brief = 1;\n```" });
  t.model.addThread("T1", { kind: "say", from: "worker", text: "```ts\nconst said = 1;\n```\n\n```diff\n const context = 1;\n+const added = 1;\n```" });
  t.model.openThread("T1");
  await t.renderOnce();
  await t.coloured("const said");
  const { stageColour } = await import("../src/tui/theme.ts");
  for (const line of ["const brief", "const context"]) expect(codeInk(t, line, "const")).toBe(hexInk(colour.dim));
  expect(codeInk(t, "+const added", "const")).toBe(hexInk(stageColour.merge));
  expect(t.calls("const brief")).toBe(0);
});

test("ctrl+o opens the newest folded block in your message too, in its syntax colours, and c copies the plain lines", async () => {
  const t = await codeChat(100, 60);
  const long = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `const ${tag}${i} = 1;`);
  const fenced = (tag: string, n: number) => "```ts\n" + long(tag, n).join("\n") + "\n```";
  t.model.stream("Theirs:\n\n" + fenced("theirs", 10));
  t.model.say("Mine:\n" + fenced("mine", 12) + "\nand ```npm test```");
  await settle(t);
  let f = t.captureCharFrame();
  expect(f).toMatch(/│ … 4 more lines *\n/);
  expect(f).toContain("│ … 6 more lines · ctrl+o open");
  expect(f.match(/ctrl\+o open/g)).toHaveLength(1);
  await t.coloured("const mine0");
  expect(codeInk(t, "… 6 more lines", "6")).toBe(hexInk(colour.dim));
  t.mockInput.pressKey("o", { ctrl: true });
  await settle(t);
  await t.coloured("const mine11");
  t.mockInput.pressKey("c");
  await settle(t);
  expect(t.copied).toEqual([long("mine", 12).join("\n")]);
  expect(t.calls("const mine0")).toBe(1);
  t.mockInput.pressEscape();
  await renderUntil(t, (fr) => !fr.includes("c copy · esc close"));
  // A newer one from the orchestrator takes the key.
  t.model.stream("Again:\n\n" + fenced("newer", 9));
  await settle(t);
  f = t.captureCharFrame();
  expect(f).toContain("│ … 3 more lines · ctrl+o open");
  expect(f.match(/ctrl\+o open/g)).toHaveLength(1);
});

test.each([60, 120])("ctrl+o wraps a chat block's long lines at %i columns, scrolls by the row and copies them unbroken", async (width) => {
  const height = 20;
  const t = await codeChat(width, height);
  const lines = Array.from({ length: 12 }, (_, i) => `const v${i} = "${"word ".repeat(30)}end${i}";`);
  t.model.stream("```ts\n" + lines.join("\n") + "\n```");
  await settle(t);
  t.mockInput.pressKey("o", { ctrl: true });
  await renderUntil(t, (f) => f.includes("c copy"));
  await t.coloured("const v0");

  const box = Math.min(84, width), inner = box - 4, left = Math.floor((width - box) / 2) + 2;
  const all = lines.flatMap((l) => Bun.wrapAnsi(l, inner, { hard: true, trim: false }).split("\n").map((r) => r.trimEnd()));
  const visible = 11, max = all.length - visible;
  const more = (n: number) => `${n} more line${n === 1 ? "" : "s"}`;
  const check = (top: number) => {
    const screen = t.captureCharFrame().split("\n");
    expect(screen.slice(5, 5 + visible + 3).map((r) => r.slice(left, left + inner).trimEnd())).toEqual([
      top ? `↑ ${more(top)}` : "",
      ...all.slice(top, top + visible),
      top < max ? `↓ ${more(max - top)}` : "",
      "c copy · ↑/↓ scroll · esc close",
    ]);
    // The box's bottom border is on screen, at the terminal's last row.
    expect(screen[height - 1]).toContain("└");
  };
  check(0);
  // A wrapped row keeps the colours of the string it's part of.
  const { syntaxColour } = await import("../src/tui/theme.ts");
  expect(codeInk(t, all[1]!, "word")).toBe(hexInk(syntaxColour.string!));
  for (let top = 1; top <= max; top++) {
    t.mockInput.pressKey("j");
    await settle(t);
    check(top);
  }
  t.mockInput.pressKey("j");
  await settle(t);
  check(max);
  t.mockInput.pressKey("k");
  await settle(t);
  check(max - 1);
  t.mockInput.pressKey("c");
  await settle(t);
  expect(t.copied).toEqual([lines.join("\n")]);
  t.renderer.destroy();
});

test("copying from a coloured block gives its lines without the gutter", async () => {
  const t = await codeChat(80, 30);
  const lines = ["const copy = `a", "  │ b`;", "", "\treturn copy;"];
  t.model.say("Look:\n```ts\n" + lines.join("\n") + "\n```");
  await settle(t);
  const drag = async () => {
    const top = t.rows().findIndex((l) => l.includes("│ const copy"));
    await t.mockMouse.drag(t.rows()[top]!.indexOf("│ const"), top, 70, top + 3);
    await settle(t);
    return t.copied.pop();
  };
  const plain = lines.join("\n").replace("\t", "  ");
  await t.coloured("const copy");
  expect(await drag()).toBe(plain);
});

/** The rows of the wrapped line that starts with `start`, without the gutter, and where they are. Each has the gutter. */
function wrappedLine(rows: string[], start: string) {
  const top = rows.findIndex((l) => l.includes("│ " + start));
  const left = rows[top]!.indexOf("│ " + start);
  const inner: string[] = [];
  for (let i = top; rows[i]?.[left] === "│"; i++) inner.push(rows[i]!.slice(left + 2));
  return { top, left, inner };
}

describe.each([60, 120])("a long code line at %i columns", (width) => {
  const long = (tag: string) => `const ${tag} = "` + Array.from({ length: 24 }, (_, i) => `word${i}`).join(" ") + `";`;
  for (const where of ["your message", "a reply", "a thread's reply", "your message in a thread"] as const) {
    test(`wraps in ${where}, keeps its colours on every row and copies unbroken`, async () => {
      const t = await codeChat(width, 40);
      const line = long("wide"), text = "Look:\n\n```ts\n" + line + "\n```\n\nEnd.";
      if (where.includes("thread")) {
        t.model.upsertTask({ id: "T1", title: "Add login", stage: "build", status: "working", owned: [] });
        t.model.addThread("T1", { kind: "say", from: where.startsWith("your") ? "you" : "worker", text });
        t.model.openThread("T1");
      } else if (where === "your message") t.model.say(text);
      else t.model.stream(text);
      await settle(t);
      await t.coloured("const wide");
      const { top, left, inner } = wrappedLine(t.rows(), "const wide");
      expect(inner.length).toBeGreaterThan(1);
      // A space at the end of a row isn't in the trimmed frame.
      expect(inner.join("").replace(/ /g, "")).toBe(line.replace(/ /g, ""));
      const string = hexInk(t.theme.syntaxColour.string!);
      for (const row of inner.slice(1)) expect(codeInk(t, "│ " + row, row.trim().slice(0, 4))).toBe(string);
      // From the first row's gutter, and from its first character.
      for (const from of [left, left + 2]) {
        await t.mockMouse.drag(from, top, left + 2 + inner.at(-1)!.length, top + inner.length - 1);
        await settle(t);
        expect(t.copied.pop()).toBe(line);
      }
    });
  }
});

test("the fold counts a block's lines, not the rows they wrap to", async () => {
  const t = await codeChat(60, 60);
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `+row${i} ` + "z".repeat(100) + "!");
  const block = (n: number) => "```diff\n" + lines(n).join("\n") + "\n```";
  t.model.stream(block(8));
  await settle(t);
  expect(t.rows().join("\n").match(/!/g)).toHaveLength(8);
  expect(t.captureCharFrame()).not.toContain("more lines");
  const { stageColour } = await import("../src/tui/theme.ts");
  expect(codeInk(t, "│ zzz", "zzz")).toBe(hexInk(stageColour.merge));

  const nine = await codeChat(60, 60);
  nine.model.stream(block(9));
  await settle(nine);
  const { inner } = wrappedLine(nine.rows(), "+row0");
  expect(inner.at(-1)).toBe("… 3 more lines · ctrl+o open");
  expect(inner.slice(0, -1).join("")).toBe(lines(6).join("").replace(/\s+$/, ""));
});

test("a block in a streaming reply is highlighted once, when its fence closes, and never again", async () => {
  const t = await codeChat(100, 24);
  t.model.setBusy(true);
  const idle = async () => { for (let i = 0; i < 4; i++) { await Bun.sleep(5); await t.renderOnce(); } };
  for (const chunk of ["Here:\n\n```ts\n", "const once", " = 1;\n", "const two = 2;\n"]) { t.model.stream(chunk); await idle(); }
  expect(t.captureCharFrame()).toContain("const two = 2;");
  expect(t.calls("const once")).toBe(0);
  t.model.stream("```\n");
  await t.coloured("const once");
  for (const chunk of ["More", " words.\n\n```ts\nconst", " open = 3;"]) { t.model.stream(chunk); await idle(); }
  expect(t.calls("const open")).toBe(0);
  // The reply ends with the second fence still open.
  t.model.setBusy(false);
  await t.coloured("const open");
  await t.mockInput.typeText("typing");
  await idle();
  // Far enough that the blocks are unmounted, then back.
  for (let i = 0; i < 100; i++) t.model.notice("line " + i);
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("const once");
  for (let i = 0; i < 200 && !t.captureCharFrame().includes("const once"); i++) { await t.mockMouse.scroll(20, 5, "up"); await settle(t); }
  expect(codeInk(t, "const once", "const")).toBe(t.keyword);
  expect(t.calls("const once")).toBe(1);
  expect(t.calls("const open")).toBe(1);
});

test("a thread's streaming reply waits for its fence to close, with tool calls and an ask under it too", async () => {
  const t = await codeChat(100, 50);
  t.model.upsertTask({ id: "T1", title: "Add login", stage: "review", status: "needs-you", owned: [] });
  t.model.message({ id: "T1-ask", taskId: "T1", stage: "review", from: "Orbit", title: "T1 Add login - look", summary: "Look.", actions: ["approve", "reject"] });
  t.model.feed("T1", { kind: "tool", id: "x", title: "Read a.ts", status: "completed" });
  t.model.openThread("T1");
  t.model.setBusy(true);
  for (const chunk of ["```ts\nconst thread", "ed = 1;\n", "const more = 2;"]) { t.model.threadStream("T1", chunk); await settle(t); }
  await renderUntil(t, (f) => f.includes("const more = 2;"));
  expect(t.calls("const thread")).toBe(0);
  t.model.threadStream("T1", "\n```\n");
  await t.renderOnce();
  await t.coloured("const threaded");
  t.model.threadStream("T1", "Done.");
  t.model.setBusy(false);
  await settle(t);
  expect(t.calls("const thread")).toBe(1);
});

test("a chat scrolled up stays put when colours arrive", async () => {
  const net = await fakeDownloads();
  const t = await codeChat(100, 24);
  for (let i = 0; i < 6; i++) { t.model.say(`ask ${i}\n\`\`\`py\nreturn ask${i}\n\`\`\``); t.model.stream(`reply ${i}\n\n\`\`\`py\nreturn reply${i}\n\`\`\`\n\nend`); }
  await settle(t);
  for (let i = 0; i < 4; i++) await t.mockMouse.scroll(20, 5, "up");
  await settle(t);
  const read = t.rows();
  const line = read.find((l) => l.includes("│ return"))!.trim().slice(2);
  expect(codeInk(t, line, "return")).toBe(hexInk(colour.dim));
  net.answer();
  await t.coloured(line, "return");
  await settle(t);
  expect(t.rows()).toEqual(read);
});

test("a line inside a multi-line string is coloured as one, and picking changes only the picked line", async () => {
  const { colour, useMode } = await import("../src/tui/theme.ts");
  const t = await walkthroughWith([{ path: "a.ts", lines: [" const s = `", "+inside it", " `;"], numbers: [1, 2, 3] }], "inside it");
  expect(t.is("inside it", "string")).toBe(true);
  const rows = () => t.captureSpans().lines.filter((l) => new RegExp("const s|inside|`;").test(l.spans.map((s) => s.text).join("")))
    .map((l) => l.spans.map((s) => [s.text, String(s.fg.toInts()), String(s.bg.toInts())]));
  const before = rows();
  expect(before).toHaveLength(3);
  t.mockInput.pressKey("n");
  await settle(t);
  // The first line in view is the step's title, so the diff's lines are all unpicked.
  expect(rows()).toEqual(before);
  for (let i = 0; i < 4; i++) t.mockInput.pressKey("j");
  await settle(t);
  const band = () => String(RGBA.fromHex(colour.band!).toInts());
  expect(String(t.find("inside it")!.bg.toInts())).toBe(band());
  expect(String(t.captureSpans().lines.flatMap((l) => l.spans).find((s) => s.text.includes("│ 2 +"))!.bg.toInts())).toBe(band());
  expect([rows()[0], rows()[2]]).toEqual([before[0], before[2]]);
  // A switch to light while it's open repaints the colours.
  const dark = band();
  useMode("light");
  await settle(t);
  expect(band()).not.toBe(dark);
  expect(String(t.find("inside it")!.bg.toInts())).toBe(band());
  expect(t.is("inside it", "string")).toBe(true);
  useMode("dark");
});

/** The picked line's rows: the ones drawn on the selection band, without the rail. */
const banded = (t: { captureSpans(): { lines: { spans: { text: string; bg: { toInts(): number[] } }[] }[] } }, band: string) =>
  t.captureSpans().lines.flatMap((l) => {
    let x = 0;
    const on = l.spans.filter((s) => { const at = x; x += s.text.length; return at < 90 && String(s.bg.toInts()) === String(RGBA.fromHex(band).toInts()); });
    const text = on.map((s) => s.text).join("").trim();
    // The active tab sits on the band too.
    return text && !/^Tasks/.test(text) ? [text] : [];
  });

/** `/spec`: the thread's latest spec, open and at the top. */
const landOnSpec = async (t: Pick<Setup, "mockInput" | "renderOnce" | "captureCharFrame">) => {
  t.mockInput.pressKey("/");
  await settle(t);
  await t.mockInput.typeText("spec");
  t.mockInput.pressEnter();
  await settle(t);
};

/** A held PR (T9) with its walkthrough open, or a task with two spec versions (T3) with the latest open, on colours that have a band. */
async function commenting(id: string, open: "spec" | "walkthrough", width = 130, height = 40) {
  const { colour, setColour } = await import("../src/tui/theme.ts");
  const before = { ...colour };
  setColour({ text: "#ffffff", background: "#000000", band: "#333355" });
  onTestFinished(() => setColour({ text: before.text, background: before.background, band: before.band }));
  const t = await setup(width, height);
  t.model.openThread(id);
  await settle(t);
  if (open === "spec") await landOnSpec(t);
  else { t.mockInput.pressKey("w"); await settle(t); }
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      if (k === "esc") { t.mockInput.pressEscape(); await Bun.sleep(50); }
      else if (k === "enter") t.mockInput.pressEnter();
      else t.mockInput.pressKey(k);
      await settle(t);
    }
  };
  const band = () => banded(t, "#333355");
  const keyRow = () => t.captureCharFrame().split("\n").map((l) => l.split("│")[0]!.trim()).findLast((l) => !l.startsWith("─") && /move|send|reply|walkthrough/.test(l));
  return { ...t, press, band, keyRow };
}

test("n picks a line of an open spec, and j, k and the arrows move the band over every line of the spec", async () => {
  const t = await commenting("T3", "spec");
  expect(t.band()).toEqual([]);
  await t.press("n");
  expect(t.band()).toEqual(["ACP session wrapper"]);
  expect(t.keyRow()).toBe("↑/↓ move   enter comment   esc back");
  const seen = [...t.band()];
  for (let i = 0; i < 20; i++) {
    await t.press(i % 2 ? "j" : "ARROW_DOWN");
    if (seen.at(-1) !== t.band()[0]) seen.push(...t.band());
  }
  expect(seen).toEqual([
    "ACP session wrapper", "What to build", "One class that owns an agent process and its session.", "Acceptance criteria",
    "1. prompt streams text and tool calls.", "+ 2. close stops the process, also when initialize fails.", "+ 3. A test starts a fake agent and checks both.",
    "Out of scope", "- The orchestrator's prompts.", "Owned paths", "src/acp/session.ts", "+ test/session.test.ts",
  ]);
  await t.press("k");
  expect(t.band()).toEqual(["src/acp/session.ts"]);
  await t.press("ARROW_UP");
  expect(t.band()).toEqual(["Owned paths"]);
});

test("a long line is one pick with its band on all its rows, and picking scrolls it into view at 80x24", async () => {
  const t = await commenting("T3", "spec", 80, 24);
  const long = "4. " + "a very long criterion that wraps ".repeat(6);
  t.model.addThread("T3", { kind: "result", stage: "spec", role: "spec", text: "## What to build\n" + Array.from({ length: 30 }, (_, i) => "Line " + i).join("\n") + "\n\n## Acceptance criteria\n" + long + "\n" });
  await landOnSpec(t);
  await t.press("n");
  for (let i = 0; i < 40; i++) t.mockInput.pressKey("j");
  await settle(t);
  // The last pick is the heading of the paths the version before had; the criterion is the one above it.
  t.mockInput.pressKey("k");
  await settle(t);
  const rows = t.band();
  expect(rows.length).toBeGreaterThan(2);
  expect(rows[0]).toStartWith("+ 4. a very long criterion");
  for (let i = 0; i < 40; i++) t.mockInput.pressKey("k");
  await settle(t);
  await settle(t);
  expect(t.band()).toEqual(["What to build"]);
  // Scrolled down, n starts on the first line in view.
  await t.press("esc", "\x04", "n");
  expect(t.band()[0]).not.toBe("What to build");
  expect(t.captureCharFrame()).toContain(t.band()[0]!);
});

test("enter takes a note with the line still picked, and enter again sends one reply quoting it", async () => {
  const t = await commenting("T3", "spec");
  await t.press("n", "j", "j", "j", "j", "j", "enter");
  const typing = t.captureCharFrame();
  expect(typing).toContain("comment on T3");
  expect(t.keyRow()).toBe("enter send   esc back");
  expect(t.band()).toEqual(["+ 2. close stops the process, also when initialize fails."]);
  // An empty note sends nothing.
  await t.press("enter");
  expect(t.replies).toEqual([]);
  expect(t.model.state.comment?.typing).toBeDefined();
  await t.mockInput.typeText("Name the error.");
  await t.press("enter");
  expect(t.replies).toEqual(["T3: On Spec v2, Acceptance criteria:\n> 2. `close` stops the process, also when `initialize` fails.\n\nName the error."]);
  expect(t.model.state.highlight).toBeUndefined();
  expect(t.model.state.comment).toBeNull();
  const f = t.captureCharFrame();
  expect(f).toMatch(/You\s[^]*On Spec v2, Acceptance criteria:[^]*> 2\. `close` stops[^]*Name the error\./);
  expect(f).not.toContain("comment on T3");
});

test("esc steps back from the note to picking, to the mark, to the thread, and sends nothing", async () => {
  const t = await commenting("T3", "spec");
  await t.press("i");
  await t.mockInput.typeText("a half-written thought");
  await t.press("esc", " ", "k", "n", "enter");
  // The note starts empty, and the reply you were writing waits.
  expect(t.captureCharFrame()).not.toContain("a half-written thought");
  await t.mockInput.typeText("a note");
  await t.press("esc");
  expect(t.model.state.replying).toBe(false);
  expect(t.keyRow()).toBe("↑/↓ move   enter comment   esc back");
  expect(t.band()).toHaveLength(1);
  expect(t.captureCharFrame()).toContain("a half-written thought");
  await t.press("esc");
  expect(t.captureCharFrame()).toContain("▾ less");
  expect(t.model.state.comment).toBeNull();
  expect(t.model.state.highlight).toBeDefined();
  expect(t.band()).toEqual([]);
  await t.press("esc");
  expect(t.model.state.highlight).toBeUndefined();
  expect(t.model.state.screen).toBe("tasks");
  expect(t.replies).toEqual([]);
});

test("while picking, the thread's other keys do nothing, and a plain i reply works as before", async () => {
  const t = await commenting("T3", "spec");
  await t.press("n", "v", "i", "o", "c", "a", "q", " ");
  expect(t.model.state.breakdown).toBe(false);
  expect(t.band()).toHaveLength(1);
  expect(t.model.state.replying).toBe(false);
  expect(t.decided).toEqual([]);
  await t.press("esc", "i");
  await t.mockInput.typeText("plain");
  await t.press("enter");
  expect(t.replies).toEqual(["T3: plain"]);
});

test("n picks any line of a walkthrough, and a comment on it names the step and the file", async () => {
  const t = await commenting("T9", "walkthrough");
  await t.press("n");
  expect(t.band()).toEqual(["1. Say why a task waits"]);
  await t.press("j", "j", "j", "j");
  expect(t.band()).toEqual(["│ 13 -  return tasks.find((t) => ready(t));"]);
  await t.press("enter");
  expect(t.captureCharFrame()).toContain("comment on T9");
  await t.mockInput.typeText("Why drop this?");
  await t.press("enter");
  expect(t.replies).toEqual(["T9: On the walkthrough, step 1, src/engine/queue.ts:\n> -  return tasks.find((t) => ready(t));\n\nWhy drop this?"]);
  expect(t.model.state.walkOpen).toBe(false);
  expect(t.captureCharFrame()).toContain("> -  return tasks.find");
});

/** T9's thread, with an onOpenEditor that records each call. */
async function withEditor(width = 130, height = 24) {
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const opened: [string, { path: string; line?: number } | undefined][] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenEditor={(task, at) => opened.push([task.id, at])} />, { width, height });
  model.openThread("T9");
  await settle(t);
  const press = async (...keys: string[]) => { for (const k of keys) { t.mockInput.pressKey(k); await settle(t); } };
  return { model, opened, press, ...t };
}

test("E opens the task's files from its thread, is under ? and isn't in the thread's own hints", async () => {
  const t = await withEditor();
  expect(t.captureCharFrame()).not.toContain("your editor");
  await t.press("E");
  expect(t.opened).toEqual([["T9", undefined]]);
  await t.press("i");
  await t.mockInput.typeText("E");
  expect(t.opened).toHaveLength(1);
  t.mockInput.pressEscape();
  await Bun.sleep(50);
  await settle(t);
  await t.press("?");
  expect(t.captureCharFrame()).toMatch(/E\s+files in your editor/);
});

test("openEditor can have another key", () => withKeys({ openEditor: "z" }, async () => {
  const t = await withEditor();
  await t.press("E");
  expect(t.opened).toEqual([]);
  await t.press("z");
  expect(t.opened).toHaveLength(1);
}));

test("in a walkthrough E opens the file of the first diff line in view, or of the picked line, at its number in the new file", async () => {
  const wt = await mkdtemp(join(tmpdir(), "orbit-walk-"));
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
  await $`git init -q -b main && git config user.email t@t && git config user.name t`.cwd(wt).quiet();
  await Bun.write(join(wt, "a.txt"), lines.join("\n") + "\n");
  await $`git add . && git commit -qm base`.cwd(wt).quiet();
  const base = (await $`git rev-parse HEAD`.cwd(wt).quiet().text()).trim();
  await Bun.write(join(wt, "a.txt"), ["new", ...lines.slice(0, 4), ...lines.slice(5)].join("\n") + "\n");
  await Bun.write(join(wt, "b.txt"), lines.map((l) => "b " + l).join("\n") + "\n");
  await $`git add . && git commit -qm work`.cwd(wt).quiet();
  const t = await withEditor();
  t.model.upsertTask({ ...t.model.state.tasks.find((x) => x.id === "T9")!, worktree: wt, base, walkthrough: [
    { title: "One", why: "Why.", blocks: [{ path: "a.txt", lines: [" line 4", "-line 5", " line 6"], numbers: [5, 5, 6] }] },
    { title: "Two", why: "Why.", blocks: [{ path: "b.txt", lines: lines.map((l) => "+b " + l) }] },
    { title: "Three", why: "Why.", blocks: [{ path: "c.txt", lines: ["+not there"] }] },
  ] });
  await t.press("w", "E");
  expect(t.opened).toEqual([["T9", { path: "a.txt", line: 5 }]]);
  // Picking: the title comes before a.txt's lines. Its removed line has the number of the line now in its place.
  await t.press("n", "E", "j", "j", "j", "j", "E");
  expect(t.opened.slice(1)).toEqual([["T9", { path: "a.txt", line: 5 }], ["T9", { path: "a.txt", line: 6 }]]);
  expect(t.model.state.comment).toBeDefined();
  t.mockInput.pressEscape();
  await Bun.sleep(50);
  await settle(t);
  for (let i = 0; i < 3; i++) { t.mockInput.pressKey("d", { ctrl: true }); await settle(t); }
  const first = Number(t.captureCharFrame().match(/\+b line (\d+)/)![1]);
  expect(first).toBeGreaterThan(1);
  await t.press("E");
  expect(t.opened.at(-1)).toEqual(["T9", { path: "b.txt", line: first }]);
  // A line that can't be found has no number.
  await t.press("n");
  for (let i = 0; i < 70; i++) t.mockInput.pressKey("j");
  await settle(t);
  await t.press("E");
  expect(t.opened.at(-1)).toEqual(["T9", { path: "c.txt", line: undefined }]);
});

test("a terminal editor leaves the thread and its scroll position as they were, and Orbit draws nothing meanwhile", async () => {
  const root = await mkdtemp(join(tmpdir(), "orbit-ed-"));
  const wt = join(root, "wt"), fake = join(root, "ed");
  await $`git init -q -b main ${wt}`.quiet();
  await $`git config user.email t@t && git config user.name t && git commit -qm base --allow-empty`.cwd(wt).quiet();
  await Bun.write(join(wt, "a.txt"), "x\n");
  await Bun.write(fake, `#!/bin/sh\necho up > '${root}/up'\nwhile [ ! -e '${root}/go' ]; do sleep 0.02; done\n`);
  await $`chmod +x ${fake}`.quiet();
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  let done: Promise<void> | undefined;
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenEditor={(task, at) => { done = editor.open(task, at); }} />, { width: 130, height: 20 });
  // The test renderer leaves the terminal alone until it's asked, and only one that's set up can be suspended.
  await t.renderer.setupTerminal();
  const editor = createEditor({ renderer: t.renderer, command: () => [fake], hint: (x) => model.setHint(x) });
  model.openThread("T9");
  model.upsertTask({ ...model.state.tasks.find((x) => x.id === "T9")!, worktree: wt, base: "HEAD" });
  await settle(t);
  await settle(t);
  const body = () => still(t.captureCharFrame()).split("\n").slice(1, 10).join("\n");
  const end = body();
  t.mockInput.pressKey("u", { ctrl: true });
  await settle(t);
  const before = body();
  expect(before).not.toBe(end);
  t.mockInput.pressKey("E");
  await pollUntil(async () => Bun.file(join(root, "up")).exists());
  let frames = 0;
  t.renderer.on(CliRenderEvents.FRAME, () => { frames++; });
  model.setHint("meanwhile");
  await Bun.sleep(200);
  expect(String(t.renderer.currentControlState)).toBe("explicit_suspended");
  expect(frames).toBe(0);
  await Bun.write(join(root, "go"), "");
  await done;
  await settle(t);
  expect(String(t.renderer.currentControlState)).not.toBe("explicit_suspended");
  expect(model.state.thread).toBe("T9");
  expect(body()).toBe(before);
  expect(t.captureCharFrame()).toContain(READ_ONLY);
});

test("a PR that stops being held while you type a note keeps the walkthrough until you're done", async () => {
  const t = await commenting("T9", "walkthrough");
  await t.press("n", "enter");
  t.model.upsertTask({ ...t.model.state.tasks.find((x) => x.id === "T9")!, status: "working", walkthrough: undefined });
  await settle(t);
  expect(t.model.state.walkOpen).toBe(true);
  expect(t.band()).toEqual(["1. Say why a task waits"]);
  await t.mockInput.typeText("still sent");
  await t.press("enter");
  expect(t.replies).toEqual(["T9: On the walkthrough, step 1:\n> 1. Say why a task waits\n\nstill sent"]);
});

test("n is in the key list", async () => {
  const t = await commenting("T3", "spec", 80, 24);
  await t.press("?");
  expect(t.captureCharFrame()).toContain("comment on a line");
  expect(t.captureCharFrame()).toContain("any key closes this");
});

test("a comment on a spec at its spec stage is one reply for the spec agent", async () => {
  const t = await setup(130, 40);
  t.model.addThread("T7", { kind: "result", stage: "spec", role: "spec", text: "## What to build\nRemove the drawer.\n" });
  t.model.openThread("T7");
  await settle(t);
  expect(t.captureCharFrame()).toContain("i reply to the spec agent");
  await landOnSpec(t);
  for (const k of ["n", "j"]) { t.mockInput.pressKey(k); await settle(t); }
  t.mockInput.pressEnter();
  await settle(t);
  await t.mockInput.typeText("Keep the keys.");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual(["T7: On Spec v1, What to build:\n> Remove the drawer.\n\nKeep the keys."]);
});

test("n keeps your place in a spec with a table and folded code above the view", async () => {
  const t = await commenting("T3", "spec", 80, 24);
  const code = Array.from({ length: 20 }, (_, i) => "step " + i).join("\n");
  const list = Array.from({ length: 30 }, (_, i) => "- item " + i).join("\n\n");
  t.model.addThread("T3", { kind: "result", stage: "spec", role: "spec", text: `## What to build\n\nIntro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\n\`\`\`\n${code}\n\`\`\`\n\n## Notes\n\n${list}\n` });
  await landOnSpec(t);
  // The view's rows, without the header above it and the count of lines below it.
  const view = () => t.captureCharFrame().split("\n").slice(4, 18).map((l) => l.trimEnd());
  await t.press("\x04", "\x04", "\x04", "\x04");
  const before = view();
  expect(before.join("\n")).toContain("item ");
  await t.press("n");
  await settle(t);
  expect(view()).toEqual(before);
  // Without the unread bar, which the band leaves alone.
  expect(t.band()).toEqual([before[0]!.replace("│", "").trim()]);
});

test.each([60, 120])("n keeps your place under blocks whose lines wrap, and wraps them as you pick, at %i columns", async (width) => {
  const t = await commenting("T3", "spec", width, 24);
  const wide = (tag: string, n: number) => Array.from({ length: n }, (_, i) => (i === 2 ? "" : `${tag} ${i} ` + "w".repeat(150) + "!")).join("\n");
  const list = Array.from({ length: 30 }, (_, i) => "- item " + i).join("\n");
  // One that folds, a short one, a table, and a command, which never folds. A criterion's own block is drawn the same either way.
  t.model.addThread("T3", { kind: "result", stage: "spec", role: "spec", text: `## Acceptance criteria\n1. Run this:\n   \`\`\`\n   ${"c".repeat(150)}\n   \`\`\`\n\n## What to build\n\n\`\`\`\n${wide("fold", 12)}\n\`\`\`\n\nThen:\n\n\`\`\`\n${wide("short", 3)}\n\`\`\`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n\`\`\`command\n${wide("cmd", 10)}\n\`\`\`\n\n## Notes\n\n${list}\n` });
  await landOnSpec(t);
  const view = () => t.captureCharFrame().split("\n").slice(4, 16).map((l) => l.trimEnd());
  for (let i = 0; i < 30 && !/item \d/.test(view()[0]!); i++) await t.press("\x04");
  const before = view();
  expect(before[0]).toMatch(/item \d/);
  await t.press("n");
  await settle(t);
  expect(view()).toEqual(before);
  // Up to the command's last line: one pick, on every row it wraps to, with nothing cut.
  for (let i = 0; i < 40 && !t.band()[0]!.includes("cmd 9"); i++) await t.press("k");
  const band = t.band();
  expect(band.length).toBeGreaterThan(1);
  expect(band.every((l) => l.startsWith("│"))).toBe(true);
  expect(band.map((l) => l.slice(2)).join("")).toBe("cmd 9 " + "w".repeat(150) + "!");
});

/** A thread with two spec versions and two review rounds, the second with two reviewers. */
async function highlightThread(width = 100, height = 40, quiet = false) {
  const model = createModel({ planning: false, quiet });
  model.setTasks([{ id: "T1", title: "a", stage: "review", status: "working", owned: [] }, { id: "T2", title: "b", stage: "build", status: "working", owned: [] }]);
  const spec = (criteria: string[]) => "## What to build\nA thing.\n\n## Acceptance criteria\n" + criteria.map((c, i) => `${i + 1}. ${c}`).join("\n");
  const move = (stage: "spec" | "build" | "review") => model.addThread("T1", { kind: "move", stage, text: "Moved to " + stage });
  const review = (reviewer: string, verdict: string, text: string) => model.addThread("T1", { kind: "result", stage: "review", role: "review", reviewer, verdict, risk: "low", text });
  move("spec");
  model.addThread("T1", { kind: "result", stage: "spec", role: "spec", text: spec(["It starts."]), checks: [] });
  model.addThread("T1", { kind: "result", stage: "spec", role: "spec", text: spec(["It starts.", "It stops."]), checks: [] });
  move("build");
  move("review");
  review("claude/opus", "changes", "First round words.");
  move("build");
  move("review");
  review("claude/opus", "approve", "Second round words.");
  review("codex/gpt", "approve", "Codex words.");
  model.openThread("T1");
  const sent: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onReply={(_, text) => sent.push(text)} />, { width, height });
  await settle(t);
  const press = async (key: string) => {
    if (key === "esc") { t.mockInput.pressEscape(); await Bun.sleep(50); }
    else if (key === "enter") t.mockInput.pressEnter();
    else if (key === "up" || key === "down") t.mockInput.pressArrow(key);
    else t.mockInput.pressKey(key === "space" ? " " : key);
    await settle(t);
  };
  const frame = () => t.captureCharFrame();
  /** The line that has the `›`, outside the picker. */
  const marked = () => frame().split("\n").filter((l) => /^ *› (Brief|Spec|Build|✓|✗|First round)/.test(l)).map((l) => l.split("│")[0]!.trim());
  return { t, model, press, frame, marked, sent };
}

test("the highlight stays on screen in a short terminal, and leaving the thread or replying clears it", async () => {
  const { t, model, press, marked } = await highlightThread(100, 20);
  try {
    await press("space");
    for (let i = 0; i < 5; i++) { await press("k"); expect(marked()).toHaveLength(1); }
    expect(marked()[0]).toMatch(/^› Spec v1/);
    for (let i = 0; i < 4; i++) { await press("j"); expect(marked()).toHaveLength(1); }
    await press("i");
    expect(model.state.highlight).toBeUndefined();
    await press("esc");
    await press("space");
    model.openThread("T2");
    await settle(t);
    expect(model.state.highlight).toBeUndefined();
    // Nothing that folds: space does nothing, and j/k still move between tasks.
    await press("space");
    expect(model.state.highlight).toBeUndefined();
    await press("k");
    expect(model.state.thread).toBe("T1");
  } finally { t.renderer.destroy(); }
});

test("a comment on a replaced spec says so, and one on the latest doesn't", async () => {
  const { t, model, press, sent } = await highlightThread();
  try {
    await press("space");
    while (model.state.highlight !== "spec:1") await press("k");
    await press("space");
    await press("n");
    for (let i = 0; i < 20; i++) await press("j");
    await press("enter");
    await press("x");
    await press("enter");
    expect(sent.at(-1)).toStartWith("On Spec v1 (replaced), Acceptance criteria:\n> 1. It starts.");
    await landOnSpec(t);
    await press("n");
    for (let i = 0; i < 20; i++) await press("j");
    await press("enter");
    await press("x");
    await press("enter");
    expect(sent.at(-1)).toStartWith("On Spec v2, Acceptance criteria:\n> 2. It stops.");
  } finally { t.renderer.destroy(); }
});

test("with a question open, space starts the highlight except on the row you write on", async () => {
  const { t, model, press, frame, marked, sent } = await highlightThread();
  try {
    model.message({ id: "T1-question-1", taskId: "T1", stage: "review", from: "Orchestrator", title: "T1 a - a question", summary: "Which one?\na) left\nb) right" });
    await settle(t);
    await press("i");
    await press("o");
    await press("space");
    await press("k");
    expect(frame()).toContain("o k▏");
    expect(model.state.highlight).toBeUndefined();
    await press("esc");
    await press("up");
    await press("space");
    expect(marked()).toHaveLength(1);
    await press("k");
    expect(marked()[0]).toBe("› ✓ claude/opus · approve");
    await press("enter");
    expect(sent).toEqual([]);
    // esc gives the keys back to the picker.
    await press("esc");
    expect(model.state.highlight).toBeUndefined();
    await press("enter");
    expect(sent).toEqual(["a) left"]);
  } finally { t.renderer.destroy(); }
});

test("the key list names space and still fits 24 rows", async () => {
  const { t, press, frame } = await highlightThread(80, 24);
  // With the terminal's colours the list's box is solid, so nothing under it shows through.
  const before = { ...colour };
  setColour({ text: "#ffffff", background: "#000000" });
  onTestFinished(() => setColour({ text: before.text, background: before.background }));
  try {
    await press("?");
    expect(frame()).toMatch(/space +the marked item/);
    expect(frame()).toContain("any key closes this");
  } finally { t.renderer.destroy(); }
});

// A pinned ask goes once you've written in its thread, and its details are then in the thread.
const HELD = { taskId: "T3", stage: "merge", from: "Orbit", title: "T3 Add a - PR held for you", summary: "### Held because\n- it changes 900 lines (merge.maxLines is 800)\n\n### What to try\n- HELD BODY TEXT", actions: ["merge", "leave it"] } as const;

async function held(width: number, quiet: boolean, height = 45) {
  const model = createModel({ quiet });
  model.upsertTask({ id: "T3", title: "Add a", stage: "merge", status: "needs-you", owned: [], pr: "https://github.com/you/repo/pull/97",
    gate: { reasons: [{ why: "max-lines", lines: 900, max: 800 }], checks: [{ name: "ci", state: "pass" }], files: 3, lines: 900 } });
  model.addThread("T3", { kind: "result", stage: "build", role: "implement", text: "BUILT IT", at: 1 });
  model.addThread("T3", { kind: "move", stage: "merge", text: "Moved to merge", at: 2 });
  model.message({ ...HELD, id: "T3-merge-a", actions: [...HELD.actions] });
  model.openThread("T3");
  const decided: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onDecide={(id, c) => void decided.push(id + " " + c)} onReply={(id, text) => recordReply(model, id, text)} />, { width, height });
  await settle(t);
  /** The dock's rows, without the rail beside them. */
  const dock = () => t.captureCharFrame().split("\n").filter((l) => l.includes("┃")).map((l) => l.split("│")[0]!);
  const reply = async (text: string) => {
    t.mockInput.pressKey("i");
    await settle(t);
    await t.mockInput.typeText(text);
    t.mockInput.pressEnter();
    await settle(t);
  };
  return { ...t, model, decided, dock, reply };
}
/** How many times the frame says the ask's size row, which only the ask's details do. */
const details = (f: string) => f.match(/3 files · 900 lines/g)?.length ?? 0;

for (const [width, quiet] of [[130, true], [130, false], [80, true], [80, false]] as const) {
  test(`the ask isn't pinned once you reply, and its details are in the thread, at ${width} columns, ${quiet ? "quiet" : "full"}`, async () => {
    const t = await held(width, quiet);
    expect(t.dock().length).toBeGreaterThan(1);
    expect(details(t.captureCharFrame())).toBe(1);
    // The reasons are under the merge heading, once, and neither the dock nor the card says them again.
    const reasons = (f: string) => [f.match(/merge\.maxLines/g)?.length, f.includes("Held because"), f.indexOf("── merge") < f.indexOf("merge.maxLines")];
    expect(reasons(t.captureCharFrame())).toEqual([1, false, true]);
    expect(t.dock().join("\n")).not.toContain("merge.maxLines");
    expect(t.captureCharFrame()).not.toContain("x expand");
    await t.reply("WHY SO BIG");
    expect(t.dock()).toEqual([]);
    expect(reasons(t.captureCharFrame())).toEqual([1, false, true]);
    const f = t.captureCharFrame();
    expect(details(f)).toBe(1);
    expect(f.match(/PR held for you · from Orbit/g)).toHaveLength(1);
    expect(f).toMatch(/a merge +r leave it/);
    expect(f).toContain("merge.maxLines");
    expect(f).toMatch(/checks +1 passed/);
    expect(f).toMatch(/PR +↗\s#97/);
    expect(f).not.toContain("pull/97");
    expect(f.indexOf("3 files · 900 lines")).toBeLessThan(f.indexOf("WHY SO BIG"));
    expect(f.includes("HELD BODY TEXT")).toBe(!quiet);
    expect(f.includes("Needs you · From Orbit")).toBe(!quiet);
    // The keys work as before.
    t.mockInput.pressKey("a");
    await settle(t);
    expect(t.decided).toEqual(["T3-merge-a approve"]);
  });
}

test("the ask's details scroll with the thread, and replying again doesn't pin it", async () => {
  const t = await held(130, true, 24);
  await t.reply("WHY SO BIG");
  for (let i = 0; i < 30; i++) t.model.threadSay("T3", "orchestrator", "answer line " + i);
  await settle(t);
  expect(details(t.captureCharFrame())).toBe(0);
  t.mockInput.pressKey("HOME");
  await settle(t);
  expect(details(t.captureCharFrame())).toBe(1);
  t.mockInput.pressKey("i");
  await settle(t);
  expect(t.model.state.replying).toBe(true);
  expect(t.dock()).toEqual([]);
  t.mockInput.pressEscape();
  await Bun.sleep(50);
  await settle(t);
  expect(t.dock()).toEqual([]);
});

test("a new ask of the same kind is pinned in full, and a restored one stays in the thread", async () => {
  const t = await held(80, true);
  t.model.message({ ...HELD, id: "T3-merge-b", title: "T3 Add a - PR held for you " + "and more ".repeat(20), actions: ["merge"] });
  await settle(t);
  await t.reply("hm");
  expect(t.dock()).toEqual([]);
  // Switching task and tab keeps it.
  t.model.openTab("chat");
  await settle(t);
  t.model.openThread("T3");
  await settle(t);
  expect(t.dock()).toEqual([]);
  // Posted again with a new ID, as after a reload: still not pinned, the details once, where it was first asked.
  t.model.message({ ...HELD, id: "T3-merge-c", actions: ["merge"], restored: true });
  await settle(t);
  expect(t.dock()).toEqual([]);
  let f = t.captureCharFrame();
  expect(details(f)).toBe(1);
  expect(f.indexOf("3 files · 900 lines")).toBeLessThan(f.indexOf("hm"));
  // The next ask of the same kind is new.
  t.model.message({ ...HELD, id: "T3-merge-d", actions: ["merge"] });
  await settle(t);
  expect(t.dock().length).toBeGreaterThan(1);
  f = t.captureCharFrame();
  expect(details(f)).toBe(1);
  // Restored before you wrote: still full.
  t.model.message({ ...HELD, id: "T3-merge-e", actions: ["merge"], restored: true });
  await settle(t);
  expect(t.dock().length).toBeGreaterThan(1);
});

test("an answered ask is one line, and a question stays pinned", async () => {
  const t = await held(130, true);
  await t.reply("hm");
  recordDecision(t.model, "T3-merge-a", "approve");
  await settle(t);
  expect(details(t.captureCharFrame())).toBe(0);
  expect(t.captureCharFrame()).toContain("You approved the merge");
  const q = { id: "T3-question-a", taskId: "T3", stage: "merge" as const, from: "Orchestrator", title: "q", summary: "Why?", at: 1 };
  expect(movedAt([{ kind: "message", at: 1, message: q }, { kind: "say", at: 2, from: "you", text: "x" }], q)).toBeUndefined();
});

test("x does nothing once the ask is in the thread, as its lead is whole in the thread", async () => {
  const model = createModel({ quiet: true });
  model.upsertTask({ id: "T1", title: "Add a", stage: "build", status: "blocked", owned: [], note: "word ".repeat(100) + "LASTWORD" });
  model.message({ id: "T1-blocked-a", taskId: "T1", stage: "build", from: "Orbit", title: "T1 Add a - blocked", summary: "x", actions: ["retry", "drop"] });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 80, height: 40 });
  await settle(t);
  recordReply(model, "T1", "hm");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).not.toContain("┃");
  expect(f.match(/blocked · from Orbit/g)).toHaveLength(1);
  expect(f).toMatch(/a retry +r drop/);
  expect(f).toContain("LASTWORD");
  t.mockInput.pressKey("x");
  await settle(t);
  expect(model.state.leadOpen).toBeUndefined();
});

/** A blocked task's thread, with where its open ask has moved to: the ID of the message it was asked at, or "full" while it's pinned. */
function blockedThread() {
  const model = createModel();
  model.upsertTask({ id: "T1", title: "Add a", stage: "build", status: "blocked", owned: [], note: "stuck" });
  const post = (kind: "blocked" | "question", id: string, restored = false) => model.message({ id: `T1-${kind}-${id}`, taskId: "T1", stage: "build",
    from: kind === "question" ? "Orchestrator" : "Orbit", title: `T1 Add a - ${kind}`, summary: "x", ...(kind === "question" ? {} : { actions: ["retry", "drop"] as ["retry", "drop"] }), ...(restored ? { restored } : {}) });
  const asked = () => {
    const events = model.state.threads.T1!;
    const at = movedAt(events, model.state.messages.findLast((m) => !m.answer));
    const e = at === undefined ? undefined : events[at];
    return e?.kind === "message" ? e.message.id : "full";
  };
  return { model, post, asked, say: (text: string) => void recordReply(model, "T1", text) };
}

test("a restored ask is new once an earlier copy of the last one was answered", () => {
  const t = blockedThread();
  // An older block nobody answered, then the latest one.
  t.post("blocked", "old");
  t.post("blocked", "a");
  t.say("hm");
  t.post("blocked", "a2", true);
  expect(t.asked()).toBe("T1-blocked-a");
  recordDecision(t.model, "T1-blocked-a2", "approve");
  // It blocks again at hands-off: a question first, with no card until that's answered.
  t.post("question", "q");
  t.say("yes");
  t.post("blocked", "b", true);
  expect(t.asked()).toBe("full");
  // Moved into the thread, then posted again as after a reload: that first copy is where it was asked.
  t.say("why?");
  expect(t.asked()).toBe("T1-blocked-b");
  t.post("blocked", "b2", true);
  expect(t.asked()).toBe("T1-blocked-b");
});

test("a restored ask is new when the last one was dealt with while a question stood in for it", () => {
  const t = blockedThread();
  t.post("blocked", "a");
  t.say("hm");
  t.post("question", "q");
  // The orchestrator sends the task back, which closes the question. The ask it replaced has no answer of its own.
  t.model.handled("T1", "the orchestrator sent back: try again");
  t.post("question", "q2");
  t.say("yes");
  t.post("blocked", "b", true);
  expect(t.asked()).toBe("full");
});

test("an ask stays in the thread when the orchestrator closes the question that replaced it and it shows again", () => {
  const t = blockedThread();
  t.post("blocked", "a");
  t.say("hm");
  t.post("question", "q");
  t.model.handled("T1", "the orchestrator added owned paths b.txt: needed");
  t.post("blocked", "a2", true);
  expect(t.asked()).toBe("T1-blocked-a");
});

test("a resize while you read back doesn't use up OpenTUI's layout rounds", async () => {
  // Each word is over half the chat's width, so it takes a row of its own: a turn draws taller than its estimate. At
  // these sizes a turn at the edge of what's mounted moved the scroll position, which unmounted it, which moved it back.
  for (const c of [{ words: 30, turns: 18, from: [149, 26], to: [130, 27], up: 32 }, { words: 17, turns: 21, from: [207, 24], to: [128, 24], up: 54 }] as const) {
    const model = createModel();
    const text = Array.from({ length: c.words }, () => "x".repeat(46)).join(" ");
    for (let i = 0; i < c.turns; i++) { model.say("message " + i); model.setBusy(true); model.stream(text); model.setBusy(false); }
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: c.from[0], height: c.from[1] });
    const errors: string[] = [];
    t.renderer.on(CliRenderEvents.RENDER_ERROR, (e: { error: Error }) => errors.push(e.error.message));
    await settle(t);
    for (let i = 0; i < c.up; i++) await t.mockMouse.scroll(20, 8, "up");
    await settle(t);
    t.resize(c.to[0], c.to[1]);
    await settle(t);
    expect(errors).toEqual([]);
    expect(t.captureCharFrame()).toContain("x".repeat(46));
  }
});

/** A renderer with run.tsx's render error handler, logging to a file of its own. lines reads the render errors logged so far. */
async function withRenderErrors(view: () => JSX.Element) {
  const dir = await mkdtemp(join(tmpdir(), "orbit-render-"));
  initLog(dir, {});
  onTestFinished(stopLog);
  const t = await testRender(view, { width: 40, height: 6 });
  handleRenderErrors(t.renderer);
  const lines = async () => {
    flushLog();
    const all = (await Bun.file(join(dir, ".orbit/state/log.jsonl")).text()).trim().split("\n").map((l) => JSON.parse(l));
    return all.filter((l) => l.src === "tui" && l.event === "error");
  };
  return { ...t, lines };
}

test("a frame that fails once is logged and drawn again with no key press, and OpenTUI's console stays shut", async () => {
  const [grow, setGrow] = createSignal(false);
  const [height, setHeight] = createSignal(1);
  // More size changes in one frame than OpenTUI's 8 layout rounds, then none: a real LayoutLimit, once.
  let left = 12;
  const t = await withRenderErrors(() => (
    <box flexDirection="column">
      <text>{grow() ? "after" : "before"}</text>
      <box flexShrink={0} height={grow() ? height() + 1 : 1} onSizeChange={() => { if (grow() && left-- > 0) setHeight((h) => (h % 2) + 1); }} />
    </box>
  ));
  let failed = 0;
  t.renderer.on(CliRenderEvents.RENDER_ERROR, () => failed++);
  await t.renderOnce();
  expect(t.captureCharFrame()).toContain("before");
  setGrow(true);
  // Nothing here asks for a frame: the renderer's own schedule and the handler do it all.
  const until = Date.now() + 5000;
  // The screen can't be read while the renderer is writing a frame (OutputBusy), so read it again.
  const read = () => { try { return t.captureCharFrame(); } catch (e) { if (String(e).includes("OutputBusy")) return ""; throw e; } };
  let frame = read();
  while (!frame.includes("after") && Date.now() < until) { await Bun.sleep(20); frame = read(); }
  expect(failed).toBeGreaterThan(0);
  expect(frame).toContain("after");
  expect(t.renderer.console.visible).toBe(false);
  const [line] = await t.lines();
  expect(line).toMatchObject({ src: "tui", event: "error", where: "render" });
  expect(line.message).toContain("LayoutLimit");
  expect(line.stack).toContain("LayoutLimit");
  expect(line.stack).toContain("\n    at ");
});

test("a frame that fails every time is tried again ever more slowly", async () => {
  let failed = 0;
  const t = await withRenderErrors(() => <box width={4} height={1} renderBefore={() => { failed++; throw new Error("can't draw"); }} />);
  failed = 0;
  t.renderer.requestRender();
  await Bun.sleep(1000);
  // It waits 100, 200, then 400ms: a tight loop would fail dozens of times.
  expect(failed).toBeGreaterThanOrEqual(2);
  expect(failed).toBeLessThanOrEqual(6);
  expect(t.renderer.console.visible).toBe(false);
  const lines = await t.lines();
  expect(lines.length).toBeGreaterThanOrEqual(2);
  expect(lines.length).toBeLessThanOrEqual(failed + 1);
  expect(lines[0].message).toBe("can't draw");
});

// tui.icons: any icon may be two cells wide.
const wideIcons = { link: "🌐", needsYou: "🔔", blocked: "⛔", working: "🚧", queued: "💤", done: "✅", dropped: "❌" };
const column = (row: string, text: string) => Bun.stringWidth(row.slice(0, row.indexOf(text)));

for (const [name, own] of [["one-cell", {}], ["two-cell", wideIcons]] as const) {
  test(`with ${name} icons the rail's IDs line up, tracks end at the edge and a click on #N opens the PR`, async () => {
    setIcons(own);
    const model = createModel();
    const opened: string[] = [];
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} />, { width: 130, height: 40 });
    try {
      const pr = "https://github.com/o/r/pull/147";
      model.setTasks([
        { id: "T1", title: "Waits on you", stage: "review", status: "needs-you", owned: [] },
        { id: "T2", title: "A prefix far too long to fit the rail: then the rest", stage: "review", status: "working", step: "a step far too long to fit the rail at all", owned: [], pr },
        { id: "T3", title: "Blocked", stage: "build", status: "blocked", owned: [] },
        { id: "T4", title: "Queued", stage: "spec", status: "queued", owned: [] },
      ] as Task[]);
      await settle(t);
      const rows = t.captureCharFrame().split("\n");
      const lines = ["T1", "T2", "T3", "T4"].map((id) => rows.find((r) => new RegExp(`│.*${id} `).test(r))!);
      expect(new Set(lines.map((r) => column(r, r.match(/T\d/)![0]))).size).toBe(1);
      expect(new Set(lines.map((r) => Bun.stringWidth(r.trimEnd()))).size).toBe(1);
      expect(lines[1]).toContain("…");
      const at = rows.findIndex((r) => r.includes("#147"));
      expect(rows[at]).toContain("T2 (#147) ");
      const click = async (col: number) => { await t.mockMouse.click(col, at); await settle(t); };
      // The cell just before #147 is the task's.
      await click(column(rows[at]!, "#147") - 1);
      expect(opened).toEqual([]);
      expect(model.state.thread).toBe("T2");
      model.openTab("chat");
      await settle(t);
      await click(column(rows[at]!, "#147"));
      expect(opened).toEqual([pr]);
    } finally { setIcons(); t.renderer.destroy(); }
  });
}

test("custom two-cell icons show in a thread: the ladder, the third line, a screenshot link and tool calls", async () => {
  setIcons(wideIcons);
  const model = createModel({ quiet: false });
  model.setTasks([{ id: "T1", title: "Title T1", stage: "build", status: "blocked", owned: [], note: "a reason " + "far too long ".repeat(20) }]);
  model.addThread("T1", { kind: "move", stage: "build", text: "Moved to build" });
  model.addThread("T1", { kind: "say", from: "orchestrator", text: "See [the docs](https://x.y/t)." });
  model.addThread("T1", { kind: "result", stage: "build", role: "implement", text: "Built it.", shots: [{ name: "a shot " + "very long ".repeat(20), size: "130x36", path: "/s/a.png" }] });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 80, height: 30 });
  try {
    await settle(t);
    const frame = t.captureCharFrame();
    expect(frame).toContain("✅ spec ── ⛔ build");
    expect(frame).toMatch(/⛔ Blocked: a reason.*…/);
    expect(frame).toContain("🌐 the docs");
    expect(frame).toMatch(/🌐 a shot very long.*…/);
    expect(frame).not.toMatch(/[↗✓■]/);
    const call = { title: "Run " + "x".repeat(100), status: "completed" };
    expect(Bun.stringWidth("✅ " + toolLine(call, 40).text)).toBeLessThanOrEqual(40);
    for (const width of [12, 20, 40]) expect(Bun.stringWidth(foldSpans([call], width).map((s) => s.text).join(""))).toBeLessThanOrEqual(width);
  } finally { setIcons(); t.renderer.destroy(); }
});

test("a custom link icon marks a Markdown link once, whatever characters it holds", () => {
  setIcons({ link: "$]" });
  try {
    expect(markLinks("see [docs](u)")).toBe("see $] [docs](u)");
    expect(markLinks(markLinks("see [docs](u)"))).toBe("see $] [docs](u)");
  } finally { setIcons(); }
});

// ctrl+r and the header's icon show or hide the rail.

async function railApp(width: number, choice: RailChoice = {}, height = 30) {
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const saved: RailChoice[] = [];
  const opened: string[] = [];
  const replies: string[] = [];
  const t = await testRender(() => (
    <App model={model} onSubmit={() => {}} onQuit={() => {}} onReply={(_, text) => replies.push(text)}
      onOpenUrl={(url) => opened.push(url)} rail={{ load: () => choice, save: (c) => saved.push(c) }} />
  ), { width, height, kittyKeyboard: true });
  await settle(t);
  const shown = () => /(Needs you|Running) {2}\d/.test(t.captureCharFrame());
  const press = async () => { t.mockInput.pressKey("r", { ctrl: true }); await settle(t); };
  /** Clicks the header's icon, or a cell beside it. */
  const tap = async (button: 0 | 2 = 0, off = 0) => {
    const x = headerOf(t.captureCharFrame()).indexOf("◧");
    expect(x).toBeGreaterThan(0);
    await t.mockMouse.click(x + off, 0, button);
    await settle(t);
  };
  const find = (text: string) => {
    const lines = t.captureCharFrame().split("\n");
    const y = lines.findIndex((l) => l.includes(text));
    return { x: lines[y]?.indexOf(text) ?? -1, y };
  };
  return { model, saved, opened, replies, shown, press, tap, find, ...t };
}

test("ctrl+r shows the rail on a small screen beside a chat of 60 columns, and hides it again", async () => {
  const t = await railApp(96);
  expect(t.shown()).toBe(false);
  await t.press();
  expect(t.shown()).toBe(true);
  expect(t.captureCharFrame().split("\n")[1]!.indexOf("│")).toBe(60);
  await t.press();
  expect(t.shown()).toBe(false);
  expect(t.saved).toEqual([{ small: true }, { small: false }]);
});

test("the choice under 126 columns and the one from 126 are apart", async () => {
  const t = await railApp(130);
  await t.press();
  expect(t.shown()).toBe(false);
  t.resize(100, 30);
  await settle(t);
  expect(t.shown()).toBe(false);
  await t.press();
  expect(t.shown()).toBe(true);
  t.resize(130, 30);
  await settle(t);
  expect(t.shown()).toBe(false);
  await t.press();
  t.resize(100, 30);
  await settle(t);
  expect(t.shown()).toBe(true);
  expect(t.saved.at(-1)).toEqual({ small: true, wide: true });
});

test("ctrl+r and a click on the header type nothing and leave the draft and the focus alone", async () => {
  const t = await railApp(100);
  await t.mockInput.typeText("half a message");
  for (const toggle of [() => t.press(), () => t.tap()]) {
    await toggle();
    expect(t.model.state.focus).toBe("input");
  }
  expect(t.saved).toHaveLength(2);
  await t.mockInput.typeText("!");
  await settle(t);
  expect(t.captureCharFrame()).toContain("half a message!");
});

test("a click on the header leaves a reply being typed in a thread as it was", async () => {
  const t = await railApp(100);
  await toTasks(t);
  t.mockInput.pressKey("j");
  t.mockInput.pressEnter();
  await settle(t);
  t.mockInput.pressKey("i");
  await settle(t);
  await t.mockInput.typeText("on it");
  await t.tap();
  await t.press();
  expect(t.model.state.replying).toBe(true);
  await t.mockInput.typeText("!");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual(["on it!"]);
});

test("only a left click on the header's target counts", async () => {
  const t = await railApp(100);
  await t.tap(2);
  expect(t.shown()).toBe(false);
  await t.tap();
  expect(t.shown()).toBe(true);
});

test("a click on the space either side of the header's icon counts, and no further", async () => {
  const t = await railApp(100);
  for (const off of [-2, 2]) await t.tap(0, off);
  expect(t.saved).toEqual([]);
  for (const off of [-1, 1]) await t.tap(0, off);
  expect(t.saved).toEqual([{ small: true }, { small: false }]);
});

test("the header's icon shows only from 96 to 125 columns", async () => {
  const t = await railApp(95);
  for (const [width, shown] of [[95, false], [96, true], [125, true], [126, false], [60, false]] as const) {
    t.resize(width, 30);
    await settle(t);
    expect(headerOf(t.captureCharFrame()).includes("◧"), `${width}`).toBe(shown);
    expect(headerOf(t.captureCharFrame())).not.toContain("ctrl+r");
  }
});

test("the header's icon shows on Chat and Tasks just before a stopping state", async () => {
  const t = await railApp(96);
  t.model.setRun(5_000_000, 5_000_000);
  await settle(t);
  for (const tab of ["chat", "tasks"]) {
    if (tab === "tasks") await toTasks(t);
    expect(headerOf(t.captureCharFrame())).toMatch(/Chat {2}Tasks ◆ 3 {2}Orbit +◧ {2}■ budget spent .*\? keys $/);
  }
  t.model.openOrbit();
  await settle(t);
  expect(headerOf(t.captureCharFrame())).not.toContain("◧");
  await t.press();
  expect(t.saved).toEqual([]);
});

test("under 96 columns ctrl+r says what the terminal needs, and keep the saved choice", async () => {
  const t = await railApp(95, { small: true });
  expect(t.shown()).toBe(false);
  await t.press();
  expect(t.captureCharFrame()).toContain("the terminal needs 96 columns to show tasks");
  expect(t.shown()).toBe(false);
  expect(t.saved).toEqual([]);
  t.resize(96, 30);
  await settle(t);
  expect(t.shown()).toBe(true);
});

test("where the reply label leaves less room, the notice is short", async () => {
  const t = await railApp(60);
  await toTasks(t);
  t.mockInput.pressEnter();
  await settle(t);
  await t.press();
  expect(t.captureCharFrame()).toContain("tasks need 96 columns");
});

test("with the rail shown on a small screen, a task opens beside it and its PR number opens the PR", async () => {
  const t = await railApp(100, { small: true }, 60);
  t.model.setTasks(t.model.state.tasks.map((x) => (x.id === "T2" ? { ...x, pr: "https://github.com/o/r/pull/147" } : x)));
  await settle(t);
  const pr = t.find("#147");
  await t.mockMouse.click(pr.x + 1, pr.y);
  await settle(t);
  expect(t.opened).toEqual(["https://github.com/o/r/pull/147"]);
  expect(t.model.state.screen).toBe("chat");
  const row = t.find("T2 ");
  await t.mockMouse.click(row.x, row.y);
  await settle(t);
  expect(t.model.state.screen).toBe("tasks");
  expect(t.model.state.thread).toBe("T2");
  expect(t.model.state.listed).toBe(false);
  expect(t.shown()).toBe(true);
});

test("showing the rail from the list opens the row you were on beside it", async () => {
  const t = await railApp(100);
  await toTasks(t);
  expect(t.model.state.listed).toBe(true);
  t.mockInput.pressKey("j");
  await settle(t);
  await t.press();
  expect(t.model.state.listed).toBe(false);
  expect(t.model.state.thread).toBe("T6");
  expect(t.captureCharFrame()).toContain("T6 Key bar and modes");
});

test("with the rail hidden on a wide screen, Tasks is the full-width list, then a thread, then the list", async () => {
  const t = await railApp(130, { wide: false });
  await toTasks(t);
  expect(t.model.state.listed).toBe(true);
  t.mockInput.pressKey("j");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.model.state.thread).toBe("T6");
  expect(t.captureCharFrame()).not.toContain("◆ Needs you  3");
  t.mockInput.pressEscape();
  await settle(t);
  expect(t.model.state.listed).toBe(true);
});

/** A chat with more notices than fit, so it can scroll. */
async function longChat(width = 130, kitty = false) {
  const t = await setup(width, 30, kitty);
  for (let i = 0; i < 60; i++) t.model.notice("row " + i + ".");
  await settle(t);
  const press = async (key: string, mods?: { ctrl?: boolean; super?: boolean; shift?: boolean }) => {
    if (key === "esc") t.mockInput.pressEscape();
    else if (key === "enter") t.mockInput.pressEnter();
    else if (key === "up" || key === "down") t.mockInput.pressArrow(key);
    else if (key === "pageup" || key === "pagedown") t.mockInput.pressKey(key === "pageup" ? "\x1b[5~" : "\x1b[6~");
    else if (key === "home" || key === "end") t.mockInput.pressKey(key === "home" ? KeyCodes.HOME : KeyCodes.END);
    else t.mockInput.pressKey(key, mods);
    await settle(t);
    await settle(t);
  };
  const type = async (text: string) => { await t.mockInput.typeText(text); await settle(t); };
  /** The numbers of the notices on screen. */
  const rows = () => [...t.captureCharFrame().matchAll(/row (\d+)\./g)].map((x) => Number(x[1]));
  const textarea = () => find(t.renderer.root);
  const find = (node: any): any => (node.constructor.name === "TextareaRenderable" ? node : node.getChildren().map(find).find(Boolean));
  return { ...t, press, type, rows, textarea };
}

test("esc leaves the chat's input, keeps the draft, and i or enter goes back with the cursor where it was", async () => {
  for (const back of ["i", "enter"]) {
    const t = await longChat();
    await t.type("hello");
    t.textarea().cursorOffset = 2;
    await t.press("esc");
    expect(t.model.typing()).toBe(false);
    expect(t.textarea().focused).toBe(false);
    for (const key of ["a", "q", "x", "esc", "up", "down"]) await t.press(key);
    expect(t.textarea().plainText).toBe("hello");
    expect(t.model.typing()).toBe(false);
    await t.press(back);
    expect(t.textarea().focused).toBe(true);
    expect(t.textarea().plainText).toBe("hello");
    expect(t.textarea().cursorOffset).toBe(2);
    expect(t.sent).toEqual([]);
    await t.type("X");
    expect(t.textarea().plainText).toBe("heXllo");
  }
});

test("a click on the input goes back to typing", async () => {
  const t = await longChat();
  await t.press("esc");
  const box = t.textarea();
  await t.mockMouse.click(box.x + 1, box.y);
  await settle(t);
  expect(t.model.typing()).toBe(true);
  expect(t.textarea().focused).toBe(true);
});

test("with the input left, j and k scroll the chat by the same few lines, after a click on the history too", async () => {
  const t = await longChat();
  await t.press("esc");
  const top = () => t.rows()[0]!;
  const bottom = top();
  await t.press("k");
  const step = bottom - top();
  expect(step).toBeGreaterThan(0);
  expect(step).toBeLessThan(4);
  await t.press("k");
  await t.press("k");
  await t.press("k");
  const up = top();
  await t.press("j");
  const down = top() - up;
  await t.press("k");
  expect(top()).toBe(up);
  expect(down).toBe(step);
  await t.mockMouse.click(10, 6);
  await settle(t);
  // The history takes no focus, so its own keys don't run: one step each, and the arrows do nothing.
  await t.press("j");
  expect(top() - up).toBe(down);
  await t.press("k");
  expect(top()).toBe(up);
  await t.press("up");
  await t.press("down");
  expect(top()).toBe(up);
  const read = t.rows();
  t.model.notice("row 60.");
  t.model.stream("streamed reply");
  await settle(t);
  await settle(t);
  expect(t.rows()).toEqual(read);
});

test("the input left shows a faint rule, a dim draft and no new hints, and typing puts them back", async () => {
  const t = await longChat();
  await t.type("my draft");
  const look = () => {
    const lines = t.captureSpans().lines;
    const span = (text: string) => lines.flatMap((l) => l.spans).find((x) => x.text.includes(text))!.fg;
    const rule = lines.map((l) => l.spans.map((x) => x.text).join("")).findIndex((l) => l.includes("my draft")) - 1;
    return { draft: span("my draft"), rule: lines[rule]!.spans.find((x) => x.text.includes("─"))!.fg, header: lines[0]!.spans.map((x) => x.text).join(""), ruleText: lines[rule]!.spans.map((x) => x.text).join("") };
  };
  const before = look();
  await t.press("esc");
  const left = look();
  expect(left.rule.equals(RGBA.fromHex(colour.faint))).toBe(true);
  expect(left.draft.equals(RGBA.fromHex(colour.dim))).toBe(true);
  expect(before.draft.equals(RGBA.fromHex(colour.text!))).toBe(true);
  expect(t.textarea().focused).toBe(false);
  expect(still(left.header)).toBe(still(before.header));
  expect(still(left.ruleText)).toBe(still(before.ruleText));
  await t.press("i");
  const after = look();
  expect(after.draft.equals(before.draft)).toBe(true);
  expect(after.rule.equals(before.rule)).toBe(true);
});

test("esc closes the / list first, keeping the text, and the next one leaves the input", async () => {
  const t = await longChat();
  await t.type("/re");
  expect(t.captureCharFrame()).toContain("/restart");
  await t.press("esc");
  expect(t.captureCharFrame()).not.toContain("/restart");
  expect(t.textarea().plainText).toBe("/re");
  expect(t.model.typing()).toBe(true);
  await t.type("s");
  expect(t.captureCharFrame()).toContain("/restart");
  await t.press("esc");
  await t.press("esc");
  expect(t.model.typing()).toBe(false);
  expect(t.textarea().plainText).toBe("/res");
});

test("enter after esc closes the / list sends the line as typed, and runs only a command typed in full", async () => {
  const model = createModel();
  model.setCommands([{ name: "review", desc: "review the code" }]);
  const sent: string[] = [];
  const commands: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n) => commands.push(n)} />, { width: 100, height: 24 });
  await t.renderOnce();
  /** Types a line whose list shows, closes the list with esc, moves the cursor to the start if asked, then sends. */
  const closeAndSend = async (text: string, listed: string, toStart = false) => {
    await t.mockInput.typeText(text);
    await settle(t);
    expect(t.captureCharFrame()).toContain(listed);
    t.mockInput.pressEscape();
    await settle(t);
    await settle(t);
    expect(t.captureCharFrame()).not.toContain(listed);
    if (toStart) for (const _ of text) t.mockInput.pressArrow("left");
    await settle(t);
    t.mockInput.pressEnter();
    await settle(t);
    return { sent: sent.splice(0), commands: commands.splice(0) };
  };
  const review = "review the code";
  expect(await closeAndSend("please run /review", review)).toEqual({ sent: ["please run /review"], commands: [] });
  expect(await closeAndSend("please run /rev", review)).toEqual({ sent: ["please run /rev"], commands: [] });
  expect(await closeAndSend("please run /review", review, true)).toEqual({ sent: ["please run /review"], commands: [] });
  expect(await closeAndSend("/re", "/restart")).toEqual({ sent: ["/re"], commands: [] });
  expect(await closeAndSend("/rev", review)).toEqual({ sent: ["/rev"], commands: [] });
  expect(await closeAndSend("/review", review)).toEqual({ sent: ["/review"], commands: [] });
  expect(await closeAndSend("/halt", "stop every agent and merging, ")).toEqual({ sent: [], commands: ["halt"] });
});

test("esc in the key list closes it and doesn't leave the input", async () => {
  const t = await longChat();
  await t.press("?");
  expect(t.captureCharFrame()).toContain("any key closes this");
  await t.press("esc");
  expect(t.captureCharFrame()).not.toContain("any key closes this");
  expect(t.model.typing()).toBe(true);
});

test("the chat's input has focus again each time you come back to the tab", async () => {
  const t = await longChat();
  expect(t.model.typing()).toBe(true);
  for (const tab of ["tasks", "orbit"] as const) {
    await t.press("esc");
    t.model.openTab(tab);
    await settle(t);
    t.model.openTab("chat");
    await settle(t);
    expect(t.model.typing()).toBe(true);
    expect(t.textarea().focused).toBe(true);
  }
});

test("with the input left, a plan question's picker takes no keys until i or enter goes back", async () => {
  for (const back of ["i", "enter"]) {
    const t = await withPlan();
    const press = async (key: "esc" | "enter" | "down" | "i") => {
      if (key === "esc") t.mockInput.pressEscape();
      else if (key === "enter") t.mockInput.pressEnter();
      else if (key === "down") t.mockInput.pressArrow("down");
      else t.mockInput.pressKey(key);
      await settle(t);
      await settle(t);
    };
    await press("esc");
    expect(t.model.typing()).toBe(false);
    await press("down");
    await press(back as "i" | "enter");
    expect(t.sent).toEqual([]);
    expect(t.model.typing()).toBe(true);
    await press("enter");
    expect(t.sent).toEqual(["a) one feature"]);
  }
});

test("esc on a plan question's own row steps back without leaving the input, and a new question takes focus", async () => {
  const t = await withPlan();
  for (const _ of [1, 2]) t.mockInput.pressArrow("down");
  await settle(t);
  await settle(t);
  t.mockInput.pressEscape();
  await settle(t);
  await settle(t);
  expect(t.model.typing()).toBe(true);
  t.mockInput.pressEscape();
  await settle(t);
  await settle(t);
  expect(t.model.typing()).toBe(false);
  t.model.setPlan({ id: "plan-question-b", text: planText, at: Date.now() });
  await settle(t);
  await settle(t);
  expect(t.model.typing()).toBe(true);
});

test("with the input left, the scrolling keys work even with a draft", async () => {
  const t = await longChat(130, true);
  await t.type("a draft");
  await t.press("esc");
  const top = () => t.rows()[0]!;
  const bottom = top();
  await t.press("u", { ctrl: true });
  expect(top()).toBeLessThan(bottom);
  await t.press("d", { ctrl: true });
  expect(top()).toBe(bottom);
  await t.press("pageup");
  expect(top()).toBeLessThan(bottom);
  await t.press("pagedown");
  expect(top()).toBe(bottom);
  await t.press("home");
  expect(top()).toBe(0);
  await t.press("end");
  expect(t.rows()).toContain(59);
  await t.press(KeyCodes.ARROW_UP, { super: true });
  expect(top()).toBe(0);
  await t.press(KeyCodes.ARROW_DOWN, { super: true });
  expect(t.rows()).toContain(59);
  expect(t.textarea().plainText).toBe("a draft");
});

for (const kitty of [false, true]) {
  test(`with the input left, gg jumps to the top and G to the latest, which follows again${kitty ? ", with the kitty protocol" : ""}`, async () => {
    for (const draft of ["", "a draft"]) {
      const t = await longChat(130, kitty);
      if (draft) await t.type(draft);
      await t.press("esc");
      const G = () => (kitty ? t.press("g", { shift: true }) : t.press("G"));
      await t.press("g");
      await t.press("g");
      expect(t.rows()[0]).toBe(0);
      expect(t.rows()).not.toContain(59);
      await G();
      expect(t.rows()).toContain(59);
      expect(t.textarea().plainText).toBe(draft);
      t.model.notice("row 60.");
      await settle(t);
      await settle(t);
      expect(t.rows()).toContain(60);
    }
  });
}

test("with the input left, a single g does nothing and the key after it runs as usual", async () => {
  const t = await longChat();
  await t.press("esc");
  const top = () => t.rows()[0]!;
  const bottom = top();
  await t.press("g");
  expect(top()).toBe(bottom);
  await t.press("k");
  const up = top();
  expect(up).toBeLessThan(bottom);
  await t.press("g");
  await t.press("j");
  expect(top()).toBe(bottom);
  await t.press("g");
  expect(top()).toBe(bottom);
  await t.press("k");
  await t.press("g");
  await t.press("G");
  expect(top()).toBe(bottom);
  await t.press("g");
  expect(top()).toBe(bottom);
  await t.press("i");
  expect(t.model.typing()).toBe(true);
  await t.press("esc");
  await t.press("g");
  await t.press("i");
  expect(t.model.typing()).toBe(true);
  expect(t.textarea().plainText).toBe("");
});

test("while you type in the chat's input, g and G go into the text and the chat stays put", async () => {
  const t = await longChat();
  const before = t.rows();
  for (const key of ["g", "g", "G"]) await t.press(key);
  expect(t.textarea().plainText).toBe("ggG");
  expect(t.rows()).toEqual(before);
});

for (const width of [80, 130]) {
  test(`the key list on Chat names esc, j/k and i/enter at ${width}x24`, async () => {
    const t = await setup(width, 24);
    t.mockInput.pressKey("?");
    await settle(t);
    const f = t.captureCharFrame();
    expect(f).toMatch(/esc +leave the input/);
    expect(f).toMatch(/j\/k +scroll a few lines/);
    expect(f).toMatch(/i\/enter +back to typing/);
    expect(f).toMatch(/Home\/gg +scroll to top/);
    expect(f).toMatch(/End\/G +scroll to latest/);
    expect(f).toContain(" keys ");
    expect(f).toContain("any key closes this");
  });
}

// A thread's own slash commands. The agent's commands and Orbit's are loaded too, and never show there.
async function threadCommands(id: string, width = 130, height = 40) {
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  model.setCommands([{ name: "compact", desc: "agent's compact" }, { name: "cost-report", desc: "agent's report" }]);
  const calls: string[] = [];
  const t = await testRender(() => (
    <App model={model} onSubmit={(x) => calls.push("submit " + x)} onQuit={() => {}} onCommand={(n) => calls.push("chat /" + n)} onChangeModel={(x) => calls.push("model " + x)}
      onReply={(x, text) => calls.push(`reply ${x}: ${text}`)} onDecide={(x, choice) => { calls.push(`${choice} ${x}`); recordDecision(model, x, choice); }} />
  ), { width, height });
  open.push(t);
  model.openThread(id);
  await settle(t);
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      if (key === "esc") { t.mockInput.pressEscape(); await Bun.sleep(50); }
      else if (key === "enter") t.mockInput.pressEnter();
      else if (key === "tab") t.mockInput.pressTab();
      else if (key === "up" || key === "down") t.mockInput.pressArrow(key);
      else t.mockInput.pressKey(key);
      await settle(t);
    }
  };
  const type = async (text: string) => { await t.mockInput.typeText(text); await settle(t); };
  /** The list's rows: each command's name, with › before the highlighted one. */
  const rows = () => {
    const lines = t.captureCharFrame().split("\n").map((l) => l.trim());
    return lines.flatMap((l) => /^(›?\/[a-z-]+) {2,}[^\s│]/.exec(l)?.[1] ?? []);
  };
  const input = () => t.renderer.currentFocusedEditor?.plainText;
  return { model, calls, press, type, rows, input, ...t };
}

test("/ in a thread opens the reply holding / with only that task's commands, and typing / there does the same", async () => {
  const t = await threadCommands("T3");
  await t.press("/");
  expect(t.model.state.replying).toBe(true);
  expect(t.input()).toBe("/");
  expect(t.rows()).toEqual(["›/model", "/spec", "/review", "/cost"]);
  await t.press("esc", "esc");
  expect(t.model.state.replying).toBe(false);
  await t.press("i");
  t.mockInput.pressBackspace();
  await settle(t);
  expect(t.rows()).toEqual([]);
  await t.type("/");
  expect(t.rows()).toEqual(["›/model", "/spec", "/review", "/cost"]);
});

test("each command is listed only when it can run on the open task", async () => {
  const listed = async (id: string, change?: (m: Setup["model"]) => void) => {
    const t = await threadCommands(id);
    change?.(t.model);
    await t.press("/");
    return t.rows().map((r) => r.replace("›", ""));
  };
  // Held at merge with steps, and done.
  expect(await listed("T9")).toEqual(["/walkthrough", "/review", "/cost"]);
  expect(await listed("T1")).toEqual(["/review", "/cost"]);
  // At spec in a repo with other lifecycles, and with no spec yet.
  expect(await listed("T7")).toEqual(["/model", "/cost", "/lifecycle"]);
  expect(await listed("T7", (m) => m.setLifecycles([]))).toEqual(["/model", "/cost"]);
  // Blocked with only retry and drop, then with checks to run again.
  expect(await listed("T6")).not.toContain("/checks");
  expect(await listed("T6", (m) => m.message({ id: "T6-again", taskId: "T6", stage: "build", from: "Orbit", title: "x", summary: "x", actions: ["open PR anyway", "stop", "run checks again"] }))).toContain("/checks");
  expect(await listed("T6", (m) => m.upsertTask({ ...m.state.tasks.find((x) => x.id === "T6")!, status: "dropped" }))).not.toContain("/model");
});

test("a thread's / list filters, moves, completes with tab and closes with the first esc", async () => {
  const t = await threadCommands("T3");
  await t.press("/", "down");
  expect(t.rows()).toEqual(["/model", "›/spec", "/review", "/cost"]);
  await t.press("up", "up");
  expect(t.rows()).toEqual(["/model", "/spec", "/review", "›/cost"]);
  await t.type("r");
  expect(t.rows()).toEqual(["›/review"]);
  await t.press("tab");
  expect(t.input()).toBe("/review");
  expect(t.model.state.screen).toBe("tasks");
  await t.press("esc");
  expect(t.rows()).toEqual([]);
  expect(t.model.state.replying).toBe(true);
  expect(t.input()).toBe("/review");
  await t.press("esc");
  expect(t.model.state.replying).toBe(false);
  // The draft is still there, and / lists it again as it is.
  await t.press("/");
  expect(t.input()).toBe("/review");
  expect(t.rows()).toEqual(["›/review"]);
  await t.press("enter");
  expect(t.model.state.highlight).toStartWith("result:");
  expect(t.calls).toEqual([]);
});

test("/ keeps an unsent draft as it is", async () => {
  const t = await threadCommands("T3");
  await t.press("i");
  await t.type("half a thought");
  await t.press("esc", "/");
  expect(t.model.state.replying).toBe(true);
  expect(t.input()).toBe("half a thought");
  expect(t.rows()).toEqual([]);
});

test("each command does its key's job on the open task and clears the reply, leaving its view open", async () => {
  const run = async (id: string, name: string, key?: string) => {
    const t = await threadCommands(id);
    if (key) await t.press(key);
    await t.press("/");
    await t.type(name);
    await t.press("enter");
    expect(t.model.state.replying, name).toBe(false);
    const { calls, model } = t;
    await t.press("i");
    // Nothing is left in the reply.
    expect(t.input(), name).toBe("");
    return { calls, model };
  };
  const view = async (id: string, name: string, key: string, open: "walkOpen" | "breakdown") => {
    for (const first of [undefined, key]) {
      const t = await threadCommands(id);
      if (first) { await t.press(first); expect(t.model.state[open]).toBe(true); }
      await t.press("/");
      await t.type(name);
      await t.press("enter");
      expect(t.model.state[open], `/${name}`).toBe(true);
      expect(t.model.state.replying).toBe(false);
      expect(t.calls).toEqual([]);
    }
  };
  for (const [name, mark] of [["spec", "spec:2"], ["review", "result:"]] as const) {
    const t = await threadCommands("T3");
    await t.press("/");
    await t.type(name);
    await t.press("enter");
    expect(t.model.state.highlight, `/${name}`).toStartWith(mark);
    expect(t.model.state.replying).toBe(false);
    expect(t.calls).toEqual([]);
  }
  await view("T9", "walkthrough", "w", "walkOpen");
  await view("T3", "cost", "c", "breakdown");
  expect((await run("T3", "model")).calls).toEqual(["model T3"]);
  const t = await threadCommands("T7");
  await t.press("/");
  await t.type("li");
  await t.press("enter");
  expect(t.model.state.picking).toBe("T7");
  expect(t.model.state.replying).toBe(false);
  const c = await threadCommands("T6");
  c.model.message({ id: "T6-again", taskId: "T6", stage: "build", from: "Orbit", title: "x", summary: "x", actions: ["open PR anyway", "stop", "run checks again"] });
  await c.press("/");
  await c.type("checks");
  await c.press("enter");
  expect(c.calls).toEqual(["again T6-again"]);
});

test("a command that can't run now sends nothing and says so, even with its list closed", async () => {
  const t = await threadCommands("T3");
  await t.press("/");
  await t.type("walkthrough");
  await t.press("enter");
  expect(t.calls).toEqual([]);
  expect(t.captureCharFrame()).toContain("/walkthrough can't run on T3 now");
  expect(t.model.state.walkOpen).toBe(false);
  // esc closed the list, but the whole name is still a command.
  const c = await threadCommands("T3");
  await c.press("/");
  await c.type("model");
  await c.press("esc", "enter");
  expect(c.calls).toEqual(["model T3"]);
});

test("other text that starts with / is a reply, and / in a note or your own answer is only text", async () => {
  const t = await threadCommands("T3");
  for (const text of ["/src/app.ts is wrong", "/model is too slow", "/compact", "/quit"]) {
    await t.press("/");
    await t.type(text.slice(1));
    expect(t.rows()).toEqual([]);
    await t.press("enter");
    expect(t.calls.splice(0)).toEqual(["reply T3: " + text]);
  }
  // A line comment's note.
  await landOnSpec(t);
  await t.press("n", "enter");
  expect(t.model.state.comment?.typing).toBeDefined();
  await t.type("/cost");
  expect(t.rows()).toEqual([]);
  await t.press("enter");
  expect(t.calls).toHaveLength(1);
  expect(t.calls[0]).toStartWith("reply T3: ");
  expect(t.calls[0]).toEndWith("/cost");
  // A question's own-answer row.
  const q = await threadCommands("T6");
  q.model.message({ id: "T6-question-1", taskId: "T6", stage: "build", from: "Orchestrator", title: "x", summary: "Which?\n\na) One\nb) Two" });
  await settle(q);
  await q.press("down", "down", "/");
  expect(q.model.state.replying).toBe(false);
  expect(q.rows()).toEqual([]);
  await q.type("cost");
  await q.press("enter");
  expect(q.calls).toEqual(["reply T6: /cost"]);
});

test("in Chat and on Orbit, / still lists Orbit's commands and the agent's, even after a thread", async () => {
  const t = await threadCommands("T3");
  for (const tab of ["chat", "orbit"] as const) {
    t.model.openTab(tab);
    t.model.setFocus("input");
    await settle(t);
    await t.type("/mo");
    expect(t.captureCharFrame()).toContain("pick the orchestrator's model and effort");
    await t.press("enter");
    expect(t.calls.splice(0)).toEqual(["chat /model"]);
    await t.type("/comp");
    expect(t.captureCharFrame()).toContain("agent's compact");
    await t.press("enter");
    expect(t.calls.splice(0)).toEqual(["submit /compact"]);
  }
});

test("on the narrow task list / does nothing", async () => {
  const t = await threadCommands("T3", 80, 24);
  t.model.list();
  await settle(t);
  await t.press("/");
  expect(t.model.state.replying).toBe(false);
  expect(t.rows()).toEqual([]);
});

// tui.keys: the user's own keys, by action name. Each test sets them as run.tsx does, then puts the defaults back.
import { setKeys, type Keys as UserKeys } from "../src/tui/keys.ts";

const withKeys = async (own: Partial<UserKeys>, run: () => Promise<void>) => {
  setKeys(own);
  try { await run(); } finally { setKeys(); }
};

test("changed thread keys do their jobs, and the old keys no longer do", () => withKeys({ toggleQuiet: "z", toggleDone: "u", openOrbit: "m", openCost: "y", nextTask: "ctrl+n", previousTask: "ctrl+p", openMarked: "t" }, async () => {
  const { t, model } = await highlightThread();
  const press = async (key: string, mods?: { ctrl?: boolean }) => { t.mockInput.pressKey(key, mods); await settle(t); };
  const s = model.state;
  const quiet = s.quiet;
  await press("f"); expect(s.quiet).toBe(quiet);
  await press("z"); expect(s.quiet).toBe(!quiet);
  await press("z");
  await press("d"); expect(s.showDone).toBe(false);
  await press("u"); expect(s.showDone).toBe(true);
  await press("c"); expect(s.breakdown).toBe(false);
  await press("y"); expect(s.breakdown).toBe(true);
  await press("y");
  await press(" "); expect(s.highlight).toBeUndefined();
  await press("t"); expect(s.highlight).toBeDefined();
  expect(t.captureCharFrame()).toContain("t open or close");
  t.mockInput.pressEscape(); await Bun.sleep(50); await settle(t);
  await press("j"); expect(s.thread).toBe("T1");
  await press("n", { ctrl: true }); expect(s.thread).toBe("T2");
  await press("p", { ctrl: true }); expect(s.thread).toBe("T1");
  await press("l"); expect(s.screen).toBe("tasks");
  await press("m"); expect(s.screen).toBe("orbit");
  t.renderer.destroy();
}));

test("changed decision, reply and dock keys work, and the key row shows them", () => withKeys({ approve: "y", reject: "u", reply: "b", expandDock: "p" }, async () => {
  const model = createModel({ quiet: false });
  model.upsertTask({ id: "T3", title: "Add a", stage: "build", step: "build", status: "blocked", owned: [], note: "a reason " + "far too long ".repeat(40) });
  model.message({ id: "T3-blocked-a", taskId: "T3", stage: "build", from: "Orbit", title: "T3 Add a - blocked", summary: "x" });
  model.openThread("T3");
  const decided: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onDecide={(_, choice) => { decided.push(choice); }} />, { width: 100, height: 40 });
  const press = async (key: string) => { t.mockInput.pressKey(key); await settle(t); };
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("p expand");
  expect(f).toContain("y approve");
  expect(f).toContain("u reject");
  expect(f).toContain("b reply to the");
  await press("x"); expect(model.state.leadOpen).toBeUndefined();
  await press("p"); expect(t.captureCharFrame()).toContain("p fold");
  await press("a"); await press("r"); await press("i");
  expect(decided).toEqual([]);
  expect(model.state.replying).toBe(false);
  await press("b"); expect(model.state.replying).toBe(true);
  // Replying, the dock is one line with the ask's keys and no reply key.
  const dockLine = t.captureCharFrame().split("\n").find((l) => l.includes("┃"))!;
  expect(dockLine).toContain("y approve   u reject");
  expect(dockLine).not.toContain("b reply");
  t.mockInput.pressEscape(); await Bun.sleep(50); await settle(t);
  await press("y"); await press("u");
  expect(decided).toContain("approve");
  t.renderer.destroy();
}));

test("changed chat keys scroll, leave nothing on the old keys, and show in the key list", () => withKeys({ scrollUp: "u", scrollDown: "d", jumpToTop: "t", jumpToLatest: "b", startTyping: "a", halfPageUp: "ctrl+b", halfPageDown: "ctrl+f", toggleTools: "ctrl+y", nextTab: "ctrl+n", showKeys: "," }, async () => {
  const t = await longChat(130);
  await t.press("esc");
  const top = () => t.rows()[0]!;
  const bottom = top();
  await t.press("k"); await t.press("g"); await t.press("g"); await t.press("u", { ctrl: true });
  expect(top()).toBe(bottom);
  await t.press("u"); expect(top()).toBeLessThan(bottom);
  await t.press("d"); expect(top()).toBe(bottom);
  await t.press("b", { ctrl: true }); expect(top()).toBeLessThan(bottom);
  await t.press("f", { ctrl: true }); expect(top()).toBe(bottom);
  await t.press("t"); expect(top()).toBe(0);
  await t.press("G"); expect(top()).toBe(0);
  await t.press("b"); expect(top()).toBe(bottom);
  await t.press("t", { ctrl: true }); expect(t.model.state.showTools).toBe(false);
  await t.press("y", { ctrl: true }); expect(t.model.state.showTools).toBe(true);
  await t.press("?"); expect(t.captureCharFrame()).not.toContain("any key closes this");
  expect(t.captureCharFrame().split("\n")[0]).toContain(", keys");
  await t.press(",");
  const list = t.captureCharFrame();
  expect(list).toMatch(/u\/d|d\/u/);
  expect(list).toContain("ctrl+b/f");
  expect(list).toMatch(/Home\/t +scroll to top/);
  expect(list).toMatch(/End\/b +scroll to latest/);
  expect(list).toMatch(/a\/enter +back to typing/);
  expect(list).toContain("ctrl+n/shift+tab");
  expect(list).toContain("ctrl+y");
  await t.press("esc");
  t.mockInput.pressTab(); await settle(t); expect(t.model.state.screen).toBe("chat");
  await t.press("n", { ctrl: true }); expect(t.model.state.screen).toBe("tasks");
  t.model.openTab("chat"); await settle(t);
  await t.press("esc");
  await t.press("i"); expect(t.model.typing()).toBe(false);
  await t.press("a"); expect(t.model.typing()).toBe(true);
  expect(t.textarea().plainText).toBe("");
  t.renderer.destroy();
}));

test("tab still completes a / command when nextTab is another key", () => withKeys({ nextTab: "ctrl+n" }, async () => {
  const t = await longChat();
  await t.type("/rel");
  t.mockInput.pressTab(); await settle(t);
  expect(t.textarea().plainText).toBe("/reload");
  expect(t.model.state.screen).toBe("chat");
  t.renderer.destroy();
}));

test("jumpToTop as a doubled letter counts two presses of it, with nothing in between", () => withKeys({ jumpToTop: "zz" }, async () => {
  const t = await longChat();
  await t.press("esc");
  const top = () => t.rows()[0]!;
  const bottom = top();
  await t.press("g"); await t.press("g"); expect(top()).toBe(bottom);
  await t.press("z"); expect(top()).toBe(bottom);
  await t.press("x"); await t.press("z"); expect(top()).toBe(bottom);
  await t.press("z"); expect(top()).toBe(0);
  await t.press("?");
  expect(t.captureCharFrame()).toMatch(/Home\/zz +scroll to top/);
  t.renderer.destroy();
}));

for (const action of ["openCost", "commentOnLine"] as const) {
  test(`an option's letter answers a question even when ${action} has that key`, () => withKeys({ [action]: "b" }, async () => {
    for (const view of [false, true]) {
      const t = await openQuestion(["keep it", "warn", "remove it"]);
      // A mark takes the picker's keys, so the thread's own layer answers.
      if (view) t.model.setHighlight("spec:1");
      await settle(t);
      await t.press("b");
      expect(t.replies).toEqual(["T1: b"]);
      t.renderer.destroy();
    }
  }));
}

test("n is an answer while a spec is open only once commentOnLine has another key", async () => {
  const options = Array.from({ length: 14 }, (_, i) => "option " + i);
  for (const [own, replies, comments] of [[{}, [], true], [{ commentOnLine: "z" }, ["T1: n"], false]] as const) {
    await withKeys(own, async () => {
      const t = await openQuestion(options);
      t.model.addThread("T1", { kind: "result", stage: "spec", role: "spec", text: "## What to build\nA thing.\n\n## Acceptance criteria\n1. It starts.", checks: [] });
      await landOnSpec(t);
      await t.press("n");
      expect(t.replies).toEqual([...replies]);
      expect(!!t.model.state.comment).toBe(comments);
      t.renderer.destroy();
    });
  }
});

test("hints show changed keys: the empty Tasks lines, the done hint, folded code and the tool fold", () => withKeys({ toggleDone: "u", nextTask: "ctrl+n", previousTask: "ctrl+p", nextTab: "ctrl+y", openCode: "ctrl+e", toggleTools: "f5" }, async () => {
  const model = createModel();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 30 });
  model.openTab("tasks"); await settle(t);
  expect(t.captureCharFrame()).toContain("ctrl+y goes back to the chat.");
  model.setTasks([{ id: "T1", title: "Title T1", stage: "merge", status: "done", owned: [] }]); await settle(t);
  expect(t.captureCharFrame()).toContain("u shows the done tasks.");
  expect(t.captureCharFrame()).toContain("u to show");
  model.setTasks([{ id: "T2", title: "Title T2", stage: "build", status: "working", owned: [] }]); await settle(t);
  expect(t.captureCharFrame()).toContain("ctrl+n/ctrl+p moves between them.");
  model.openTab("chat");
  model.stream("```\n" + Array.from({ length: 20 }, (_, i) => "line " + i).join("\n") + "\n```");
  await settle(t);
  expect(t.captureCharFrame()).toContain("ctrl+e open");
  t.renderer.destroy();
  expect(foldSpans([{ title: "Read a", status: "completed" }], 40).map((x) => x.text).join("")).toEndWith(" · f5");
}));

// T225: PR links in Orbit's chat lines.
test("a PR's URL in a notice, record or warning shows as ↗ #N, and a click on the number opens it", async () => {
  const model = createModel();
  const url = (n: number) => "https://github.com/olimorris/agentsdk.nvim/pull/" + n;
  model.notice("T55 done: its PR was merged outside Orbit: " + url(113), "good");
  model.record("handled", "T56 - see " + url(114) + ".");
  model.warn("T57 is stuck on " + url(115));
  const opened: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} onCopy={() => {}} />, { width: 130, height: 30 });
  try {
    await settle(t);
    const frame = t.captureCharFrame();
    expect(frame).not.toContain("github.com");
    const rows = frame.split("\n");
    for (const n of [113, 114, 115]) {
      const at = rows.findIndex((l) => l.includes("#" + n));
      expect(rows[at]).toContain("↗\u00a0#" + n);
      const spans = t.captureSpans().lines[at]!.spans;
      const underlined = spans.filter((s) => s.attributes & TextAttributes.UNDERLINE).map((s) => s.text);
      expect(underlined).toEqual(["#" + n]);
      // The icon isn't a link. Both ends of the number are.
      const col = rows[at]!.indexOf("#" + n);
      await t.mockMouse.click(col - 2, at);
      await t.mockMouse.click(col, at);
      await t.mockMouse.click(col + 3, at);
      await t.mockMouse.click(col + 4, at);
      await settle(t);
      expect(opened.splice(0)).toEqual([url(n), url(n)]);
    }
    expect(model.state.items.map((i) => (i as { text: string }).text).join(" ")).toContain(url(113));
    expect(model.state.focus).toBe("input");
  } finally { t.renderer.destroy(); }
});

test("a wrapped record lines up under its text, and its PR number still opens on a later line", async () => {
  const model = createModel();
  const pr = "https://github.com/o/r/pull/113";
  model.record("handled", "T55 " + "Document what an ACP agent does without asking - ".repeat(2) + "it was merged outside Orbit: " + pr);
  const opened: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} />, { width: 70, height: 30 });
  try {
    await settle(t);
    const rows = t.captureCharFrame().split("\n");
    const first = rows.findIndex((l) => l.includes("T55"));
    const last = rows.findIndex((l) => l.includes("#113"));
    expect(last).toBeGreaterThan(first);
    const indent = rows[first]!.indexOf("T55");
    for (const row of rows.slice(first + 1, last + 1)) expect(row.search(/\S/)).toBe(indent);
    await t.mockMouse.click(rows[last]!.indexOf("#113") + 1, last);
    await settle(t);
    expect(opened).toEqual([pr]);
  } finally { t.renderer.destroy(); }
});

test("a merged run of notices shows ↗ #N too, and its number opens the PR", async () => {
  const model = createModel();
  const pr = "https://github.com/o/r/pull/9";
  model.notice("T1: merged " + pr, "good");
  model.notice("T2: merged " + pr, "good");
  const opened: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} />, { width: 130, height: 30 });
  try {
    await settle(t);
    const rows = t.captureCharFrame().split("\n");
    const at = rows.findIndex((l) => l.includes("T1 T2 ·"));
    expect(rows[at]).toContain("↗\u00a0#9");
    await t.mockMouse.click(rows[at]!.indexOf("#9"), at);
    await settle(t);
    expect(opened).toEqual([pr]);
  } finally { t.renderer.destroy(); }
});

test("a moved reply streams above the divider, without being last, and only new lines have the bar", async () => {
  const { threadItems } = await import("../src/tui/thread.tsx");
  const model = createModel({ quiet: false });
  model.upsertTask({ id: "T3", title: "Add a", stage: "merge", status: "working", owned: [] });
  model.addThread("T3", { kind: "say", from: "you", text: "did it pass?", at: 1 });
  model.addThread("T3", { kind: "move", stage: "build", text: "Moved to build", at: 2 });
  model.addThread("T3", { kind: "progress", stage: "build", role: "implement", text: "read already", at: 3 });
  model.loadSeen({ T3: 4 });
  model.openThread("T3");
  model.setBusy(true);
  model.threadStream("T3", "Yes, it passed.");
  const last = () => threadItems(model.state.threads.T3!, model.state.messages, [], 4);
  expect(last().find((i) => i.kind === "orchestrator")!.tail).toBe(true);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 100, height: 40 });
  await settle(t);
  const lines = t.captureCharFrame().split("\n").map((l) => l.split("│  ")[0]!);
  const at = (text: string) => lines.findIndex((l) => l.includes(text));
  expect(at("Yes, it passed.")).toBeGreaterThan(at("did it pass?"));
  expect(at("Yes, it passed.")).toBeLessThan(at("── build"));
  expect(lines[at("Yes, it passed.")]).toMatch(/^ │ /);
  expect(lines[at("read already")]).not.toContain("│");
  t.renderer.destroy();
});

for (const [width, quiet] of [[130, true], [80, false]] as const) {
  test(`a click on the PR's number opens it, in the dock and in the ask's details in the thread, at ${width} columns`, async () => {
    const url = "https://github.com/you/repo/pull/97";
    const model = createModel({ quiet });
    model.upsertTask({ id: "T3", title: "Add a", stage: "merge", status: "needs-you", owned: [], pr: url, gate: { reasons: [{ why: "user-merges" }], checks: [], commits: ["3f9c2ab fix"] } });
    model.addThread("T3", { kind: "result", stage: "review", role: "review", reviewer: "claude/a-very-long-reviewer-model-name", verdict: "approve", risk: "medium", text: "Fine.", at: 1 });
    model.addThread("T3", { kind: "move", stage: "merge", text: "Moved to merge", at: 2 });
    model.message({ ...HELD, id: "T3-merge-a", actions: ["merge", "leave it"] });
    model.openThread("T3");
    const opened: string[] = [];
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} onReply={(id, text) => recordReply(model, id, text)} />, { width, height: 45 });
    await settle(t);
    const click = async (bar: string) => {
      const rows = t.captureCharFrame().split("\n");
      const y = rows.findIndex((l) => l.includes(bar) && /PR +↗/.test(l));
      await t.mockMouse.click(rows[y]!.indexOf("#97") + 1, y);
      await settle(t);
    };
    // The words stay readable beside a long reviewer name.
    expect(t.captureCharFrame()).toMatch(/┃.*before the latest changes/);
    await click("┃");
    expect(opened).toEqual([url]);
    t.mockInput.pressKey("i");
    await settle(t);
    await t.mockInput.typeText("why");
    t.mockInput.pressEnter();
    await settle(t);
    await click("│");
    expect(opened).toEqual([url, url]);
    t.renderer.destroy();
  });
}

test("quiet keeps the merge heading and its reasons when the last round's work comes after it", async () => {
  const { threadItems } = await import("../src/tui/thread.tsx");
  const task = { stage: "merge" as const, status: "needs-you" as const, gate: { reasons: [{ why: "user-merges" as const }], checks: [] } };
  const message = { ...HELD, id: "T1-merge-a", taskId: "T1", at: 3, actions: ["merge", "leave it"] as [string, string] };
  const events: ThreadEvent[] = [
    { kind: "move", stage: "merge", text: "Moved to merge", at: 1 },
    { kind: "move", stage: "build", text: "Moved to build", at: 2 },
    { kind: "result", stage: "build", role: "implement", text: "Built.", at: 2 },
    { kind: "message", at: 3, message },
  ];
  for (const quiet of [true, false]) {
    const items = threadItems(events, [message], [], undefined, true, quiet, task);
    expect(items.flatMap((i) => (i.kind === "stage" && i.held ? [i.held] : []))).toEqual([['merge.maxRisk is "none", so you merge every PR.']]);
    // Once it's no longer held, the reasons go.
    const after = threadItems(events, [message], [], undefined, true, quiet, { ...task, status: "done" as never });
    expect(after.some((i) => i.kind === "stage" && !!i.held)).toBe(false);
  }
});

/** The lines drawn under your message "use a map" in a thread, trimmed. With `unread`, the bar is taken off each. */
async function underYou(after: ThreadEvent[], o: { width?: number; quiet?: boolean; unread?: boolean; prepare?: (model: ReturnType<typeof createModel>) => void } = {}) {
  const model = createModel({ quiet: o.quiet ?? false });
  model.upsertTask({ id: "T1", title: "a", stage: "build", status: "working", owned: [] });
  model.addThread("T1", { kind: "move", at: 1, stage: "build", text: "Moved to build" });
  model.addThread("T1", { kind: "say", at: 2, from: "you", text: "use a map" });
  for (const e of after) model.addThread("T1", e);
  o.prepare?.(model);
  if (o.unread) model.loadSeen({ T1: 2 });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: o.width ?? 100, height: 40 });
  await settle(t);
  const lines = t.captureCharFrame().split("\n");
  t.renderer.destroy();
  const at = lines.findIndex((l) => l.includes("use a map"));
  expect(at).toBeGreaterThan(-1);
  return lines.slice(at + 1).map((l) => (o.unread ? l.trim().replace(/^│/, "") : l).trim());
}
const built = (at: number, text = "It is a map now."): ThreadEvent => ({ kind: "result", at, stage: "build", role: "implement", text });
const reviewed = (at: number, reviewer: string): ThreadEvent => ({ kind: "result", at, stage: "build", role: "review", reviewer, verdict: "pass", risk: "low", text: "Fine." });
const TIME = /\d\d:\d\d$/;

for (const quiet of [true, false]) for (const unread of [true, false]) {
  const view = `${quiet ? "quiet" : "full"}${unread ? ", unread" : ""}`;

  test(`a hand-in after your message has its own heading, label or verdict (${view})`, async () => {
    const build = await underYou([built(3)], { quiet, unread });
    expect(build.slice(0, 3)).toEqual(["", expect.stringMatching(/^Worker  \d\d:\d\d$/), "It is a map now."]);
    for (const [role, label] of [["research", "Research notes"], ["design", "Design"]] as const) {
      const report = await underYou([{ kind: "result", at: 3, stage: "build", role, text: "Found it." }], { quiet, unread });
      expect(report.slice(0, 3)).toEqual(["", label, "Found it."]);
    }
    const review = await underYou([reviewed(3, "codex")], { quiet, unread });
    expect(review.slice(0, 3)).toEqual(["", expect.stringMatching(/^. codex · pass$/), "Fine."]);
    const reviews = await underYou([reviewed(3, "codex"), reviewed(4, "claude")], { quiet, unread });
    expect(reviews.slice(0, 2)).toEqual(["", expect.stringMatching(/^. codex · pass$/)]);
    for (const from of ["orchestrator", "worker"] as const) {
      const said = await underYou([{ kind: "say", at: 3, from, text: "On it." }, built(4)], { quiet, unread });
      const rest = said.slice(said.indexOf("On it.") + 1);
      // The worker's own heading already covers its summary.
      expect(rest.slice(0, 3)).toEqual(from === "worker" ? ["", "It is a map now.", ""] : ["", expect.stringMatching(/^Worker  \d\d:\d\d$/), "It is a map now."]);
    }
  });
}

test("a build summary keeps its heading when a marked line comes between it and your message", async () => {
  const between: ThreadEvent[] = [
    { kind: "progress", at: 3, stage: "build", role: "implement", text: "Running the tests" },
    { kind: "answer", at: 3, id: "T1-merge-a", answer: { kind: "handled", text: "noted" } },
  ];
  for (const e of between) {
    const lines = await underYou([e, built(4)]);
    expect(lines.slice(0, 4)).toEqual([expect.stringMatching(TIME), "", expect.stringMatching(/^Worker  \d\d:\d\d$/), "It is a map now."]);
  }
});

test("a changed model's line wraps in a narrow thread, so its end still says when it takes over", async () => {
  const model = createModel();
  model.setTasks([{ id: "T1", title: "Add a", stage: "build", status: "working", owned: [] }]);
  model.addThread("T1", { kind: "move", stage: "build", text: "Model changed: reviewer claude/haiku runs Claude sonnet at high effort from its next session." });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 60, height: 24 });
  for (let i = 0; i < 3; i++) { await Bun.sleep(20); await t.renderOnce(); }
  expect(t.captureCharFrame().replace(/\s+/g, " ")).toContain("· Model changed: reviewer claude/haiku runs Claude sonnet at high effort from its next session.");
  t.renderer.destroy();
});

test("everything else that can follow your message has its own heading, label or mark", async () => {
  const card = (model: ReturnType<typeof createModel>) => model.message({ id: "T1-merge-a", taskId: "T1", stage: "merge", from: "Orbit", title: "PR held for you", summary: "held" });
  const moved = (model: ReturnType<typeof createModel>) => { card(model); model.addThread("T1", { kind: "say", from: "you", text: "and test it" }); };
  const move = (text: string, stage: "build" | "review" = "build"): ThreadEvent => ({ kind: "move", at: 3, stage, text });
  const cases: [string, ThreadEvent[], RegExp[], Parameters<typeof underYou>[1]?][] = [
    ["brief", [{ kind: "brief", at: 3, text: "Do a." }], [/^$/, /^── spec ─/, /^$/, /^Brief$/]],
    ["orchestrator", [{ kind: "say", at: 3, from: "orchestrator", text: "On it." }], [/^$/, /^Orchestrator  \d\d:\d\d$/]],
    ["worker", [{ kind: "say", at: 3, from: "worker", text: "On it." }], [/^$/, /^Worker  \d\d:\d\d$/]],
    ["stage", [move("Moved to review", "review")], [/^$/, /^── review ─/]],
    ["outcome", [move("Done")], [/^✓ Done/]],
    ["switch", [move("Switched to bugfix")], [/^· Switched to bugfix/]],
    ["model", [move("Model changed: the worker runs Claude opus now.")], [/^· Model changed: the worker runs Claude opus now\./], { quiet: true }],
    ["note", [move("The push failed.")], [/^› The push failed\./]],
    ["progress", [{ kind: "progress", at: 3, stage: "build", role: "implement", text: "Running the tests" }], [/^› Running the tests/]],
    ["answered", [{ kind: "answer", at: 3, id: "T1-merge-a", answer: { kind: "handled", text: "noted" } }], [/^· Noted/]],
    ["spec", [{ kind: "result", at: 3, stage: "build", role: "spec", text: "## What to build\nA map.", owned: ["a.ts"] }], [/^$/, /^Spec v1/]],
    ["shot", [{ kind: "result", at: 3, stage: "build", role: "implement", text: "It is a map now.", shots: [{ name: "the map", path: "/tmp/map.png" }] }], [/^$/, /^Worker  \d\d:\d\d$/]],
    ["message card", [], [/^$/, /PR held for you|Needs you|held/], { prepare: card }],
    // Writing again after the ask moves it: its details move to where it was asked, under your first message.
    ["ask", [], [/^$/, /^│ Needs you · From Orbit/], { prepare: moved }],
    // Quiet leaves the label out, so the ask line leads.
    ["ask, quiet", [], [/^$/, /^│ PR held for you · from Orbit/], { quiet: true, prepare: moved }],
    ["tool calls", [], [/^$/, /^│ . Read a\.ts/], { prepare: (m) => m.feed("T1", { kind: "tool", id: "1", title: "Read a.ts" }) }],
  ];
  for (const [name, after, expected, options] of cases) {
    const lines = await underYou(after, options);
    expected.forEach((line, i) => expect(lines[i], name).toMatch(line));
  }
});

test("a merge outside Orbit is said once in the thread, as the outcome", async () => {
  const { threadItems } = await import("../src/tui/thread.tsx");
  const words = "The PR was merged outside Orbit.";
  const msg = (id: string, at: number) => ({ id, taskId: "T1", stage: "merge" as const, from: "Orbit", title: id, summary: "s", at });
  const a = msg("T1-merge-a", 2), b = msg("T1-merge-b", 3);
  const closed = (id: string, text: string) => ({ kind: "answer" as const, at: 4, id, answer: { kind: "handled" as const, text } });
  const events = (other: string) => [
    { kind: "move" as const, at: 1, stage: "merge" as const, text: "Moved to merge" },
    { kind: "message" as const, at: 2, message: a },
    { kind: "message" as const, at: 3, message: b },
    closed(a.id, words),
    closed(b.id, other),
    { kind: "move" as const, at: 5, stage: "merge" as const, text: "Done: " + words },
  ];
  const messages = [a, b].map((m) => ({ ...m, answer: { kind: "handled" as const, text: words } }));
  for (const quiet of [false, true]) {
    const items = threadItems(events(words), messages, [], undefined, true, quiet);
    expect(items.map((i) => i.kind)).toEqual(["stage", "outcome"]);
    expect(items[1]).toMatchObject({ text: words });
    // Other words still show.
    const differs = threadItems(events("The orchestrator dealt with it."), messages, [], undefined, true, quiet);
    expect(differs.map((i) => i.kind)).toEqual(["stage", "answered", "outcome"]);
  }
});

test("a click on a path's reason lands on the review it came from, with every reviewer open", async () => {
  const model = createModel();
  model.setTasks([{ id: "T1", title: "Add a", stage: "merge", status: "done", owned: [] }]);
  const move = (stage: "build" | "review" | "merge", text = "Moved to " + stage) => model.addThread("T1", { kind: "move", stage, text });
  const review = (reviewer: string, verdict: string, text: string) => model.addThread("T1", { kind: "result", stage: "review", role: "review", reviewer, verdict, risk: "low", text });
  move("build"); move("review");
  review("claude/opus", "approve", "First round, all good."); review("codex", "changes", "First round, one bug.\n\n- src/a.ts:7: the flag is ignored.");
  move("build"); model.addThread("T1", { kind: "result", stage: "build", role: "implement", text: "Fixed." });
  move("review"); review("claude/opus", "approve", "Second round."); review("codex", "approve", "Second round too.");
  move("merge");
  move("merge", "Sent back to the worker: check test failed again.");
  move("build"); model.addThread("T1", { kind: "result", stage: "build", role: "implement", text: "Fixed again." });
  move("merge"); move("merge", "Done: Merged by Orbit: the merge gate passed.");
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 100, height: 40 });
  await settle(t);
  const rows = () => t.captureCharFrame().split("\n").map((l) => l.trim());
  for (const quiet of [true, false]) {
    model.setQuiet(quiet);
    await settle(t);
    const at = rows().findIndex((l) => l.startsWith("✓ Merged by Orbit"));
    expect(rows().slice(at + 1, at + 4)).toEqual(["spec → build → review ✗ → build → review ✓ → merge → build → merge", "↗ src/a.ts:7: the flag is ignored.", "check test failed again."]);
    // A failed check has nothing to open.
    await t.mockMouse.click(10, at + 3);
    await settle(t);
    expect(model.state.highlight).toBeUndefined();
    // Halfway through a reply, too: that closes, and the draft waits.
    model.setReplying(true);
    await settle(t);
    const link = rows().findIndex((l) => l.startsWith("↗ src/a.ts:7"));
    await t.mockMouse.click(10, link);
    await settle(t);
    expect(model.state.replying).toBe(false);
    const open = Object.entries(model.state.opened).filter(([, v]) => v).map(([k]) => k);
    expect(open).toEqual([expect.stringContaining("claude/opus"), expect.stringContaining("codex")]);
    expect(open[0]).toEndWith(model.state.highlight!);
    expect(rows()).toContain("› ✓ claude/opus · approve");
    t.mockInput.pressEscape();
    await Bun.sleep(60);
    await settle(t);
    expect(model.state.highlight).toBeUndefined();
  }
  t.renderer.destroy();
});

// T262: a task's PR number after its ID.
import { namedLine } from "../src/tui/tools.ts";

test("a chat line about one task has its PR number at the first mention, and one naming several keeps bare IDs", () => {
  const pr = "https://github.com/o/r/pull/441";
  const tasks = [{ id: "T259", pr }, { id: "T260", pr: "https://github.com/o/r/pull/442" }, { id: "T3" }, { id: "T4", pr: "https://github.com/o/r/pulls" }];
  const text = (s: string) => namedLine(s, tasks).map((p) => p.text).join("");
  const links = (s: string) => namedLine(s, tasks).filter((p) => p.url).map((p) => [p.text, p.url]);
  // Its own PR's URL goes from the end, with what led to it.
  expect(text(`T259 merged: ${pr}`)).toBe("T259 (#441) merged");
  expect(text(`T259 draft PR opened - ${pr}`)).toBe("T259 (#441) draft PR opened");
  expect(links(`T259 merged: ${pr}`)).toEqual([["#441", pr]]);
  // Another PR's URL stays, and so does its own mid-line.
  expect(text("T259 waits on https://github.com/o/r/pull/9")).toBe("T259 (#441) waits on ↗\u00a0#9");
  expect(links(`T259: ${pr} is held`)).toEqual([["#441", pr], ["#441", pr]]);
  // Only the first mention, wherever it is.
  expect(text("You approved T259's spec. T259 starts.")).toBe("You approved T259 (#441)'s spec. T259 starts.");
  // A branch or path isn't a mention, nor does it make a line name two tasks.
  expect(text("Kept orbit/T259 and .orbit/worktrees/T259/src and T259-notes.md and T259.md")).toBe("Kept orbit/T259 and .orbit/worktrees/T259/src and T259-notes.md and T259.md");
  expect(text("Kept .orbit/worktrees/T260 for T259.")).toBe("Kept .orbit/worktrees/T260 for T259 (#441).");
  // Several tasks, no PR, a PR with no number to read, and a task Orbit doesn't have.
  for (const line of ["T259's checks fail too. Orbit created T260 to fix it.", "T259, T3: merged", "T3 is blocked.", "T4 merged: https://github.com/o/r/pulls", "T99 merged"]) expect(text(line)).toBe(line);
  // "(#12)" someone wrote isn't a link.
  expect(links("T3: fix the gate (#12)")).toEqual([]);
});

test("notices, records and warnings show the PR number, and only it is underlined and opens the PR", async () => {
  const model = createModel();
  const pr = (n: number) => "https://github.com/o/r/pull/" + n;
  model.notice("T51 merged: " + pr(151), "good");
  model.record("reply", "You replied about T52");
  model.warn("T53 needs a look");
  model.notice("The spec agent drafted T51's spec.");
  model.notice("The spec agent drafted T52's spec.");
  model.notice("T54 is blocked.", "bad");
  const task = (n: number, url?: string): Task => ({ id: "T" + n, title: "Title", stage: "merge", status: "done", owned: [], pr: url });
  model.setTasks([task(51, pr(151)), task(52, pr(152)), task(53, pr(153)), task(54)]);
  const saved = JSON.stringify(model.state.items);
  const opened: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} onCopy={() => {}} />, { width: 100, height: 30 });
  try {
    await settle(t);
    const rows = () => t.captureCharFrame().split("\n");
    expect(rows().some((l) => l.includes("✓ T51 (#151) merged") && !l.includes("↗"))).toBe(true);
    expect(rows().some((l) => l.includes("You replied about T52 (#152)"))).toBe(true);
    expect(rows().some((l) => l.includes("⚠ T53 (#153) needs a look"))).toBe(true);
    expect(rows().some((l) => l.includes("T51 T52 · The spec agent drafted its spec."))).toBe(true);
    for (const n of [151, 152, 153]) {
      const at = rows().findIndex((l) => l.includes("#" + n));
      expect(t.captureSpans().lines[at]!.spans.filter((s) => s.attributes & TextAttributes.UNDERLINE).map((s) => s.text)).toEqual(["#" + n]);
      const col = rows()[at]!.indexOf("#" + n);
      for (const x of [col - 1, col, col + 3, col + 4]) await t.mockMouse.click(x, at);
      await t.mockMouse.click(col, at, 2);
      expect(opened.splice(0)).toEqual([pr(n), pr(n)]);
    }
    // An older line gains the number once the task's PR opens. What's saved doesn't change.
    expect(rows().some((l) => l.includes("✗ T54 is blocked."))).toBe(true);
    model.upsertTask(task(54, pr(154)));
    await settle(t);
    expect(rows().some((l) => l.includes("✗ T54 (#154) is blocked."))).toBe(true);
    expect(JSON.stringify(model.state.items)).toBe(saved);
  } finally { t.renderer.destroy(); }
});

test("a thread's heading starts 'T259 (#441)', cuts the title first and never wraps, and a click on the number opens the PR", async () => {
  const { threadHeader } = await import("../src/tui/thread.tsx");
  const pr = "https://github.com/o/r/pull/441";
  const task: Task = { id: "T259", title: "Rework the authentication middleware so session tokens rotate", stage: "merge", status: "done", owned: [], pr, tokens: { build: { input: 5000, output: 0, cacheRead: 0, cacheWrite: 0 } } };
  const line = (width: number) => { const h = threadHeader(task, width, "2/12"); return "T259 (#441) " + h.title + h.gap + h.right; };
  for (const width of [14, 20, 30, 40, 50, 80, 120]) expect(line(width).length).toBeLessThanOrEqual(width);
  expect(line(50)).toMatch(/^T259 \(#441\) Rework.*… {2,}2\/12 · 5k tokens$/);
  expect(threadHeader(task, 36, "2/12").right).toBe("5k tokens");
  expect(threadHeader(task, 26, "2/12").right).toBe("");

  const model = createModel();
  model.setTasks([task]);
  model.openThread("T259");
  const opened: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} onCopy={() => {}} />, { width: 60, height: 30 });
  try {
    await settle(t);
    const rows = t.captureCharFrame().split("\n");
    const at = rows.findIndex((l) => l.includes("T259 (#441) Rework"));
    expect(rows[at]).toMatch(/… {2,}.*5k tokens *$/);
    expect(rows[at + 1]).toContain("✓ spec");
    expect(rows[at + 2]!.trim()).toBe("✓ Done · merged");
    expect(t.captureSpans().lines[at]!.spans.filter((s) => s.attributes & TextAttributes.UNDERLINE).map((s) => s.text)).toEqual(["#441"]);
    const col = rows[at]!.indexOf("#441");
    for (const x of [col - 1, col, col + 3, col + 4]) await t.mockMouse.click(x, at);
    expect(opened).toEqual([pr, pr]);
  } finally { t.renderer.destroy(); }
});

test("a helper's line ends with its step, which gives way before the title, and the time stays whole", () => {
  const line = (step: string | undefined, width: number, title = "Architecture review") => helperText(title, "3m12s", step, width);
  expect(line("Read src/runtime.ts", 80)).toBe("Architecture review · 3m12s · Read src/runtime.ts");
  // A shell call is only its command, on one line.
  expect(line("Run cd /tmp/x && bun test\n  test/a.test.ts", 80)).toBe("Architecture review · 3m12s · bun test test/a.test.ts");
  for (const none of [undefined, "", "  "]) expect(line(none, 80)).toBe("Architecture review · 3m12s");
  // At most 40 columns, however wide the terminal is.
  const long = "Run grep -rn " + "needle ".repeat(20) + "src";
  const step = line(long, 200).slice("Architecture review · 3m12s · ".length);
  expect(Bun.stringWidth(step)).toBe(40);
  expect(step).toMatch(/^grep .*….*src$/);
  // The head is 27 columns and a separator 3, so 38 leaves the step 8.
  expect(line(long, 38)).toMatch(/^Architecture review · 3m12s · .*…/);
  expect(line(long, 37)).toBe("Architecture review · 3m12s");
  // A short step that fits whole shows in less.
  expect(line("Run ls", 32)).toBe("Architecture review · 3m12s · ls");
  expect(line("Run ls", 31)).toBe("Architecture review · 3m12s");
  expect(line(long, 27)).toBe("Architecture review · 3m12s");
  expect(line(long, 26)).toBe("Architecture revi… · 3m12s");
  for (const title of ["Architecture review", "設計レビュー".repeat(4)]) for (let w = 12; w < 100; w++) {
    expect(Bun.stringWidth(line(long, w, title))).toBeLessThanOrEqual(w);
    expect(line(long, w, title)).toContain(" · 3m12s");
  }
});

test("each running helper's line follows its own step, with no separator before the first", async () => {
  const model = createModel();
  model.say("Audit it");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 100, height: 30 });
  const at = Date.now() - 3_900_000;
  const lines = async () => { await settle(t); return still(t.captureCharFrame()).split("\n").filter((l) => l.includes("1h05m")).map((l) => l.trim()); };
  model.setHelpers([{ id: "a", title: "Review", at }, { id: "b", title: "Audit", at }]);
  expect(await lines()).toEqual(["⠋ Review · 1h05m", "⠋ Audit · 1h05m"]);
  model.setHelpers([{ id: "a", title: "Review", at, step: "Read src/a.ts" }, { id: "b", title: "Audit", at, step: "Run bun test" }]);
  expect(await lines()).toEqual(["⠋ Review · 1h05m · Read src/a.ts", "⠋ Audit · 1h05m · bun test"]);
  model.setHelpers([{ id: "b", title: "Audit", at, step: "Grep needle" }]);
  expect(await lines()).toEqual(["⠋ Audit · 1h05m · Grep needle"]);
});
