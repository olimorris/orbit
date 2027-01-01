// The task rail and list: groups, stage lines, PR numbers, icons, and showing or hiding it.
import { setFallbackLifecycle } from "../src/tui/stages.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { RGBA, TextAttributes } from "@opentui/core";
import { expect, test } from "bun:test";
import { renderUntil } from "./poll.ts";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { loadHeavyDemo } from "../src/tui/demo.ts";
import type { Task } from "../src/tui/model.ts";
import { colour } from "../src/tui/theme.ts";
import { foldSpans, toolLine } from "../src/tui/tools.ts";
import { stageLine } from "../src/tui/panel.tsx";
import { markLinks } from "../src/tui/tools.ts";
import { setIcons } from "../src/tui/icons.ts";
import { Rail, RAIL_MIN_COLUMNS } from "../src/tui/panel.tsx";
import { setKeys } from "../src/tui/keys.ts";
import { stageColour } from "../src/tui/theme.ts";
import {
  closeRenders,
  darkTerminal,
  testRender,
  setup,
  type Setup,
  toTasks,
  settle,
  headerOf,
  railApp,
} from "./fixtures/tui.tsx";

closeRenders();
darkTerminal();

test("the rail groups tasks, each with a cell per stage", async () => {
  const t = await setup(130, 40);
  const f = t.captureCharFrame();
  const rail = f
    .split("\n")
    .map((l) => l.slice(96))
    .join("\n");
  // Groups in order: Needs you, Running, Done folded to its count.
  expect(rail.indexOf("◆ Needs you  3")).toBeGreaterThan(-1);
  expect(rail.indexOf("◆ Needs you")).toBeLessThan(rail.indexOf("Running  4"));
  expect(rail.indexOf("Running  4")).toBeLessThan(rail.indexOf("Done  1 · ctrl+g to show"));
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
  const mk = (id: string, status: Task["status"], extra: Partial<Task> = {}): Task => ({
    id,
    title: "Title " + id,
    stage: "build",
    status,
    owned: [],
    ...extra,
  });
  t.model.setTasks([
    ...[21, 22, 23, 24, 25, 26, 27, 28].map((n) => mk("T" + n, "working")),
    mk("T31", "queued", { after: ["T21", "T20"] }),
    mk("T32", "queued"),
    mk("T33", "queued"),
    mk("T12", "done"),
  ]);
  await settle(t);
  const rail = t
    .captureCharFrame()
    .split("\n")
    .map((l) => l.slice(96))
    .join("\n");
  expect(rail).toContain("Running  8");
  expect(rail).toContain("Title T28");
  expect(rail).toContain("Queued  3");
  // T20 isn't a task here, so only T21 holds T31 back.
  expect(rail).toMatch(/T31 +━◌○○ *\n  Title T31 *\n +waits on T21/);
  expect(rail).toContain("Title T33");
  expect(rail).not.toContain("more");
});

test("the third line says when a task or its check waits for the machine, and shows no other note", async () => {
  const t = await setup(130, 60);
  const mk = (id: string, status: Task["status"], extra: Partial<Task> = {}): Task => ({
    id,
    title: "Title " + id,
    stage: "build",
    status,
    owned: [],
    ...extra,
  });
  const rail = () =>
    t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.slice(96))
      .join("\n");
  const [memory, cpu] = ["Waiting for memory.", "Waiting for CPU."];
  t.model.setTasks([
    mk("T21", "working", { step: "build", note: cpu }),
    mk("T22", "working", { step: "review", note: memory }),
    mk("T23", "working", { step: "research", note: cpu }),
    mk("T24", "working", { stage: "merge", step: "review", note: cpu, prChecks: { passed: 3, failed: 0, total: 5 } }),
    mk("T25", "working", { note: "The orchestrator is reading the spec." }),
    mk("T31", "queued", { note: memory }),
    mk("T32", "queued", { note: "Waiting for a free worker. 3 are busy." }),
  ]);
  await settle(t);
  expect(rail()).toMatch(/Title T21 *\n  build · waiting for CPU *\n/);
  // A review's fix is in build, whatever its step says.
  expect(rail()).toMatch(/Title T22 *\n  build · waiting for memory *\n/);
  expect(rail()).toMatch(/Title T24 *\n  merge · waiting for CPU · 3\/5 *\n/);
  expect(rail()).toMatch(/Title T25 *\n  build *\n/);
  expect(rail()).toMatch(/Title T31 *\n  waiting for memory *\n/);
  expect(rail()).toMatch(/Title T32 *\n *\n/);
  // The note goes as the check starts.
  t.model.upsertTask(mk("T21", "working", { step: "build", note: undefined }));
  await settle(t);
  expect(rail()).toMatch(/Title T21 *\n  build *\n/);
});

