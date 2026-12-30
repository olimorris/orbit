// A held PR's walkthrough and its diffs.
import { RGBA } from "@opentui/core";
import { expect, onTestFinished, spyOn, test } from "bun:test";
import { renderUntil } from "./poll.ts";
import { colour } from "../src/tui/theme.ts";
import {
  closeRenders,
  darkTerminal,
  BRIEF,
  setup,
  type Setup,
  still,
  settle,
  walkthroughWith,
  fakeDownloads,
  inkOf,
} from "./fixtures/tui.tsx";

closeRenders();
darkTerminal();

test("a held PR offers w, which opens its walkthrough in the thread's place until w or esc", async () => {
  // Tall enough for the whole walkthrough. In less, its last line shows only until the page is measured.
  const t = await setup(130, 44);
  t.model.openThread("T9");
  await renderUntil(t, (f) => f.includes("w walkthrough"));
  const thread = t.captureCharFrame();
  expect(thread).toContain("w walkthrough");
  expect(thread).not.toContain("Keep shared docs out of the overlap check");
  t.mockInput.pressKey("w");
  // The walkthrough's last line, with the dock gone.
  await renderUntil(t, (f) => f.includes("src/tui/spinner.tsx") && !f.includes("┃"));
  const open = t.captureCharFrame();
  const at = [
    "1. Say why a task waits",
    "A queued task sat in the list",
    "src/engine/queue.ts",
    "return tasks.find",
    "for (const t of tasks) {",
    "2. Keep shared docs out of the overlap check",
    "3. Show the reason in the task list",
    "src/tui/spinner.tsx",
  ].map((x) => open.indexOf(x));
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
  t.model.upsertTask({
    ...task,
    walkthrough: [{ title: "Count", why: "Up.", blocks: [{ path: "a.sql", lines: ["--- old comment", "+++i;"] }] }],
  });
  t.model.openThread("T9");
  await settle(t);
  t.mockInput.pressKey("w");
  await settle(t);
  // The sign and the row's background carry the colour. The code is in the text colour, as this type has no parser.
  const spans = (text: string) =>
    t.captureSpans().lines.find((l) =>
      l.spans
        .map((x) => x.text)
        .join("")
        .includes(text),
    )!.spans;
  for (const [line, tone] of [
    ["--- old comment", colour.blocked],
    ["+++i;", stageColour.merge],
  ] as const) {
    const sign = spans(line).find((x) => x.text.endsWith("│ " + line[0]))!;
    expect(sign.fg.toInts()).toEqual(RGBA.fromHex(tone).toInts());
    expect(sign.bg.toInts()).toEqual(RGBA.fromHex(mix(colour.background!, tone, 0.18)).toInts());
    expect(
      spans(line)
        .find((x) => x.text.includes(line.slice(1)))!
        .fg.toInts(),
    ).toEqual(RGBA.fromHex(colour.text!).toInts());
  }
});

