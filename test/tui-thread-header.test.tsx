// A thread's header, ladder and cost view, the app's header, and who a reply goes to (ADR 0024).
import { setFallbackLifecycle } from "../src/tui/stages.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { RGBA, TextAttributes } from "@opentui/core";
import { expect, test } from "bun:test";
import { type ThreadEvent } from "../src/tasks/thread.ts";
import { KeyCodes } from "@opentui/core/testing";
import { renderUntil } from "./poll.ts";
import { App } from "../src/tui/app.tsx";
import { createModel, recordDecision } from "../src/tui/model.ts";
import { loadHeavyDemo } from "../src/tui/demo.ts";
import type { Task } from "../src/tui/model.ts";
import type { Autonomy } from "../src/config/autonomy.ts";
import { recipientOf } from "../src/tui/thread/recipient.ts";
import { closeRenders, testRender, setup, toTasks, still, settle, headerOf, narrowApp } from "./fixtures/tui.tsx";

closeRenders();

test("line 1 of the thread's header is the ID and title, then the position and counted tokens; it drops the position, then the tokens", async () => {
  const { threadHeader } = await import("../src/tui/thread/thread.tsx");
  const tokens = {
    build: { input: 10_000, output: 20_000, cacheRead: 900_000, cacheWrite: 60_000 },
    review: { input: 20_000, output: 10_000, cacheRead: 0, cacheWrite: 0 },
  };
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
  const task: Task = {
    id: "T1",
    title: "Add login",
    stage: "build",
    status: "working",
    owned: [],
    tokens: { build: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 } },
  };
  model.upsertTask({ ...task });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 100,
    height: 30,
  });
  await t.renderOnce();
  expect(t.captureCharFrame()).toMatch(/T1 Add login {2,}1k tokens/);
  task.tokens!.build!.input = 120_000;
  model.upsertTask({ ...task });
  await t.renderOnce();
  expect(t.captureCharFrame()).toMatch(/T1 Add login {2,}120k tokens/);
  t.renderer.destroy();
});

test("line 1 never wraps: it cuts the title with …, then drops the position, then the tokens", async () => {
  const { threadHeader } = await import("../src/tui/thread/thread.tsx");
  const task: Task = {
    id: "T12",
    title: "Rework the authentication middleware so session tokens rotate",
    stage: "review",
    status: "working",
    owned: [],
    tokens: { build: { input: 5000, output: 0, cacheRead: 0, cacheWrite: 0 } },
  };
  const line = (width: number) => {
    const h = threadHeader(task, width, "2/12");
    return "T12 " + h.title + h.gap + h.right;
  };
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
  const { ladder } = await import("../src/tui/thread/thread.tsx");
  const { colour, stageColour } = await import("../src/tui/theme.ts");
  const { mark } = await import("../src/tui/panel.tsx");
  const text = (task: Task, agent: string | undefined, width: number) =>
    ladder(task, agent, width)
      .map((r) => r.text)
      .join("");
  const base: Task = { id: "T2", title: "x", stage: "review", status: "working", owned: [] };
  // Working: the working mark on the stage, passed stages ✓, later ones ·.
  expect(text(base, undefined, 100)).toBe("✓ spec ── ✓ build ── ▸ review ── ○ merge");
  expect(text({ ...base, status: "needs-you" }, undefined, 100)).toBe("✓ spec ── ✓ build ── ◆ review ── ○ merge");
  expect(text({ ...base, status: "blocked", stage: "build" }, undefined, 100)).toBe(
    "✓ spec ── ■ build ── ○ review ── ○ merge",
  );
  expect(text({ ...base, status: "dropped", stage: "spec" }, undefined, 100)).toBe(
    "✗ spec ── ○ build ── ○ review ── ○ merge",
  );
  expect(text({ ...base, status: "done", stage: "merge" }, undefined, 100)).toBe(
    "✓ spec ── ✓ build ── ✓ review ── ✓ merge",
  );
  expect(mark.working).toBe("▸");
  // Colours: the stage's mark in its status colour and its name in the stage colour. Later stages and joiners are dim.
  const runs = ladder({ ...base, status: "needs-you" }, undefined, 100);
  expect(runs.find((r) => r.text === "◆")!.fg).toBe(colour.needsYou);
  expect(runs.find((r) => r.text === "review")!.fg).toBe(stageColour.review);
  expect(runs.find((r) => r.text === "merge")!.fg).toBe(colour.dim);
  expect(runs.filter((r) => r.text === " ── ").every((r) => r.fg === colour.dim)).toBe(true);
});

