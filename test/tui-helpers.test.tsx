// Running helpers on screen: their group in the tasks list, or their lines in the chat where the list isn't shown.
import { RGBA } from "@opentui/core";
import { expect, test } from "bun:test";
import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { App } from "../src/tui/app.tsx";
import { helperTick, helperTickRunning } from "../src/tui/lines.tsx";
import { createModel, type State, type Task } from "../src/tui/model.ts";
import { Rail, type Groups } from "../src/tui/rail.tsx";
import { colour, stageColour } from "../src/tui/theme.ts";
import { helperText } from "../src/tui/tools.ts";
import { closeRenders, darkTerminal, settle, setup, still, testRender, toTasks } from "./fixtures/tui.tsx";

closeRenders();
darkTerminal();

const helper = (id: string, title: string, seconds = 71) => ({ id, title, at: Date.now() - seconds * 1000 });
const task = (id: string, status: Task["status"]): Task => ({
  id,
  title: "Title " + id,
  stage: "build",
  status,
  owned: [],
});
const tasks = (status: Task["status"], n: number, from = 1) =>
  Array.from({ length: n }, (_, i) => task("T" + (i + from), status));

/** The list alone, 30 columns wide, with Done folded. */
async function list(height: number, groups: Partial<Groups> = {}) {
  const [held, setGroups] = createStore<Groups>({ waiting: [], running: [], queued: [], finished: [], ...groups });
  const [helpers, setHelpers] = createSignal<State["helpers"]>([]);
  const [selected, select] = createSignal<string | null>(null);
  /** Counts the list's own work: its layout and its task rows read these, and a helper's row doesn't. */
  const reads = { count: 0 };
  const counted = <T,>(value: T) => {
    reads.count++;
    return value;
  };
  const t = await testRender(
    () => (
      <box height={height} flexDirection="column">
        <Rail
          groups={counted(held)}
          helpers={helpers()}
          tasks={[]}
          asks={{}}
          selected={counted(selected())}
          showDone={false}
          width={30}
          wide={false}
          onOpen={() => {}}
        />
      </box>
    ),
    { width: 30, height },
  );
  const frame = async () => {
    await t.renderOnce();
    await t.renderOnce();
    return still(t.captureCharFrame())
      .split("\n")
      .map((l) => l.trimEnd());
  };
  return { ...t, frame, reads, setGroups, setHelpers, select };
}

test("running helpers sit under Needs you and above Running, two lines each, and go when they end", async () => {
  const t = await list(30, { waiting: tasks("needs-you", 1), running: tasks("working", 1, 2) });
  const bare = await t.frame();
  expect(bare.join("\n")).not.toContain("Helpers");
  const slow = helper("a", "Why Orbit starts slowly", 3900),
    audit = helper("b", "Audit", 3900);
  t.setHelpers([slow, audit]);
  expect((await t.frame()).slice(3, 11)).toEqual([
    "",
    "Helpers",
    "  Why Orbit starts slowly ●───",
    "  1h05m",
    "  Audit                   ●───",
    "  1h05m",
    "",
    "Running  1",
  ]);
  t.setHelpers([audit]);
  expect((await t.frame()).slice(3, 8)).toEqual(["", "Helpers", "  Audit                   ●───", "  1h05m", ""]);
  t.setHelpers([]);
  expect(await t.frame()).toEqual(bare);
});

test("with no tasks, the group starts on the first line and the list doesn't say it's empty", async () => {
  const t = await list(30);
  t.setHelpers([helper("a", "Audit", 3900)]);
  const f = await t.frame();
  expect(f.slice(0, 3)).toEqual(["Helpers", "  Audit                   ●───", "  1h05m"]);
  expect(f.join("").trim()).toEndWith("1h05m");
});

test("a helper's title is cut before its track, whatever characters it has", async () => {
  const t = await list(30);
  t.setHelpers([helper("a", "設計レビュー".repeat(8)), helper("b", "A title much too long for the list")]);
  const f = await t.frame();
  for (const at of [1, 3]) {
    expect(f[at]).toMatch(/^ {2}\S.*… +●───$/);
    expect(Bun.stringWidth(f[at]!)).toBe(30);
    expect(f[at + 1]).toBe("  1m");
  }
});

