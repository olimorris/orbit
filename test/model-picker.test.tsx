import { afterEach, expect, test } from "bun:test";
import { testRender as render } from "@opentui/solid";
import { useMode } from "../src/tui/theme.ts";
import { App, slashMatches } from "../src/tui/app.tsx";
import { createModel, SLASH_COMMANDS } from "../src/tui/model.ts";
import type { PickerState, Pick } from "../src/tui/picker.ts";

const open: { renderer: { destroy(): void } }[] = [];
const testRender: typeof render = async (...args) => { const t = await render(...args); open.push(t); return t; };
afterEach(() => { for (const t of open.splice(0)) t.renderer.destroy(); });

const efforts = [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }];
const state = (): PickerState => ({
  running: { agent: "claude", model: "opus", effort: "medium" },
  efforts: {},
  groups: [
    { agent: "claude", label: "Claude", state: "ready", effort: "medium", efforts, models: [{ value: "opus", name: "opus", desc: "Most capable" }, { value: "sonnet", name: "sonnet", desc: "Fast and capable" }] },
    { agent: "codex", label: "Codex", state: "checking", models: [], efforts: [] },
    { agent: "gemini", label: "Gemini", state: "unavailable", reason: "Gemini can't be kept in bounds, so it can't run the orchestrator.", models: [], efforts: [] },
  ],
});

async function setup(width = 100) {
  useMode("dark");
  const model = createModel();
  const picks: Pick[] = [];
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} onPick={(p) => picks.push(p)} />, { width, height: 30 });
  model.openModelPicker(state());
  model.setModelGroup("claude", {});
  await Bun.sleep(10);
  await t.renderOnce();
  const frame = async () => { await Bun.sleep(60); await t.renderOnce(); return t.captureCharFrame(); };
  return { model, picks, frame, ...t };
}

test("the picker draws its heading, groups, rows, check, cursor, effort line and footer", async () => {
  const t = await setup();
  const f = await t.frame();
  expect(f).toContain("Select model");
  expect(f).toContain("Pick the orchestrator's agent and model for this session.");
  expect(f).toMatch(/Claude[^\n]*\n[^\n]*❯ 1\. opus\s+✓\s+Most capable[^\n]*\n[^\n]*2\. sonnet\s+Fast and capable/);
  expect(f).toMatch(/Codex[^\n]*\n[^\n]*checking…/);
  expect(f).toMatch(/Gemini[^\n]*\n[^\n]*can't be kept in bounds/);
  expect(f).toContain("◐ Medium effort (default) ←/→ to adjust");
  expect(f).toContain("↑/↓ to navigate · enter to use · esc to cancel");
  expect(f).not.toMatch(/default\b.*save|save as default/i);
});

test("↑/↓ move the cursor over the rows that can be picked, and ←/→ change the effort", async () => {
  const t = await setup();
  t.mockInput.pressArrow("down");
  let f = await t.frame();
  expect(f).toMatch(/❯ 2\. sonnet/);
  t.mockInput.pressArrow("down");
  expect(await t.frame()).toMatch(/❯ 2\. sonnet/);
  t.mockInput.pressArrow("right");
  f = await t.frame();
  // Medium is what runs now, so only it says (default).
  expect(f).toContain("● High effort ←/→ to adjust");
  t.mockInput.pressArrow("left");
  t.mockInput.pressArrow("left");
  expect(await t.frame()).toContain("○ Low effort ←/→ to adjust");
  t.mockInput.pressArrow("up");
  expect(await t.frame()).toMatch(/❯ 1\. opus/);
});

test("a group's rows arrive when its probe answers, and numbering carries on across groups", async () => {
  const t = await setup();
  t.model.setModelGroup("codex", { state: "ready", models: [{ value: "gpt-5", name: "gpt-5", desc: "Frontier" }], efforts, effort: "high" });
  const f = await t.frame();
  expect(f).toMatch(/Codex[^\n]*\n[^\n]*3\. gpt-5\s+Frontier/);
  t.mockInput.pressKey("3");
  expect(await t.frame()).toContain("● High effort ←/→ to adjust");
});

test("enter applies the pick and closes the picker, esc closes it with no pick", async () => {
  const t = await setup();
  t.mockInput.pressArrow("down");
  t.mockInput.pressArrow("right");
  await t.frame();
  t.mockInput.pressEnter();
  await t.frame();
  expect(t.picks).toEqual([{ agent: "claude", model: "sonnet", effort: "high" }]);
  expect(t.model.state.modelPicker).toBeUndefined();

  t.model.openModelPicker(state());
  t.model.setModelGroup("claude", {});
  await t.frame();
  t.mockInput.pressEscape();
  await t.frame();
  expect(t.model.state.modelPicker).toBeUndefined();
  expect(t.picks).toHaveLength(1);
});

test("typing while the picker is open doesn't reach the input", async () => {
  const t = await setup();
  await t.mockInput.typeText("hello");
  t.mockInput.pressEscape();
  await t.frame();
  expect(t.model.state.modelPicker).toBeUndefined();
  const f = await t.frame();
  expect(f).not.toContain("hello");
});

test("/model is Ratchet's own: it's in the menu once, and an agent's /model is dropped", () => {
  const model = createModel();
  model.setCommands([{ name: "model", desc: "the agent's own" }, { name: "compact", desc: "squash" }]);
  expect(model.state.commands.map((c) => c.name)).toEqual(["compact"]);
  expect(SLASH_COMMANDS.some((c) => c.name === "model")).toBe(true);
  const shown = slashMatches("/model", model.state.commands);
  expect(shown).toHaveLength(1);
  expect(shown[0]).toMatchObject({ name: "model", desc: "pick the orchestrator's agent, model and effort" });
  expect(shown[0]!.agent).toBeUndefined();
});

test("typing /model opens the command, not a message to the agent", async () => {
  const model = createModel();
  model.setCommands([{ name: "model", desc: "the agent's own" }]);
  const sent: string[] = [], commands: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onCommand={(n) => commands.push(n)} onQuit={() => {}} />, { width: 100, height: 30 });
  await t.renderOnce();
  await t.mockInput.typeText("/model");
  t.mockInput.pressEnter();
  await Bun.sleep(20);
  expect(commands).toEqual(["model"]);
  expect(sent).toEqual([]);
});
