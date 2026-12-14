import { afterEach, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { RGBA } from "@opentui/core";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { loadDemo, loadHeavyDemo } from "../src/tui/demo.ts";
import { DONE_DRIFT_MS, leaving, nearestSpot, orbitCounts, orbitRows, reserveFor, ringKind, ringOf, selectedLine, type FrameInput, type OrbitSpot } from "../src/tui/orbit.tsx";
import { CELL_ASPECT, halfWidth, plotRing, ringsFor, toBraille } from "../src/tui/orbit.ts";
import type { Groups } from "../src/tui/panel.tsx";
import type { Task } from "../src/tasks/store.ts";
import { colour, mix, stageColour } from "../src/tui/theme.ts";
import { writtenLifecycle as writtenStages } from "../src/tui/demo.ts";
import { setFallbackLifecycle } from "../src/tui/stages.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";

const open: { renderer: { destroy(): void } }[] = [];
afterEach(() => { setFallbackLifecycle(defaultWorkflow.lifecycle); for (const t of open.splice(0)) t.renderer.destroy(); });

const BRAILLE_RUN = new RegExp("[\\u2800-\\u28ff]");

async function start(load: (m: ReturnType<typeof createModel>) => void, width: number, height: number, onSubmit: (text: string) => void = () => {}) {
  const model = createModel({ planning: false });
  load(model);
  const t = await testRender(() => <App model={model} agent="claude (opus)" onSubmit={onSubmit} onQuit={() => {}} />, { width, height });
  open.push(t);
  await t.renderOnce();
  const press = async (key: string) => { if (key === "tab") t.mockInput.pressTab(); else if (key === "escape") t.mockInput.pressEscape(); else t.mockInput.pressKey(key); await Bun.sleep(10); await t.renderOnce(); await Bun.sleep(10); await t.renderOnce(); };
  return { t, model, press, frame: () => t.captureCharFrame() };
}

test("tab cycles Chat, Tasks, Orbit and back, and a click on the Orbit tab opens it", async () => {
  const { t, model, press, frame } = await start(loadDemo, 130, 36);
  expect(frame().split("\n")[0]).toMatch(/Chat +Tasks.* +Orbit/);
  await press("tab");
  expect(model.state.screen).toBe("tasks");
  await press("tab");
  expect(model.state.screen).toBe("orbit");
  await press("tab");
  expect(model.state.screen).toBe("chat");
  const header = frame().split("\n")[0]!;
  await t.mockMouse.click(header.indexOf("Orbit") + 1, 0);
  await Bun.sleep(10);
  await t.renderOnce();
  expect(model.state.screen).toBe("orbit");
  await t.mockMouse.click(header.indexOf("Chat") + 1, 0);
  await Bun.sleep(10);
  await t.renderOnce();
  expect(model.state.screen).toBe("chat");
});

test("the Orbit tab fills the window: no rail, no strip, the header and the input stay, and the centre is only ◉", async () => {
  const { model, press, frame } = await start(loadDemo, 130, 36);
  model.toggleScreen();
  await press("l");
  expect(model.state.screen).toBe("orbit");
  const f = frame();
  expect(f).toMatch(/Chat +Tasks.* +Orbit/);
  expect(f).toContain("◉");
  expect(f).not.toContain("claude (opus)\n");
  expect(f.split("\n").slice(1, 33).join("\n")).not.toContain("claude (opus)");
  expect(f).not.toContain("│");
  expect(f).toContain("Message the orchestrator");
  for (const kind of ["spec", "research", "design", "build", "review", "merge"]) expect(f).toContain(kind);
  expect(f).toMatch(/Queued/);
  expect(f).toMatch(/T8 Orbit view/);
  expect(f).not.toMatch(/◌ T8/);
  expect(f).toMatch(/▸ T4/);
  expect(f).toMatch(/◆ T3/);
  expect(f).toMatch(/■ T6/);
  expect(f).toMatch(/✓ T1/);
  expect(f).toMatch(/▸ \d working · ◆ 1 needs you · ■ 1 blocked/);
});

test("l opens Orbit from Chat's rail and Tasks and stays there; tab and esc leave", async () => {
  const { model, press } = await start(loadDemo, 130, 36);
  await press("l");
  expect(model.state.screen).toBe("chat");
  model.setFocus("rail");
  await press("l");
  expect(model.state.screen).toBe("orbit");
  await press("l");
  expect(model.state.screen).toBe("orbit");
  await press("tab");
  expect(model.state.screen).toBe("chat");
  model.toggleScreen();
  await press("l");
  expect(model.state.screen).toBe("orbit");
  await press("l");
  expect(model.state.screen).toBe("orbit");
  await press("escape");
  expect(model.state.screen).toBe("chat");
});

test("the cost view and the review view open the selected task's thread", async () => {
  const { model, press } = await start(loadDemo, 130, 36);
  model.openThread("T3");
  await press("l");
  expect(model.state.screen).toBe("orbit");
  await press("c");
  expect(model.state.screen).toBe("tasks");
  expect(model.state.breakdown).toBe(true);
  await press("c");
  await press("l");
  await press("o");
  expect(model.state.screen).toBe("tasks");
  expect(model.state.reviewing).toBe(true);
});

test("the card follows the selection and enter opens the thread", async () => {
  const { t, model, press, frame } = await start(loadDemo, 130, 36);
  model.toggleScreen();
  await press("l");
  const order = model.taskOrder().filter((t) => t.status !== "done");
  expect(frame()).toContain(order[0]!.id + "  ");
  // T4 is working in build: the card has its ID and title, then stage, step and time, and no need line.
  model.selectTask("T4");
  await press("x");
  expect(model.state.selectedTask).toBe("T4");
  const rows = frame().split("\n");
  const at = rows.findIndex((l) => /^ T4 {2}\S/.test(l));
  expect(at).toBeGreaterThan(0);
  expect(rows[at]).toContain(model.state.tasks.find((x) => x.id === "T4")!.title);
  expect(rows[at + 1]).toMatch(/^ build( · \w[\w-]*)? · \d+m/);
  expect(rows[at + 2]!.trim()).toBe("");
  expect(rows[at + 3]).toMatch(/^ ▸ \d working/);
  t.mockInput.pressEnter();
  await Bun.sleep(10);
  await t.renderOnce();
  expect(model.state.screen).toBe("tasks");
  expect(model.state.thread).toBe("T4");
});

test("the card of a ◆ task says what it needs, in the ask's colour", async () => {
  const { t, model, press, frame } = await start(loadDemo, 130, 36);
  model.toggleScreen();
  await press("l");
  model.selectTask("T3");
  await press("x");
  expect(model.state.selectedTask).toBe("T3");
  const rows = frame().split("\n");
  const at = rows.findIndex((l) => /^ T3 {2}\S/.test(l));
  expect(at).toBeGreaterThan(0);
  expect(rows[at + 2]).toMatch(/^ ◆ \S/);
  // The same text the rail shows for it, in the ask's colour.
  const spans = t.captureSpans().lines[at + 2]!.spans;
  expect(spans.some((s) => s.text.startsWith("◆") && s.fg.equals(RGBA.fromHex(colour.needsYou)))).toBe(true);
});

test("text typed on the Orbit tab goes to the orchestrator, never to the task, and the reply shows in Chat", async () => {
  const sent: string[] = [];
  const { t, model, press, frame } = await start(loadDemo, 130, 36, (x) => sent.push(x));
  model.toggleScreen();
  await press("l");
  model.selectTask("T3");
  const before = JSON.stringify(model.state.threads["T3"] ?? []);
  // The orbit keys first: i puts keys in the input, and esc gives them back.
  await press("i");
  expect(model.typing()).toBe(true);
  await t.mockInput.typeText("hello orchestrator");
  t.mockInput.pressEnter();
  await Bun.sleep(10);
  await t.renderOnce();
  expect(sent).toEqual(["hello orchestrator"]);
  expect(model.state.screen).toBe("orbit");
  expect(JSON.stringify(model.state.threads["T3"] ?? [])).toBe(before);
  await press("escape");
  expect(model.state.screen).toBe("orbit");
  expect(model.typing()).toBe(false);
  model.stream("the reply");
  await press("escape");
  expect(model.state.screen).toBe("chat");
  expect(frame()).toContain("the reply");
});

test("below the minimum size it shows only the notice, centred", async () => {
  const { model, press, frame } = await start(loadHeavyDemo, 60, 16);
  model.openOrbit();
  await press("x");
  const f = frame();
  expect(f).toContain("Make the terminal larger to see the orbit");
  expect(f).not.toContain("◉");
  // Everything between the header and the input is blank but the notice.
  expect(f.split("\n").slice(3, 14).filter((l) => l.trim()).length).toBe(1);
  const line = f.split("\n").find((l) => l.includes("Make the terminal larger"))!;
  expect(line.indexOf("Make")).toBeGreaterThan(5);
});

test("l is in the key list", async () => {
  const { press, frame } = await start(loadDemo, 130, 36);
  await press("?");
  expect(frame()).toMatch(/\bl\s+orbit/);
});

// The frame, without a terminal.
const task = (id: string, over: Partial<Task> = {}): Task => ({ id, title: id, stage: "build", status: "working", owned: [], ...over });
const groups = (over: Partial<Groups> = {}): Groups => ({ waiting: [], running: [], queued: [], finished: [], ...over });
const frameOf = (g: Groups, over: Partial<FrameInput> = {}) =>
  orbitRows({ size: { cols: 90, rows: 30 }, groups: g, now: 1_000_000, drift: 1_000_000, doneAt: () => undefined, ...over })!;
const colours = (rows: ReturnType<typeof frameOf>) => new Set(rows.flat().filter((r) => BRAILLE_RUN.test(r.text)).map((r) => r.fg));
const text = (rows: ReturnType<typeof frameOf>) => rows.map((r) => r.map((x) => x.text).join("")).join("\n");

test("a working task trails a tail, and a waiting or blocked one doesn't", () => {
  const at = { stepAt: 1_000_000 - 120_000 };
  // Spec and review rings make the build ring wide enough to show a tail of three shades.
  const others = [task("A", { stage: "spec", status: "needs-you" }), task("C", { stage: "review", status: "needs-you" })];
  const shades = (t: Task, running: boolean) => colours(frameOf(groups(running ? { waiting: others, running: [t] } : { waiting: [...others, t] }))).size;
  const base = shades(task("T1", { ...at, status: "needs-you" }), false);
  expect(shades(task("T1", at), true)).toBeGreaterThan(base);
  expect(shades(task("T1", { ...at, status: "blocked" }), false)).toBe(base);
});

test("tasks move once a second, not on every redraw", () => {
  const g = groups({ running: [task("T1", { stepAt: 1_000_000 - 120_000 })] });
  expect(text(frameOf(g, { now: 1_000_000 }))).not.toBe(text(frameOf(g, { now: 1_030_000 })));
});

test("a done task drifts out for a few seconds, then counts in ✓ N left", () => {
  const g = groups({ running: [task("T2")], finished: [task("T1", { status: "done", stage: "merge" })] });
  const at = 2_000_000;
  const doneAt = () => at;
  expect(leaving(g, at + 1000, doneAt)).toHaveLength(1);
  expect(leaving(g, at + DONE_DRIFT_MS + 1, doneAt)).toHaveLength(0);
  const frame = (drift: number) => text(frameOf(g, { drift, doneAt }));
  expect(frame(at + 100)).toMatch(/✓ T1/);
  expect(frame(at + 3000)).toMatch(/✓ T1/);
  expect(frame(at + 100)).not.toBe(frame(at + 3000));
  expect(frame(at + DONE_DRIFT_MS + 1)).not.toMatch(/✓ T1/);
  expect(orbitCounts(g, 0, 80).map((p) => p.text).join("")).toBe("▸ 1 working");
  expect(orbitCounts(g, 1, 80).map((p) => p.text).join("")).toBe("▸ 1 working · ✓ 1 left");
});

test("the count line shortens instead of wrapping", () => {
  const g = groups({ running: [task("T1"), task("T2")], waiting: [task("T3", { status: "needs-you" }), task("T4", { status: "blocked" })], queued: [task("T5", { status: "queued" })] });
  const line = (room: number) => orbitCounts(g, 3, room).map((p) => p.text).join("");
  expect(line(80)).toBe("▸ 2 working · ◆ 1 needs you · ■ 1 blocked · ◌ 1 queued · ✓ 3 left");
  expect(line(40)).toBe("▸ 2 · ◆ 1 · ■ 1 · ◌ 1 · ✓ 3");
  expect(line(25)).toBe("▸ 2 · ◆ 1 · ■ 1 · ✓ 3");
  expect(Bun.stringWidth(line(8))).toBeLessThanOrEqual(8);
});

test("the selected line gives stage, step and time", () => {
  expect(selectedLine(task("T4", { step: "implement", stepAt: 1_000_000 - 4 * 60_000 }), 1_000_000)).toBe("build · implement · 4m");
  expect(selectedLine(task("T5", { status: "queued", stage: "spec" }), 1_000_000)).toBe("queued");
});

const stage = (name: string, kind: string) => ({ name, kind }) as never;
const fiveStages = [stage("spec", "spec"), stage("research", "report"), stage("design", "report"), stage("build", "build"), stage("review", "review"), stage("merge", "merge")];

test("every stage of the lifecycle has a ring and its name, occupied or not, and too little room draws nothing", () => {
  const g = groups({ running: [task("B")] });
  const f = text(frameOf(g, { stages: fiveStages }));
  for (const k of ["spec", "research", "design", "build", "review", "merge"]) expect(f).toContain(k);
  expect(orbitRows({ size: { cols: 40, rows: 8 }, groups: g, now: 0, drift: 0, doneAt: () => undefined, stages: fiveStages })).toBeUndefined();
  // The repo's own lifecycle is used when none is passed.
  setFallbackLifecycle(fiveStages);
  expect(text(frameOf(g))).toContain("design");
  expect(orbitRows({ size: { cols: 40, rows: 8 }, groups: g, now: 0, drift: 0, doneAt: () => undefined })).toBeUndefined();
});

test("a task sits on the ring named for its step, and an empty ring is dimmer, dots and label", () => {
  const g = groups({ running: [task("B", { stage: "build", step: "design", stepAt: 1_000_000 - 120_000 })] });
  const rows = frameOf(g, { stages: fiveStages });
  const fgOf = (word: string) => rows.flat().find((r) => r.text.includes(word))!.fg;
  expect(fgOf("design")).toBe(mix(colour.background ?? "#1e1e1e", stageColour.report, 0.7));
  expect(fgOf("research")).not.toBe(fgOf("design"));
  expect(fgOf("build")).not.toBe(fgOf("design"));
  const l = (c: string) => parseInt(c.slice(1, 3), 16) + parseInt(c.slice(3, 5), 16) + parseInt(c.slice(5, 7), 16);
  // Dimmer: closer to the background than the occupied report ring's label.
  const bg = l(colour.background ?? "#1e1e1e");
  expect(Math.abs(l(fgOf("research")!) - bg)).toBeLessThan(Math.abs(l(fgOf("design")!) - bg));
  // The task's label sits on the design ring, by its distance from the centre.
  const size = { cols: 90, rows: 30 };
  const rings = ringsFor(size, fiveStages, reserveFor(g));
  const cells = rows.map((r) => r.flatMap((x) => [...x.text].map((ch) => ({ ch, fg: x.fg }))));
  const row = cells.findIndex((r) => r.some((c) => c.ch === "B"));
  expect(row).toBeGreaterThan(-1);
  const col = cells[row]!.findIndex((c) => c.ch === "B");
  const dist = Math.hypot(((col * 2 + 1) - size.cols) / ((CELL_ASPECT / 2) * (rings[0]!.stretch ?? 1)), (row * 4 + 2) - size.rows * 2) / 4;
  const nearest = rings.reduce((best, r) => (Math.abs(r.radius - dist) < Math.abs(best.radius - dist) ? r : best));
  expect(nearest.name).toBe("design");
  // The dots of an empty ring are dimmer than those of the occupied one.
  const dotFg = (name: string) => {
    const ring = rings.find((r) => r.name === name)!;
    const [key] = [...toBraille(plotRing(ring))].find(([k, ch]) => { const [r, c] = k.split(",").map(Number); return ch !== "\u2800" && cells[r!]?.[c!]?.ch === ch; })!;
    const [r, c] = key.split(",").map(Number);
    return cells[r!]![c!]!.fg!;
  };
  expect(Math.abs(l(dotFg("research")) - bg)).toBeLessThan(Math.abs(l(dotFg("design")) - bg));
});

test("a task on a stage the lifecycle doesn't name goes on the first ring of its kind, else the first build ring", () => {
  const rings = [stage("spec", "spec"), stage("research", "report"), stage("build", "build"), stage("merge", "merge")];
  const withRings = ringsFor({ cols: 130, rows: 36 }, rings, 26);
  const own = (name: string, kind: string) => task("X", { stage: "build", step: name, lifecycle: [stage("spec", "spec"), stage(name, kind), stage("build", "build"), stage("merge", "merge")] });
  expect(ringOf(own("threat-model", "report"), withRings)!.name).toBe("research");
  expect(ringOf(own("security", "review"), withRings)!.name).toBe("build");
});

test("the demos have tasks on several rings and one in every state", () => {
  for (const load of [loadDemo, loadHeavyDemo]) {
    const m = createModel({ planning: false });
    load(m);
    const g = m.taskGroups();
    expect(g.running.some((t) => t.status === "working")).toBe(true);
    expect(g.waiting.some((t) => t.status !== "blocked")).toBe(true);
    expect(g.waiting.some((t) => t.status === "blocked")).toBe(true);
    expect(g.queued.length).toBeGreaterThan(0);
    expect(g.finished.some((t) => t.status === "done" && Date.now() - t.stepAt! < DONE_DRIFT_MS)).toBe(true);
    expect(new Set([...g.waiting, ...g.running].map(ringKind)).size).toBeGreaterThanOrEqual(3);
  }
});

const queuedTasks = (n: number, title = (i: number) => "Queued job " + (i + 1)) => Array.from({ length: n }, (_, i) => task("Q" + (i + 1), { status: "queued", stage: "spec", title: title(i) }));
const crowd = Array.from({ length: 6 }, (_, i) => task("S" + i, { stage: "spec", status: i % 2 ? "working" : "needs-you", stepAt: 1_000_000 - 60_000 * (i + 1) }));
const crowded = (queued: Task[]) => groups({ waiting: crowd.filter((t) => t.status === "needs-you"), running: crowd.filter((t) => t.status === "working"), queued });
const WIDE = { size: { cols: 130, rows: 31 } };
const lines = (rows: ReturnType<typeof frameOf>) => text(rows).split("\n");
const listCol = (rows: ReturnType<typeof frameOf>) => lines(rows)[0]!.indexOf("Queued");

test("queued tasks are listed on the right, in order, and never drawn as ◌ among the rings", () => {
  const rows = frameOf(crowded(queuedTasks(3)), WIDE);
  const f = text(rows);
  expect(f).not.toContain("◌");
  for (const t of crowd) expect(f).toContain((t.status === "needs-you" ? "◆ " : "▸ ") + t.id);
  const col = listCol(rows);
  expect(col).toBeGreaterThan(40);
  const ls = lines(rows);
  expect(ls.slice(1, 4).map((l) => l.slice(col).trimEnd())).toEqual(["Q1 Queued job 1", "Q2 Queued job 2", "Q3 Queued job 3"]);
  // The list sits right of everything else on its rows.
  for (const l of ls.slice(0, 5)) expect(l.slice(0, col - 1).trim()).not.toContain("Q");
  // The ID is bold, the title and heading dim.
  const run = rows[1]!.find((r) => r.text.includes("Q1"))!;
  expect(run.bold).toBe(true);
  expect(run.fg).toBe(colour.dim);
  expect(rows[0]!.find((r) => r.text.includes("Queued"))!.fg).toBe(colour.dim);
});

test("long titles end in …, and the ID is never cut", () => {
  const rows = frameOf(crowded(queuedTasks(2, () => "A very long title that cannot possibly fit in the margin on the right of the rings")), WIDE);
  const col = listCol(rows);
  const l = lines(rows)[1]!;
  expect(l.slice(col)).toMatch(/^Q1 A very.*…$/);
  expect(Bun.stringWidth(l)).toBeLessThanOrEqual(130);
});

test("with nothing queued there is no list and no heading", () => {
  expect(text(frameOf(crowded([])))).not.toContain("Queued");
});

test("more queued tasks than rows end in +N more, the counts add up and a selected task past the cut keeps a row", () => {
  const n = 60;
  for (const selected of [undefined, "Q50"]) {
    const rows = frameOf(crowded(queuedTasks(n)), { selected, ...WIDE });
    const col = listCol(rows);
    const list = lines(rows).slice(1).map((l) => l.slice(col).trimEnd()).filter(Boolean);
    const more = /^\+(\d+) more$/.exec(list[list.length - 1]!);
    expect(more).not.toBeNull();
    const ids = list.slice(0, -1).map((l) => l.split(" ")[0]);
    expect(ids.length + Number(more![1])).toBe(n);
    expect(ids.slice(0, 3)).toEqual(["Q1", "Q2", "Q3"]);
    if (selected) {
      expect(ids[ids.length - 1]).toBe("Q50");
      expect(rows.flat().some((r) => r.bg && r.text.includes("Q50"))).toBe(true);
    } else expect(ids).not.toContain("Q50");
  }
});

test("a queued task is in the list, then on its ring once it starts, with no list row", () => {
  const q = task("Q1", { status: "queued", stage: "spec", title: "Start me" });
  const before = text(frameOf(groups({ queued: [q] }), WIDE));
  expect(before).toContain("Queued");
  expect(before).toMatch(/Q1 Start me/);
  const after = text(frameOf(groups({ running: [{ ...q, status: "working", stepAt: 1_000_000 - 60_000 }] }), WIDE));
  expect(after).toMatch(/▸ Q1/);
  expect(after).not.toContain("Queued");
  expect(after).not.toContain("Start me");
});

test("l onto a queued task bands its list row and shows its card", async () => {
  const ctx = await start(loadDemo, 130, 36);
  const { model, press, frame } = ctx;
  model.toggleScreen();
  await press("l");
  const queued = model.taskGroups().queued;
  expect(queued.length).toBeGreaterThan(0);
  const target = queued[0]!;
  for (let i = 0; i < 40 && model.state.selectedTask !== target.id; i++) await press(queued.some((q) => q.id === model.state.selectedTask) ? "k" : "l");
  expect(model.state.selectedTask).toBe(target.id);
  const rows = frame().split("\n");
  // The card: ID and title at the left, and the list row on the right.
  expect(rows.some((l) => l.startsWith(" " + target.id + "  "))).toBe(true);
  expect(rows.some((l) => l.includes("Queued"))).toBe(true);
  // The band is on the live frame's list row: a run with a background holding the ID, on the "Queued" side of the screen.
  const { t } = ctx;
  const col = rows.find((l) => l.includes("Queued"))!.indexOf("Queued");
  const banded = t.captureSpans().lines.some((l) => l.spans.some((x) => x.bg.a > 0 && x.bg.equals(RGBA.fromHex(colour.band ?? colour.faint)) && x.text.includes(target.id)));
  expect(banded).toBe(true);
  expect(col).toBeGreaterThan(60);
});

test("the heavy demo at 130x36 shows every waiting and running task's mark and ID whole", () => {
  setFallbackLifecycle(writtenStages);
  const m = createModel({ planning: false });
  loadHeavyDemo(m);
  const g = m.taskGroups();
  const f = text(orbitRows({ size: { cols: 130, rows: 36 - 5 }, groups: g, now: Date.now(), drift: Date.now(), doneAt: () => undefined })!);
  for (const t of [...g.waiting, ...g.running]) expect(f).toMatch(new RegExp(`[▸◆■] ${t.id}(?!\\d)`));
});

test("the real Orbit tab at 130x36 on the heavy demo shows every waiting and running ID whole, selected or not", async () => {
  const { model, press, frame } = await start(loadHeavyDemo, 130, 36);
  model.openOrbit();
  await press("x");
  const g = model.taskGroups();
  const seen = (f: string) => { for (const t of [...g.waiting, ...g.running]) expect(f).toMatch(new RegExp(`[▸◆■] ${t.id}(?!\\d)`)); };
  seen(frame());
  for (const t of [...g.waiting, ...g.running]) { model.selectTask(t.id); await press("x"); seen(frame()); }
});

// Moving by position.
const spotsOf = (g: Groups, over: Partial<FrameInput> = {}) => {
  const spots: OrbitSpot[] = [];
  orbitRows({ size: { cols: 90, rows: 30 }, groups: g, now: 1_000_000, drift: 1_000_000, doneAt: () => undefined, ...over }, spots);
  return spots;
};
const ringTasks = () => [
  task("A", { stage: "spec", status: "needs-you", stepAt: 1_000_000 - 30_000 }),
  task("B", { stage: "build", stepAt: 1_000_000 - 90_000 }),
  task("C", { stage: "build", stepAt: 1_000_000 - 200_000 }),
  task("D", { stage: "review", status: "needs-you", stepAt: 1_000_000 - 300_000 }),
  task("E", { stage: "merge", stepAt: 1_000_000 - 150_000 }),
];

test("the spots come from the layout: one per drawn task, at its label", () => {
  const g = groups({ waiting: [ringTasks()[0]!, ringTasks()[3]!], running: [ringTasks()[1]!, ringTasks()[2]!, ringTasks()[4]!] });
  const spots = spotsOf(g);
  const rows = text(frameOf(g)).split("\n");
  expect(spots.map((s) => s.id).sort()).toEqual(["A", "B", "C", "D", "E"]);
  for (const s of spots) expect(rows[s.row]).toContain(s.id);
});

test("each direction picks the nearest task that way on screen, and none leaves it", () => {
  const ts = ringTasks();
  const spots = spotsOf(groups({ waiting: [ts[0]!, ts[3]!], running: [ts[1]!, ts[2]!, ts[4]!] }));
  for (const from of spots) {
    for (const dir of ["left", "right", "up", "down"] as const) {
      const to = nearestSpot(spots, from, dir);
      if (!to) continue;
      if (dir === "left") expect(to.col).toBeLessThan(from.col);
      if (dir === "right") expect(to.col).toBeGreaterThan(from.col);
      if (dir === "up") expect(to.row).toBeLessThan(from.row);
      if (dir === "down") expect(to.row).toBeGreaterThan(from.row);
    }
  }
  // Every direction is used somewhere, and the extremes have nowhere further to go.
  const leftmost = [...spots].sort((a, b) => a.col - b.col)[0]!;
  const topmost = [...spots].sort((a, b) => a.row - b.row)[0]!;
  expect(nearestSpot(spots, leftmost, "left")).toBeUndefined();
  expect(nearestSpot(spots, topmost, "up")).toBeUndefined();
  expect(spots.some((s) => nearestSpot(spots, s, "right"))).toBe(true);
  expect(spots.some((s) => nearestSpot(spots, s, "down"))).toBe(true);
  expect(spots.some((s) => nearestSpot(spots, s, "up"))).toBe(true);
  expect(spots.some((s) => nearestSpot(spots, s, "left"))).toBe(true);
});

test("a task straight to the right beats a nearer one far off to the side", () => {
  const from = { id: "X", row: 10, col: 20, queued: false };
  const spots = [from, { id: "near-off", row: 2, col: 24, queued: false }, { id: "straight", row: 10, col: 34, queued: false }];
  expect(nearestSpot(spots, from, "right")!.id).toBe("straight");
});

test("the keys move the selection on Orbit, and stay put with nothing that way", async () => {
  const { model, press } = await start(loadDemo, 130, 36);
  model.openOrbit();
  await press("x");
  const seen = new Set<string>();
  for (const key of ["h", "j", "k", "l"]) {
    const before = model.state.selectedTask;
    await press(key);
    seen.add(String(model.state.selectedTask !== before));
    expect(model.state.screen).toBe("orbit");
  }
  expect(seen.has("true")).toBe(true);
  // Pressing one way until it stops: one more press changes nothing.
  for (let i = 0; i < 20; i++) await press("h");
  const stuck = model.state.selectedTask;
  await press("h");
  expect(model.state.selectedTask).toBe(stuck);
});

test("l from the right of the rings reaches the Queued list, where j and k step through the queue", async () => {
  const { model, press } = await start(loadDemo, 130, 36);
  model.openOrbit();
  await press("x");
  const queue = model.taskGroups().queued.map((q) => q.id);
  expect(queue.length).toBeGreaterThan(0);
  for (let i = 0; i < 20 && !queue.includes(model.state.selectedTask!); i++) await press("l");
  expect(model.state.selectedTask).toBe(queue[0]!);
  await press("j");
  expect(model.state.selectedTask).toBe(queue[1] ?? queue[0]!);
  await press("k");
  expect(model.state.selectedTask).toBe(queue[0]!);
});

test("in the list, j and k move one task in queue order, even past +N more", () => {
  const queued = Array.from({ length: 40 }, (_, i) => task("Q" + (i + 1), { status: "queued" }));
  const spots = spotsOf(groups({ queued }), { size: { cols: 130, rows: 31 }, selected: "Q1" });
  const q = spots.filter((s) => s.queued);
  expect(q.length).toBeGreaterThan(1);
  expect(q.map((s) => s.id)).toEqual(queued.slice(0, q.length).map((t) => t.id));
  expect(nearestSpot(spots, q[0]!, "down")!.id).toBe(q[1]!.id);
  expect(nearestSpot(spots, q[1]!, "up")!.id).toBe(q[0]!.id);
});

test("the rings are ovals: the outer ring is wider than a round one and leaves the Queued list its room", () => {
  const size = { cols: 170, rows: 45 };
  const rings = ringsFor(size, fiveStages, 26);
  const outer = rings[rings.length - 1]!;
  const cols = (r: typeof outer) => { const xs = plotRing(r).map((d) => d.x); return (Math.max(...xs) - Math.min(...xs)) / 2; };
  const roundRing = { ...outer, stretch: 1 };
  const round = cols(roundRing);
  expect(round).toBeGreaterThan(90);
  expect(round).toBeLessThan(100);
  expect(cols(outer)).toBeGreaterThan(round + 12);
  // The stretch is sideways only: the vertical radius matches an unstretched ring of the same size.
  const unstretched = ringsFor(size, fiveStages, size.cols).at(-1)!;
  expect(unstretched.stretch).toBe(1);
  expect(outer.radius).toBe(unstretched.radius);
});

test("the outer ring grows with the room: 5+ columns over round at 130x36 with 4 queued, 15+ with none", () => {
  const size = { cols: 130, rows: 36 };
  const roundHalf = halfWidth(ringsFor(size, fiveStages, size.cols).at(-1)!);
  const half = (g: Groups) => halfWidth(ringsFor(size, fiveStages, reserveFor(g)).at(-1)!);
  expect(half(crowded(queuedTasks(4))) - roundHalf).toBeGreaterThanOrEqual(5);
  expect(half(crowded([])) - roundHalf).toBeGreaterThanOrEqual(15);
});

test("a title too long to fit stops the stretch at round, keeps the ID whole and ends in …", () => {
  const size = { cols: 130, rows: 36 };
  const g = crowded(queuedTasks(2, () => "A very long title that cannot possibly fit in the margin on the right of the rings, however wide"));
  expect(ringsFor(size, fiveStages, reserveFor(g)).at(-1)!.stretch).toBe(1);
  const rows = frameOf(g, { size });
  const l = lines(rows)[1]!;
  expect(l.slice(listCol(rows))).toMatch(/^Q1 A very.*…$/);
  expect(Bun.stringWidth(l)).toBeLessThanOrEqual(size.cols);
});

for (const size of [{ cols: 130, rows: 36 }, { cols: 170, rows: 45 }]) {
  for (const queued of [4, 0]) {
    test(`at ${size.cols}x${size.rows} with ${queued} queued nothing draws over the Queued list or past the last column`, () => {
      const rows = frameOf(crowded(queuedTasks(queued)), { size });
      const ls = lines(rows);
      for (const l of ls) expect(Bun.stringWidth(l)).toBeLessThanOrEqual(size.cols);
      for (const t of crowd) expect(ls.join("\n")).toContain(t.id);
      if (!queued) return expect(ls.join("\n")).not.toContain("Queued");
      const col = listCol(rows);
      expect(col).toBeGreaterThan(size.cols / 2);
      for (const [r, l] of ls.entries()) {
        // The list's columns, from one left of the heading: no ring dot, no ring label, no stage name.
        const inList = l.slice(col - 1);
        expect(inList).not.toMatch(/[⠁-⣿]/);
        expect(inList).not.toMatch(/[▸◆■] \w/);
        for (const name of ["spec", "research", "design", "build", "review", "merge"]) expect(inList).not.toContain(name);
        if (r >= 1 && r <= queued) expect(inList.trim()).toMatch(new RegExp("^Q" + r + " "));
      }
      expect(ls[1]!.slice(col).trimEnd()).toBe("Q1 Queued job 1");
      expect(ls.slice(1, 5).map((l) => l.slice(0, col - 1)).join("")).not.toMatch(/Q\d/);
    });
  }
}
