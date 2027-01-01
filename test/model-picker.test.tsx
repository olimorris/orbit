import { afterEach, expect, test } from "bun:test";
import { testRender as render } from "@opentui/solid";
import { useMode } from "../src/tui/theme.ts";
import { App, slashMatches } from "../src/tui/app.tsx";
import { createModel, SLASH_COMMANDS } from "../src/tui/model.ts";
import type { PickerState, Pick } from "../src/tui/windows/picker-state.ts";

const open: { renderer: { destroy(): void } }[] = [];
const testRender: typeof render = async (...args) => {
  const t = await render(...args);
  open.push(t);
  return t;
};
afterEach(() => {
  for (const t of open.splice(0)) t.renderer.destroy();
});

const efforts = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
];
const many = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ value: `m${i + 1}`, name: `m${i + 1}`, desc: `Model number ${i + 1}` }));
const state = (
  view: "agents" | "models" = "models",
  models = [
    { value: "opus", name: "opus", desc: "Most capable" },
    { value: "sonnet", name: "sonnet", desc: "Fast and capable" },
  ],
  running = "opus",
): PickerState => ({
  view,
  agent: "claude",
  running: { agent: "claude", model: running, effort: "medium" },
  efforts: {},
  groups: [
    { agent: "claude", label: "Claude", state: "ready", effort: "medium", efforts, models },
    { agent: "codex", label: "Codex", state: "checking", models: [], efforts: [] },
    {
      agent: "gemini",
      label: "Gemini",
      state: "unavailable",
      reason: "Gemini can't be kept in bounds, so it can't run the orchestrator.",
      models: [],
      efforts: [],
    },
  ],
});

async function setup(picker = state(), size = { width: 100, height: 30 }) {
  useMode("dark");
  const model = createModel();
  const picks: Pick[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onPick={(p) => picks.push(p)} />,
    size,
  );
  model.openModelPicker(picker);
  await Bun.sleep(10);
  await t.renderOnce();
  const frame = async () => {
    await Bun.sleep(60);
    await t.renderOnce();
    return t.captureCharFrame();
  };
  return { model, picks, frame, ...t };
}

test("the models view draws its heading, rows, ✓ after the name, cursor, effort line and footer", async () => {
  const t = await setup();
  const f = await t.frame();
  expect(f).toContain("Select model");
  expect(f).toContain("Pick the orchestrator's model on Claude for this session.");
  expect(f).toMatch(/❯ 1\. opus ✓ +Most capable[^\n]*\n[^\n]*2\. sonnet +Fast and capable/);
  expect(f).toContain("◐ Medium effort (default) tab to adjust");
  expect(f).toContain("↑/↓ navigate · enter use · tab effort · ← agents · esc close");
});