test("a task on its own named stage says that stage's name while its check waits", () => {
  const lifecycle = [
    { name: "spec", kind: "spec" },
    { name: "threat-model", kind: "report" },
    { name: "build", kind: "build" },
    { name: "merge", kind: "merge" },
  ] as unknown as Task["lifecycle"];
  expect(
    stageLine({
      id: "T1",
      title: "a",
      stage: "build",
      step: "threat-model",
      status: "working",
      owned: [],
      lifecycle,
      note: "Waiting for CPU.",
    }),
  ).toBe("threat-model · waiting for CPU");
});

test("a short rail folds into + N more, Queued first", async () => {
  const t = await setup(130, 24);
  const mk = (id: string, status: Task["status"]): Task => ({
    id,
    title: "Title " + id,
    stage: "build",
    status,
    owned: [],
  });
  t.model.setTasks([
    ...[21, 22, 23, 24, 25, 26, 27, 28].map((n) => mk("T" + n, "working")),
    mk("T31", "queued"),
    mk("T32", "queued"),
    mk("T33", "queued"),
    mk("T12", "done"),
  ]);
  await settle(t);
  const rail = t
    .captureCharFrame()
    .split("\n")
    .map((l) => l.slice(96))
    .join("\n");
  expect(rail).toMatch(/\+ \d+ more T\d+/);
  expect(rail).toContain("Done  1");
});

test("a task's PR number follows its ID in the rail, and its third line has only the stage or the ask", async () => {
  const model = createModel();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 40,
  });
  const pr = (n: number) => "https://github.com/o/r/pull/" + n;
  const mk = (id: string, status: Task["status"], extra: Partial<Task> = {}): Task => ({
    id,
    title: "Title " + id,
    stage: "review",
    status,
    owned: [],
    ...extra,
  });
  const rail = () =>
    t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.slice(96))
      .join("\n");
  model.setTasks([
    mk("T2", "working", { pr: pr(147) }),
    mk("T3", "needs-you", { pr: pr(148) }),
    mk("T4", "working", { pr: "https://github.com/o/r/pulls" }),
  ]);
  model.message({
    id: "T3-review",
    taskId: "T3",
    stage: "review",
    from: "Reviewers",
    title: "T3 Title T3 - review ready",
    summary: "",
    actions: ["approve", "reject"],
    at: Date.now(),
  });
  await settle(t);
  expect(rail()).toMatch(/T2 \(#147\) .*\n.*\n  review *\n/);
  expect(rail()).toMatch(/T3 \(#148\) .*\n.*\n  review ready *\n/);
  // No number to read, no suffix.
  expect(rail()).toMatch(/T4 +━.*\n.*\n  review *\n/);

  model.message({
    id: "T3-review",
    taskId: "T3",
    stage: "review",
    from: "Orbit",
    title: "T3 Title T3 - a question far too long for the rail to hold",
    summary: "",
    actions: ["approve", "reject"],
    at: Date.now(),
  });
  await settle(t);
  expect(rail()).toMatch(/T3 \(#148\) .*\n.*\n  a question far too[^\n]*… *\n/);
});

test("clicking the PR number in the rail opens the PR, and the rest of the row opens the task", async () => {
  const model = createModel();
  const urls: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => urls.push(u)} onCopy={() => {}} />,
    { width: 130, height: 40 },
  );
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
  for (const [text, offset] of [
    ["T2 (#", 0],
    ["(#147)", 0],
    ["(#147)", 5],
  ] as const) {
    model.openTab("chat");
    await settle(t);
    await click(text, offset);
    expect(model.state.screen).toBe("tasks");
  }
  expect(urls).toEqual([pr, pr]);
});

test("the task list groups waiting, running, queued and done under their own titles", async () => {
  const model = createModel();
  const T = (id: string, status: Task["status"]): Task => ({
    id,
    title: "task " + id,
    stage: "build",
    status,
    owned: [],
  });
  model.setTasks([T("T1", "done"), T("T2", "working"), T("T3", "queued"), T("T4", "dropped")]);
  model.toggleScreen();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 30,
  });
  await t.renderOnce();
  const f = t.captureCharFrame();
  for (const g of ["Running  1", "Queued  1", "Done  2"]) expect(f).toContain(g);
  expect(f.indexOf("Running")).toBeLessThan(f.indexOf("Queued"));
  expect(f.indexOf("Queued")).toBeLessThan(f.indexOf("Done"));
  expect(f.indexOf("T3")).toBeGreaterThan(f.indexOf("Queued"));
  expect(f.indexOf("T3")).toBeLessThan(f.indexOf("Done"));
});