test("a helper's time is in whole minutes, rounded down, and in hours and minutes from an hour", async () => {
  const t = await list(30);
  const shown = async (seconds: number) => {
    t.setHelpers([helper("a", "Audit", seconds)]);
    return (await t.frame())[2]!.trim();
  };
  expect(await shown(0)).toBe("<1m");
  expect(await shown(50)).toBe("<1m");
  expect(await shown(60)).toBe("1m");
  expect(await shown(3 * 60 + 59)).toBe("3m");
  expect(await shown(11 * 60 + 24)).toBe("11m");
  expect(await shown(59 * 60 + 50)).toBe("59m");
  expect(await shown(3600)).toBe("1h00m");
  expect(await shown(3900)).toBe("1h05m");
});

const steps = ["●───", "─●──", "──●─", "───●", "───●", "──●─", "─●──", "●───"].map((track, i) => ({
  track,
  plan: i < 4,
}));

test("a helper's dot goes right in the plan colour and comes back dim, and only its own row is drawn again", async () => {
  expect(helperTickRunning()).toBe(false);
  const t = await list(30, { waiting: tasks("needs-you", 1), running: tasks("working", 1, 2) });
  t.setHelpers([helper("a", "One"), helper("b", "Two")]);
  await t.frame();
  const before = t.reads.count;
  expect(before).toBeGreaterThan(0);
  expect(colour.dim).not.toBe(stageColour.plan);
  const plan = String(RGBA.fromHex(stageColour.plan).toInts());
  /** What each step of the timer draws: each helper's track, and whether its dot is in the plan colour. */
  const seen = new Map<number, { track: string; plan: boolean }[]>();
  for (let i = 0; i < 400 && seen.size < 8; i++) {
    const tick = helperTick();
    await t.renderOnce();
    // The timer moved while it was drawn, so which step this is isn't known.
    if (helperTick() === tick)
      seen.set(
        tick,
        t.captureSpans().lines.flatMap(({ spans }) => {
          const dot = spans.find((s) => s.text.includes("●"));
          const text = spans.map((s) => s.text).join("");
          return dot ? [{ track: text.trimEnd().slice(-4), plan: String(dot.fg.toInts()) === plan }] : [];
        }),
      );
    await Bun.sleep(10);
  }
  // The second starts three steps on, so the two are never at the same one.
  for (let i = 0; i < 8; i++) expect(seen.get(i)).toEqual([steps[i]!, steps[(i + 3) % 8]!]);
  expect(t.reads.count).toBe(before);
});

test("when one helper ends the other's dot carries on from where it was, and the timer stops with the last", async () => {
  const t = await list(30);
  t.setHelpers([helper("a", "One"), helper("b", "Two")]);
  await t.frame();
  t.setHelpers((all) => all.slice(1));
  let tick = -1;
  while (tick !== helperTick()) {
    tick = helperTick();
    await t.renderOnce();
  }
  expect(t.captureCharFrame()).toContain(steps[(tick + 3) % 8]!.track);
  expect(helperTickRunning()).toBe(true);
  t.setHelpers([]);
  expect(helperTickRunning()).toBe(false);
});

test("Helpers show in full, and their lines come off the room Running and Queued fold into", async () => {
  // Helpers 5, then the Running and Queued headers 4 and Done's 2: 9 lines left of 20. Running takes 6, and Queued a row and its fold.
  const t = await list(20, {
    running: tasks("working", 3),
    queued: tasks("queued", 8, 20),
    finished: tasks("done", 1, 90),
  });
  t.setHelpers([helper("a", "One"), helper("b", "Two")]);
  const f = await t.frame();
  const text = f.join("\n");
  for (const row of ["  One", "  Two", "  Title T3", "  Title T20", "+ 7 more T21 T22 T23"])
    expect(text).toContain(row);
  expect(text).not.toContain("  Title T21");
  expect(f[19]).toStartWith("Done  1");
});

test("the first task scrolls into view when the helpers above it fill the list", async () => {
  const t = await list(8, { running: tasks("working", 1) });
  t.setHelpers(["1", "2", "3", "4", "5"].map((id) => helper(id, "Helper " + id)));
  expect((await t.frame()).join("\n")).not.toContain("  Title T1");
  t.select("T1");
  expect((await t.frame()).join("\n")).toContain("  Title T1");
});

