import { afterEach, expect, spyOn, test } from "bun:test";
import { createSignal } from "solid-js";
import { testRender } from "@opentui/solid";
import { RGBA } from "@opentui/core";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { loadDemo, loadHeavyDemo } from "../src/tui/demo.ts";
import {
  DONE_DRIFT_MS,
  OrbitView,
  bottomLine,
  leaving,
  nearestSpot,
  orbitCounts,
  orbitRows,
  reserveFor,
  ringKind,
  ringOf,
  selectedLine,
  type FrameInput,
  type OrbitSpot,
} from "../src/tui/orbit.tsx";
import { CELL_ASPECT, halfWidth, plotRing, ringStages, ringsFor, toBraille } from "../src/tui/orbit-geometry.ts";
import type { Groups } from "../src/tui/rail.tsx";
import type { Task } from "../src/tasks/store.ts";
import { colour, mix, stageColour } from "../src/tui/theme.ts";
import { writtenLifecycle as writtenStages } from "../src/tui/demo.ts";
import { setFallbackLifecycle } from "../src/tui/stages.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { setIcons } from "../src/tui/icons.ts";

const open: { renderer: { destroy(): void } }[] = [];
afterEach(() => {
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  for (const t of open.splice(0)) t.renderer.destroy();
});

const BRAILLE_RUN = new RegExp("[\\u2800-\\u28ff]");

async function start(
  load: (m: ReturnType<typeof createModel>) => void,
  width: number,
  height: number,
  onSubmit: (text: string) => void = () => {},
) {
  const model = createModel({ planning: false });
  load(model);
  const t = await testRender(() => <App model={model} agent="claude (opus)" onSubmit={onSubmit} onQuit={() => {}} />, {
    width,
    height,
  });
  open.push(t);
  await t.renderOnce();
  const press = async (key: string) => {
    if (key === "tab") t.mockInput.pressTab();
    else if (key === "escape") t.mockInput.pressEscape();
    else t.mockInput.pressKey(key);
    await Bun.sleep(10);
    await t.renderOnce();
    await Bun.sleep(10);
    await t.renderOnce();
  };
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

test("the Orbit tab fills the window: no rail, the header and the input stay, and the centre is only ◉", async () => {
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
  expect(f).not.toMatch(/Queued/);
  expect(f).not.toMatch(/T8 Orbit view/);
  expect(f).not.toMatch(/◌ T8/);
  expect(f).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] T4/);
  expect(f).not.toMatch(/▸ T4/);
  expect(f).toMatch(/◆ T3/);
  expect(f).toMatch(/■ T6/);
  expect(f).toMatch(/✓ T1/);
  expect(f).toMatch(/◆ 2 needs you · ■ 1 blocked/);
});

test("l types on Chat, opens Orbit from Tasks and stays there; tab and esc leave", async () => {
  const { model, press } = await start(loadDemo, 130, 36);
  await press("l");
  expect(model.state.screen).toBe("chat");
  model.toggleScreen();
  await press("l");
  expect(model.state.screen).toBe("orbit");
  await press("l");
  expect(model.state.screen).toBe("orbit");
  await press("escape");
  expect(model.state.screen).toBe("chat");
});

test("the cost view and the reviews open in the selected task's thread", async () => {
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
  // The newest round, open, with the mark on its first review.
  expect(model.state.highlight).toStartWith("result:");
  expect(Object.values(model.state.opened)).toEqual([true, true]);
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
  expect(rows[at + 1]).toMatch(/^ feature · build( · \w[\w-]*)? · \d+m/);
  // No ask, so no ask row: the counts line follows.
  expect(rows[at + 2]).toMatch(/^ ◆ 2 needs you/);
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
  expect(
    f
      .split("\n")
      .slice(3, 14)
      .filter((l) => l.trim()).length,
  ).toBe(1);
  const line = f.split("\n").find((l) => l.includes("Make the terminal larger"))!;
  expect(line.indexOf("Make")).toBeGreaterThan(5);
});

test("l is in the key list", async () => {
  const { model, press, frame } = await start(loadDemo, 130, 36);
  model.toggleScreen();
  // T8 has an empty thread. With no background colour set here, the list's blank cells would show a thread behind them.
  model.openThread("T8");
  await press("?");
  expect(frame()).toMatch(/\bl\s+Orbit/);
});