test("a done task's mark is dim in the rail, and a blocked task's mark keeps its red", async () => {
  const { colour } = await import("../src/tui/theme.ts");
  const { RGBA } = await import("@opentui/core");
  const ints = (hex: string) => RGBA.fromHex(hex).toInts();
  const find = (t: Setup, text: string) =>
    t
      .captureSpans()
      .lines.flatMap((l) => l.spans)
      .find((s) => s.text.includes(text));
  const t = await setup(130);
  expect(find(t, "■")!.fg.toInts()).toEqual(ints(colour.blocked));
  expect(find(t, "Done")!.fg.toInts()).toEqual(ints(colour.dim));
});

test("a wide-character task title in the Tasks list stays inside its row", async () => {
  const t = await setup(130);
  t.model.setTasks([
    {
      id: "T1",
      title: "日本語のとても長いタイトルです日本語のとても長いタイトルです日本語のとても長いタイトルです",
      owned: [],
      stage: "build",
      status: "working",
    },
  ]);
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
  const { clip } = await import("../src/tui/tools.ts");
  for (const n of [3, 4, 5, 6, 7]) {
    const c = clip("🇬🇧🇬🇧🇬🇧🇬🇧 👨‍👩‍👧‍👦👨‍👩‍👧‍👦 tail", n);
    expect(Bun.stringWidth(c)).toBeLessThanOrEqual(n);
    expect(c.replace(/…$/, "")).toMatch(/^((🇬🇧)|(👨‍👩‍👧‍👦)| )*$/u);
  }
});

const doneSetup = async () => {
  const model = createModel();
  const T = (id: string, status: Task["status"]): Task => ({
    id,
    title: "task " + id,
    stage: "build",
    status,
    owned: [],
  });
  model.setTasks([T("T1", "done"), T("T2", "working"), T("T3", "queued"), T("T4", "dropped")]);
  model.toggleScreen();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 30,
  });
  await t.renderOnce();
  const press = async (key: string, mods?: { ctrl?: boolean }) => {
    t.mockInput.pressKey(key, mods);
    await settle(t);
  };
  return { model, press, ...t };
};

test("done and dropped tasks fold into their header, and ctrl+g shows and folds them", async () => {
  const t = await doneSetup();
  expect(t.captureCharFrame()).toContain("Done  2 · ctrl+g to show");
  expect(t.captureCharFrame()).not.toContain("Task T1");
  expect(t.captureCharFrame()).not.toContain("Task T4");
  await t.press("g", { ctrl: true });
  expect(t.captureCharFrame()).toContain("Done  2 · ctrl+g to hide");
  expect(t.captureCharFrame()).toContain("Task T1");
  expect(t.captureCharFrame()).toContain("Task T4");
  await t.press("g", { ctrl: true });
  expect(t.captureCharFrame()).toContain("Done  2 · ctrl+g to show");
  expect(t.captureCharFrame()).not.toContain("Task T1");
  // d no longer does it.
  await t.press("d");
  expect(t.model.state.showDone).toBe(false);
});