test("the agents view lists every agent, with checking… and the reason it can't run", async () => {
  const t = await setup(state("agents"));
  const f = await t.frame();
  expect(f).toContain("Select agent");
  expect(f).toMatch(/❯ 1\. Claude ✓ +2 models/);
  expect(f).toMatch(/2\. Codex +checking…/);
  expect(f).toMatch(/3\. Gemini +Gemini can't be kept in bounds/);
  expect(f).toContain("→/enter models");
  // The effort line is for the models view.
  expect(f).not.toContain("effort (default)");
});

test("→ and enter open an agent's models, ← goes back to that agent, and a checking agent can't be opened", async () => {
  const t = await setup(state("agents"));
  t.mockInput.pressArrow("down");
  t.mockInput.pressArrow("right");
  expect(await t.frame()).toContain("Select agent");
  t.mockInput.pressEnter();
  expect(await t.frame()).toContain("Select agent");
  t.mockInput.pressArrow("down");
  t.mockInput.pressArrow("right");
  expect(await t.frame()).toContain("Select agent");
  t.mockInput.pressArrow("up");
  t.mockInput.pressArrow("up");
  t.mockInput.pressArrow("right");
  expect(await t.frame()).toContain("Select model");
  t.mockInput.pressArrow("down");
  t.mockInput.pressArrow("left");
  const f = await t.frame();
  expect(f).toContain("Select agent");
  expect(f).toMatch(/❯ 1\. Claude/);
  t.mockInput.pressEnter();
  expect(await t.frame()).toContain("Select model");
});

test("↑/↓ move over the models, 1-9 jump, and tab cycles the effort", async () => {
  const t = await setup();
  t.mockInput.pressArrow("down");
  expect(await t.frame()).toMatch(/❯ 2\. sonnet/);
  t.mockInput.pressArrow("down");
  expect(await t.frame()).toMatch(/❯ 2\. sonnet/);
  t.mockInput.pressTab();
  // Medium is what runs now, so only it says (default).
  expect(await t.frame()).toContain("● High effort tab to adjust");
  t.mockInput.pressTab();
  expect(await t.frame()).toContain("○ Low effort tab to adjust");
  t.mockInput.pressKey("1");
  expect(await t.frame()).toMatch(/❯ 1\. opus/);
});

test("shift+tab cycles the effort back and doesn't switch tabs", async () => {
  const t = await setup();
  t.mockInput.pressTab({ shift: true });
  expect(await t.frame()).toContain("○ Low effort tab to adjust");
  expect(t.model.state.screen).toBe("chat");
  expect(t.model.state.modelPicker).toBeDefined();
});

test("an agent's rows arrive when its probe answers", async () => {
  const t = await setup(state("agents"));
  t.model.setModelGroup("codex", { state: "ready", models: many(3), efforts, effort: "high" });
  expect(await t.frame()).toMatch(/2\. Codex +3 models/);
  t.mockInput.pressKey("2");
  t.mockInput.pressArrow("right");
  const f = await t.frame();
  expect(f).toMatch(/❯ 1\. m1/);
  expect(f).toContain("● High effort tab to adjust");
});

test("enter on a model applies agent, model and effort and closes the picker, esc closes it with no pick", async () => {
  const t = await setup();
  t.mockInput.pressArrow("down");
  t.mockInput.pressTab();
  await t.frame();
  t.mockInput.pressEnter();
  await t.frame();
  expect(t.picks).toEqual([{ agent: "claude", model: "sonnet", effort: "high" }]);
  expect(t.model.state.modelPicker).toBeUndefined();

  t.model.openModelPicker(state());
  await t.frame();
  t.mockInput.pressEscape();
  await t.frame();
  expect(t.model.state.modelPicker).toBeUndefined();
  expect(t.picks).toHaveLength(1);
});

test("the models view shows the main models and More models; enter on it unfolds the rest", async () => {
  const t = await setup(state("models", many(9), "m1"));
  let f = await t.frame();
  expect(f).toMatch(/5\. m5/);
  expect(f).not.toMatch(/6\. m6/);
  expect(f).toMatch(/6\. More models +4 more/);
  t.mockInput.pressKey("6");
  t.mockInput.pressEnter();
  f = await t.frame();
  expect(f).not.toContain("More models");
  // The cursor moves to the first model that was hidden.
  expect(f).toMatch(/❯ 6\. m6/);
  expect(f).toMatch(/9\. m9/);
  expect(t.picks).toEqual([]);
});

test("the running model shows even when it isn't a main one", async () => {
  const t = await setup(state("models", many(9), "m8"));
  const f = await t.frame();
  expect(f).toMatch(/❯ 6\. m8 ✓/);
  expect(f).toMatch(/7\. More models +3 more/);
  expect(f).not.toMatch(/m6\b/);
});

for (const size of [
  { width: 80, height: 24 },
  { width: 130, height: 36 },
]) {
  for (const view of ["models", "agents"] as const) {
    test(`at ${size.width}x${size.height} the ${view} view stays on screen, keeps the cursor in view, and nothing shows through`, async () => {
      // 40 models, all unfolded; and for the agents view, 40 agents.
      const picker = state("models", many(40), "m1");
      picker.more = true;
      if (view === "agents") {
        picker.view = "agents";
        picker.groups = Array.from({ length: 40 }, (_, i) => ({
          agent: `a${i + 1}`,
          label: `Agent ${i + 1}`,
          state: "ready" as const,
          efforts: [],
          models: many(2),
        }));
        picker.agent = "a1";
      }
      const t = await setup(picker, size);
      // Chat text that must not show through the panel.
      for (let i = 0; i < 40; i++) t.model.say("CHATTEXT ".repeat(12));
      await t.frame();
      const check = (cursor: number) => {
        const lines = t.captureCharFrame().replace(/\n$/, "").split("\n");
        expect(lines).toHaveLength(size.height);
        const top = lines.findIndex((l) => l.includes(view === "models" ? "Select model" : "Select agent")) - 1;
        const bottom = lines.findIndex((l) => l.includes("esc close"));
        // The border's bottom is the line under the footer, and it's on screen.
        expect(top).toBeGreaterThanOrEqual(0);
        expect(bottom).toBeGreaterThan(top);
        expect(lines[bottom + 1]).toMatch(/└─+┘/);
        expect(lines.findIndex((l) => new RegExp(`❯ +${cursor}\\.`).test(l))).toBeGreaterThan(top);
        if (view === "models") expect(lines.slice(top, bottom + 2).join("\n")).toContain("effort");
        // No chat text inside the panel's width and height.
        const left = lines[top]!.indexOf("┌");
        const right = lines[top]!.lastIndexOf("┐");
        for (const l of lines.slice(top, bottom + 2)) expect(l.slice(left, right + 1)).not.toContain("CHATTEXT");
        for (const l of lines.slice(top, bottom + 2)) expect(l.slice(left + 1, right).includes("TEXT")).toBe(false);
      };
      check(1);
      for (let i = 2; i <= 40; i++) {
        t.mockInput.pressArrow("down");
        if (i % 7 === 0 || i === 40) {
          await t.frame();
          check(i);
        }
      }
      await t.frame();
      check(40);
      for (let i = 39; i >= 1; i--) t.mockInput.pressArrow("up");
      await t.frame();
      check(1);
    });
  }
}

test("typing while the picker is open doesn't reach the input", async () => {
  const t = await setup();
  await t.mockInput.typeText("hello");
  t.mockInput.pressEscape();
  await t.frame();
  expect(t.model.state.modelPicker).toBeUndefined();
  const f = await t.frame();
  expect(f).not.toContain("hello");
});

test("/model is Orbit's own: it's in the menu once, and an agent's /model is dropped", () => {
  const model = createModel();
  model.setCommands([
    { name: "model", desc: "the agent's own" },
    { name: "compact", desc: "squash" },
  ]);
  expect(model.state.commands.map((c) => c.name)).toEqual(["compact"]);
  expect(SLASH_COMMANDS.some((c) => c.name === "model")).toBe(true);
  const shown = slashMatches("/model", model.state.commands);
  expect(shown).toHaveLength(1);
  expect(shown[0]).toMatchObject({ name: "model", desc: "pick the orchestrator's model and effort" });
  expect(shown[0]!.agent).toBeUndefined();
  // /agents is Orbit's own too.
  model.setCommands([{ name: "agents", desc: "the agent's own" }]);
  expect(model.state.commands).toEqual([]);
  expect(slashMatches("/agents", model.state.commands)).toMatchObject([
    { name: "agents", desc: "pick the orchestrator's agent" },
  ]);
});

test("typing /model opens the command, not a message to the agent", async () => {
  const model = createModel();
  model.setCommands([{ name: "model", desc: "the agent's own" }]);
  const sent: string[] = [],
    commands: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={(x) => sent.push(x)} onCommand={(n) => commands.push(n)} onQuit={() => {}} />,
    { width: 100, height: 30 },
  );
  await t.renderOnce();
  await t.mockInput.typeText("/model");
  t.mockInput.pressEnter();
  await Bun.sleep(20);
  expect(commands).toEqual(["model"]);
  expect(sent).toEqual([]);
});

