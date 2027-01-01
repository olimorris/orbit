// What the tests that draw the app share: the app on the demo's tasks, ways to wait for the screen, and threads and chats to open.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { setFallbackLifecycle } from "../../src/tui/stages.ts";
import { defaultWorkflow } from "../../src/config/workflow.ts";
import { join } from "node:path";
import { RGBA, TreeSitterClient } from "@opentui/core";
import { afterAll, afterEach, beforeAll, expect, onTestFinished } from "bun:test";
import { testRender as render } from "@opentui/solid";
import { KeyCodes } from "@opentui/core/testing";
import { App } from "../../src/tui/app.tsx";
import { setParsers } from "../../src/tui/diff.tsx";
import { createParsers } from "../../src/tui/parsers.ts";
import { createModel, recordDecision, recordReply } from "../../src/tui/model.ts";
import { loadDemo } from "../../src/tui/demo.ts";
import type { RailChoice } from "../../src/tui/rail-choice.ts";
import { colour, setColour, useMode } from "../../src/tui/theme.ts";
import { setKeys, type Keys as UserKeys } from "../../src/tui/keys.ts";
import { tempDir } from "../temp.ts";

// Every test renderer is closed after its test, so they don't pile up listeners.
export const open: { renderer: { destroy(): void } }[] = [];
export const testRender: typeof render = async (...args) => {
  const t = await render(...args);
  open.push(t);
  return t;
};

/** The brief's label line, in the thread. */
export const BRIEF = /^ [ │] Brief *(│|$)/m;

export async function setup(width: number, height = 30, kitty = false) {
  // These tests read a thread's whole history, which is the full view. Quiet has tests of its own.
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const sent: string[] = [];
  const decided: string[] = [];
  const replies: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={(x) => sent.push(x)}
        onQuit={() => {}}
        onDecide={(id, choice) => {
          decided.push(id + " " + choice);
          recordDecision(model, id, choice);
        }}
        onReply={(id, text) => {
          replies.push(id + ": " + text);
          recordReply(model, id, text);
        }}
      />
    ),
    { width, height, kittyKeyboard: kitty },
  );
  await t.renderOnce();
  return { model, sent, decided, replies, ...t };
}
export type Setup = Awaited<ReturnType<typeof setup>>;
export const toTasks = async (t: Pick<Setup, "mockInput" | "renderOnce" | "captureCharFrame">) => {
  t.mockInput.pressTab();
  await settle(t);
};
/** A frame with the spinners and the helpers' dots stilled: they move on a timer, so two captures of the same screen can differ only there. */
export const still = (f: string) => f.replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g, "⠋").replace(/─{0,3}●─{0,3}/g, "●───");
/**
 * Renders until the frame stops changing. One render can leave layout half done (a scroll box measuring its content),
 * which a loaded machine, like CI running files in parallel, catches more often.
 */
export const settle = async (t: { renderOnce(): Promise<void>; captureCharFrame(): string }) => {
  await Bun.sleep(10);
  let last = "";
  for (let i = 0; i < 5; i++) {
    await t.renderOnce();
    const f = still(t.captureCharFrame());
    if (f === last) return;
    last = f;
  }
};

/** A new message in T3, so orchestrator words added next are its reply and stay at the end, not an older one's. */
export const askAgain = (model: ReturnType<typeof createModel>) =>
  model.addThread("T3", { kind: "say", from: "you", text: "go on" });

/** An app whose pastes read from `queue`, one image per paste with no text (what a terminal sends for an image), and that records what it's sent. */
export async function pasting(queue: { data: string; mimeType: string }[]) {
  const model = createModel();
  const sent: { text: string; images?: unknown[] }[] = [];
  const replies: { text: string; images?: unknown[] }[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onQuit={() => {}}
        onSubmit={(text, images) => sent.push({ text, images })}
        onReply={(_, text, images) => replies.push({ text, images })}
        pasteImage={async () => queue.shift()}
      />
    ),
    { width: 100, height: 24 },
  );
  await t.renderOnce();
  return { model, sent, replies, ...t };
}
export const img = (n: number) => ({ data: `ZGF0YQ${n}`, mimeType: "image/png" });

export async function chat() {
  const model = createModel();
  const sent: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} />, {
    width: 130,
    height: 40,
  });
  await t.renderOnce();
  return { model, sent, decided: [] as string[], replies: [] as string[], ...t };
}
export const headerOf = (f: string) => f.split("\n")[0]!;

export async function narrowApp(width: number, height: number, prepare?: (m: ReturnType<typeof createModel>) => void) {
  const model = createModel();
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  prepare?.(model);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width, height });
  await t.renderOnce();
  return { model, ...t };
}
export const base = {
  id: "T1",
  title: "Add a",
  stage: "review" as const,
  status: "needs-you" as const,
  owned: ["src/a.ts"],
};