// The frame, without a terminal.
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id,
  title: id,
  stage: "build",
  status: "working",
  owned: [],
  ...over,
});
const groups = (over: Partial<Groups> = {}): Groups => ({
  waiting: [],
  running: [],
  queued: [],
  finished: [],
  ...over,
});
const frameOf = (g: Groups, over: Partial<FrameInput> = {}) =>
  orbitRows({
    size: { cols: 90, rows: 30 },
    groups: g,
    now: 1_000_000,
    drift: 1_000_000,
    doneAt: () => undefined,
    ...over,
  })!;
const colours = (rows: ReturnType<typeof frameOf>) =>
  new Set(
    rows
      .flat()
      .filter((r) => BRAILLE_RUN.test(r.text))
      .map((r) => r.fg),
  );
const text = (rows: ReturnType<typeof frameOf>) => rows.map((r) => r.map((x) => x.text).join("")).join("\n");

test("a working task trails a tail, and a waiting or blocked one doesn't", () => {
  const at = { stepAt: 1_000_000 - 120_000 };
  // Spec and review rings make the build ring wide enough to show a tail of three shades.
  const others = [
    task("A", { stage: "spec", status: "needs-you" }),
    task("C", { stage: "review", status: "needs-you" }),
  ];
  const shades = (t: Task, running: boolean) =>
    colours(frameOf(groups(running ? { waiting: others, running: [t] } : { waiting: [...others, t] }))).size;
  const base = shades(task("T1", { ...at, status: "needs-you" }), false);
  expect(shades(task("T1", at), true)).toBeGreaterThan(base);
  expect(shades(task("T1", { ...at, status: "blocked" }), false)).toBe(base);
});

test("tasks move once a second, not on every redraw", async () => {
  // Through the real view: it floors the clock to the second, however often the redraw tick fires.
  const now = 1_000_000;
  const g = groups({ running: [task("T1", { stepAt: now - 59_800 })] });
  // Selected, its card shows the time on the step by the minute: "now" until 60s, "1m" after. 200ms short of the minute: an unthrottled clock crosses it at +400, the floored one only at +1000.
  const [tick, setTick] = createSignal(0);
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    const t = await testRender(
      () => (
        <OrbitView groups={g} selected="T1" asks={{}} tick={tick()} width={90} height={30} doneAt={() => undefined} />
      ),
      { width: 90, height: 30 },
    );
    open.push(t);
    const at = async (ms: number) => {
      clock.mockReturnValue(now + ms);
      setTick((n) => n + 1);
      await t.renderOnce();
      await t.renderOnce();
      return t.captureCharFrame();
    };
    const start = await at(0);
    expect(start).toMatch(BRAILLE_RUN);
    expect(await at(400)).toBe(start);
    expect(await at(1000)).not.toBe(start);
  } finally {
    clock.mockRestore();
  }
});

test("a done task drifts out for a few seconds, then disappears", () => {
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
  expect(
    orbitCounts(g, 80)
      .map((p) => p.text)
      .join(""),
  ).toBe("");
  expect(frame(at + DONE_DRIFT_MS + 1)).not.toMatch(/left/);
});

test("the count line shortens instead of wrapping", () => {
  const g = groups({
    running: [task("T1"), task("T2")],
    waiting: [task("T3", { status: "needs-you" }), task("T4", { status: "blocked" })],
    queued: [task("T5", { status: "queued" })],
  });
  const line = (room: number) =>
    orbitCounts(g, room)
      .map((p) => p.text)
      .join("");
  expect(line(80)).toBe("◆ 1 needs you · ■ 1 blocked");
  expect(line(25)).toBe("◆ 1 · ■ 1");
  expect(Bun.stringWidth(line(8))).toBeLessThanOrEqual(8);
});

test("the selected line gives stage, step and time", () => {
  expect(selectedLine(task("T4", { step: "implement", stepAt: 1_000_000 - 4 * 60_000 }), 1_000_000)).toBe(
    "build · implement · 4m",
  );
  expect(selectedLine(task("T5", { status: "queued", stage: "spec" }), 1_000_000)).toBe("queued");
});

const stage = (name: string, kind: string) => ({ name, kind }) as never;
const fiveStages = [
  stage("spec", "spec"),
  stage("research", "report"),
  stage("design", "report"),
  stage("build", "build"),
  stage("review", "review"),
  stage("merge", "merge"),
];

