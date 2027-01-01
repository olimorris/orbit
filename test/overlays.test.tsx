import { afterEach, expect, onTestFinished, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { App } from "../src/tui/app.tsx";
import { loadHeavyDemo } from "../src/tui/demo.ts";
import { createModel, type Model } from "../src/tui/model.ts";
import { OVERLAYS, overlayId, type OverlayId } from "../src/tui/windows/overlays.ts";
import type { PickerState } from "../src/tui/windows/picker-state.ts";
import { colour, setColour, useMode } from "../src/tui/theme.ts";
import { setFallbackLifecycle } from "../src/tui/stages.ts";
import { ACTIONS, setKeys, type ActionName, type Keys } from "../src/tui/keys.ts";
import { pollUntil, renderUntil } from "./poll.ts";

// No window runs past the terminal's last row (design-system.md, Overflow). Each overlay in the registry opens at 80x24
// and 130x50 with enough content to overflow. Its box must end on a screen row, and its footer must show.

const open: { renderer: { destroy(): void } }[] = [];
afterEach(() => {
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  for (const t of open.splice(0)) t.renderer.destroy();
});

const efforts = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
];
const models = Array.from({ length: 40 }, (_, i) => ({
  value: `m${i + 1}`,
  name: `model-${i + 1}`,
  desc: `Model number ${i + 1}`,
}));
const picker: PickerState = {
  view: "models",
  agent: "claude",
  running: { agent: "claude", model: "m1", effort: "medium" },
  efforts: {},
  groups: [{ agent: "claude", label: "Claude", state: "ready", effort: "medium", efforts, models }],
};

type Opener = {
  open: (m: Model) => void;
  keys?: string;
  ctrl?: boolean;
  footer:
    | string
    | RegExp /** The sizes this variant shows at, when the help list's id depends on the width (rail from 100 columns up). */;
  sizes?: { width: number; height: number }[];
};

const openers: Record<OverlayId, Opener> = {
  "keys-chat": { open: () => {}, keys: "?", footer: "any key closes this", sizes: [{ width: 80, height: 24 }] },
  "keys-chat-rail": { open: () => {}, keys: "?", footer: "any key closes this", sizes: [{ width: 130, height: 50 }] },
  "keys-tasks": { open: (m) => m.toggleScreen(), keys: "?", footer: "any key closes this" },
  "keys-orbit": { open: (m) => m.openOrbit(), keys: "?", footer: "any key closes this" },
  model: { open: (m) => m.openModelPicker(picker), footer: "↑/↓ navigate" },
  resume: {
    open: (m) =>
      m.openResumePicker(
        Array.from({ length: 40 }, (_, i) => ({
          acp: `a${i}`,
          at: Date.UTC(2026, 0, 1) + i * 3600_000,
          first: `Message number ${i + 1} ` + "long ".repeat(30),
        })),
      ),
    footer: "enter resume",
  },
  slash: {
    open: (m) => m.setCommands(Array.from({ length: 40 }, (_, i) => ({ name: `extra${i}`, desc: "An agent command" }))),
    keys: "/",
    footer: "more, type to narrow",
  },
  // Every command but /walkthrough, which is only at merge, where /model isn't.
  "slash-task": {
    open: (m) => {
      m.setLifecycles([
        { name: "a", when: "" },
        { name: "b", when: "" },
      ]);
      m.upsertTask({
        ...m.state.tasks.find((t) => t.id === "T2")!,
        stage: "spec",
        status: "needs-you",
        lifecycleName: "a",
      });
      m.addThread("T2", { kind: "result", stage: "spec", role: "spec", text: "# A\n\n## What to build\nA thing.\n" });
      m.message({
        id: "T2-again",
        taskId: "T2",
        stage: "build",
        from: "Orbit",
        title: "T2 checks still fail",
        summary: "x",
        actions: ["open PR anyway", "stop", "run checks again"],
      });
      m.openThread("T2");
    },
    keys: "/",
    footer: /› ?\/model[^]*\/spec[^]*\/review[^]*\/cost[^]*\/lifecycle[^]*\/checks +run the checks again/,
  },
  code: {
    open: (m) => {
      m.stream("```\n" + Array.from({ length: 80 }, (_, i) => "code line " + i).join("\n") + "\n```");
    },
    keys: "o",
    ctrl: true,
    footer: "esc close",
  },
  lifecycle: {
    open: (m) => {
      m.openThread("T7");
      m.openPicker("T7");
    },
    footer: "cancel",
  },
};

