// Code and diff blocks in the chat and threads.
import { RGBA, getTreeSitterClient } from "@opentui/core";
import { describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { renderUntil } from "./poll.ts";
import { App } from "../src/tui/app.tsx";
import { heldWarning } from "../src/tasks/engine.ts";
import { createModel } from "../src/tui/model.ts";
import { colour } from "../src/tui/theme.ts";
import { codeRows, mdBlocks } from "../src/tui/tools.ts";
import {
  closeRenders,
  darkTerminal,
  testRender,
  setup,
  type Setup,
  still,
  settle,
  block,
  walkthroughWith,
  fakeDownloads,
  inkOf,
} from "./fixtures/tui.tsx";

closeRenders();
darkTerminal();

test("markdown splits at fenced code blocks, and a block shows 8 lines, or 6 and the rest counted", () => {
  expect(mdBlocks("a\n\n```ts\nx\ny\n```\n\nb")).toEqual([
    { kind: "prose", text: "a\n" },
    { kind: "code", lines: ["x", "y"], lang: "ts" },
    { kind: "prose", text: "\nb" },
  ]);
  // The info string stays as the block's language. A block with none has no `lang`.
  expect(mdBlocks("```diff\n+a\n```")).toEqual([{ kind: "code", lines: ["+a"], lang: "diff" }]);
  expect(mdBlocks("```\n+a\n```")).toEqual([{ kind: "code", lines: ["+a"] }]);
  // A fence that never closes, as in a streaming reply, runs to the end.
  expect(mdBlocks("go\n```\nx")).toEqual([
    { kind: "prose", text: "go" },
    { kind: "code", lines: ["x"] },
  ]);
  expect(mdBlocks("no code here")).toEqual([{ kind: "prose", text: "no code here" }]);
  const lines = (n: number) => Array.from({ length: n }, (_, i) => "line " + i + " " + "x".repeat(50));
  // However long, a line counts once and is whole.
  expect(codeRows(lines(8))).toEqual({ rows: lines(8), more: 0 });
  expect(codeRows(lines(9))).toEqual({ rows: lines(6), more: 3 });
  expect(codeRows(["a", "", ""])).toEqual({ rows: ["a"], more: 0 });
});

test("a code block in the orchestrator's reply wraps its lines and shows 6 of a long one", async () => {
  const t = await setup(80, 40);
  t.model.stream(
    "Look:\n\n```\n" +
      Array.from({ length: 12 }, (_, i) => "row " + i + " " + "y".repeat(120)).join("\n") +
      "\n```\n\nDone.",
  );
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
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onCopy={(x) => copied.push(x)} />,
    { width: 80, height: 30 },
  );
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

test.each([60, 130])(
  "the warning's restore command is all on screen at %i columns, and copies as one line",
  async (width) => {
    const files = Array.from({ length: 8 }, (_, i) => `src/components/settings/panel-${i}.tsx`);
    const sha = "4f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39";
    const summary = heldWarning("main", {
      ref: "stash@{0}",
      sha,
      files,
      message: "orbit: your changes, set aside to update main (T1 1798000000000)",
    });
    const command = `git diff 4f2a9c1e8b7d^1 4f2a9c1e8b7d -- ${files.join(" ")} | git apply --3way`;
    const model = createModel();
    model.upsertTask({ id: "T1", title: "Add login", stage: "merge", status: "done", owned: [] });
    model.message({
      id: "T1-warning-a",
      taskId: "T1",
      stage: "merge",
      from: "Orbit",
      title: "T1 Add login - your edits are in a git stash",
      summary,
      actions: ["dismiss"],
    });
    model.openThread("T1");
    const copied: string[] = [];
    const t = await testRender(
      () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onCopy={(x) => copied.push(x)} />,
      { width, height: 60 },
    );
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
  },
);

test("only the newest folded code block in the chat names ctrl+o, and ctrl+o opens it whole and c copies it", async () => {
  const model = createModel({ quiet: false });
  const copied: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onCopy={(x) => copied.push(x)} />,
    { width: 100, height: 60 },
  );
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
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 100,
    height: 40,
  });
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

// ---- Diff blocks: a ```diff fence draws its lines in colour ----
const DIFF = [
  "--- a.json",
  "+++ b.json",
  "@@ -1,3 +1,3 @@",
  " {",
  '-  "autonomy": "balanced"',
  '+  "autonomy": "hands-off"',
  " }",
];
const diffText = "Change it?\n\n```diff\n" + DIFF.join("\n") + "\n```\n\nDone.";

const fgOf = (
  t: { captureSpans: () => { lines: { spans: { text: string; fg: { toInts: () => number[] } }[] }[] } },
  needle: string,
) =>
  t
    .captureSpans()
    .lines.flatMap((l) => l.spans)
    .find((x) => x.text.includes(needle))
    ?.fg.toInts();

async function expectDiffColours(t: Awaited<ReturnType<typeof setup>>) {
  const { colour, stageColour } = await import("../src/tui/theme.ts");
  const is = (hex: string) => RGBA.fromHex(hex).toInts();
  expect(fgOf(t, '+  "autonomy"')).toEqual(is(stageColour.merge));
  expect(fgOf(t, '-  "autonomy"')).toEqual(is(colour.blocked));
  for (const h of ["@@ -1,3", "--- a.json", "+++ b.json"]) expect(fgOf(t, h)).toEqual(is(colour.dim));
  expect(fgOf(t, " }")).toEqual(is(colour.dim));
}

test("a diff block in the chat colours its + and - lines, dims its headers, and leaves context as code", async () => {
  const t = await setup(80, 40);
  t.model.stream(diffText);
  await settle(t);
  expect(t.captureCharFrame()).toContain('│ +  "autonomy": "hands-off"');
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
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onCopy={(x) => copied.push(x)} />,
    { width: 100, height: 60 },
  );
  const lines = [
    "--- a",
    "+++ b",
    "@@ -1,9 +1,9 @@",
    ...Array.from({ length: 5 }, (_, i) => ` ctx${i}`),
    "-gone",
    "+came",
    " tail",
  ];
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

test("a fenced Python block in the chat gains its colours when Python's parser is downloaded, and nothing else moves", async () => {
  const { syntaxColour, useMode } = await import("../src/tui/theme.ts");
  useMode("dark");
  const net = await fakeDownloads();
  const model = createModel();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 30,
  });
  // py and python are one language, so one download colours both. foo has no parser.
  model.say("Mine:\n\n```py\nreturn mine\n```");
  model.stream("Here:\n\n```python\nreturn chat\n```\n\n```foo\nreturn unknown\n```\n\nEnd.");
  await renderUntil(t, (f) => f.includes("return chat") && f.includes("End."));
  await settle(t);
  const before = still(t.captureCharFrame());
  const dim = String(RGBA.fromHex(colour.dim).toInts()),
    keyword = String(RGBA.fromHex(syntaxColour.keyword!).toInts());
  for (const code of ["return mine", "return chat", "return unknown"]) expect(inkOf(t, code)).toBe(dim);
  net.answer();
  await renderUntil(
    t,
    () => codeInk(t, "return mine", "return") === keyword && codeInk(t, "return chat", "return") === keyword,
  );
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
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 100,
    height: 30,
  });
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
    for (const s of l.spans) {
      if (at < s.text.length) return String(s.fg.toInts());
      at -= s.text.length;
    }
  }
  return undefined;
}
const hexInk = (hex: string) => String(RGBA.fromHex(hex).toInts());

