import { afterEach, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { App } from "../src/tui/app.tsx";
import { loadHeavyDemo } from "../src/tui/demo.ts";
import { createModel, type Model } from "../src/tui/model.ts";
import { OVERLAYS, overlayId, type OverlayId } from "../src/tui/overlays.ts";
import type { PickerState } from "../src/tui/picker.ts";
import { useMode } from "../src/tui/theme.ts";
import { setFallbackLifecycle } from "../src/tui/stages.ts";

// No window runs past the terminal's last row (design-system.md, Overflow). Each overlay in the registry opens at 80x24
// and 130x50 with enough content to overflow. Its box must end on a screen row, and its footer must show.

const open: { renderer: { destroy(): void } }[] = [];
afterEach(() => { setFallbackLifecycle(defaultWorkflow.lifecycle); for (const t of open.splice(0)) t.renderer.destroy(); });

const efforts = [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }];
const models = Array.from({ length: 40 }, (_, i) => ({ value: `m${i + 1}`, name: `model-${i + 1}`, desc: `Model number ${i + 1}` }));
const picker: PickerState = { view: "models", agent: "claude", running: { agent: "claude", model: "m1", effort: "medium" }, efforts: {},
  groups: [{ agent: "claude", label: "Claude", state: "ready", effort: "medium", efforts, models }] };

type Opener = { open: (m: Model) => void; keys?: string; footer: string | RegExp; /** The screen's box ids, when the help list's id depends on the width. */ ids?: OverlayId[] };

const openers: Record<OverlayId, Opener> = {
  "keys-chat": { open: () => {}, keys: "?", footer: "any key closes this", ids: ["keys-chat", "keys-chat-rail"] },
  "keys-chat-rail": { open: () => {}, keys: "?", footer: "any key closes this", ids: ["keys-chat", "keys-chat-rail"] },
  "keys-tasks": { open: (m) => m.toggleScreen(), keys: "?", footer: "any key closes this" },
  "keys-orbit": { open: (m) => m.openOrbit(), keys: "?", footer: "any key closes this" },
  model: { open: (m) => m.openModelPicker(picker), footer: "↑/↓ navigate" },
  slash: { open: (m) => m.setCommands(Array.from({ length: 40 }, (_, i) => ({ name: `extra${i}`, desc: "An agent command" }))), keys: "/", footer: "more, type to narrow" },
  lifecycle: { open: (m) => { m.openThread("T7"); m.openPicker("T7"); }, footer: "cancel" },
};

test("every overlay in the registry has an opener in this test", () => {
  expect(Object.keys(openers).sort()).toEqual(OVERLAYS.map((o) => o.id).sort());
});

type Node = { id?: string; y: number; height: number; getChildren?: () => Node[] };
const find = (n: Node, id: string): Node | undefined => n.id === id ? n : n.getChildren?.().map((c) => find(c, id)).find(Boolean);

// A narrow, short terminal too: the key list is one column there, and cuts itself with a count when it can't fit.
const sizes = [{ width: 80, height: 24 }, { width: 130, height: 50 }];
for (const size of sizes) {
  for (const o of OVERLAYS) {
    test(`${o.id} fits ${size.width}x${size.height}`, async () => {
      const op = openers[o.id];
      useMode("dark");
      const model = createModel({ planning: false });
      loadHeavyDemo(model);
      model.setBusy(false);
      setFallbackLifecycle(defaultWorkflow.lifecycle);
      const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, size);
      open.push(t);
      await Bun.sleep(20);
      await t.renderOnce();
      op.open(model);
      await Bun.sleep(20);
      await t.renderOnce();
      if (op.keys === "/") { t.mockInput.pressKey("/"); }
      else if (op.keys) t.mockInput.pressKey(op.keys);
      await Bun.sleep(80);
      await t.renderOnce();
      const ids = (op.ids ?? [o.id]).map(overlayId);
      const box = ids.map((id) => find(t.renderer.root as unknown as Node, id)).find(Boolean);
      expect(box, `${o.id} is not on screen`).toBeDefined();
      expect(box!.y + box!.height, `${o.id} runs past row ${size.height}`).toBeLessThanOrEqual(size.height);
      const frame = t.captureCharFrame();
      if (process.env.DUMP === o.id + size.width) console.log(frame);
      expect(typeof op.footer === "string" ? frame.includes(op.footer) : op.footer.test(frame), `${o.id} has no footer`).toBe(true);
    });
  }
}

test("the key list in one column on a short screen ends above the last row, with its footer", async () => {
  for (const id of ["keys-chat", "keys-tasks", "keys-orbit"] as const) {
    useMode("dark");
    const model = createModel({ planning: false });
    loadHeavyDemo(model);
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width: 60, height: 16 });
    open.push(t);
    await Bun.sleep(20);
    await t.renderOnce();
    openers[id].open(model);
    await Bun.sleep(20);
    await t.renderOnce();
    t.mockInput.pressKey("?");
    await Bun.sleep(80);
    await t.renderOnce();
    const box = find(t.renderer.root as unknown as Node, overlayId(id))!;
    expect(box, id).toBeDefined();
    expect(box.y + box.height, id).toBeLessThanOrEqual(16);
    expect(t.captureCharFrame(), id).toContain("any key closes this");
  }
});