test("every overlay in the registry has an opener in this test", () => {
  expect(Object.keys(openers).sort()).toEqual(OVERLAYS.map((o) => o.id).sort());
});

type Node = { id?: string; y: number; height: number; getChildren?: () => Node[] };
const find = (n: Node, id: string): Node | undefined =>
  n.id === id
    ? n
    : n
        .getChildren?.()
        .map((c) => find(c, id))
        .find(Boolean);

type T = Awaited<ReturnType<typeof testRender>>;
/** Renders until the app has drawn something. */
const drawn = (t: T) => renderUntil(t, (f) => f.trim().length > 0);
/** Renders until the overlay's box is in the tree and its footer is drawn. */
const boxShown = (t: T, id: OverlayId, footer: string | RegExp) =>
  renderUntil(
    t,
    (f) =>
      find(t.renderer.root as unknown as Node, overlayId(id)) !== undefined &&
      (typeof footer === "string" ? f.includes(footer) : footer.test(f)),
  );
/** Runs a step, then renders until the frame differs from the one before it. */
const afterChange = async (t: T, step: () => void | Promise<void>) => {
  const before = t.captureCharFrame();
  await step();
  await renderUntil(t, (f) => f !== before);
};

// A narrow, short terminal too: the key list is one column there, and cuts itself with a count when it can't fit.
const sizes = [
  { width: 80, height: 24 },
  { width: 130, height: 50 },
];
for (const size of sizes) {
  for (const o of OVERLAYS) {
    const op = openers[o.id];
    if (op.sizes && !op.sizes.some((z) => z.width === size.width && z.height === size.height)) continue;
    test(`${o.id} fits ${size.width}x${size.height}`, async () => {
      useMode("dark");
      const model = createModel({ planning: false });
      loadHeavyDemo(model);
      model.setBusy(false);
      setFallbackLifecycle(defaultWorkflow.lifecycle);
      const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, size);
      open.push(t);
      await drawn(t);
      op.open(model);
      if (op.keys) {
        await t.renderOnce();
        t.mockInput.pressKey(op.keys, op.ctrl ? { ctrl: true } : undefined);
      }
      await boxShown(t, o.id, op.footer);
      const box = find(t.renderer.root as unknown as Node, overlayId(o.id));
      expect(box, `${o.id} is not on screen`).toBeDefined();
      expect(box!.y + box!.height, `${o.id} runs past row ${size.height}`).toBeLessThanOrEqual(size.height);
      const frame = t.captureCharFrame();
      if (process.env.DUMP === o.id + size.width) console.log(frame);
      expect(
        typeof op.footer === "string" ? frame.includes(op.footer) : op.footer.test(frame),
        `${o.id} has no footer`,
      ).toBe(true);
    });
  }
}

test("a task's picker fits both sizes on its workers and reviewers, and shows the last of many", async () => {
  for (const size of sizes) {
    useMode("dark");
    const model = createModel({ planning: false });
    loadHeavyDemo(model);
    model.setBusy(false);
    setFallbackLifecycle(defaultWorkflow.lifecycle);
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, size);
    open.push(t);
    await drawn(t);
    model.openThread("T7");
    const seats = Array.from({ length: 40 }, (_, i) => ({
      key: `s${i}`,
      name: `Reviewer security:claude/model-${i + 1}`,
      who: `reviewer ${i + 1}`,
      running: picker.running,
      next: { agent: "codex", model: "a-long-model-name", effort: "high" },
      own: {},
    }));
    model.openModelPicker({ ...picker, view: "seats", task: { id: "T7", seats, at: 0 } });
    const fits = async (footer: string) => {
      await boxShown(t, "model", footer);
      const box = find(t.renderer.root as unknown as Node, overlayId("model"))!;
      expect(box.y + box.height).toBeLessThanOrEqual(size.height);
    };
    await fits("→/enter models · esc close");
    expect(t.captureCharFrame()).toContain("Select worker or reviewer");
    for (let i = 0; i < 39; i++) t.mockInput.pressArrow("down");
    await renderUntil(t, (f) => f.includes("40. Reviewer"));
    await fits("→/enter models · esc close");
    t.mockInput.pressArrow("right");
    await fits("enter use");
    t.mockInput.pressArrow("left");
    await fits("← workers");
  }
});