/** A chat of its own, in dark colours, with what it copied and sent, and the code the shared highlighter was given. */
async function codeChat(width = 100, height = 60) {
  const theme = await import("../src/tui/theme.ts");
  theme.useMode("dark");
  const spy = spyOn(getTreeSitterClient(), "highlightOnce");
  onTestFinished(() => {
    spy.mockRestore();
  });
  const model = createModel({ quiet: false });
  const copied: string[] = [],
    sent: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={(x) => {
          sent.push(x);
          model.say(x);
        }}
        onQuit={() => {}}
        onCopy={(x) => copied.push(x)}
      />
    ),
    { width, height },
  );
  const rows = () =>
    still(t.captureCharFrame())
      .split("\n")
      .map((l) => l.trimEnd());
  const keyword = hexInk(theme.syntaxColour.keyword!);
  return {
    ...t,
    model,
    copied,
    sent,
    rows,
    keyword,
    theme,
    calls: (code: string) => spy.mock.calls.filter(([c]) => c.includes(code)).length,
    coloured: (line: string, word = "const") => renderUntil(t, () => codeInk(t, line, word) === keyword),
  };
}

test("typedBlocks keeps your message as typed around its fenced blocks", async () => {
  const { typedBlocks } = await import("../src/tui/tools.ts");
  const prose = (text: string) => ({ kind: "prose" as const, text });
  for (const text of ["", "hi", "\n\n- a\n\n- b\n\n", "```npm test``` then this", "```\n```", "```", "a\n~~~\n\n~~~"])
    expect(typedBlocks(text)).toEqual([prose(text)]);
  expect(typedBlocks("\n- a\n\n- b\n\n\n```ts\nx\n```\n\n\n  # c\n\nd\n")).toEqual([
    prose("\n- a\n\n- b"),
    { kind: "code", lines: ["x"], lang: "ts" },
    prose("  # c\n\nd\n"),
  ]);
  expect(typedBlocks("~~~py\na\n~~~\n\n````\n```\n````\nend\n```\nnever closed\n")).toEqual([
    { kind: "code", lines: ["a"], lang: "py" },
    { kind: "code", lines: ["```"] },
    prose("end"),
    { kind: "code", lines: ["never closed", ""] },
  ]);
});

