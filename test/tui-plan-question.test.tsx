// A plan question in the chat: how it shows, answers, folds and pins.
import { RGBA, ScrollBoxRenderable } from "@opentui/core";
import { expect, onTestFinished, test } from "bun:test";
import { MouseButtons } from "@opentui/core/testing";
import { renderUntil } from "./poll.ts";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { colour } from "../src/tui/theme.ts";
import {
  closeRenders,
  darkTerminal,
  testRender,
  toTasks,
  settle,
  block,
  planText,
  withPlan,
  withKeys,
} from "./fixtures/tui.tsx";

closeRenders();
darkTerminal();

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

test("an answer held by a restart settles the question, and shows once, in grey above the input", async () => {
  const t = await withPlan();
  const answer = "b, but keep the old flag";
  t.model.closePlan();
  t.model.setQueued([answer]);
  await settle(t);
  const frame = t.captureCharFrame();
  expect(frame).not.toContain("◆ Plan question");
  expect(frame).not.toContain("plan question open");
  expect(frame.split(answer)).toHaveLength(2);
  const span = t
    .captureSpans()
    .lines.flatMap((l) => l.spans)
    .find((s) => s.text.includes(answer))!;
  expect(span.fg.toInts()).toEqual(RGBA.fromHex(colour.dim).toInts());
});

// ---- A plan question's long blocks show as one line ----

/** A write_files diff of a new file, its lines named `tag N`. */
const newFile = (path: string, tag: string, n: number) =>
  "```diff\n" +
  [
    "--- /dev/null",
    "+++ " + path,
    `@@ -0,0 +1,${n} @@`,
    ...Array.from({ length: n }, (_, i) => `+${tag} ${i + 1}`),
  ].join("\n") +
  "\n```";
const writeAsk = (...files: [string, string, number][]) =>
  [
    "Write these files outside the repo?",
    ...files.map(([path, tag, n], i) => `${i + 1}. \`${path}\` (new file)\n\n${newFile(path, tag, n)}`),
  ].join("\n\n") + "\na) yes\nb) no";

async function withQuestion(text: string, width = 100, height = 50) {
  const model = createModel({ quiet: false });
  const sent: string[] = [],
    copied: string[] = [];
  model.setPlan({ id: "plan-question-long", text, at: Date.now() });
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={(x) => {
          sent.push(x);
          model.answerPlan(x);
        }}
        onCopy={(x) => copied.push(x)}
        onQuit={() => {}}
      />
    ),
    { width, height },
  );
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
  const long = '+  "note": "' + "word ".repeat(30) + 'end-of-line"';
  const short =
    'Change .orbit/workflow.yaml?\n\n```diff\n--- a\n+++ b\n@@ -1 +1 @@\n-  "note": ""\n' +
    long +
    "\n```\na) yes\nb) no";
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
    const q = await withQuestion(
      "Run this?\n\n```\n" + Array.from({ length: n }, (_, i) => `step-${i}.`).join("\n") + "\n```\na) yes\nb) no",
    );
    f = q.captureCharFrame();
    if (n === 20) {
      for (let i = 0; i < n; i++) expect(f).toContain(`step-${i}.`);
    } else {
      expect(f).toContain("21 lines · ctrl+o open");
      expect(f).not.toContain("step-");
    }
    q.renderer.destroy();
  }
});