test("the key list names ctrl+r on Chat and Tasks, and fits 24 rows at 80 and 130 columns", async () => {
  for (const width of [80, 130]) {
    for (const id of ["keys-chat", "keys-tasks"] as const) {
      useMode("dark");
      const model = createModel({ planning: false });
      loadHeavyDemo(model);
      model.setBusy(false);
      // With lifecycles, the Tasks list has its most rows.
      model.setLifecycles([
        { name: "a", when: "" },
        { name: "b", when: "" },
      ]);
      const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
        width,
        height: 24,
      });
      open.push(t);
      await drawn(t);
      openers[id].open(model);
      await t.renderOnce();
      t.mockInput.pressKey("?");
      const shown = id === "keys-chat" && width === 130 ? "keys-chat-rail" : id;
      await boxShown(t, shown, "any key closes this");
      const box = find(t.renderer.root as unknown as Node, overlayId(shown))!;
      expect(box.y + box.height, `${id} ${width}`).toBeLessThanOrEqual(24);
      expect(t.captureCharFrame(), `${id} ${width}`).toMatch(
        id === "keys-chat" ? /ctrl\+r +show or hide tasks/ : /ctrl\+r +task panel/,
      );
      expect(t.captureCharFrame(), `${id} ${width}`).toContain("ctrl+r");
      // The first row too: a box taller than the screen would lose its heading.
      expect(t.captureCharFrame(), `${id} ${width}`).toContain(" keys ");
    }
  }
});

// Every action on a long key, then only a few, as a user's ctrl+ keys would be. There are more actions than letters, so
// some share one. The list's own key, a, is the only one that must not.
const longKeys: Partial<Keys> = Object.fromEntries(
  (Object.keys(ACTIONS) as ActionName[]).map((name, i) => [
    name,
    "ctrl+alt+shift+" + (name === "showKeys" ? "a" : String.fromCodePoint(0x62 + (i % 25))),
  ]),
);
const someKeys: Partial<Keys> = {
  openReview: "ctrl+shift+q",
  openCost: "ctrl+pagedown",
  halfPageUp: "ctrl+shift+pageup",
  halfPageDown: "ctrl+shift+pagedown",
  scrollToTop: "ctrl+shift+home",
  jumpToTop: "ctrl+shift+t",
  orbitLeft: "ctrl+alt+h",
};

test("the key list with long keys stays on screen with its last line, at 80x24 and 130x50", async () => {
  try {
    for (const own of [longKeys, someKeys])
      for (const size of sizes)
        for (const id of ["keys-chat", "keys-tasks", "keys-orbit"] as const) {
          setKeys(own);
          useMode("dark");
          const model = createModel({ planning: false });
          loadHeavyDemo(model);
          model.setBusy(false);
          model.setLifecycles([
            { name: "a", when: "" },
            { name: "b", when: "" },
          ]);
          const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
            ...size,
            kittyKeyboard: true,
          });
          open.push(t);
          await drawn(t);
          openers[id].open(model);
          // The input is empty, so showKeys opens the list from it, as from a thread.
          await t.renderOnce();
          if (own.showKeys) t.mockInput.pressKey(own.showKeys.at(-1)!, { ctrl: true, meta: true, shift: true });
          else t.mockInput.pressKey("?");
          const shown = id === "keys-chat" && size.width === 130 ? "keys-chat-rail" : id;
          await boxShown(t, shown, "any key closes this");
          const box = find(t.renderer.root as unknown as Node, overlayId(shown))!;
          const at = `${id} ${size.width}x${size.height}`;
          expect(box.y + box.height, at).toBeLessThanOrEqual(size.height);
          const frame = t.captureCharFrame();
          expect(frame, at).toContain("any key closes this");
          expect(frame, at).toContain(" keys ");
        }
  } finally {
    setKeys();
  }
});