test("a fenced block in your message is a code block, the rest shows as typed, and what's sent is what you typed", async () => {
  const t = await codeChat(80);
  const typed =
    "# Not a heading\n**bold** and `ticks`\n\n- one\n\n- two\n\n\n```ts\nconst mine = 1;\n\n  return mine; // " +
    "y".repeat(90) +
    "\n```\nafter\n```npm test``` stays";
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
    "# Not a heading",
    "**bold** and `ticks`",
    "",
    "- one",
    "",
    "- two",
    "",
    "│ const mine = 1;",
    "│",
    expect.stringMatching(/^│   return mine; \/\/ y+$/),
    expect.stringMatching(/^│ y+$/),
    "",
    "after",
    "```npm test``` stays",
    "",
  ]);
  expect(codeInk(t, "**bold**", "bold")).toBe(hexInk(colour.text!));
  expect(codeInk(t, "const mine", "mine")).toBe(hexInk(colour.text!));
  // The comment's colour runs on to the wrapped row.
  expect(codeInk(t, "return mine", "yyy")).toBe(hexInk(t.theme.syntaxColour.comment!));
  expect(codeInk(t, "│ yyy", "yyy")).toBe(hexInk(t.theme.syntaxColour.comment!));
});

test("ts, js and typescript blocks take syntax colours in the chat and in a thread, whoever wrote them, and only colours change", async () => {
  const t = await codeChat(100, 70);
  const text = (tag: string) =>
    ["ts", "js", "typescript"].map((lang) => "```" + lang + "\nconst " + tag + "_" + lang + " = 1;\n```").join("\n") +
    "\n\n```\nconst " +
    tag +
    "_plain = 1;\n```\n\n```nope\nconst " +
    tag +
    "_nope = 1;\n```\nend " +
    tag;
  const drawn = async (tags: string[]) => {
    await t.renderOnce();
    await renderUntil(t, (f) => tags.every((tag) => f.includes("end " + tag)));
    const before = t.rows();
    for (const tag of tags) for (const lang of ["ts", "js", "typescript"]) await t.coloured(`const ${tag}_${lang} `);
    for (const tag of tags)
      for (const lang of ["plain", "nope"])
        expect(codeInk(t, `const ${tag}_${lang} `, "const")).toBe(hexInk(colour.dim));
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
  t.model.addThread("T1", {
    kind: "say",
    from: "worker",
    text: "```ts\nconst said = 1;\n```\n\n```diff\n const context = 1;\n+const added = 1;\n```",
  });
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

test.each([60, 120])(
  "ctrl+o wraps a chat block's long lines at %i columns, scrolls by the row and copies them unbroken",
  async (width) => {
    const height = 20;
    const t = await codeChat(width, height);
    const lines = Array.from({ length: 12 }, (_, i) => `const v${i} = "${"word ".repeat(30)}end${i}";`);
    t.model.stream("```ts\n" + lines.join("\n") + "\n```");
    await settle(t);
    t.mockInput.pressKey("o", { ctrl: true });
    await renderUntil(t, (f) => f.includes("c copy"));
    await t.coloured("const v0");

    const box = Math.min(84, width),
      inner = box - 4,
      left = Math.floor((width - box) / 2) + 2;
    const all = lines.flatMap((l) =>
      Bun.wrapAnsi(l, inner, { hard: true, trim: false })
        .split("\n")
        .map((r) => r.trimEnd()),
    );
    const visible = 11,
      max = all.length - visible;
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
  },
);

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
  const plain = lines.join("\n").replaceAll("\t", "  ");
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
      const line = long("wide"),
        text = "Look:\n\n```ts\n" + line + "\n```\n\nEnd.";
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
  const idle = async () => {
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(5);
      await t.renderOnce();
    }
  };
  for (const chunk of ["Here:\n\n```ts\n", "const once", " = 1;\n", "const two = 2;\n"]) {
    t.model.stream(chunk);
    await idle();
  }
  expect(t.captureCharFrame()).toContain("const two = 2;");
  expect(t.calls("const once")).toBe(0);
  t.model.stream("```\n");
  await t.coloured("const once");
  for (const chunk of ["More", " words.\n\n```ts\nconst", " open = 3;"]) {
    t.model.stream(chunk);
    await idle();
  }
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
  for (let i = 0; i < 200 && !t.captureCharFrame().includes("const once"); i++) {
    await t.mockMouse.scroll(20, 5, "up");
    await settle(t);
  }
  expect(codeInk(t, "const once", "const")).toBe(t.keyword);
  expect(t.calls("const once")).toBe(1);
  expect(t.calls("const open")).toBe(1);
});