test("the ladder puts the agent at the right end, cuts it with …, then drops it, then shrinks without losing a glyph", async () => {
  const { ladder } = await import("../src/tui/thread/thread.tsx");
  const { colour } = await import("../src/tui/theme.ts");
  const task: Task = { id: "T2", title: "x", stage: "review", status: "working", owned: [] };
  const line = (width: number, agent: string | null = "claude (opus), codex (gpt-6.2)") =>
    ladder(task, agent ?? undefined, width)
      .map((r) => r.text)
      .join("");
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
  const { neededLine } = await import("../src/tui/thread/thread.tsx");
  const { colour, stageColour } = await import("../src/tui/theme.ts");
  const task: Task = { id: "T2", title: "Add login", stage: "merge", status: "needs-you", owned: [] };
  const message = {
    id: "T2-review-a",
    taskId: "T2",
    stage: "merge" as const,
    from: "Orbit",
    title: "T2 Add login - pr held for you",
    summary: "",
    at: 0,
  };
  expect(neededLine(task, message, 80)).toEqual({ text: "◆ Needs you - pr held for you", colour: colour.needsYou });
  expect(neededLine(task, message, 20)!.text).toBe("◆ Needs you - pr he…");
  // A working task has no row: the ladder names its stage.
  const states = (["plan", "spec", "build", "review", "merge"] as const).map((stage) =>
    neededLine({ ...task, stage, status: "working" }, undefined, 80),
  );
  expect(states).toEqual([undefined, undefined, undefined, undefined, undefined]);
  expect(neededLine({ ...task, status: "queued", after: ["T3"] }, undefined, 80)).toBeUndefined();
  const others = (["blocked", "done", "dropped"] as const).map((status) =>
    neededLine({ ...task, status }, undefined, 80),
  );
  expect(others.map((x) => x!.text)).toEqual(["■ Blocked", "✓ Done", "✗ Dropped"]);
  expect(others.map((x) => x!.colour)).toEqual([colour.blocked, stageColour.merge, colour.blocked]);
});

test("the header's first line has no band, the ID and title bold in the foreground, and the tokens dim", async () => {
  const { colour, stageColour, useMode } = await import("../src/tui/theme.ts");
  useMode("dark");
  const model = createModel();
  model.upsertTask({
    id: "T1",
    title: "Add login",
    stage: "build",
    status: "blocked",
    owned: [],
    tokens: { build: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 } },
  });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 30,
  });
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
  model.message({
    id: "T1-warning-a",
    taskId: "T1",
    stage: "merge",
    from: "Orbit",
    title: "T1 Add login - your edits are in a git stash",
    summary: "`src/login.ts` conflicted when put back.",
    actions: ["dismiss"],
  });
  model.openThread("T1");
  const decided: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        onDecide={(id, choice) => {
          decided.push(choice);
          recordDecision(model, id, choice);
        }}
      />
    ),
    { width: 130, height: 30 },
  );
  await settle(t);
  const f = t.captureCharFrame();
  for (const text of ["Needs you", "your edits are in a git stash", "src/login.ts", "a dismiss"])
    expect(f).toContain(text);
  expect(f).not.toContain("r reject");
  t.mockInput.pressKey("r");
  await settle(t);
  expect(decided).toEqual([]);
  t.mockInput.pressKey("a");
  await settle(t);
  expect(decided).toEqual(["approve"]);
  expect(t.captureCharFrame()).not.toContain("a dismiss");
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
  const { breakdownRows } = await import("../src/tui/thread/thread.tsx");
  const { spent } = await import("../src/tasks/store.ts");
  const x = (input: number, cacheRead: number) => ({ input, output: 100, cacheRead, cacheWrite: 900 });
  // Saved out of order, and spec and design ran before models were recorded.
  const task = {
    tokens: { review: x(2000, 30_000), design: x(1000, 0), build: x(4000, 0), spec: x(3000, 5000) },
    models: { build: ["claude/sonnet"], review: ["claude/opus", "codex"] },
  };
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