/** Opens a screen's key list and reads its box: each column's lines without their padding, and the box's own lines. */
async function keyBox(
  id: "keys-chat" | "keys-tasks" | "keys-orbit",
  size: { width: number; height: number },
  opts: { lifecycles?: boolean; own?: Partial<Keys> } = {},
) {
  setKeys(opts.own);
  onTestFinished(() => setKeys());
  useMode("dark");
  // With the terminal's colours the box is solid, so nothing under it shows through.
  const before = { ...colour };
  setColour({ text: "#ffffff", background: "#000000" });
  onTestFinished(() => setColour({ text: before.text, background: before.background }));
  const model = createModel({ planning: false });
  loadHeavyDemo(model);
  model.setBusy(false);
  model.setLifecycles(
    (opts.lifecycles === false
      ? undefined
      : [
          { name: "a", when: "" },
          { name: "b", when: "" },
        ])!,
  );
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, size);
  open.push(t);
  await drawn(t);
  openers[id].open(model);
  await t.renderOnce();
  t.mockInput.pressKey("?");
  const shown = id === "keys-chat" && size.width === 130 ? "keys-chat-rail" : id;
  await boxShown(t, shown, "any key closes this");
  const read = () => {
    const box = find(t.renderer.root as unknown as Node, overlayId(shown)) as Node & { x: number; width: number };
    const inner = t
      .captureCharFrame()
      .split("\n")
      .slice(box.y, box.y + box.height)
      .map((l) => l.slice(box.x, box.x + box.width));
    const col = Math.floor((box.width - 4) / 2);
    const body = inner.slice(1, -1).map((l) => l.slice(2, -2));
    const trimmed = (lines: string[]) =>
      lines
        .join("\n")
        .trimEnd()
        .split("\n")
        .map((l) => l.trimEnd());
    return {
      box,
      inner,
      body: trimmed(body),
      left: trimmed(body.slice(0, -1).map((l) => l.slice(0, col))),
      right: trimmed(body.slice(0, -1).map((l) => l.slice(col))),
    };
  };
  return { t, read };
}

const TASKS_LEFT = [
  "Answer",
  " a / r       approve or reject",
  " a, b, c…    answer a question",
  " i           reply",
  " n           comment on a line",
  "",
  "Open",
  " w           walkthrough",
  " c           tokens and models",
  " E           files in your editor",
  " space       the marked item",
  "",
  "Change",
  " /           commands, such as /model",
  " e           check or review again",
  " s           switch lifecycle",
];
const TASKS_RIGHT = [
  "Move",
  " j / k       next or previous task",
  " ctrl+u/d    half a page",
  " PgUp/PgDn   a page",
  " Home/End    top or bottom",
  " l           Orbit",
  " esc         back to the chat",
  "",
  "Show or hide",
  " f           quiet or full thread",
  " x           full dock text",
  " ctrl+g      done tasks",
  " ctrl+r      task panel",
  " ctrl+t      tool calls",
  "",
  "Anywhere",
  " (shift+)tab switch screen",
  " ctrl+c      clear, or quit x2",
];