export const block = (tag: string, n: number) =>
  "```\n" + Array.from({ length: n }, (_, i) => `${tag}${i}`).join("\n") + "\n```";

/** A thread open on a question with these options, and the replies sent from it. */
export async function openQuestion(options: string[], width = 130) {
  const model = createModel();
  model.upsertTask({ ...base });
  const summary = ["What should happen?", ...options.map((o, i) => `${String.fromCharCode(97 + i)}) ${o}`)].join("\n");
  model.message({
    id: "T1-question-a",
    taskId: "T1",
    stage: "review",
    from: "Orchestrator",
    title: "T1 Add a - question",
    summary,
  });
  model.openThread("T1");
  const replies: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        onReply={(id, text) => {
          replies.push(id + ": " + text);
          recordReply(model, id, text);
        }}
      />
    ),
    { width, height: 40 },
  );
  await settle(t);
  const press = async (key: string) => {
    t.mockInput.pressKey(key);
    await settle(t);
  };
  return { model, replies, press, ...t };
}

export const planText = "Ship export as one feature?\nI recommend a.\na) one feature\nb) two features";

/** A plan question open beside one task that needs you, and the chat messages sent, which answer it as the runtime does. */
export async function withPlan(width = 130) {
  const model = createModel();
  model.upsertTask({ ...base, status: "needs-you" });
  model.setPlan({ id: "plan-question-a", text: planText, at: Date.now() });
  const sent: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={(text) => {
          sent.push(text);
          model.answerPlan(text);
        }}
        onQuit={() => {}}
      />
    ),
    { width, height: 30 },
  );
  await settle(t);
  return { model, sent, ...t };
}

/** The walkthrough of T9 with these blocks, open, and a wait until its syntax colours are in. */
export async function walkthroughWith(
  blocks: { path: string; lines: string[]; numbers?: number[] }[],
  coloured: string,
) {
  const { useMode, syntaxColour } = await import("../../src/tui/theme.ts");
  useMode("dark");
  const t = await setup(130, 40);
  t.model.upsertTask({
    ...t.model.state.tasks.find((x) => x.id === "T9")!,
    walkthrough: [{ title: "Change", why: "Why.", blocks }],
  });
  t.model.openThread("T9");
  await settle(t);
  t.mockInput.pressKey("w");
  const spans = () => t.captureSpans().lines.flatMap((l) => l.spans);
  // A string and an added line's sign are the same green, so a capture can join the two.
  const find = (text: string) =>
    spans().find((x) => x.text === text) ?? spans().find((x) => x.text.endsWith("+" + text));
  const is = (text: string, group: string) =>
    String(find(text)?.fg.toInts()) === String(RGBA.fromHex(syntaxColour[group]!).toInts());
  for (let i = 0; i < 100 && !is(coloured, "keyword") && !is(coloured, "string"); i++) {
    await Bun.sleep(50);
    await settle(t);
  }
  await settle(t);
  return {
    ...t,
    find,
    is,
    rows: () =>
      t
        .captureCharFrame()
        .split("\n")
        .map((l) => l.trimEnd()),
  };
}

/**
 * Turns parser downloads on, with a fake network that answers once `answer` is called. JavaScript's parser, which
 * OpenTUI ships, stands in for Python's, so the code in these tests is read as JavaScript.
 */
export async function fakeDownloads(status = 200) {
  const assets = join(import.meta.resolve("@opentui/core").replace("file://", ""), "../assets/javascript");
  const wasm = await readFile(join(assets, "tree-sitter-javascript.wasm")),
    query = await readFile(join(assets, "highlights.scm"));
  const sum = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
  const root = tempDir("orbit-parsers-");
  const client = new TreeSitterClient({ dataPath: join(root, "data") });
  const gate = Promise.withResolvers<void>();
  const urls: string[] = [];
  const parsers = createParsers(join(root, "_assets"), {
    list: { python: { repo: "o/tree-sitter-python", tag: "v1", wasm: sum(wasm), highlights: sum(query) } },
    fetch: (async (url: string) => {
      urls.push(url);
      await gate.promise;
      return new Response(url.endsWith(".wasm") ? wasm : query, { status });
    }) as unknown as typeof fetch,
    client: () => client,
  });
  setParsers(parsers);
  onTestFinished(async () => {
    setParsers(undefined);
    await client.destroy();
  });
  return { urls, answer: () => gate.resolve(), done: () => parsers("python") };
}

/** The foreground of the first span with this text. */
export const inkOf = (t: Pick<Setup, "captureSpans">, text: string) =>
  String(
    t
      .captureSpans()
      .lines.flatMap((l) => l.spans)
      .find((s) => s.text.includes(text))
      ?.fg.toInts(),
  );

/** `/spec`: the thread's latest spec, open and at the top. */
export const landOnSpec = async (t: Pick<Setup, "mockInput" | "renderOnce" | "captureCharFrame">) => {
  t.mockInput.pressKey("/");
  await settle(t);
  await t.mockInput.typeText("spec");
  t.mockInput.pressEnter();
  await settle(t);
};

