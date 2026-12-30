// Commenting on a line of a spec or a walkthrough, and opening it in your editor.
import { setFallbackLifecycle } from "../src/tui/stages.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { join } from "node:path";
import { $ } from "bun";
import { CliRenderEvents, RGBA } from "@opentui/core";
import { expect, onTestFinished, test } from "bun:test";
import { pollUntil } from "./poll.ts";
import { App } from "../src/tui/app.tsx";
import { createEditor, READ_ONLY } from "../src/tui/editor.ts";
import { createModel } from "../src/tui/model.ts";
import { loadDemo } from "../src/tui/demo.ts";
import { colour, setColour } from "../src/tui/theme.ts";
import {
  closeRenders,
  darkTerminal,
  testRender,
  setup,
  still,
  settle,
  landOnSpec,
  highlightThread,
  withKeys,
} from "./fixtures/tui.tsx";
import { tempDir } from "./temp.ts";

closeRenders();
darkTerminal();

/** The picked line's rows: the ones drawn on the selection band, without the rail. */
const banded = (
  t: { captureSpans(): { lines: { spans: { text: string; bg: { toInts(): number[] } }[] }[] } },
  band: string,
) =>
  t.captureSpans().lines.flatMap((l) => {
    let x = 0;
    const on = l.spans.filter((s) => {
      const at = x;
      x += s.text.length;
      return at < 90 && String(s.bg.toInts()) === String(RGBA.fromHex(band).toInts());
    });
    const text = on
      .map((s) => s.text)
      .join("")
      .trim();
    // The active tab sits on the band too.
    return text && !/^Tasks/.test(text) ? [text] : [];
  });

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
  else {
    t.mockInput.pressKey("w");
    await settle(t);
  }
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      if (k === "esc") {
        t.mockInput.pressEscape();
        await Bun.sleep(50);
      } else if (k === "enter") t.mockInput.pressEnter();
      else t.mockInput.pressKey(k);
      await settle(t);
    }
  };
  const band = () => banded(t, "#333355");
  const keyRow = () =>
    t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.split("│")[0]!.trim())
      .findLast((l) => !l.startsWith("─") && /move|send|reply|walkthrough/.test(l));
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
    "ACP session wrapper",
    "What to build",
    "One class that owns an agent process and its session.",
    "Acceptance criteria",
    "1. prompt streams text and tool calls.",
    "+ 2. close stops the process, also when initialize fails.",
    "+ 3. A test starts a fake agent and checks both.",
    "Out of scope",
    "- The orchestrator's prompts.",
    "Owned paths",
    "src/acp/session.ts",
    "+ test/session.test.ts",
  ]);
  await t.press("k");
  expect(t.band()).toEqual(["src/acp/session.ts"]);
  await t.press("ARROW_UP");
  expect(t.band()).toEqual(["Owned paths"]);
});

test("a long line is one pick with its band on all its rows, and picking scrolls it into view at 80x24", async () => {
  const t = await commenting("T3", "spec", 80, 24);
  const long = "4. " + "a very long criterion that wraps ".repeat(6);
  t.model.addThread("T3", {
    kind: "result",
    stage: "spec",
    role: "spec",
    text:
      "## What to build\n" +
      Array.from({ length: 30 }, (_, i) => "Line " + i).join("\n") +
      "\n\n## Acceptance criteria\n" +
      long +
      "\n",
  });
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
  expect(t.replies).toEqual([
    "T3: On Spec v2, Acceptance criteria:\n> 2. `close` stops the process, also when `initialize` fails.\n\nName the error.",
  ]);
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
  expect(t.replies).toEqual([
    "T9: On the walkthrough, step 1, src/engine/queue.ts:\n> -  return tasks.find((t) => ready(t));\n\nWhy drop this?",
  ]);
  expect(t.model.state.walkOpen).toBe(false);
  expect(t.captureCharFrame()).toContain("> -  return tasks.find");
});

/** T9's thread, with an onOpenEditor that records each call. */
async function withEditor(width = 130, height = 24) {
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const opened: [string, { path: string; line?: number } | undefined][] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        onOpenEditor={(task, at) => opened.push([task.id, at])}
      />
    ),
    { width, height },
  );
  model.openThread("T9");
  await settle(t);
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      t.mockInput.pressKey(k);
      await settle(t);
    }
  };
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

test("openEditor can have another key", () =>
  withKeys({ openEditor: "z" }, async () => {
    const t = await withEditor();
    await t.press("E");
    expect(t.opened).toEqual([]);
    await t.press("z");
    expect(t.opened).toHaveLength(1);
  }));