/** A task's picker: a worker on claude/opus, and a reviewer on codex, whose next session is a pick. */
const taskState = (): PickerState => {
  const base = state();
  return {
    ...base,
    view: "seats",
    groups: base.groups
      .map((g) =>
        g.agent === "codex" ? { ...g, state: "ready" as const, models: [{ value: "gpt-5", name: "GPT-5" }] } : g,
      )
      .concat({
        agent: "antigravity",
        label: "Antigravity",
        state: "ready",
        models: [{ value: "pro", name: "Pro" }],
        efforts: [],
      }),
    task: {
      id: "T4",
      at: 0,
      seats: [
        {
          key: "build",
          name: "Worker",
          who: "the worker",
          running: { agent: "claude", model: "opus", effort: "medium" },
          own: {
            antigravity: {
              agent: "antigravity",
              label: "Antigravity",
              state: "unavailable",
              reason: "Antigravity can only review",
              models: [],
              efforts: [],
            },
          },
        },
        {
          key: "review claude/opus",
          name: "Reviewer claude/opus",
          who: "reviewer claude/opus",
          running: { agent: "codex", model: "gpt-5" },
          next: { agent: "claude", model: "sonnet", effort: "high" },
          own: {},
        },
      ],
    },
  };
};

test("a task's picker lists its workers and reviewers with what each runs, and leads to models and agents that name the one chosen", async () => {
  const t = await setup(taskState());
  let f = await t.frame();
  expect(f).toContain("Select worker or reviewer");
  expect(f).toContain("Change what one runs, for T4 only.");
  expect(f).toMatch(/❯ 1\. Worker +claude\/opus at medium effort/);
  expect(f).toMatch(/2\. Reviewer claude\/opus +codex\/gpt-5, then claude\/sonnet at high effort/);
  t.mockInput.pressEnter();
  f = await t.frame();
  expect(f).toContain("Pick a Claude model for the worker, on T4 only.");
  expect(f).toMatch(/❯ 1\. opus ✓/);
  expect(f).not.toContain("orchestrator's model");
  t.mockInput.pressArrow("left");
  f = await t.frame();
  expect(f).toContain("Pick an agent for the worker, on T4 only.");
  expect(f).toMatch(/4\. Antigravity +Antigravity can only review/);
  // Its guard doesn't cover a worker, so it can't be opened.
  t.mockInput.pressKey("4");
  t.mockInput.pressEnter();
  expect(await t.frame()).toContain("Select agent");
  t.mockInput.pressArrow("left");
  expect(await t.frame()).toContain("Select worker or reviewer");
  // A reviewer can use it.
  t.mockInput.pressArrow("down");
  t.mockInput.pressArrow("right");
  expect(await t.frame()).toContain("Pick a Codex model for reviewer claude/opus, on T4 only.");
  t.mockInput.pressArrow("left");
  t.mockInput.pressKey("4");
  t.mockInput.pressArrow("right");
  expect(await t.frame()).toContain("Pick an Antigravity model for reviewer claude/opus, on T4 only.");
  t.mockInput.pressEnter();
  await t.frame();
  expect(t.picks).toEqual([{ agent: "antigravity", model: "pro", seat: { task: "T4", key: "review claude/opus" } }]);
  expect(t.model.state.modelPicker).toBeUndefined();
});