// Narrow terminals: the header's run state, the full-width list and the minimum size.

const T = (id: string, status: Task["status"]): Task => ({
  id,
  title: "task " + id,
  stage: "build",
  status,
  owned: [],
});

test("the header has no running or queued count, only the run's tokens against its budget and ? keys", async () => {
  const t = await narrowApp(130, 30, (m) => {
    m.setTasks([T("T1", "working"), T("T2", "working"), T("T3", "queued")]);
    m.setRun(1_234_567, 5_000_000);
  });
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
    const t = await narrowApp(130, 30, (m) => {
      m.setTasks([T("T1", "working"), T("T3", "queued")]);
      set(m);
    });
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
  expect(
    headerRun(20, base)
      .map((p) => p.text)
      .join(""),
  ).toBe("◆ restart");
  expect(
    headerRun(10, base)
      .map((p) => p.text)
      .join(""),
  ).toBe("◆ restart");
  expect(headerRun(4, base)).toEqual([]);
  expect(headerRun(80, { ...base, outOfDate: false, halted: true })[0]).toEqual({
    text: "■ halted",
    fg: colour.blocked,
  });
});

test("a stopping state sits beside the tokens, which drop first as room shrinks, then it goes short, then nothing", async () => {
  const { headerRun } = await import("../src/tui/header.tsx");
  const s = { tokens: 1_234_567, budget: 5_000_000, halted: false, reloading: false, outOfDate: true, spinner: "⠋" };
  const text = (room: number, o = {}) =>
    headerRun(room, { ...s, ...o })
      .map((p) => p.text)
      .join("");
  expect(text(90)).toBe("◆ supervisor out of date · 1.2M / 5M tokens");
  expect(text(30)).toBe("◆ supervisor out of date");
  expect(text(20)).toBe("◆ restart");
  expect(text(4)).toBe("");
  expect(text(100, { halted: true })).toStartWith("■ halted · 1.2M");
  expect(text(100, { halted: true, reloading: true })).toStartWith("⠋ reloading · 1.2M");
});

test("a budget of a trillion tokens reads 1T in the header", async () => {
  const { headerRun } = await import("../src/tui/header.tsx");
  const s = {
    tokens: 2_100_000,
    budget: 1_000_000_000_000,
    halted: false,
    reloading: false,
    outOfDate: false,
    spinner: "⠋",
  };
  expect(
    headerRun(120, s)
      .map((p) => p.text)
      .join(""),
  ).toContain("2.1M / 1T tokens");
});

test("the header drops tokens first, with nothing else but a stop state, and keeps the tabs and ? keys", async () => {
  const { headerRun } = await import("../src/tui/header.tsx");
  const s = { tokens: 1_234_567, budget: 5_000_000, halted: false, reloading: false, outOfDate: false, spinner: "⠋" };
  const text = (room: number) =>
    headerRun(room, s)
      .map((p) => p.text)
      .join("");
  expect(text(60)).toBe("1.2M / 5M tokens");
  expect(text(10)).toBe("");
  // And on screen: at 60 columns the heavy demo has lost its tokens and kept its tabs and ? keys on the one line.
  const model = createModel();
  loadHeavyDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 60,
    height: 30,
  });
  await t.renderOnce();
  const head = headerOf(t.captureCharFrame());
  expect(head).toMatch(/Chat {2}Tasks ◆ 8 .*\? keys $/);
  expect(head).not.toContain("running");
});

test("a working task's header has no stage word row", async () => {
  const model = createModel();
  loadHeavyDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  model.openThread("T24");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 40,
  });
  try {
    await settle(t);
    expect(model.state.tasks.find((x) => x.id === "T24")?.status).toBe("working");
    expect(t.captureCharFrame()).not.toMatch(/▸ (Building|Writing the spec|Reviewing|Merging|Planning)/);
  } finally {
    t.renderer.destroy();
  }
});

/** A written lifecycle at its longest: 8 stages, with reports and two reviews. */
const written = (
  [
    ["spec", "spec"],
    ["research", "report"],
    ["threat-model", "report"],
    ["build", "build"],
    ["notes", "report"],
    ["security", "review"],
    ["review", "review"],
    ["merge", "merge"],
  ] as const
).map(([name, kind]) => ({ name, kind })) as NonNullable<Task["lifecycle"]>;
const eight: Task = {
  id: "T1",
  title: "Add login",
  stage: "review",
  step: "security",
  status: "needs-you",
  owned: [],
  lifecycle: written,
};