for (const width of [80, 130]) {
  test(`the Tasks key list is grouped, whole, and ends on the last row at ${width}x24`, async () => {
    const { box, inner, left, right } = (await keyBox("keys-tasks", { width, height: 24 })).read();
    expect(left).toEqual(TASKS_LEFT);
    expect(right).toEqual(TASKS_RIGHT);
    expect(box.y + box.height).toBeLessThanOrEqual(24);
    expect(inner[0]).toContain(" keys ");
    expect(inner.at(-2)).toContain("any key closes this");
    expect(inner.at(-1)).toMatch(/^└─+┘$/);
  });

  test(`the Tasks key list leaves s out of a repo with no lifecycles at ${width}x24`, async () => {
    const { left, right } = (await keyBox("keys-tasks", { width, height: 24 }, { lifecycles: false })).read();
    expect(left).toEqual(TASKS_LEFT.slice(0, -1));
    expect(right).toEqual(TASKS_RIGHT);
  });

  test(`the Chat and Orbit key lists keep their rows and layout at ${width}x24`, async () => {
    const anywhere = [
      "Anywhere",
      " (shift+)tab switch screen",
      " ctrl+t      fold tool calls",
      " ctrl+c      clear, or quit x2",
      " ctrl+v      paste an image",
      " ?           this list",
    ];
    const chat = (await keyBox("keys-chat", { width, height: 24 })).read();
    expect(chat.left).toEqual([
      "Chat",
      " enter       send",
      " shift+enter new line",
      " !           run a shell command",
      " ctrl+u/d    scroll half a page",
      " PgUp/PgDn   scroll a page",
      " cmd+up/down top or latest",
      " Home/gg     scroll to top",
      " End/G       scroll to latest",
      " ctrl+r      show or hide tasks",
      " ctrl+g      show or hide done tasks",
      " ctrl+o      open folded code",
    ]);
    expect(chat.right).toEqual([
      " ↑/↓         pick a / command",
      " ↑/↓         past prompts",
      " esc         leave the input",
      " j/k         scroll a few lines",
      " i/enter     back to typing",
      "",
      ...anywhere,
    ]);
    const orbit = (await keyBox("keys-orbit", { width, height: 24 })).read();
    expect(orbit.left).toEqual([
      "Orbit",
      " h           task to the left",
      " j           task below",
      " k           task above",
      " l           task to the right",
      " enter       open a task's thread",
      ...(width === 80 ? [" c           tokens and models by", "stage"] : [" c           tokens and models by stage"]),
      " o           open the newest reviews",
    ]);
    expect(orbit.right).toEqual([
      " i           type to the orchestrator",
      " esc         back to the chat",
      "",
      ...anywhere,
    ]);
    // Both keep the blank line above the footer.
    for (const { body } of [chat, orbit]) expect(body.slice(-2)).toEqual(["", "any key closes this"]);
  });
}

test("the Tasks key list names every key that works in a thread", async () => {
  // Each action on a key of its own that nothing else in the list says.
  const names = (Object.keys(ACTIONS) as ActionName[]).filter(
    (n) => (ACTIONS[n].places as string[]).includes("thread") && n !== "showKeys",
  );
  const own: Partial<Keys> = Object.fromEntries(names.map((n, i) => [n, `f${i + 1}`]));
  const { read } = await keyBox("keys-tasks", { width: 130, height: 60 }, { own });
  const shown: string[] = [
    ...(read()
      .body.join("\n")
      .match(/\bf\d+\b/g) ?? []),
  ];
  expect(shown.sort()).toEqual(Object.values(own).sort());
});

test("the Tasks key list shows changed keys in their rows, in two columns while they fit", async () => {
  const { left, right } = (
    await keyBox(
      "keys-tasks",
      { width: 80, height: 24 },
      { own: { openWalkthrough: "p", nextTask: "ctrl+n", previousTask: "ctrl+p" } },
    )
  ).read();
  expect(left).toEqual(TASKS_LEFT.map((l) => l.replace(/^ w /, " p ")));
  expect(right).toEqual(TASKS_RIGHT.map((l) => l.replace(" j / k   ", " ctrl+n/p")));
});

test("the Tasks key list with long keys is one column, left groups first, and scrolls to its end", async () => {
  const { t, read } = await keyBox(
    "keys-tasks",
    { width: 80, height: 24 },
    { own: { halfPageUp: "ctrl+shift+pageup", halfPageDown: "ctrl+shift+pagedown" } },
  );
  const seen: string[] = [];
  const total = TASKS_LEFT.length + 1 + TASKS_RIGHT.length;
  for (;;) {
    const { box, body } = read();
    expect(box.y + box.height).toBeLessThanOrEqual(24);
    expect(body.at(-1)).toBe("any key closes this");
    // The above and below lines are the first and the third from last, and a blank line sits over the footer.
    const above = Number(/↑ (\d+) more/.exec(body[0]!)?.[1] ?? 0);
    const rows = body.slice(1, -3);
    rows.forEach((row, i) => {
      seen[above + i] = row;
    });
    if (above + rows.length >= total) break;
    await afterChange(t, () => t.mockInput.pressKey("j"));
  }
  const squashed = (lines: string[]) => lines.map((l) => l.trim().replace(/ {2,}/g, " "));
  expect(squashed(seen)).toEqual(
    squashed([...TASKS_LEFT, "", ...TASKS_RIGHT]).map((l) => l.replace("ctrl+u/d", "ctrl+shift+PgUp/ctrl+shift+PgDn")),
  );
});