test("ctrl+g in a reply or the chat input shows done tasks, and leaves the text and cursor", async () => {
  const t = await doneSetup();
  const editor = () => t.renderer.currentFocusedEditor!;
  for (const open of ["reply", "chat"] as const) {
    if (open === "reply") await t.press("i");
    else {
      t.model.openTab("chat");
      t.model.setFocus("input");
      await settle(t);
    }
    await t.press("h");
    await t.press("i");
    t.mockInput.pressArrow("left");
    await settle(t);
    const shown = t.model.state.showDone;
    await t.press("g", { ctrl: true });
    expect(t.model.state.showDone).toBe(!shown);
    expect([editor().plainText, editor().cursorOffset]).toEqual(["hi", 1]);
    editor().setText("");
    if (open === "reply") {
      t.mockInput.pressEscape();
      await Bun.sleep(50);
      await settle(t);
    }
  }
});

test("a click anywhere on the Done heading's line shows and folds the done tasks, and a reply stays typed into", async () => {
  const t = await doneSetup();
  const click = async (column: (line: string) => number) => {
    const rows = t.captureCharFrame().split("\n");
    const y = rows.findIndex((l) => l.includes("Done  2"));
    await t.mockMouse.click(column(rows[y]!), y);
    await settle(t);
  };
  await t.press("i");
  await t.press("h");
  await click((l) => l.indexOf("Done  2"));
  expect(t.captureCharFrame()).toContain("Task T1");
  await t.press("i");
  expect(t.renderer.currentFocusedEditor!.plainText).toBe("hi");
  // The line's last column, past the hint.
  await click((l) => l.length - 2);
  expect(t.captureCharFrame()).not.toContain("Task T1");
  t.renderer.currentFocusedEditor!.setText("");
  t.mockInput.pressEscape();
  await Bun.sleep(50);
  await settle(t);
  // The full-width list.
  t.resize(RAIL_MIN_COLUMNS - 1, 30);
  t.model.list();
  await settle(t);
  await click((l) => l.length - 2);
  expect(t.captureCharFrame()).toContain("Task T1");
});

test("a toggleDone key that types works where you're not typing, and types in an input", async () => {
  setKeys({ toggleDone: "d" });
  try {
    const t = await doneSetup();
    expect(t.captureCharFrame()).toContain("Done  2 · d to show");
    await t.press("d");
    expect(t.model.state.showDone).toBe(true);
    await t.press("i");
    await t.press("d");
    expect(t.model.state.showDone).toBe(true);
    expect(t.renderer.currentFocusedEditor!.plainText).toBe("d");
  } finally {
    setKeys();
  }
});

test("j and k skip folded tasks, and a folded open thread stays open", async () => {
  const t = await doneSetup();
  for (const key of ["j", "j", "j"]) await t.press(key);
  expect(t.model.state.thread).toBe("T3");
  await t.press("g", { ctrl: true });
  await t.press("j");
  await t.press("j");
  expect(t.model.state.thread).toBe("T1");
  await t.press("g", { ctrl: true });
  expect(t.model.state.thread).toBe("T1");
  expect(t.captureCharFrame()).toContain("T1 task T1");
  // Tab away and back keeps it.
  t.model.openTab("chat");
  t.model.openTab("tasks");
  expect(t.model.state.thread).toBe("T1");
  await t.press("k");
  expect(t.model.state.thread).toBe("T3");
  t.model.openThread("T1");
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

test("a task waiting on you shows ◆ in the rail, whatever it's doing, and the header's ask drops an old title", async () => {
  const model = createModel();
  loadHeavyDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 80,
    height: 30,
  });
  await t.renderOnce();
  const { neededLine } = await import("../src/tui/thread/thread.tsx");
  const task = model.state.tasks.find((x) => x.id === "T7")!;
  expect(
    neededLine(
      task,
      {
        id: "T7-spec-b",
        taskId: "T7",
        stage: "spec",
        from: "Spec agent",
        title: "T7 Queue engine rewrite - approve the spec",
        summary: "",
        at: 0,
      } as Parameters<typeof neededLine>[1],
      80,
    )!.text,
  ).toBe("◆ Needs you - approve the spec");
});