test("ctrl+o opens all of a plan question's long blocks, wrapped, c copies them unbroken, and esc goes back", async () => {
  const wide = "+" + "long ".repeat(30) + "the-very-end";
  const second =
    "```diff\n--- /dev/null\n+++ /tmp/b.lua\n@@ -1,3 +0,30 @@\n--- a lua comment\n" +
    Array.from({ length: 30 }, (_, i) => `+beta ${i + 1}`).join("\n") +
    "\n" +
    wide +
    "\n```";
  const text =
    "Write these 2 files outside the repo?\n\n1. `/tmp/a.lua` (new file)\n\n" +
    newFile("/tmp/a.lua", "alpha", 25) +
    "\n\n2. `/tmp/b.lua`\n\n" +
    second +
    "\na) yes\nb) no";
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
    if (left) {
      t.model.setFocus("rail");
      await settle(t);
    }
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

test("a plan question's collapsed line names a changed openCode key", () =>
  withKeys({ openCode: "ctrl+e" }, async () => {
    const t = await withQuestion(writeAsk(["/tmp/demo/ai.lua", "row", 40]));
    expect(t.captureCharFrame()).toContain("40 added, 0 removed · ctrl+e open");
    t.mockInput.pressKey("e", { ctrl: true });
    await renderUntil(t, (fr) => fr.includes("c copy"));
    t.renderer.destroy();
  }));

/** A plan question with chat before it and more that came in while it was open, on real colours, so what's drawn over the chat covers it. */
async function pinnable(o: { width?: number; height?: number; text?: string; before?: number; after?: number } = {}) {
  const { colour, setColour } = await import("../src/tui/theme.ts");
  const was = { text: colour.text, background: colour.background };
  setColour({ text: "#ffffff", background: "#000000" });
  onTestFinished(() => setColour(was));
  const model = createModel();
  // Turns with code blocks, whose drawn height isn't what's guessed before they're mounted.
  const talk = (name: string, n: number) => {
    for (let i = 0; i < n; i++) {
      model.say(name + " " + i + ".");
      model.stream("Reply\n\n```ts\nlet x = 1;\n```\n\n- one\n- two\n");
    }
  };
  talk("before", o.before ?? 0);
  model.setPlan({ id: "plan-question-a", text: o.text ?? planText, at: Date.now() });
  const sent: string[] = [];
  const width = o.width ?? 130;
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={(text) => {
          sent.push(text);
          model.answerPlan(text);
        }}
        onDismissQuestion={() => model.closePlan()}
        onQuit={() => {}}
      />
    ),
    { width, height: o.height ?? 30 },
  );
  onTestFinished(() => t.renderer.destroy());
  await settle(t);
  talk("after", o.after ?? 20);
  await settle(t);
  const find = (node: any): any =>
    node instanceof ScrollBoxRenderable ? node : node.getChildren().map(find).find(Boolean);
  const box = find(t.renderer.root);
  const chatRows = () =>
    t
      .captureCharFrame()
      .split("\n")
      .slice(1)
      .map((l) => (width >= 126 ? l.slice(0, width - 37) : l).trimEnd());
  const settled = async () => {
    await settle(t);
    await settle(t);
  };
  const scrollTo = async (top: number) => {
    box.scrollTo(top);
    await settled();
  };
  const click = async (button: 0 | 1 | 2 = MouseButtons.LEFT) => {
    await t.mockMouse.click(10, 1, button);
    await settled();
  };
  return { ...t, model, sent, box, chatRows, pin: () => chatRows()[0]!, settled, scrollTo, click };
}
const PIN = " ◆ Ship export as one feature? I recommend a.";

test("a plan question scrolled out of view is one line at the top of the chat, cut to fit", async () => {
  const long =
    "Ship **export** as `one` feature, " +
    "with every format it needs ".repeat(8) +
    "?\n\n```diff\n+ a line\n```\na) one feature\nb) two features";
  for (const width of [80, 130]) {
    const t = await pinnable({ width });
    await t.scrollTo(0);
    expect(t.pin()).toBe(PIN);
    expect(t.chatRows()[1]).not.toContain("a) one feature");
    const line = t.captureSpans().lines[1]!.spans.find((x) => x.text.includes("◆"))!;
    expect(line.fg.equals(RGBA.fromHex(colour.needsYou))).toBe(true);

    const cut = await pinnable({ width, text: long });
    await cut.scrollTo(0);
    expect(cut.pin()).toMatch(/^ ◆ Ship export as one feature, with every .*…$/);
    expect(Bun.stringWidth(cut.pin())).toBeLessThanOrEqual((width >= 126 ? width - 36 : width) - 1);
    expect(cut.chatRows()[1]).not.toContain("format it needs");
  }
});

test("dismissing the question from its last row takes the pin away", async () => {
  const t = await pinnable();
  await t.scrollTo(0);
  expect(t.pin()).toBe(PIN);
  for (let i = 0; i < 4; i++) t.mockInput.pressArrow("down");
  await t.settled();
  t.mockInput.pressEnter();
  await t.settled();
  expect(t.sent).toEqual([]);
  expect(t.model.state.plan).toBeUndefined();
  expect(t.pin()).not.toContain("◆");
});