test("the key list in one column on a short screen ends above the last row, with its footer", async () => {
  for (const id of ["keys-chat", "keys-tasks", "keys-orbit"] as const) {
    useMode("dark");
    const model = createModel({ planning: false });
    loadHeavyDemo(model);
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
      width: 60,
      height: 16,
    });
    open.push(t);
    await drawn(t);
    openers[id].open(model);
    await t.renderOnce();
    t.mockInput.pressKey("?");
    await boxShown(t, id, "any key closes this");
    const box = find(t.renderer.root as unknown as Node, overlayId(id))!;
    expect(box, id).toBeDefined();
    expect(box.y + box.height, id).toBeLessThanOrEqual(16);
    expect(t.captureCharFrame(), id).toContain("any key closes this");
  }
});

test("the one-column key list scrolls with ↑/↓/j/k, and any other key closes it", async () => {
  const start = async () => {
    useMode("dark");
    const model = createModel({ planning: false });
    loadHeavyDemo(model);
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
      width: 60,
      height: 16,
    });
    open.push(t);
    await drawn(t);
    t.mockInput.pressKey("?");
    await boxShown(t, "keys-chat", "any key closes this");
    return t;
  };
  const press = (t: Awaited<ReturnType<typeof start>>, key: string) => afterChange(t, () => t.mockInput.pressKey(key));
  const below = (f: string) => Number(/↓ (\d+) more line/.exec(f)?.[1] ?? 0);
  const above = (f: string) => Number(/↑ (\d+) more line/.exec(f)?.[1] ?? 0);
  const t = await start();
  let f = t.captureCharFrame();
  const total = below(f);
  expect(total).toBeGreaterThan(0);
  expect(above(f)).toBe(0);
  // Not the chat's own line above the box, which a notice may cut.
  expect(f.split("\n").slice(3).join("\n")).not.toContain("… ");
  await press(t, "ARROW_DOWN");
  f = t.captureCharFrame();
  expect([above(f), below(f)]).toEqual([1, total - 1]);
  await press(t, "j");
  f = t.captureCharFrame();
  expect([above(f), below(f)]).toEqual([2, total - 2]);
  await press(t, "k");
  await press(t, "ARROW_UP");
  f = t.captureCharFrame();
  expect(above(f)).toBe(0);
  for (let i = 0; i < total + 3; i++) t.mockInput.pressKey("j");
  await renderUntil(t, (fr) => below(fr) === 0);
  f = t.captureCharFrame();
  expect(below(f)).toBe(0);
  expect(above(f)).toBe(total);
  expect(f).toContain(" keys ");
  expect(f).toContain("any key closes this");
  const box = find(t.renderer.root as unknown as Node, overlayId("keys-chat"))!;
  expect(box.y + box.height).toBeLessThanOrEqual(16);
  await press(t, "x");
  expect(t.captureCharFrame()).not.toContain("any key closes this");
  // Reopened, it starts at the top.
  await press(t, "?");
  f = t.captureCharFrame();
  expect([above(f), below(f)]).toEqual([0, total]);
  // ctrl+c isn't swallowed by the list: it arms the quit and leaves the list open, and a second press quits.
  let quits = 0;
  const cc = await testRender(
    () => {
      const m = createModel({ planning: false });
      loadHeavyDemo(m);
      return (
        <App
          model={m}
          onSubmit={() => {}}
          onQuit={() => {
            quits++;
          }}
        />
      );
    },
    { width: 60, height: 16 },
  );
  open.push(cc);
  await drawn(cc);
  cc.mockInput.pressKey("?");
  await renderUntil(cc, (fr) => fr.includes(" keys "));
  // The first ctrl+c arms the quit: wait for the arm to show before checking nothing quit.
  // The open list hides the arm's own hint, so the frame may not change. Give the key time to land instead.
  cc.mockInput.pressKey("c", { ctrl: true });
  await Bun.sleep(100);
  await cc.renderOnce();
  expect(quits).toBe(0);
  expect(cc.captureCharFrame()).toContain(" keys ");
  cc.mockInput.pressKey("c", { ctrl: true });
  await pollUntil(() => quits === 1);
  // A list that fits closes on every key, arrows included.
  const wide = await testRender(
    () => {
      const m = createModel({ planning: false });
      return <App model={m} onSubmit={() => {}} onQuit={() => {}} />;
    },
    { width: 60, height: 50 },
  );
  open.push(wide);
  await drawn(wide);
  wide.mockInput.pressKey("?");
  await renderUntil(wide, (fr) => fr.includes("any key closes this"));
  wide.mockInput.pressKey("j");
  await renderUntil(wide, (fr) => !fr.includes("any key closes this"));
});