test("the track and ladder draw the task's own stages, up to 8, with no plan cell", async () => {
  const { track } = await import("../src/tui/panel.tsx");
  const { ladder } = await import("../src/tui/thread/thread.tsx");
  const { stageColour } = await import("../src/tui/theme.ts");
  const text = (task: Task, width: number) =>
    ladder(task, undefined, width)
      .map((r) => r.text)
      .join("");
  expect(track(eight, "◆")).toBe("━━━━━◆○○");
  // The step says which report is running while the task's stage is build.
  expect(track({ ...eight, stage: "build", step: "threat-model" }, "▸")).toBe("━━▸○○○○○");
  // Queued for its build with no step yet: the first stage after spec. Back for a fix after a review: the build.
  expect(track({ ...eight, stage: "build", step: undefined }, "◌")).toBe("━◌○○○○○○");
  expect(track({ ...eight, stage: "build", step: "review" }, "▸")).toBe("━━━▸○○○○");
  expect(text(eight, 200)).toBe(
    "✓ spec ── ✓ research ── ✓ threat-model ── ✓ build ── ✓ notes ── ◆ security ── ○ review ── ○ merge",
  );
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
  } finally {
    setFallbackLifecycle(defaultWorkflow.lifecycle);
  }
});

test("a written stage's heading is its name in its kind's colour, and shows no tokens", async () => {
  const { stageColour } = await import("../src/tui/theme.ts");
  const model = createModel({ planning: false, quiet: false });
  const x = { input: 2000, output: 0, cacheRead: 0, cacheWrite: 0 };
  model.setTasks([{ ...eight, status: "working", tokens: { research: x, build: x, security: x } }]);
  for (const stage of ["research", "threat-model", "build", "security"])
    model.addThread("T1", { kind: "move", stage, text: "Moved to " + stage });
  model.addThread("T1", {
    kind: "result",
    stage: "security",
    role: "review",
    reviewer: "codex",
    verdict: "pass",
    risk: "low",
    text: "Fine.",
  });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 40,
  });
  await t.renderOnce();
  await Bun.sleep(50);
  await t.renderOnce();
  const f = t.captureCharFrame();
  expect(f).toMatch(/── threat-model .*\d\d:\d\d ──/);
  expect(f).toMatch(/── build ─+ \d\d:\d\d ──/);
  expect(f).toMatch(/── security · codex ✓ pass ─+ \d\d:\d\d ──/);
  const spans = t.captureSpans().lines.flatMap((l) => l.spans);
  for (const [name, kind] of [
    ["threat-model", "report"],
    ["build", "build"],
    ["security", "review"],
  ] as const)
    expect(spans.find((s) => s.text.trim() === name)!.fg.toInts()).toEqual(RGBA.fromHex(stageColour[kind]).toInts());
});

test("the breakdown names an 8-stage task's rows by stage, and keeps tokens under old keys", async () => {
  const { breakdownRows } = await import("../src/tui/thread/thread.tsx");
  const x = { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 };
  const rows = breakdownRows({ lifecycle: written, tokens: { security: x, "threat-model": x, spec: x, notes: x } });
  expect(rows.map((r) => [r.step, r.kind])).toEqual([
    ["spec", "spec"],
    ["threat-model", "report"],
    ["notes", "report"],
    ["security", "review"],
    ["total", undefined],
  ]);
  expect(
    breakdownRows({ tokens: { implement: x, design: x, research: x, spec: x } }).map((r) => [r.step, r.kind]),
  ).toEqual([
    ["spec", "spec"],
    ["research", "report"],
    ["design", "report"],
    ["implement", "build"],
    ["total", undefined],
  ]);
});