test("the pin comes and goes at the question's edge, and moves no chat line", async () => {
  const t = await pinnable({ before: 20 });
  await t.scrollTo(Infinity);
  const block = () => t.box.findDescendantById("plan-question");
  const top = t.box.scrollTop + block().y - t.box.viewport.y;
  const view = t.box.viewport.height;
  // It ends the chat, so only scrolling up takes it off: its first row is the chat's last, then one row more.
  await t.scrollTo(top - view + 1);
  expect(t.pin()).not.toContain("◆");
  expect(t.chatRows()[view - 1]).toContain("◆ Plan question");
  const seen = t.chatRows();
  await t.scrollTo(top - view);
  expect(t.pin()).toBe(PIN);
  // One row on, and no line moved by more than that.
  expect(t.chatRows().slice(2, view)).toEqual(seen.slice(1, view - 1));
  // It stays the same however many frames are drawn.
  const frame = t.captureCharFrame();
  for (let i = 0; i < 5; i++) {
    await t.renderOnce();
    expect(t.captureCharFrame()).toBe(frame);
  }
});

test("the wheel scrolls the chat over the pin, and a page keeps the line the pin covers", async () => {
  const t = await pinnable();
  await t.scrollTo(Infinity);
  await t.scrollTo(t.box.scrollTop - 60);
  expect(t.pin()).toBe(PIN);
  const from = t.box.scrollTop;
  await t.mockMouse.scroll(10, 1, "up");
  await t.settled();
  expect(t.box.scrollTop).toBeLessThan(from);
  const page = async (key: string) => {
    t.mockInput.pressKey(key);
    await t.settled();
  };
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
      await t.scrollTo(0);
      t.mockInput.pressEscape();
      await t.settled();
      expect(t.model.typing()).toBe(false);
      await t.click(MouseButtons.RIGHT);
      expect(t.pin()).toBe(PIN);
      await t.click();
      expect(t.pin()).not.toContain("◆");
      for (const row of ["◆ Plan question", "a) one feature", "b) two features", "Write your own…"])
        expect(t.chatRows().join("\n")).toContain(row);
      expect(t.model.typing()).toBe(true);
      // Later output goes above it and leaves it there.
      t.model.stream("More output\n\n".repeat(20));
      await t.settled();
      expect(t.pin()).toContain("More output");
      expect(t.chatRows().join("\n")).toMatch(/More output[^]*◆ Plan question[^]*Dismiss question/);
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
  const t = await pinnable({
    height: 24,
    text: "Ship it?\n\n" + Array.from({ length: 30 }, (_, i) => "Point " + i + ".").join("\n\n") + "\n\na) yes\nb) no",
  });
  await t.scrollTo(0);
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
  await t.scrollTo(0);
  expect(t.pin()).toBe(" ◆ What should export be called?");
  t.mockInput.pressEscape();
  await t.settled();
  await t.click();
  expect(t.pin()).not.toContain("◆");
  expect(t.chatRows().join("\n")).toContain("◆ Plan question");
  await t.mockInput.typeText("Dump");
  t.mockInput.pressEnter();
  await t.settled();
  expect(t.sent).toEqual(["Dump"]);
});