test("the resume picker keeps the cursor row in view while it scrolls", async () => {
  for (const size of sizes) {
    useMode("dark");
    const model = createModel({ planning: false });
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, size);
    open.push(t);
    await drawn(t);
    openers.resume.open(model);
    await boxShown(t, "resume", "enter resume");
    for (let i = 0; i < 39; i++) t.mockInput.pressKey("ARROW_DOWN");
    await renderUntil(t, (fr) => fr.includes("40. "));
    const frame = t.captureCharFrame();
    expect(frame).toContain("40. ");
    expect(frame).toContain("enter resume");
    const box = find(t.renderer.root as unknown as Node, overlayId("resume"))!;
    expect(box.y + box.height).toBeLessThanOrEqual(size.height);
  }
});

test("the code view of a plan question's long blocks fits both sizes and scrolls to the last wrapped line", async () => {
  for (const size of sizes) {
    useMode("dark");
    const model = createModel({ planning: false });
    const file = (tag: string) =>
      "```\n" +
      Array.from({ length: 60 }, (_, i) => `${tag} line ${i} ` + "long ".repeat(30) + `${tag}-end-${i}`).join("\n") +
      "\n```";
    model.setPlan({
      id: "plan-question-tall",
      text: `Write these?\n\n1. /tmp/a\n\n${file("a")}\n\n2. /tmp/b\n\n${file("b")}\na) yes\nb) no`,
      at: Date.now(),
    });
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, size);
    open.push(t);
    await drawn(t);
    t.mockInput.pressKey("o", { ctrl: true });
    await boxShown(t, "code", "esc close");
    for (let i = 0; i < 600; i++) t.mockInput.pressKey("j");
    await renderUntil(t, (f) => f.includes("b-end-59"));
    const box = find(t.renderer.root as unknown as Node, overlayId("code"))!;
    expect(box.y + box.height).toBeLessThanOrEqual(size.height);
    expect(t.captureCharFrame()).toContain("esc close");
  }
});

test("the code view scrolls a tall block with ↓/j/↑/k, with its heading and footer in place", async () => {
  useMode("dark");
  const model = createModel({ planning: false });
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 80,
    height: 24,
  });
  open.push(t);
  model.stream("```\n" + Array.from({ length: 80 }, (_, i) => "code line " + i).join("\n") + "\n```");
  await drawn(t);
  t.mockInput.pressKey("o", { ctrl: true });
  await boxShown(t, "code", "esc close");
  let f = t.captureCharFrame();
  expect(f).toContain("80 lines");
  const below = (x: string) => Number(/↓ (\d+) more line/.exec(x)?.[1] ?? 0);
  const total = below(f);
  expect(total).toBeGreaterThan(0);
  await afterChange(t, () => t.mockInput.pressKey("ARROW_DOWN"));
  await afterChange(t, () => t.mockInput.pressKey("j"));
  f = t.captureCharFrame();
  expect(f).toContain("↑ 2 more lines");
  expect(below(f)).toBe(total - 2);
  expect(f).toContain("80 lines");
  expect(f).toContain("esc close");
  await afterChange(t, () => t.mockInput.pressKey("k"));
  await afterChange(t, () => t.mockInput.pressKey("ARROW_UP"));
  expect(t.captureCharFrame()).not.toContain("↑ ");
});