test("moving through a long task list works out the task groups once per move, not once per row", async () => {
  const m = createModel({ planning: false });
  m.setTasks(
    Array.from({ length: 120 }, (_, i) => ({
      id: "T" + (i + 1),
      title: "Task " + i,
      stage: "build" as const,
      status: (i % 3 ? "done" : "working") as "done" | "working",
      owned: [],
    })),
  );
  let reads = 0;
  const real = m.taskGroups;
  m.taskGroups = () => {
    reads++;
    return real();
  };
  const t = await testRender(() => <App model={m} onSubmit={() => {}} onQuit={() => {}} />, { width: 130, height: 40 });
  m.toggleDone();
  m.openThread("T1");
  await t.renderOnce();
  reads = 0;
  for (const id of ["T2", "T3", "T4", "T5"]) {
    m.openThread(id);
    await t.renderOnce();
  }
  expect(reads).toBeLessThan(20);
  t.renderer.destroy();
});

test("the rail puts the series prefix beside the track and the rest of the title on its own line", async () => {
  for (const [width, offset] of [[130, 96]] as const) {
    const model = createModel();
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
      width,
      height: 40,
    });
    const mk = (id: string, title: string, status: Task["status"], extra: Partial<Task> = {}): Task => ({
      id,
      title,
      stage: "build",
      status,
      owned: [],
      ...extra,
    });
    const long = "x".repeat(80);
    model.setTasks([
      mk("T184", "Lifecycles 5: turn on lifecycles", "working"),
      mk("T185", "no series here, just a title", "queued", { after: ["T184"] }),
      mk("T186", "Series 2: " + long, "working", { pr: "https://github.com/o/r/pull/9" }),
    ]);
    await settle(t);
    const rail = t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.slice(offset));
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

test("the rail's stage line reads review fixes in a fix round, by the stage's kind", () => {
  const base: Task = { id: "T1", title: "x", stage: "build", status: "working", owned: [] };
  const lifecycle = [
    { name: "spec", kind: "spec" },
    { name: "implement", kind: "build" },
    { name: "security", kind: "review" },
    { name: "merge", kind: "merge" },
  ] as Task["lifecycle"];
  expect(stageLine({ ...base, lifecycle, step: "security" })).toBe("build · review fixes");
  expect(stageLine({ ...base, step: "review" })).toBe("build · review fixes");
  expect(stageLine({ ...base, lifecycle, step: "implement" })).toBe("build · implement");
  expect(stageLine({ ...base, lifecycle, stage: "review", step: "security" })).toBe("review · security");
  expect(stageLine({ ...base, lifecycle, stage: "review", step: "review" })).toBe("review");
});

for (const [width, height] of [
  [80, 24],
  [130, 36],
] as const) {
  test(
    "a screenshot line is '  ↗ label' with only the label underlined, and a click opens it at " + width + " columns",
    async () => {
      const model = createModel();
      const label = "thread folded · 130x36 " + "very long ".repeat(12);
      model.setTasks([{ id: "T1", title: "Title T1", stage: "build", status: "working", owned: [] }]);
      model.addThread("T1", { kind: "move", stage: "build", text: "Moved to build" });
      model.addThread("T1", {
        kind: "result",
        stage: "build",
        role: "implement",
        text: "Built it.",
        shots: [
          { name: "thread folded", size: "130x36", path: "/s/a.png" },
          { name: label, path: "/s/b.png" },
        ],
      });
      model.openThread("T1");
      const opened: string[] = [];
      const t = await testRender(
        () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} />,
        { width, height },
      );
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
    },
  );
}