test("esc closes a task's picker from any view with no pick, and tab sets the effort", async () => {
  for (const presses of [0, 1, 2]) {
    const t = await setup(taskState());
    if (presses) t.mockInput.pressEnter();
    if (presses > 1) t.mockInput.pressArrow("left");
    await t.frame();
    t.mockInput.pressEscape();
    await t.frame();
    expect(t.model.state.modelPicker).toBeUndefined();
    expect(t.picks).toEqual([]);
  }
  const t = await setup(taskState());
  t.mockInput.pressEnter();
  t.mockInput.pressTab();
  t.mockInput.pressEnter();
  await t.frame();
  expect(t.picks).toEqual([{ agent: "claude", model: "opus", effort: "high", seat: { task: "T4", key: "build" } }]);
});

test("choosing another worker or reviewer keeps nothing of the one before: not its model, its effort or the effort you tabbed", async () => {
  const s = taskState();
  // The same agent, with no model or effort of its own.
  s.task!.seats.push({
    key: "review claude",
    name: "Reviewer claude",
    who: "reviewer claude",
    running: { agent: "claude" },
    own: {},
  });
  const t = await setup(s);
  const p = () => JSON.parse(JSON.stringify(t.model.state.modelPicker!)) as PickerState;
  t.mockInput.pressEnter();
  t.mockInput.pressTab();
  await t.frame();
  expect(p()).toMatchObject({
    running: { agent: "claude", model: "opus", effort: "medium" },
    efforts: { claude: "high" },
  });
  t.mockInput.pressArrow("left");
  t.mockInput.pressArrow("left");
  t.mockInput.pressKey("3");
  t.mockInput.pressEnter();
  const f = await t.frame();
  expect(p().running).toEqual({ agent: "claude" });
  expect(p().efforts).toEqual({});
  expect(f).toContain("for reviewer claude, on T4 only.");
  expect(f).not.toContain("✓");
  // Going back, the worker is as it was, with no tabbed effort.
  t.mockInput.pressArrow("left");
  t.mockInput.pressArrow("left");
  t.mockInput.pressKey("1");
  t.mockInput.pressEnter();
  await t.frame();
  expect(p()).toMatchObject({
    running: { agent: "claude", model: "opus", effort: "medium" },
    efforts: { claude: "medium" },
  });
  expect(p().task!.seats.map((x) => x.running)).toEqual(
    taskState()
      .task!.seats.map((x) => x.running)
      .concat({ agent: "claude" }),
  );
});