test("in a walkthrough E opens the file of the first diff line in view, or of the picked line, at its number in the new file", async () => {
  const wt = tempDir("orbit-walk-");
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
  await $`git init -q -b main && git config user.email t@t && git config user.name t`.cwd(wt).quiet();
  await Bun.write(join(wt, "a.txt"), lines.join("\n") + "\n");
  await $`git add . && git commit -qm base`.cwd(wt).quiet();
  const base = (await $`git rev-parse HEAD`.cwd(wt).quiet().text()).trim();
  await Bun.write(join(wt, "a.txt"), ["new", ...lines.slice(0, 4), ...lines.slice(5)].join("\n") + "\n");
  await Bun.write(join(wt, "b.txt"), lines.map((l) => "b " + l).join("\n") + "\n");
  await $`git add . && git commit -qm work`.cwd(wt).quiet();
  const t = await withEditor();
  t.model.upsertTask({
    ...t.model.state.tasks.find((x) => x.id === "T9")!,
    worktree: wt,
    base,
    walkthrough: [
      {
        title: "One",
        why: "Why.",
        blocks: [{ path: "a.txt", lines: [" line 4", "-line 5", " line 6"], numbers: [5, 5, 6] }],
      },
      { title: "Two", why: "Why.", blocks: [{ path: "b.txt", lines: lines.map((l) => "+b " + l) }] },
      { title: "Three", why: "Why.", blocks: [{ path: "c.txt", lines: ["+not there"] }] },
    ],
  });
  await t.press("w", "E");
  expect(t.opened).toEqual([["T9", { path: "a.txt", line: 5 }]]);
  // Picking: the title comes before a.txt's lines. Its removed line has the number of the line now in its place.
  await t.press("n", "E", "j", "j", "j", "j", "E");
  expect(t.opened.slice(1)).toEqual([
    ["T9", { path: "a.txt", line: 5 }],
    ["T9", { path: "a.txt", line: 6 }],
  ]);
  expect(t.model.state.comment).toBeDefined();
  t.mockInput.pressEscape();
  await Bun.sleep(50);
  await settle(t);
  for (let i = 0; i < 3; i++) {
    t.mockInput.pressKey("d", { ctrl: true });
    await settle(t);
  }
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
  const root = tempDir("orbit-ed-");
  const wt = join(root, "wt"),
    fake = join(root, "ed");
  await $`git init -q -b main ${wt}`.quiet();
  await $`git config user.email t@t && git config user.name t && git commit -qm base --allow-empty`.cwd(wt).quiet();
  await Bun.write(join(wt, "a.txt"), "x\n");
  await Bun.write(fake, `#!/bin/sh\necho up > '${root}/up'\nwhile [ ! -e '${root}/go' ]; do sleep 0.02; done\n`);
  await $`chmod +x ${fake}`.quiet();
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  let done: Promise<void> | undefined;
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        onOpenEditor={(task, at) => {
          done = editor.open(task, at);
        }}
      />
    ),
    { width: 130, height: 20 },
  );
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
  t.renderer.on(CliRenderEvents.FRAME, () => {
    frames++;
  });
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
  t.model.addThread("T7", {
    kind: "result",
    stage: "spec",
    role: "spec",
    text: "## What to build\nRemove the drawer.\n",
  });
  t.model.openThread("T7");
  await settle(t);
  expect(t.captureCharFrame()).toContain("i reply to the spec agent");
  await landOnSpec(t);
  for (const k of ["n", "j"]) {
    t.mockInput.pressKey(k);
    await settle(t);
  }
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
  t.model.addThread("T3", {
    kind: "result",
    stage: "spec",
    role: "spec",
    text: `## What to build\n\nIntro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\n\`\`\`\n${code}\n\`\`\`\n\n## Notes\n\n${list}\n`,
  });
  await landOnSpec(t);
  // The view's rows, without the header above it and the count of lines below it.
  const view = () =>
    t
      .captureCharFrame()
      .split("\n")
      .slice(4, 18)
      .map((l) => l.trimEnd());
  await t.press("\x04", "\x04", "\x04", "\x04");
  const before = view();
  expect(before.join("\n")).toContain("item ");
  await t.press("n");
  await settle(t);
  expect(view()).toEqual(before);
  // Without the unread bar, which the band leaves alone.
  expect(t.band()).toEqual([before[0]!.replace("│", "").trim()]);
});

test.each([60, 120])(
  "n keeps your place under blocks whose lines wrap, and wraps them as you pick, at %i columns",
  async (width) => {
    const t = await commenting("T3", "spec", width, 24);
    const wide = (tag: string, n: number) =>
      Array.from({ length: n }, (_, i) => (i === 2 ? "" : `${tag} ${i} ` + "w".repeat(150) + "!")).join("\n");
    const list = Array.from({ length: 30 }, (_, i) => "- item " + i).join("\n");
    // One that folds, a short one, a table, and a command, which never folds. A criterion's own block is drawn the same either way.
    t.model.addThread("T3", {
      kind: "result",
      stage: "spec",
      role: "spec",
      text: `## Acceptance criteria\n1. Run this:\n   \`\`\`\n   ${"c".repeat(150)}\n   \`\`\`\n\n## What to build\n\n\`\`\`\n${wide("fold", 12)}\n\`\`\`\n\nThen:\n\n\`\`\`\n${wide("short", 3)}\n\`\`\`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n\`\`\`command\n${wide("cmd", 10)}\n\`\`\`\n\n## Notes\n\n${list}\n`,
    });
    await landOnSpec(t);
    const view = () =>
      t
        .captureCharFrame()
        .split("\n")
        .slice(4, 16)
        .map((l) => l.trimEnd());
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
  },
);

test("the highlight stays on screen in a short terminal, and leaving the thread or replying clears it", async () => {
  const { t, model, press, marked } = await highlightThread(100, 20);
  try {
    await press("space");
    for (let i = 0; i < 5; i++) {
      await press("k");
      expect(marked()).toHaveLength(1);
    }
    expect(marked()[0]).toMatch(/^› Spec v1/);
    for (let i = 0; i < 4; i++) {
      await press("j");
      expect(marked()).toHaveLength(1);
    }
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
  } finally {
    t.renderer.destroy();
  }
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
  } finally {
    t.renderer.destroy();
  }
});

test("with a question open, space starts the highlight except on the row you write on", async () => {
  const { t, model, press, frame, marked, sent } = await highlightThread();
  try {
    model.message({
      id: "T1-question-1",
      taskId: "T1",
      stage: "review",
      from: "Orchestrator",
      title: "T1 a - a question",
      summary: "Which one?\na) left\nb) right",
    });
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
  } finally {
    t.renderer.destroy();
  }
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
  } finally {
    t.renderer.destroy();
  }
});