test("a walkthrough's diff has line numbers, full-width backgrounds, syntax colours and the changed words", async () => {
  const { colour, stageColour, mix, readable } = await import("../src/tui/theme.ts");
  const t = await walkthroughWith(
    [
      {
        path: "a.ts",
        lines: [" const a = 1;", "-const total = count(first);", "+const total = count(second);"],
        numbers: [8, 9, 120],
      },
    ],
    "const",
  );
  expect(t.is("const", "keyword")).toBe(true);
  const rows = t
    .rows()
    .filter((r) => r.includes("const"))
    .map((r) => r.slice(r.indexOf("│ ")));
  expect(rows.map((r) => r.slice(0, 7))).toEqual(["│   8  ", "│   9 -", "│ 120 +"]);
  const bg = (hex: string) => String(RGBA.fromHex(hex).toInts());
  for (const [word, tone] of [
    ["first", colour.blocked],
    ["second", stageColour.merge],
  ] as const) {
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
  ["a.tsx", "const a = <b>x</b>;", "const"],
  ["a.js", "const a = 1;", "const"],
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
  onTestFinished(() => {
    setColour(before.colour);
    setSyntaxColour(before.syntax);
    setStageColour(before.stage);
  });
  const t = await walkthroughWith(
    [{ path: "a.ts", lines: ["-const total = count('first');", "+const total = count('second');"] }],
    "const",
  );
  const palette = (red: string, green: string) =>
    Array.from({ length: 16 }, (_, i) => (i === 1 ? red : i === 2 ? green : null));
  const hex = (c: { toInts(): number[] }) =>
    "#" +
    c
      .toInts()
      .slice(0, 3)
      .map((n) => n.toString(16).padStart(2, "0"))
      .join("");
  // One Light, then One Dark.
  for (const [red, green, fg, bg] of [
    ["#e45649", "#50a14f", "#383a42", "#fafafa"],
    ["#e06c75", "#98c379", "#abb2bf", "#282c34"],
  ] as const) {
    usePalette(palette(red, green), fg, bg);
    await settle(t);
    for (const word of ["first", "second"])
      expect(contrast(hex(t.find(word)!.fg), hex(t.find(word)!.bg))).toBeGreaterThanOrEqual(4.5);
  }
});

test("with downloads off, a walkthrough's Lua and Python diffs have everything but syntax colours, and make no request", async () => {
  const request = spyOn(globalThis, "fetch");
  onTestFinished(() => {
    request.mockRestore();
  });
  const { colour, stageColour, mix, useMode } = await import("../src/tui/theme.ts");
  useMode("dark");
  const t = await setup(130, 40);
  const blocks = [
    { path: "a.lua", lines: ["+local a = 1"], numbers: [7] },
    { path: "a.py", lines: ["+def f(): pass"], numbers: [9] },
  ];
  t.model.upsertTask({
    ...t.model.state.tasks.find((x) => x.id === "T9")!,
    walkthrough: [{ title: "Change", why: "Why.", blocks }],
  });
  t.model.openThread("T9");
  await settle(t);
  t.mockInput.pressKey("w");
  await settle(t);
  for (const [number, code] of [
    ["7", "local a = 1"],
    ["9", "def f(): pass"],
  ] as const) {
    const line = t.captureSpans().lines.find((l) =>
      l.spans
        .map((s) => s.text)
        .join("")
        .includes(`│ ${number} +${code}`),
    )!.spans;
    const drawn = line.find((s) => s.text.includes(code))!;
    expect(drawn.fg.toInts()).toEqual(RGBA.fromHex(colour.text!).toInts());
    expect(drawn.bg.toInts()).toEqual(RGBA.fromHex(mix(colour.background!, stageColour.merge, 0.18)).toInts());
  }
  expect(request).not.toHaveBeenCalled();
});

async function openWalkthrough(t: Setup, blocks: { path: string; lines: string[]; numbers?: number[] }[]) {
  t.model.upsertTask({
    ...t.model.state.tasks.find((x) => x.id === "T9")!,
    walkthrough: [{ title: "Change", why: "Why.", blocks }],
  });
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
  await openWalkthrough(t, [
    { path: "arrives.py", lines: ["+return first"], numbers: [1] },
    { path: "too.py", lines: ["+return second"], numbers: [1] },
  ]);
  const text = String(RGBA.fromHex(colour.text!).toInts()),
    keyword = String(RGBA.fromHex(syntaxColour.keyword!).toInts());
  // Both files are asked for only after some file work of the parsers' own.
  await renderUntil(t, (f) => f.includes("+return first") && net.urls.length === 2);
  expect(inkOf(t, "return first")).toBe(text);
  expect(net.urls).toHaveLength(2);
  net.answer();
  // Only rendering from here on: no key is pressed.
  const inks = () =>
    t
      .captureSpans()
      .lines.flatMap((l) => l.spans)
      .filter((s) => s.text.trim() === "return")
      .map((s) => String(s.fg.toInts()));
  await renderUntil(t, () => inks().length === 2);
  expect(inks()).toEqual([keyword, keyword]);
  expect(net.urls).toHaveLength(2);
});

test("a failed parser download leaves the diff as it was and shows nothing", async () => {
  const net = await fakeDownloads(500);
  const t = await setup(130, 40);
  await openWalkthrough(t, [{ path: "fails.py", lines: ["+return third"], numbers: [1] }]);
  const spans = () =>
    JSON.stringify(t.captureSpans().lines.filter((l) => l.spans.some((s) => s.text.includes("return third"))));
  const before = { frame: still(t.captureCharFrame()), spans: spans() };
  net.answer();
  expect(await net.done()).toBeUndefined();
  await settle(t);
  expect(still(t.captureCharFrame())).toBe(before.frame);
  expect(spans()).toBe(before.spans);
});