for (const width of [130, 90])
  test(`a helper's row lines up with the tasks and can't be selected or opened (${width} columns)`, async () => {
    const t = await setup(width, 50);
    const s = t.model.state;
    t.model.setTasks([task("T1", "needs-you"), task("T2", "working")]);
    t.model.setHelpers([helper("h", "Look around", 3900)]);
    // The rail at 130, and the full-width list at 90.
    if (width === 90) await toTasks(t);
    await settle(t);
    const lines = still(t.captureCharFrame()).split("\n");
    const find = (text: string) => lines.findIndex((l) => l.includes(text));
    const at = find("Look around");
    expect(find("Needs you")).toBeLessThan(at);
    expect(at).toBeLessThan(find("Running  1"));
    // The title starts where task IDs do, and the track ends where theirs do.
    const row = lines.find((l) => /◆ T1 .*○/.test(l))!;
    const column = row.indexOf("T1");
    expect(lines[at]!.indexOf("Look around")).toBe(column);
    expect(lines[at]!.trimEnd()).toHaveLength(row.trimEnd().length);
    expect(lines[at]).toMatch(/Look around +●───\s*$/);
    expect(lines[at + 1]!.indexOf("1h05m")).toBe(column);
    const where = () => [s.screen, s.thread, s.selectedTask, s.listed];
    const before = where();
    for (const y of [at - 1, at, at + 1]) {
      await t.mockMouse.click(column + 2, y);
      await settle(t);
      expect(where()).toEqual(before);
    }
    if (width === 130) await toTasks(t);
    for (const [key, id] of [
      ["k", "T1"],
      ["j", "T2"],
      ["k", "T1"],
    ] as const) {
      t.mockInput.pressKey(key);
      await settle(t);
      expect(s.listed ? s.selectedTask : s.thread).toBe(id);
    }
  });

test("a helper's line in the chat cuts its title, never its time", () => {
  expect(helperText("Architecture review", "3m12s", 27)).toBe("Architecture review · 3m12s");
  expect(helperText("Architecture review", "3m12s", 26)).toBe("Architecture revi… · 3m12s");
  for (const title of ["Architecture review", "設計レビュー".repeat(4)])
    for (let w = 12; w < 100; w++) {
      expect(Bun.stringWidth(helperText(title, "3m12s", w))).toBeLessThanOrEqual(w);
      expect(helperText(title, "3m12s", w)).toEndWith(" · 3m12s");
    }
});

/** The app with one message in its chat. */
async function chatAt(width: number) {
  const model = createModel();
  model.say("Audit it");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width, height: 30 });
  /** The chat's rows, without the list's. */
  const rows = async () => {
    await settle(t);
    return still(t.captureCharFrame())
      .split("\n")
      .map((l) => l.split("│")[0]!.trimEnd());
  };
  return { ...t, model, rows };
}
const both = () => [helper("a", "Review", 3900), helper("b", "Audit", 3900)];
const LINES = ["   ●─── Review · 1h05m", "   ●─── Audit · 1h05m"];

test("in a narrow window the chat ends with a line for each running helper", async () => {
  const t = await chatAt(80);
  const bare = await t.rows();
  const helpers = both();
  t.model.setHelpers(helpers);
  const rows = await t.rows();
  const at = rows.indexOf(LINES[0]!);
  expect(rows.slice(at - 1, at + 2)).toEqual(["", ...LINES]);
  t.model.setHelpers(helpers.slice(1));
  expect((await t.rows()).filter((l) => l.includes("●"))).toEqual(LINES.slice(1));
  t.model.setHelpers([]);
  expect(await t.rows()).toEqual(bare);
});

test("beside the tasks list the chat has no helper line or blank row for one, and ctrl+r swaps the two", async () => {
  const t = await chatAt(130);
  const bare = await t.rows();
  const toggle = () => t.mockInput.pressKey("r", { ctrl: true });
  t.model.setHelpers(both());
  expect(await t.rows()).toEqual(bare);
  expect(t.captureCharFrame()).toContain("Helpers");
  toggle();
  expect((await t.rows()).filter((l) => l.includes("●"))).toEqual(LINES);
  expect(t.captureCharFrame()).not.toContain("Helpers");
  toggle();
  expect(await t.rows()).toEqual(bare);
  expect(t.captureCharFrame()).toContain("Helpers");
});