test("the rail's name is 'T2 (#N)' with only #N underlined, and no row runs past the rail, whatever the status", async () => {
  const model = createModel();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 40,
  });
  const pr = "https://github.com/o/r/pull/147";
  model.toggleDone();
  for (const status of ["queued", "working", "needs-you", "blocked", "done", "dropped"] as const) {
    model.setTasks([
      {
        id: "T12345",
        title: "A prefix far too long for the rail: the rest",
        stage: "review",
        status,
        step: "a step far too long to fit the rail at all",
        owned: [],
        pr: pr + "890",
      },
      { id: "T2", title: "Two: the rest", stage: "review", status, owned: [], pr },
      { id: "T3", title: "Three: the rest", stage: "review", status, owned: [] },
    ] as Task[]);
    await settle(t);
    const rail = t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.slice(94));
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
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => urls.push(u)} />,
    { width: 130, height: 60 },
  );
  const pr = (n: number) => "https://github.com/o/r/pull/" + n;
  const [passed, failed, running] = [
    { passed: 5, failed: 0, total: 5 },
    { passed: 1, failed: 1, total: 5 },
    { passed: 3, failed: 0, total: 5 },
  ];
  const mk = (n: number, status: Task["status"], prChecks?: Task["prChecks"], extra: Partial<Task> = {}): Task => ({
    id: "T" + n,
    title: "Title T" + n,
    stage: "merge",
    status,
    owned: [],
    pr: pr(n),
    prChecks,
    ...extra,
  });
  const line = (n: number) =>
    t
      .captureCharFrame()
      .split("\n")
      .findIndex((l) => l.slice(96).includes("(#" + n + ")"));
  const textOf = (n: number) => t.captureCharFrame().split("\n")[line(n) + 2]!.slice(96).trim();
  const ask = (n: number, what: string) =>
    model.message({
      id: `T${n}-merge`,
      taskId: "T" + n,
      stage: "merge",
      from: "Orbit",
      title: `T${n} Title T${n} - ${what}`,
      summary: "",
      actions: ["approve", "reject"],
      at: Date.now(),
    });
  try {
    model.setTasks([
      mk(41, "working", passed),
      mk(42, "working", failed),
      mk(43, "working", running),
      mk(44, "working"),
      mk(45, "needs-you", passed),
      mk(46, "blocked", failed),
      mk(47, "working", passed, { stage: "build" }),
      mk(49, "blocked", failed, { halted: true }),
    ]);
    ask(45, "merge held by a rule far too long for the rail");
    ask(46, "blocked");
    await renderUntil(t, () => textOf(41) === "merge · ✓" && textOf(49) === "stopped by the halt");
    expect([41, 42, 43, 44, 46, 47].map(textOf)).toEqual([
      "merge · ✓",
      "merge · ✗",
      "merge · 3/5",
      "merge",
      "blocked · ✗",
      "build",
    ]);
    expect(textOf(45)).toMatch(/^merge held[^\n]*… · ✓$/);
    expect(textOf(49)).toBe("stopped by the halt");
    const span = (n: number, text: string, row = 2) =>
      t.captureSpans().lines[line(n) + row]!.spans.find((s) => s.text.includes(text))!;
    for (const [n, text, fg] of [
      [41, "✓", stageColour.merge],
      [42, "✗", colour.blocked],
      [43, "3/5", colour.dim],
    ] as const) {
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
    for (const n of [41, 42])
      expect(
        t
          .captureCharFrame()
          .split("\n")
          .slice(line(n), line(n) + 2)
          .join("\n"),
      ).not.toMatch(/ · [✓✗]/);
    model.toggleDone();

    setIcons({ done: "OK", dropped: "NO", link: "->" });
    model.setTasks([mk(45, "needs-you", passed), mk(43, "working", failed)]);
    await renderUntil(t, () => textOf(43) === "merge · NO");
    expect(textOf(45)).toMatch(/^merge held[^\n]*… · OK$/);
    expect(textOf(43)).toBe("merge · NO");
    expect(Bun.stringWidth(t.captureCharFrame().split("\n")[line(45) + 2]!.slice(96).trimEnd())).toBeLessThanOrEqual(
      36,
    );
  } finally {
    setIcons();
    t.renderer.destroy();
  }
});

test("a click on the rail's PR number opens the PR where the name fills the row", async () => {
  const model = createModel();
  const pr = "https://github.com/o/r/pull/147";
  const task = {
    id: "T2",
    title: "Title T2",
    stage: "review",
    status: "working",
    step: "a step",
    owned: [],
    pr,
  } as Task;
  model.setTasks([task]);
  const opened: string[] = [];
  const t = await testRender(
    () => (
      <box width={12}>
        <Rail
          groups={model.taskGroups()}
          helpers={[]}
          tasks={[task]}
          asks={{}}
          showDone={false}
          width={12}
          wide={true}
          onOpen={() => {}}
          onOpenUrl={(u) => opened.push(u)}
        />
      </box>
    ),
    { width: 12, height: 10 },
  );
  try {
    await settle(t);
    const rows = t.captureCharFrame().split("\n");
    const at = rows.findIndex((l) => l.includes("#147"));
    expect(at).toBeGreaterThan(-1);
    await t.mockMouse.click(rows[at]!.indexOf("#147") + 1, at);
    await settle(t);
    expect(opened).toEqual([pr]);
  } finally {
    t.renderer.destroy();
  }
});

