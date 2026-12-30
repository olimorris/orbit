// Moving between Chat, Tasks and Orbit, and between tasks, and answering and replying from there.
import { setFallbackLifecycle } from "../src/tui/stages.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { expect, test } from "bun:test";
import { renderUntil } from "./poll.ts";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { loadHeavyDemo } from "../src/tui/demo.ts";
import type { Task } from "../src/tui/model.ts";
import { closeRenders, testRender, BRIEF, setup, toTasks, settle, narrowApp } from "./fixtures/tui.tsx";

closeRenders();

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
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 24,
  });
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
  expect(130 - (await edge(130))).toBe(36);
  expect(126 - (await edge(126))).toBe(36);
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
  expect(row.indexOf("From Reviewers")).toBeLessThan(
    row.indexOf("◆ Needs you") === -1 ? 999 : row.indexOf("◆ Needs you"),
  );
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
  const label = () =>
    t
      .captureSpans()
      .lines.flatMap((l) => l.spans)
      .find((x) => x.text.includes("reply to T"));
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
  model.message({
    id: "T1-blocked-1",
    taskId: "T1",
    stage: "build",
    from: "Orbit",
    title: "T1 a - blocked",
    summary: "x",
  });
  model.message({
    id: "T1-blocked-2",
    taskId: "T1",
    stage: "build",
    from: "Orbit",
    title: "T1 a - still blocked",
    summary: "y",
  });
  expect(model.waiting().map((x) => x.title)).toEqual(["T1 a - still blocked"]);
  model.handled("T1", "the orchestrator sent back: try again");
  expect(model.waiting()).toEqual([]);
  expect(model.state.items.at(-1)).toMatchObject({
    kind: "record",
    answer: "handled",
    text: "T1 a - still blocked - the orchestrator sent back: try again",
  });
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
  // Tall enough that no running task folds away under the demo's helper.
  const t = await setup(130, 40);
  const row = t
    .captureCharFrame()
    .split("\n")
    .findIndex((l) => l.includes("T5 "));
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
  const span = (text: string) =>
    t
      .captureSpans()
      .lines.flatMap((l) => l.spans)
      .find((s) => s.text.includes(text))!;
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
  const at = (id: string) =>
    t
      .captureSpans()
      .lines.flatMap((l) => l.spans)
      .find((s) => s.text.includes(id) && s.bg.toInts().join() === band.join());
  expect(t.model.state.thread).toBe("T3");
  expect(t.captureCharFrame()).toContain("◆ Needs you  3");
  expect(at("T3")).toBeDefined();
  t.mockInput.pressKey("j");
  await settle(t);
  expect(t.model.state.thread).toBe("T6");
  expect(at("T6")).toBeDefined();
  expect(at("T3")).toBeUndefined();
});

test("answering a message moves on to the next task that needs you, wrapping, and stays when none do", () => {
  const m = createModel();
  const T = (id: string): Task => ({ id, title: id, stage: "build", status: "needs-you", owned: [] });
  m.setTasks([T("T1"), T("T2"), T("T3")]);
  const base = { stage: "build" as const, from: "Orbit", summary: "" };
  m.message({ ...base, id: "T1-m", taskId: "T1", title: "a", at: 1 });
  m.message({ ...base, id: "T2-m", taskId: "T2", title: "b", at: 2 });
  m.message({ ...base, id: "T3-m", taskId: "T3", title: "c", at: 3 });
  const answer = () => {
    const id = m.state.thread!;
    const before = m.waitingTasks();
    m.answer("yes", "approved");
    m.advance(id, before);
  };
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

test("under 126 columns no line lists tasks as mark and ID, and the line under the header is the chat", async () => {
  const model = createModel();
  loadHeavyDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  for (const width of [110, 125]) {
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
      width,
      height: 30,
    });
    await t.renderOnce();
    for (const tab of [0, 1]) {
      if (tab) {
        t.mockInput.pressTab();
        await settle(t);
      }
      expect(
        t
          .captureCharFrame()
          .split("\n")
          .some((l) => /◆T6 ◆T2/.test(l)),
      ).toBe(false);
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
  const before = {
    screen: t.model.state.screen,
    selected: t.model.state.selectedTask,
    items: t.model.state.items.length,
  };
  for (const [w, h] of [
    [59, 30],
    [80, 15],
  ] as const) {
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
  expect({
    screen: t.model.state.screen,
    selected: t.model.state.selectedTask,
    items: t.model.state.items.length,
  }).toEqual(before);
});

test("the Tasks tab says ctrl+g shows the done tasks when every task is done and Done is folded", async () => {
  const model = createModel();
  model.setTasks([{ id: "T1", title: "Title T1", stage: "merge", status: "done", owned: [] }]);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 30,
  });
  try {
    model.openTab("tasks");
    await settle(t);
    const f = t.captureCharFrame();
    expect(f).toContain("ctrl+g shows the done tasks");
    expect(f).not.toContain("Pick a task");
    // With a task still running, the plain line stays.
    model.setTasks([
      { id: "T1", title: "Title T1", stage: "merge", status: "done", owned: [] },
      { id: "T2", title: "Title T2", stage: "build", status: "working", owned: [] },
    ]);
    await settle(t);
    expect(t.captureCharFrame()).not.toContain("ctrl+g shows the done tasks");
  } finally {
    t.renderer.destroy();
  }
});