test("a thread's streaming reply waits for its fence to close, with tool calls and an ask under it too", async () => {
  const t = await codeChat(100, 50);
  t.model.upsertTask({ id: "T1", title: "Add login", stage: "review", status: "needs-you", owned: [] });
  t.model.message({
    id: "T1-ask",
    taskId: "T1",
    stage: "review",
    from: "Orbit",
    title: "T1 Add login - look",
    summary: "Look.",
    actions: ["approve", "reject"],
  });
  t.model.feed("T1", { kind: "tool", id: "x", title: "Read a.ts", status: "completed" });
  t.model.openThread("T1");
  t.model.setBusy(true);
  for (const chunk of ["```ts\nconst thread", "ed = 1;\n", "const more = 2;"]) {
    t.model.threadStream("T1", chunk);
    await settle(t);
  }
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
  for (let i = 0; i < 6; i++) {
    t.model.say(`ask ${i}\n\`\`\`py\nreturn ask${i}\n\`\`\``);
    t.model.stream(`reply ${i}\n\n\`\`\`py\nreturn reply${i}\n\`\`\`\n\nend`);
  }
  await settle(t);
  for (let i = 0; i < 4; i++) await t.mockMouse.scroll(20, 5, "up");
  await settle(t);
  const read = t.rows();
  const line = read
    .find((l) => l.includes("│ return"))!
    .trim()
    .slice(2);
  expect(codeInk(t, line, "return")).toBe(hexInk(colour.dim));
  net.answer();
  await t.coloured(line, "return");
  await settle(t);
  expect(t.rows()).toEqual(read);
});

test("a line inside a multi-line string is coloured as one, and picking changes only the picked line", async () => {
  const { colour, useMode } = await import("../src/tui/theme.ts");
  const t = await walkthroughWith(
    [{ path: "a.ts", lines: [" const s = `", "+inside it", " `;"], numbers: [1, 2, 3] }],
    "inside it",
  );
  expect(t.is("inside it", "string")).toBe(true);
  const rows = () =>
    t
      .captureSpans()
      .lines.filter((l) => new RegExp("const s|inside|`;").test(l.spans.map((s) => s.text).join("")))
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
  expect(
    String(
      t
        .captureSpans()
        .lines.flatMap((l) => l.spans)
        .find((s) => s.text.includes("│ 2 +"))!
        .bg.toInts(),
    ),
  ).toBe(band());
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