test("a worker's models view says its agent is checking, or why it can't list any", async () => {
  const s = taskState();
  s.groups = s.groups.map((g) => (g.agent === "codex" ? { ...g, state: "checking" as const, models: [] } : g));
  s.task!.at = 1;
  const t = await setup(s);
  t.mockInput.pressEnter();
  expect(await t.frame()).toContain("checking…");
  t.model.setModelGroup("codex", { state: "unavailable", reason: "not logged in" });
  expect(await t.frame()).toContain("not logged in");
});

test("/model in a thread asks for that task's picker, and m does nothing and isn't listed under ?", async () => {
  useMode("dark");
  const model = createModel();
  const asked: string[] = [];
  model.setTasks([{ id: "T1", title: "Add a", stage: "build", status: "working", owned: [] }]);
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onChangeModel={(id) => asked.push(id)} />,
    { width: 100, height: 30 },
  );
  const frame = async () => {
    await Bun.sleep(60);
    await t.renderOnce();
    return t.captureCharFrame();
  };
  await frame();
  model.openThread("T1");
  await frame();
  t.mockInput.pressKey("m");
  await frame();
  expect(asked).toEqual([]);
  expect(model.typing()).toBe(false);
  t.mockInput.pressKey("/");
  await frame();
  await t.mockInput.typeText("model");
  t.mockInput.pressEnter();
  await frame();
  expect(asked).toEqual(["T1"]);
  // The line it answers with when nothing is open.
  model.setHint("No worker or reviewer on T1 has work left");
  expect(await frame()).toContain("No worker or reviewer on T1 has work left");
  t.mockInput.pressKey("?");
  const keyList = await frame();
  expect(keyList).toContain("any key closes this");
  expect(keyList).not.toContain("change a model");
});