test("a rail row in a fix round reads 'build · review fixes' in build's colour", async () => {
  const { stageColour } = await import("../src/tui/theme.ts");
  const model = createModel();
  model.setTasks([{ id: "T3", title: "Title T3", stage: "build", status: "working", step: "review", owned: [] }]);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 30,
  });
  try {
    await settle(t);
    const rows = t.captureCharFrame().split("\n");
    const at = rows.findIndex((l) => l.includes("build · review fixes"));
    expect(at).toBeGreaterThan(-1);
    const span = t.captureSpans().lines[at]!.spans.find((s) => s.text.includes("build · review fixes"))!;
    expect(span.fg.toInts()).toEqual(RGBA.fromHex(stageColour.build).toInts());
  } finally {
    t.renderer.destroy();
  }
});

// tui.icons: any icon may be two cells wide.
const wideIcons = { link: "🌐", needsYou: "🔔", blocked: "⛔", working: "🚧", queued: "💤", done: "✅", dropped: "❌" };
const column = (row: string, text: string) => Bun.stringWidth(row.slice(0, row.indexOf(text)));

for (const [name, own] of [
  ["one-cell", {}],
  ["two-cell", wideIcons],
] as const) {
  test(`with ${name} icons the rail's IDs line up, tracks end at the edge and a click on #N opens the PR`, async () => {
    setIcons(own);
    const model = createModel();
    const opened: string[] = [];
    const t = await testRender(
      () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} />,
      { width: 130, height: 40 },
    );
    try {
      const pr = "https://github.com/o/r/pull/147";
      model.setTasks([
        { id: "T1", title: "Waits on you", stage: "review", status: "needs-you", owned: [] },
        {
          id: "T2",
          title: "A prefix far too long to fit the rail: then the rest",
          stage: "review",
          status: "working",
          step: "a step far too long to fit the rail at all",
          owned: [],
          pr,
        },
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
      const click = async (col: number) => {
        await t.mockMouse.click(col, at);
        await settle(t);
      };
      // The cell just before #147 is the task's.
      await click(column(rows[at]!, "#147") - 1);
      expect(opened).toEqual([]);
      expect(model.state.thread).toBe("T2");
      model.openTab("chat");
      await settle(t);
      await click(column(rows[at]!, "#147"));
      expect(opened).toEqual([pr]);
    } finally {
      setIcons();
      t.renderer.destroy();
    }
  });
}

test("custom two-cell icons show in a thread: the ladder, the third line, a screenshot link and tool calls", async () => {
  setIcons(wideIcons);
  const model = createModel({ quiet: false });
  model.setTasks([
    {
      id: "T1",
      title: "Title T1",
      stage: "build",
      status: "blocked",
      owned: [],
      note: "a reason " + "far too long ".repeat(20),
    },
  ]);
  model.addThread("T1", { kind: "move", stage: "build", text: "Moved to build" });
  model.addThread("T1", { kind: "say", from: "orchestrator", text: "See [the docs](https://x.y/t)." });
  model.addThread("T1", {
    kind: "result",
    stage: "build",
    role: "implement",
    text: "Built it.",
    shots: [{ name: "a shot " + "very long ".repeat(20), size: "130x36", path: "/s/a.png" }],
  });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 80,
    height: 30,
  });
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
    for (const width of [12, 20, 40])
      expect(
        Bun.stringWidth(
          foldSpans([call], width)
            .map((s) => s.text)
            .join(""),
        ),
      ).toBeLessThanOrEqual(width);
  } finally {
    setIcons();
    t.renderer.destroy();
  }
});

test("a custom link icon marks a Markdown link once, whatever characters it holds", () => {
  setIcons({ link: "$]" });
  try {
    expect(markLinks("see [docs](u)")).toBe("see $] [docs](u)");
    expect(markLinks(markLinks("see [docs](u)"))).toBe("see $] [docs](u)");
  } finally {
    setIcons();
  }
});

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
  for (const [width, shown] of [
    [95, false],
    [96, true],
    [125, true],
    [126, false],
    [60, false],
  ] as const) {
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
  t.model.setTasks(
    t.model.state.tasks.map((x) => (x.id === "T2" ? { ...x, pr: "https://github.com/o/r/pull/147" } : x)),
  );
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