test("the pin goes when the question is answered or closed, and never shows on Tasks or Orbit", async () => {
  for (const end of ["answered", "closed"]) {
    const t = await pinnable();
    await t.scrollTo(0);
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

// ---- An open question is the chat's last item ----

const Q = { id: "plan-question-a", text: planText, at: 1 };
type ChatModel = ReturnType<typeof createModel>;
/** The chat's items, short: each one's kind, or its text where that says more. */
const order = (m: ChatModel) =>
  m.state.items.map((i) =>
    i.kind === "question"
      ? "question"
      : i.kind === "tool"
        ? i.title
        : i.kind === "shell"
          ? "! " + i.command
          : (i as { text: string }).text,
  );

test("everything that comes in while a question is open goes above it, in the same items array", () => {
  const m = createModel();
  m.setBusy(true);
  m.stream("Before");
  m.setPlan(Q);
  const items = m.state.items;
  m.tool("t1", "ask_user", "completed");
  m.stream("After");
  m.notice("T1 merged");
  m.warn("Careful");
  m.shell("ls", "a", 0);
  m.record("yes", "You approved T1");
  m.say("Something else");
  expect(order(m)).toEqual([
    "Before",
    "ask_user",
    "After",
    "T1 merged",
    "Careful",
    "! ls",
    "You approved T1",
    "Something else",
    "question",
  ]);
  expect(m.state.items).toBe(items);
  // Saved the same way.
  expect(m.chat().items.at(-1)).toMatchObject({ kind: "question", id: Q.id });
});

test("text streamed in chunks and repeated notices still join above an open question", () => {
  const m = createModel();
  m.setBusy(true);
  m.stream("One ");
  m.setPlan(Q);
  m.stream("two ");
  m.notice("T1 passed review");
  m.notice("T2 passed review");
  m.stream("three");
  expect(order(m)).toEqual(["One two three", "T1, T2: It passed review", "question"]);
  m.setBusy(false);
  // As with no question open, a reply that isn't last is over once the turn ends.
  m.stream("four");
  expect(order(m)).toEqual(["One two three", "T1, T2: It passed review", "four", "question"]);
});

test("each item keeps its own change time while the question moves down", async () => {
  const m = createModel();
  m.setBusy(true);
  m.tool("t1", "Read", "in_progress");
  m.notice("old");
  m.setPlan({ ...Q, at: Date.now() });
  await Bun.sleep(5);
  const since = Date.now();
  await Bun.sleep(5);
  m.notice("new");
  expect(m.chatSince(since)).toMatchObject([{ kind: "notice", text: "new" }]);
  // A tool that finishes changes its own time, not the question's.
  m.tool("t1", "", "completed");
  expect(m.chatSince(since).map((i) => i.kind)).toEqual(["tool", "notice"]);
});

test("a settled question stays where it settled, mid-reply too", () => {
  for (const how of ["answered", "closed"]) {
    const m = createModel();
    m.setBusy(true);
    m.stream("Reply");
    m.setPlan(Q);
    m.stream(" goes on");
    if (how === "answered") m.answerPlan("a");
    else {
      m.closePlan();
      m.notice("You dismissed the plan question.");
    }
    m.stream("The rest");
    m.notice("later");
    const said = how === "answered" ? "a" : "You dismissed the plan question.";
    expect(order(m)).toEqual(["Reply goes on", "question", said, "The rest", "later"]);
  }
});

test("a restored chat shows its open question once and last, whichever comes back first", () => {
  const saved = createModel();
  saved.say("hello");
  saved.setPlan(Q);
  const chat = JSON.parse(JSON.stringify(saved.chat()));
  // A chat saved before the question stayed last has items under it.
  chat.items.push({ kind: "notice", text: "under it", at: 5 });

  const late = createModel();
  late.loadChat(chat);
  late.notice("startup");
  late.setPlan(Q);
  late.notice("more");
  expect(order(late)).toEqual(["hello", "under it", "startup", "more", "question"]);
  // The question keeps the time it was asked at.
  expect(late.chatSince(5).map((i) => i.kind)).toEqual(["you", "notice", "notice"]);

  const early = createModel();
  early.setPlan(Q);
  early.notice("startup");
  early.loadChat(chat);
  expect(order(early)).toEqual(["hello", "under it", "startup", "question"]);
  // Whoever loads a chat counts all its items, the question too. Only what went in comes out.
  early.unloadChat(chat.items.length);
  expect(order(early)).toEqual(["startup", "question"]);
  early.unloadChat(early.state.items.length);
  expect(order(early)).toEqual(["question"]);

  // The whole chat goes, a question that has settled since included.
  early.loadChat(chat);
  early.closePlan();
  early.notice("closed");
  early.unloadChat(early.state.items.length);
  expect(order(early)).toEqual([]);
});

const reply = (tag: string, n = 40) => Array.from({ length: n }, (_, i) => `${tag} ${i}.`).join("\n\n");
const OPTIONS = ["◆ Plan question", "a) one feature", "b) two features", "Write your own…", "Dismiss question"];

for (const width of [60, 120]) {
  test(`at the bottom the chat follows a reply longer than the screen, with the options in view (${width} columns)`, async () => {
    const t = await pinnable({ width, before: 3, after: 0 });
    t.model.setBusy(true);
    const shows = (last: string) => {
      const f = t.captureCharFrame();
      for (const row of OPTIONS) expect(f).toContain(row);
      expect(f.split("Plan question")).toHaveLength(2);
      expect(f.indexOf(last)).toBeGreaterThan(0);
      expect(f.indexOf(last)).toBeLessThan(f.indexOf("Plan question"));
      // Nothing of the chat is under it: the last option sits right on the input's rule.
      const rows = f.split("\n");
      const at = rows.findIndex((r) => r.includes("Dismiss question"));
      expect(rows.slice(at + 1).find((r) => r.trim())).toContain("plan question open");
    };
    for (const chunk of reply("early").match(/[^]{1,60}/g)!) {
      t.model.stream(chunk);
      await t.renderOnce();
    }
    await t.settled();
    shows("early 39.");
    // The spinner and a running helper are above it too.
    t.model.setHelpers([{ id: "h", title: "Look around", at: Date.now() }]);
    await t.settled();
    shows("Look around");
    expect(t.captureCharFrame()).toContain("thinking");
    t.model.setHelpers([]);
    t.model.say("what about dark mode");
    await t.settled();
    shows("what about dark mode");
    t.model.stream(reply("late"));
    await t.settled();
    shows("late 39.");
  });

  test(`scrolled up, new output moves no line and the pin goes back to the question (${width} columns)`, async () => {
    const t = await pinnable({ width, before: 30, after: 0 });
    t.model.setBusy(true);
    t.model.stream(reply("early"));
    await t.settled();
    await t.scrollTo(t.box.scrollTop - 45);
    expect(t.pin()).toBe(PIN);
    const read = t.chatRows().slice(1, t.box.viewport.height);
    for (let i = 0; i < 5; i++) {
      t.model.stream("\n\n" + reply("late", 5));
      t.model.notice("T" + i + " is done");
      t.model.tool("x" + i, "Read", "completed");
      await t.settled();
    }
    expect(t.chatRows().slice(1, t.box.viewport.height)).toEqual(read);
    await t.click();
    for (const row of OPTIONS) expect(t.captureCharFrame()).toContain(row);
    // It follows again.
    t.model.stream(reply("last"));
    await t.settled();
    for (const row of [...OPTIONS, "last 39."]) expect(t.captureCharFrame()).toContain(row);
  });

  test(`reading back into a question taller than the screen, new output above it moves no line (${width} columns)`, async () => {
    const text = "Ship it?\n\n" + reply("Point") + "\n\na) yes\nb) no";
    const t = await pinnable({ width, text, before: 5, after: 0 });
    expect(t.captureCharFrame()).toContain("Dismiss question");
    for (const up of [1, 20, 20]) {
      await t.scrollTo(t.box.scrollTop - up);
      const read = t.chatRows().slice(0, t.box.viewport.height);
      expect(read.join("\n")).toContain("Point");
      t.model.setBusy(true);
      for (let i = 0; i < 4; i++) {
        t.model.stream("```ts\nlet x = 1;\n```\n\n" + reply("late", 6) + "\n\n");
        t.model.notice("T" + i + " is done");
        t.model.shell("ls " + i, "a\nb", 0);
        await t.settled();
        expect(t.chatRows().slice(0, t.box.viewport.height)).toEqual(read);
      }
      // The anchor doesn't get in the way of scrolling or of a trip to another tab. One row up still counts as the bottom there.
      if (up === 1) continue;
      t.model.openTab("tasks");
      await t.settled();
      t.model.openTab("chat");
      await t.settled();
      expect(t.chatRows().slice(0, t.box.viewport.height)).toEqual(read);
    }
    await t.scrollTo(Infinity);
    t.model.stream(reply("last"));
    await t.settled();
    expect(t.captureCharFrame()).toContain("Dismiss question");
  });
}

test("a dismissed question sits right above its notice, and doesn't move again", async () => {
  const t = await pinnable({ after: 0 });
  t.model.setBusy(true);
  t.model.stream("The background.");
  t.model.closePlan();
  t.model.notice("You dismissed the plan question.");
  t.model.stream("The rest of the reply.");
  await t.settled();
  expect(t.captureCharFrame()).toMatch(
    /The background\.[^]*Plan question[^]*b\) two features[^]*You dismissed the plan question\.[^]*The rest of the reply\./,
  );
});