async function openAt(autonomy: Autonomy | undefined, patch: Partial<Task>, width = 130, question = false) {
  const model = createModel({ quiet: false });
  model.upsertTask({ id: "T3", title: "Add a", stage: "build", step: "build", status: "working", owned: [], ...patch });
  if (question)
    model.message({
      id: "T3-question-a",
      taskId: "T3",
      stage: "build",
      from: "Orchestrator",
      title: "T3 Add a - question",
      summary: "Which?\na) one\nb) two",
    });
  model.openThread("T3");
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} autonomy={() => autonomy} />,
    { width, height: 30 },
  );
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
  model.message({
    id: "T3-build-a",
    taskId: "T3",
    stage: "build",
    from: "Orbit",
    title: "T3 Add a - blocked",
    summary: "x",
    actions: ["approve with a long label", "reject with a long label"],
  });
  model.openThread("T3");
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} autonomy={() => "hands-on"} />,
    { width: 60, height: 30 },
  );
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).not.toContain("reply to the worker");
  expect(f).toMatch(/i reply\s*$/m);
  expect(f).toContain("reply to T3's worker");
  t.renderer.destroy();
});

for (const [name, autonomy, patch, question, label, keys] of [
  ["a spec stage", "hands-on", { stage: "spec", step: "spec" }, false, "reply to T3 ", "i reply to the spec agent"],
  [
    "a review stage",
    "hands-on",
    { stage: "review", step: "review" },
    false,
    "reply to T3 ",
    "i reply to the orchestrator",
  ],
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
  const { threadItems } = await import("../src/tui/thread/thread.tsx");
  expect(threadItems(events, [], [], undefined, true, false).map((i) => i.kind)).toContain("worker");
  expect(threadItems(events, [], [], undefined, true, true).map((i) => i.kind)).toEqual(
    expect.arrayContaining(["you", "worker"]),
  );
  // Kept with an ask open too.
  const ask = { id: "T3-review", taskId: "T3", stage: "review", from: "Reviewers", title: "x", summary: "y" } as never;
  const withAsk = [...events.slice(0, 2), { kind: "message", at: 5, message: ask } as ThreadEvent, ...events.slice(2)];
  expect(threadItems(withAsk, [ask], [], undefined, true, true).map((i) => i.kind)).toEqual(
    expect.arrayContaining(["you", "worker"]),
  );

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

test("a thread's heading starts 'T259 (#441)', cuts the title first and never wraps, and a click on the number opens the PR", async () => {
  const { threadHeader } = await import("../src/tui/thread/thread.tsx");
  const pr = "https://github.com/o/r/pull/441";
  const task: Task = {
    id: "T259",
    title: "Rework the authentication middleware so session tokens rotate",
    stage: "merge",
    status: "done",
    owned: [],
    pr,
    tokens: { build: { input: 5000, output: 0, cacheRead: 0, cacheWrite: 0 } },
  };
  const line = (width: number) => {
    const h = threadHeader(task, width, "2/12");
    return "T259 (#441) " + h.title + h.gap + h.right;
  };
  for (const width of [14, 20, 30, 40, 50, 80, 120]) expect(line(width).length).toBeLessThanOrEqual(width);
  expect(line(50)).toMatch(/^T259 \(#441\) Rework.*… {2,}2\/12 · 5k tokens$/);
  expect(threadHeader(task, 36, "2/12").right).toBe("5k tokens");
  expect(threadHeader(task, 26, "2/12").right).toBe("");

  const model = createModel();
  model.setTasks([task]);
  model.openThread("T259");
  const opened: string[] = [];
  const t = await testRender(
    () => (
      <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} onCopy={() => {}} />
    ),
    { width: 60, height: 30 },
  );
  try {
    await settle(t);
    const rows = t.captureCharFrame().split("\n");
    const at = rows.findIndex((l) => l.includes("T259 (#441) Rework"));
    expect(rows[at]).toMatch(/… {2,}.*5k tokens *$/);
    expect(rows[at + 1]).toContain("✓ spec");
    expect(rows[at + 2]!.trim()).toBe("✓ Done · merged");
    expect(
      t
        .captureSpans()
        .lines[at]!.spans.filter((s) => s.attributes & TextAttributes.UNDERLINE)
        .map((s) => s.text),
    ).toEqual(["#441"]);
    const col = rows[at]!.indexOf("#441");
    for (const x of [col - 1, col, col + 3, col + 4]) await t.mockMouse.click(x, at);
    expect(opened).toEqual([pr, pr]);
  } finally {
    t.renderer.destroy();
  }
});