/** A thread with two spec versions and two review rounds, the second with two reviewers. */
export async function highlightThread(width = 100, height = 40, quiet = false) {
  const model = createModel({ planning: false, quiet });
  model.setTasks([
    { id: "T1", title: "a", stage: "review", status: "working", owned: [] },
    { id: "T2", title: "b", stage: "build", status: "working", owned: [] },
  ]);
  const spec = (criteria: string[]) =>
    "## What to build\nA thing.\n\n## Acceptance criteria\n" + criteria.map((c, i) => `${i + 1}. ${c}`).join("\n");
  const move = (stage: "spec" | "build" | "review") =>
    model.addThread("T1", { kind: "move", stage, text: "Moved to " + stage });
  const review = (reviewer: string, verdict: string, text: string) =>
    model.addThread("T1", { kind: "result", stage: "review", role: "review", reviewer, verdict, risk: "low", text });
  move("spec");
  model.addThread("T1", { kind: "result", stage: "spec", role: "spec", text: spec(["It starts."]), checks: [] });
  model.addThread("T1", {
    kind: "result",
    stage: "spec",
    role: "spec",
    text: spec(["It starts.", "It stops."]),
    checks: [],
  });
  move("build");
  move("review");
  review("claude/opus", "changes", "First round words.");
  move("build");
  move("review");
  review("claude/opus", "approve", "Second round words.");
  review("codex/gpt", "approve", "Codex words.");
  model.openThread("T1");
  const sent: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onReply={(_, text) => sent.push(text)} />,
    { width, height },
  );
  await settle(t);
  const press = async (key: string) => {
    if (key === "esc") {
      t.mockInput.pressEscape();
      await Bun.sleep(50);
    } else if (key === "enter") t.mockInput.pressEnter();
    else if (key === "up" || key === "down") t.mockInput.pressArrow(key);
    else t.mockInput.pressKey(key === "space" ? " " : key);
    await settle(t);
  };
  const frame = () => t.captureCharFrame();
  /** The line that has the `›`, outside the picker. */
  const marked = () =>
    frame()
      .split("\n")
      .filter((l) => /^ *› (Brief|Spec|Build|✓|✗|First round)/.test(l))
      .map((l) => l.split("│")[0]!.trim());
  return { t, model, press, frame, marked, sent };
}

// A pinned ask goes once you've written in its thread, and its details are then in the thread.
export const HELD = {
  taskId: "T3",
  stage: "merge",
  from: "Orbit",
  title: "T3 Add a - PR held for you",
  summary: "### Held because\n- it changes 900 lines (merge.maxLines is 800)\n\n### What to try\n- HELD BODY TEXT",
  actions: ["merge", "leave it"],
} as const;

// ctrl+r and the header's icon show or hide the rail.
export async function railApp(width: number, choice: RailChoice = {}, height = 30) {
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const saved: RailChoice[] = [];
  const opened: string[] = [];
  const replies: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        onReply={(_, text) => replies.push(text)}
        onOpenUrl={(url) => opened.push(url)}
        rail={{ load: () => choice, save: (c) => saved.push(c) }}
      />
    ),
    { width, height, kittyKeyboard: true },
  );
  await settle(t);
  const shown = () => /(Needs you|Running) {2}\d/.test(t.captureCharFrame());
  const press = async () => {
    t.mockInput.pressKey("r", { ctrl: true });
    await settle(t);
  };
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

/** A chat with more notices than fit, so it can scroll. */
export async function longChat(width = 130, kitty = false) {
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
  const type = async (text: string) => {
    await t.mockInput.typeText(text);
    await settle(t);
  };
  /** The numbers of the notices on screen. */
  const rows = () => [...t.captureCharFrame().matchAll(/row (\d+)\./g)].map((x) => Number(x[1]));
  const textarea = () => find(t.renderer.root);
  const find = (node: any): any =>
    node.constructor.name === "TextareaRenderable" ? node : node.getChildren().map(find).find(Boolean);
  return { ...t, press, type, rows, textarea };
}

export const withKeys = async (own: Partial<UserKeys>, run: () => Promise<void>) => {
  setKeys(own);
  try {
    await run();
  } finally {
    setKeys();
  }
};

/** Call it once at the top of a file that uses testRender: after each test it closes the renderers and puts back the fallback lifecycle. */
export function closeRenders() {
  afterEach(() => {
    setFallbackLifecycle(defaultWorkflow.lifecycle);
    for (const t of open.splice(0)) t.renderer.destroy();
  });
}

/** Call it at the top of a file whose tests need a terminal's background, so what's drawn over the app hides what's under it. */
export function darkTerminal() {
  const before = { ...colour };
  beforeAll(() => useMode("dark"));
  afterAll(() => setColour(before));
}