test("every stage of the lifecycle has a ring and its name, occupied or not, and too little room draws nothing", () => {
  const g = groups({ running: [task("B")] });
  const f = text(frameOf(g, { stages: fiveStages }));
  for (const k of ["spec", "research", "design", "build", "review", "merge"]) expect(f).toContain(k);
  expect(
    orbitRows({
      size: { cols: 40, rows: 8 },
      groups: g,
      now: 0,
      drift: 0,
      doneAt: () => undefined,
      stages: fiveStages,
    }),
  ).toBeUndefined();
  // The repo's own lifecycle is used when none is passed.
  setFallbackLifecycle(fiveStages);
  expect(text(frameOf(g))).toContain("design");
  expect(
    orbitRows({ size: { cols: 40, rows: 8 }, groups: g, now: 0, drift: 0, doneAt: () => undefined }),
  ).toBeUndefined();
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
  const dist =
    Math.hypot(
      (col * 2 + 1 - size.cols) / ((CELL_ASPECT / 2) * (rings[0]!.stretch ?? 1)),
      row * 4 + 2 - size.rows * 2,
    ) / 4;
  const nearest = rings.reduce((best, r) => (Math.abs(r.radius - dist) < Math.abs(best.radius - dist) ? r : best));
  expect(nearest.name).toBe("design");
  // The dots of an empty ring are dimmer than those of the occupied one.
  const dotFg = (name: string) => {
    const ring = rings.find((r) => r.name === name)!;
    const [key] = [...toBraille(plotRing(ring))].find(([k, ch]) => {
      const [r, c] = k.split(",").map(Number);
      return ch !== "\u2800" && cells[r!]?.[c!]?.ch === ch;
    })!;
    const [r, c] = key.split(",").map(Number);
    return cells[r!]![c!]!.fg!;
  };
  expect(Math.abs(l(dotFg("research")) - bg)).toBeLessThan(Math.abs(l(dotFg("design")) - bg));
});

