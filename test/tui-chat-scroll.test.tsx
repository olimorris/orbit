// The chat keeps its place through resizes, updates and visits to other tabs.
import { ScrollBoxRenderable } from "@opentui/core";
import { expect, onTestFinished, setSystemTime, spyOn, test } from "bun:test";
import type { RailChoice } from "../src/tui/rail-choice.ts";
import { closeRenders, darkTerminal, setup, toTasks, still, settle, withPlan, railApp } from "./fixtures/tui.tsx";

closeRenders();
darkTerminal();

/** The chat's rows, as drawn left of the panel, with the notice lines only. */
const chatRows = (f: string, w: number) =>
  f
    .split("\n")
    .map((l) => l.slice(0, w).trimEnd())
    .filter((l) => /line \d+/.test(l));

test("the chat stays at the bottom through a resize, and still follows new content", async () => {
  const t = await setup(100, 30);
  for (let i = 0; i < 40; i++)
    t.model.notice(
      "line " +
        i +
        " with enough words to wrap when the terminal gets narrow, so heights change, and a good deal more of them again so it wraps twice",
    );
  await settle(t);
  expect(t.captureCharFrame()).toContain("line 39");
  for (const [w, h] of [
    [70, 24],
    [100, 30],
    [60, 20],
    [100, 30],
    [60, 16],
    [140, 40],
  ] as const) {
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
  for (const [w, h] of [
    [70, 24],
    [100, 30],
    [70, 24],
    [100, 30],
  ] as const) {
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
    t.model.stream(
      "reply number " +
        i +
        " with enough words that it wraps over a couple of rows in a narrow chat view, again and again",
    );
    t.model.setBusy(false);
    t.model.notice("line " + i);
  }
  await settle(t);
  for (let i = 0; i < 5; i++) await t.mockMouse.scroll(20, 5, "up");
  await settle(t);
  const rows = (f: string) =>
    f
      .split("\n")
      .map((l) => l.slice(0, 64).trimEnd())
      .filter((l) => /reply number|line \d+/.test(l));
  const read = rows(t.captureCharFrame());
  expect(read).not.toEqual([]);
  for (let i = 0; i < 4; i++) {
    t.model.setBusy(true);
    await settle(t);
    expect(rows(t.captureCharFrame())).toEqual(read);
    t.model.tool("n" + i, "ls", "pending");
    t.model.stream(
      "new reply " +
        i +
        " ".repeat(1) +
        "which is long enough to wrap in the narrow chat view and grow while it streams in",
    );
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
  const code = (i: number) =>
    "reply " +
    i +
    "\n\n```ts\n" +
    Array.from({ length: 6 }, (_, j) => "const a" + j + " = " + i + ";").join("\n") +
    "\n```\n\n```diff\n@@ -1,2 +1,2 @@\n-old " +
    i +
    "\n+new " +
    i +
    "\n```\n";
  for (let i = 0; i < 8; i++) {
    t.model.setBusy(true);
    t.model.stream(code(i));
    t.model.setBusy(false);
    t.model.notice("line " + i);
  }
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
  const rows = (f: string) =>
    f
      .split("\n")
      .map((l) => l.slice(0, 64).trimEnd())
      .filter((l) => l.includes("row "));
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
  const top = () =>
    t
      .captureCharFrame()
      .split("\n")
      .slice(1)
      .map((l) => l.match(/\b(ask\d+|m\d+)(?:w\d)?\b/)?.[1])
      .find(Boolean);
  const up = async (n: number) => {
    for (let i = 0; i < n; i++) await t.mockMouse.scroll(20, 8, "up");
    await settle(t);
    await settle(t);
  };
  const go = async (tab: "chat" | "tasks" | "orbit") => {
    t.model.openTab(tab);
    await settle(t);
    await settle(t);
  };
  return { ...t, top, up, go };
}

/** Stops the clock until the test ends. The task panel shows how long a helper has run, so a slow run's frames differ by a second. */
function stopClock() {
  setSystemTime(new Date());
  onTestFinished(() => void setSystemTime());
}

/** The chat's rows after each of the next frames, joined, so a view that moves by itself shows as more than one. */
async function framesOf(t: { renderOnce(): Promise<void>; captureCharFrame(): string }, n = 4) {
  const seen = new Set<string>();
  for (let i = 0; i < n; i++) {
    await t.renderOnce();
    seen.add(
      t
        .captureCharFrame()
        .split("\n")
        .slice(1, 20)
        .map((l) => l.trimEnd())
        .join("\n"),
    );
    await Bun.sleep(2);
  }
  return seen;
}

test("after a resize, reading back over turns not drawn at the new width doesn't jump", async () => {
  stopClock();
  for (const [from, to] of [
    [130, 80],
    [80, 130],
  ] as const) {
    const t = await railApp(from, { wide: false });
    // One word longer than the chat is wide fills each row, so the estimate is exact at the width it's made for.
    for (let i = 0; i < 60; i++) {
      t.model.say(("m" + i + "-").repeat(80).slice(0, 300));
      t.model.notice("n" + i);
    }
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
  stopClock();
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
  expect(t.captureCharFrame()).toMatch(/row 39[^]*Dismiss question/);
  for (const tab of ["tasks", "orbit"] as const) {
    t.model.openTab(tab);
    await settle(t);
    t.model.openTab("chat");
    await settle(t);
    await settle(t);
    expect(t.captureCharFrame()).toMatch(/row 39[^]*Dismiss question/);
  }
});