test("a task on a stage the lifecycle doesn't name goes on the first ring of its kind, else the first build ring", () => {
  const rings = [stage("spec", "spec"), stage("research", "report"), stage("build", "build"), stage("merge", "merge")];
  const withRings = ringsFor({ cols: 130, rows: 36 }, rings, 26);
  const own = (name: string, kind: string) =>
    task("X", {
      stage: "build",
      step: name,
      lifecycle: [stage("spec", "spec"), stage(name, kind), stage("build", "build"), stage("merge", "merge")],
    });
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

const queuedTasks = (n: number, title = (i: number) => "Queued job " + (i + 1)) =>
  Array.from({ length: n }, (_, i) => task("Q" + (i + 1), { status: "queued", stage: "spec", title: title(i) }));
const crowd = Array.from({ length: 6 }, (_, i) =>
  task("S" + i, { stage: "spec", status: i % 2 ? "working" : "needs-you", stepAt: 1_000_000 - 60_000 * (i + 1) }),
);
const crowded = (queued: Task[]) =>
  groups({
    waiting: crowd.filter((t) => t.status === "needs-you"),
    running: crowd.filter((t) => t.status === "working"),
    queued,
  });
const WIDE = { size: { cols: 130, rows: 31 } };
const lines = (rows: ReturnType<typeof frameOf>) => text(rows).split("\n");
const listCol = (rows: ReturnType<typeof frameOf>) => lines(rows)[0]!.indexOf("Queued");

const queuedFree = (rows: ReturnType<typeof frameOf>) => {
  const f = text(rows);
  expect(f).not.toContain("Queued");
  expect(f).not.toContain("◌");
  expect(f).not.toMatch(/\bQ\d/);
};

test("queued tasks aren't shown on Orbit, and the rings are as wide as with nothing queued", () => {
  const long = queuedTasks(
    3,
    () => "A very long title that cannot possibly fit in the margin on the right of the rings",
  );
  const withQ = frameOf(crowded(long), WIDE);
  queuedFree(withQ);
  for (const t of crowd) expect(text(withQ)).toContain((t.status === "needs-you" ? "◆ " : "▸ ") + t.id);
  expect(text(withQ)).toBe(text(frameOf(crowded([]), WIDE)));
});

test("the reserve is the same with and without queued tasks, leaving or not", () => {
  const long = queuedTasks(4, () => "A very long title that cannot possibly fit in the margin");
  for (const leavingNow of [false, true])
    expect(reserveFor(crowded(long), leavingNow)).toBe(reserveFor(crowded([]), leavingNow));
  expect(reserveFor(crowded([]), true)).toBeGreaterThan(reserveFor(crowded([])));
});

test("a running task's label wears the spinner frame in place of ▸, and its colour is unchanged", () => {
  const g = crowded([]);
  const frames = ["⠋", "⠙"];
  const a = frameOf(g, { spin: frames[0] }),
    b = frameOf(g, { spin: frames[1] });
  for (const t of crowd.filter((x) => x.status === "working")) {
    expect(text(a)).toContain(frames[0] + " " + t.id);
    expect(text(b)).toContain(frames[1] + " " + t.id);
    expect(text(a)).not.toContain("▸ " + t.id);
  }
  const fgOf = (rows: ReturnType<typeof frameOf>, w: string) => rows.flat().find((r) => r.text === w)!.fg;
  expect(fgOf(a, "⠋ ")).toBe(fgOf(frameOf(g), "▸ "));
  // ◆ and ■ keep their marks.
  const blocked = task("B1", { stage: "spec", status: "blocked" });
  const f = text(frameOf(groups({ waiting: [...g.waiting, blocked], running: g.running }), { spin: "⠋" }));
  expect(f).toContain("■ B1");
  for (const t of g.waiting) expect(f).toContain("◆ " + t.id);
});

test("the real Orbit tab's spinner turns while tasks stay put", async () => {
  const { model, frame, t } = await start(loadDemo, 130, 36);
  model.openOrbit();
  const mark = () => /([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) T4/.exec(frame())?.[1];
  const seen = new Set<string>();
  for (let i = 0; i < 12; i++) {
    await Bun.sleep(90);
    await t.renderOnce();
    seen.add(mark() ?? "none");
  }
  expect(seen.has("none")).toBe(false);
  expect(seen.size).toBeGreaterThan(1);
});

test("the card is two rows with no ask, three with one, and the rings get the row", async () => {
  const { model, press, frame } = await start(loadDemo, 130, 36);
  model.openOrbit();
  const g = model.taskGroups();
  const asked = g.waiting.find((t) => t.status === "needs-you")!;
  const plain = g.running.find((t) => t.status === "working")!;
  const at = async (id: string) => {
    model.selectTask(id);
    await press("x");
    const ls = frame().split("\n");
    return { ls, row: ls.findIndex((l) => l.startsWith(" " + id + "  ")) };
  };
  const a = await at(asked.id),
    p = await at(plain.id);
  expect(a.row).toBeGreaterThan(0);
  expect(a.ls[a.row + 2]).toMatch(/^ ◆ \S/);
  expect(a.ls[a.row + 3]).toMatch(/^ ◆ 2 needs you/);
  // No ask: the counts line follows the stage line, and the card starts a row lower, which the rings took.
  expect(p.ls[p.row + 1]).toMatch(/^ \w+( · [\w-]+)? · \d+m/);
  expect(p.ls[p.row + 2]).toMatch(/^ ◆ 2 needs you/);
  expect(p.row).toBe(a.row + 1);
});

test("opening Orbit with a queued task selected picks the first task on the rings, and h/j/k/l never reach a queued one", async () => {
  const { model, press, frame } = await start(loadDemo, 130, 36);
  const queued = model.taskGroups().queued;
  expect(queued.length).toBeGreaterThan(0);
  model.selectTask(queued[0]!.id);
  model.openOrbit();
  await press("x");
  const drawn = [...model.taskGroups().waiting, ...model.taskGroups().running].map((t) => t.id);
  const card = () => model.taskGroups() && /^ (T\d+) {2}\S/m.exec(frame())?.[1];
  expect(queued.some((q) => q.id === card())).toBe(false);
  expect(drawn).toContain(card()!);
  for (const key of ["h", "j", "k", "l", "j", "j", "l", "l", "k", "h"]) {
    await press(key);
    expect(queued.some((q) => q.id === card())).toBe(false);
    expect(drawn).toContain(card()!);
  }
});

test("the heavy demo at 130x36 shows every waiting and running task's mark and ID whole", () => {
  setFallbackLifecycle(writtenStages);
  const m = createModel({ planning: false });
  loadHeavyDemo(m);
  const g = m.taskGroups();
  const f = text(
    orbitRows({
      size: { cols: 130, rows: 36 - 5 },
      groups: g,
      now: Date.now(),
      drift: Date.now(),
      doneAt: () => undefined,
    })!,
  );
  for (const t of [...g.waiting, ...g.running]) expect(f).toMatch(new RegExp(`[▸◆■] ${t.id}(?!\\d)`));
});

test("the real Orbit tab at 130x36 on the heavy demo shows every waiting and running ID whole, selected or not", async () => {
  const { model, press, frame } = await start(loadHeavyDemo, 130, 36);
  model.openOrbit();
  await press("x");
  const g = model.taskGroups();
  const seen = (f: string) => {
    for (const t of [...g.waiting, ...g.running]) expect(f).toMatch(new RegExp(`[▸◆■⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] ${t.id}(?!\\d)`));
  };
  seen(frame());
  for (const t of [...g.waiting, ...g.running]) {
    model.selectTask(t.id);
    await press("x");
    seen(frame());
  }
});

// Moving by position.
const spotsOf = (g: Groups, over: Partial<FrameInput> = {}) => {
  const spots: OrbitSpot[] = [];
  orbitRows(
    { size: { cols: 90, rows: 30 }, groups: g, now: 1_000_000, drift: 1_000_000, doneAt: () => undefined, ...over },
    spots,
  );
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
  const g = groups({
    waiting: [ringTasks()[0]!, ringTasks()[3]!],
    running: [ringTasks()[1]!, ringTasks()[2]!, ringTasks()[4]!],
  });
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
  const from = { id: "X", row: 10, col: 20 };
  const spots = [from, { id: "near-off", row: 2, col: 24 }, { id: "straight", row: 10, col: 34 }];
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

test("the rings are ovals: the outer ring is wider than a round one and leaves the labels their room", () => {
  const size = { cols: 170, rows: 45 };
  const rings = ringsFor(size, fiveStages, 26);
  const outer = rings[rings.length - 1]!;
  const cols = (r: typeof outer) => {
    const xs = plotRing(r).map((d) => d.x);
    return (Math.max(...xs) - Math.min(...xs)) / 2;
  };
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

test("the outer ring grows with the room: 15+ columns over round at 130x36, queued or not", () => {
  const size = { cols: 130, rows: 36 };
  const roundHalf = halfWidth(ringsFor(size, fiveStages, size.cols).at(-1)!);
  const half = (g: Groups) => halfWidth(ringsFor(size, fiveStages, reserveFor(g)).at(-1)!);
  expect(half(crowded(queuedTasks(4))) - roundHalf).toBeGreaterThanOrEqual(15);
  expect(half(crowded(queuedTasks(4)))).toBe(half(crowded([])));
});

for (const size of [
  { cols: 130, rows: 36 },
  { cols: 170, rows: 45 },
]) {
  test(`at ${size.cols}x${size.rows} with tasks queued nothing queued shows and nothing draws past the last column`, () => {
    const rows = frameOf(crowded(queuedTasks(4)), { size });
    const ls = lines(rows);
    for (const l of ls) expect(Bun.stringWidth(l)).toBeLessThanOrEqual(size.cols);
    for (const t of crowd) expect(ls.join("\n")).toContain(t.id);
    queuedFree(rows);
  });
}

test("two-cell icons show on the rings, under them and in the counts, and every row keeps its width", async () => {
  setIcons({ needsYou: "🔔", blocked: "⛔", working: "🚧", done: "✅" });
  try {
    for (const [width, height] of [
      [100, 40],
      [130, 36],
    ] as const) {
      const { model, press, frame } = await start(loadDemo, width, height);
      model.openOrbit();
      await press("l");
      const f = frame();
      expect(f).toContain("🔔 T3");
      expect(f).toContain("⛔ T6");
      expect(f).toMatch(/🔔 \d needs you · ⛔ 1 blocked/);
      expect(f).not.toMatch(/[◆■]/);
      for (const row of f.split("\n")) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(width);
    }
    const task = (id: string, status: Task["status"]): Task => ({
      id,
      title: id,
      stage: "build",
      status,
      owned: [],
      stepAt: 0,
    });
    const groups: Groups = {
      waiting: [task("T1", "needs-you")],
      running: [task("T2", "working")],
      queued: [],
      finished: [],
    };
    for (let now = 0; now < 3_600_000; now += 60_000) {
      const rows = orbitRows({
        size: { cols: 80, rows: 30 },
        groups,
        selected: "T1",
        now,
        drift: now,
        doneAt: () => undefined,
      })!;
      for (const row of rows) expect(Bun.stringWidth(row.map((r) => r.text).join(""))).toBe(80);
      const text = rows.map((r) => r.map((x) => x.text).join("")).join("\n");
      expect(text).toContain("🔔 T1");
      expect(text).toContain("🚧 T2");
    }
  } finally {
    setIcons();
  }
});

// Several lifecycles (ADR 0054).
const plain = [stage("spec", "spec"), stage("build", "build"), stage("merge", "merge")];
const secure = [stage("spec", "spec"), stage("build", "build"), stage("security", "review"), stage("merge", "merge")];
const audited = [stage("spec", "spec"), stage("build", "build"), stage("audit", "review"), stage("merge", "merge")];
const named = ["complex", "standard", "secure"].map((name) => ({ name, when: "x" }));
const ringNames = (g: Groups, stages = plain) => ringStages(stages, [...g.waiting, ...g.running]).map((s) => s.name);

test("a kind the default lacks gets one ring while a live task's lifecycle has it, before the first later kind", () => {
  expect(ringNames(groups())).toEqual(["spec", "build", "merge"]);
  // Still in build: its lifecycle has the kind, so the ring is there. Two names for one kind share it.
  const g = groups({
    running: [task("A", { lifecycle: secure })],
    waiting: [task("B", { lifecycle: audited, status: "needs-you" })],
  });
  expect(ringNames(g)).toEqual(["spec", "build", "review", "merge"]);
  expect(text(frameOf(g, { stages: plain }))).toContain("review");
  // Queued and finished tasks don't keep it.
  const gone = groups({
    queued: [task("A", { lifecycle: secure, status: "queued" })],
    finished: [task("B", { lifecycle: audited, status: "done" })],
  });
  expect(ringNames(gone)).toEqual(["spec", "build", "merge"]);
  expect(text(frameOf(gone, { stages: plain }))).not.toContain("review");
  // Two added kinds, each in its place. A report goes before the build.
  expect(ringNames(groups({ running: [task("C", { lifecycle: fiveStages })] }))).toEqual([
    "spec",
    "report",
    "build",
    "review",
    "merge",
  ]);
  // The default's own stages keep their rings and order, whatever a task's are called.
  expect(ringNames(g, fiveStages)).toEqual(fiveStages.map((s: { name: string }) => s.name));
});

test("a task sits on a ring of its saved stage's kind, not on a same-named stage of another kind", () => {
  const ringsOf = (defaults: typeof plain, t: Task) => ringsFor({ cols: 130, rows: 36 }, ringStages(defaults, [t]), 26);
  const on = (defaults: typeof plain, t: Task) => {
    const { name, kind } = ringOf(t, ringsOf(defaults, t))!;
    return { name, kind };
  };
  // The default's "security" is a report, and the task's is a review.
  const report = [stage("spec", "spec"), stage("security", "report"), stage("build", "build"), stage("merge", "merge")];
  expect(on(report, task("A", { stage: "review", step: "security", lifecycle: secure }))).toEqual({
    name: "review",
    kind: "review",
  });
  // Its step still names the review once it's at merge.
  expect(on(report, task("A", { stage: "merge", step: "security", lifecycle: secure }))).toEqual({
    name: "merge",
    kind: "merge",
  });
  // Its build stage has another name, and the default's report is called build.
  const oddBuild = [stage("spec", "spec"), stage("build", "report"), stage("code", "build"), stage("merge", "merge")];
  expect(on(oddBuild, task("A", { stage: "build", step: "build", lifecycle: plain }))).toEqual({
    name: "code",
    kind: "build",
  });
  // Its own report shares a name with the coarse stage.
  const oddReview = [
    stage("spec", "spec"),
    stage("review", "report"),
    stage("build", "build"),
    stage("audit", "review"),
    stage("merge", "merge"),
  ];
  expect(on(fiveStages, task("A", { stage: "review", lifecycle: oddReview }))).toEqual({
    name: "review",
    kind: "review",
  });
  // Same name and kind: its own ring, not the first of the kind.
  expect(on(fiveStages, task("A", { stage: "build", step: "design", lifecycle: fiveStages }))).toEqual({
    name: "design",
    kind: "report",
  });
});

test("an added ring that doesn't fit brings up the notice", () => {
  const size = { cols: 78, rows: 12 };
  const at = (t: Task) =>
    orbitRows({ size, groups: groups({ running: [t] }), now: 0, drift: 0, doneAt: () => undefined, stages: plain });
  expect(at(task("A", { lifecycle: plain }))).toBeDefined();
  expect(at(task("A", { lifecycle: secure }))).toBeUndefined();
});

test("the bottom line ends with the lifecycles' names, cut to what the counts leave", () => {
  const g = groups({ waiting: [task("T3", { status: "needs-you" }), task("T4", { status: "blocked" })] });
  const line = (width: number, of = g) =>
    bottomLine(of, named, "standard", width)
      .map((p) => p.text)
      .join("");
  const all = "standard (default) · complex · secure";
  expect(line(100)).toBe("◆ 1 needs you · ■ 1 blocked" + " ".repeat(100 - 27 - all.length) + all);
  expect(line(80, groups())).toBe(all.padStart(80));
  expect(bottomLine(g, named, "standard", 100).at(-1)!.fg).toBe(colour.dim);
  for (let width = 1; width <= 100; width++) {
    const counts = orbitCounts(g, width)
      .map((p) => p.text)
      .join("");
    const full = line(width);
    expect(Bun.stringWidth(full)).toBeLessThanOrEqual(width);
    expect(full.startsWith(counts)).toBe(true);
    const names = full.slice(counts.length);
    if (!names) continue;
    expect(names).toStartWith("  ");
    expect(names.endsWith("…") || names.endsWith(all)).toBe(true);
    expect(Bun.stringWidth(full)).toBe(width);
  }
  // No lifecycles: only the counts.
  expect(bottomLine(g, undefined, undefined, 100)).toEqual(orbitCounts(g, 100));
});

test("the Orbit tab names the selected task's lifecycle and every loaded one, only in a repo with lifecycles:", async () => {
  setFallbackLifecycle(plain, "standard");
  const now = Date.now();
  const t4 = task("T4", { lifecycleName: "secure", lifecycle: secure, stepAt: now - 4 * 60_000 - 30_000 });
  const draw = async (g: Groups, lifecycles?: typeof named, width = 100) => {
    const t = await testRender(
      () => (
        <OrbitView
          groups={g}
          selected="T4"
          asks={{}}
          lifecycles={lifecycles}
          tick={0}
          width={width}
          height={34}
          doneAt={() => undefined}
        />
      ),
      { width, height: 34 },
    );
    open.push(t);
    await t.renderOnce();
    await t.renderOnce();
    return t
      .captureCharFrame()
      .trimEnd()
      .split("\n")
      .slice(-2)
      .map((l) => l.trimEnd());
  };
  const g = groups({ running: [t4] });
  const all = "standard (default) · complex · secure";
  expect(await draw(g, named)).toEqual(["secure · build · 4m", all.padStart(100)]);
  expect((await draw(groups({ running: [{ ...t4, step: "implement" }] }), named))[0]).toBe(
    "secure · build · implement · 4m",
  );
  // Saved with no name, and a repo without lifecycles:.
  expect((await draw(groups({ running: [{ ...t4, lifecycleName: undefined }] }), named))[0]).toBe("build · 4m");
  expect((await draw(g)).at(-1)).toBe("build · 4m");
  // Nothing started, and too narrow for the names.
  expect((await draw(groups(), named)).at(-1)).toBe(all.padStart(100));
  const waiting = groups({ waiting: [task("T9", { status: "needs-you" })], running: [t4] });
  expect((await draw(waiting, named, 60)).at(-1)).toMatch(/^◆ 1 needs you {2,}standard \(default\)/);
  expect((await draw(waiting, named, 48)).at(-1)).toMatch(/^◆ 1 needs you {2}standard \(default\).*…$/);
});
