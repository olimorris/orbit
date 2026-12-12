import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { testRender as render } from "@opentui/solid";
import { App } from "../src/tui/app.tsx";
import { restarter } from "../src/tui/run.tsx";
import { RESTART_EXIT } from "../src/reload.ts";
import { RELOAD_WAITING, reloadGate, saveDraft, takeDraft, type Draft } from "../src/tui/draft.ts";
import { createModel } from "../src/tui/model.ts";

const open: { renderer: { destroy(): void } }[] = [];
const testRender: typeof render = async (...args) => { const t = await render(...args); open.push(t); return t; };
afterEach(() => { for (const t of open.splice(0)) t.renderer.destroy(); });
const settle = async (t: { renderOnce(): Promise<void> }) => { for (let i = 0; i < 4; i++) { await new Promise((r) => setTimeout(r, 5)); await t.renderOnce(); } };

/** The app wired as run.tsx wires it, with fakes for the reload. */
async function mount(repo: string, auto = true) {
  const model = createModel();
  const sent: { text: string; images?: unknown[] }[] = [];
  let read: () => Draft | undefined = () => undefined;
  const events: string[] = [];
  const gate = reloadGate({
    hasText: () => !!read(), notice: (t) => model.notice(t),
    start: () => { events.push("reload"); saveDraft(repo, read()); },
  });
  const t = await testRender(() => (
    <App model={model} draft={takeDraft(repo)} onDraftReader={(r) => (read = r)} onDraftChange={() => gate.changed()}
      onQuit={() => {}} onSubmit={(text, images) => sent.push({ text, images })} />
  ), { width: 160, height: 24, exitOnCtrlC: false });
  await t.renderOnce();
  return { model, sent, events, gate, read: () => read(), ...t };
}
const dir = () => mkdtempSync(join(tmpdir(), "draft-"));

test("an automatic reload waits for unsent text, says so once, and goes when the input is sent", async () => {
  const t = await mount(dir());
  await t.mockInput.typeText("half a thought");
  t.gate.request();
  t.gate.request();
  await settle(t);
  expect(t.events).toEqual([]);
  expect(t.captureCharFrame().split(RELOAD_WAITING).length - 1).toBe(1);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent.map((s) => s.text)).toEqual(["half a thought"]);
  expect(t.events).toEqual(["reload"]);
});

test("clearing the input starts the waiting reload", async () => {
  const t = await mount(dir());
  await t.mockInput.typeText("abc");
  t.gate.request();
  await settle(t);
  expect(t.events).toEqual([]);
  t.mockInput.pressCtrlC();
  await settle(t);
  expect(t.events).toEqual(["reload"]);
});

test("an automatic reload with an empty input starts at once", async () => {
  const t = await mount(dir());
  t.gate.request();
  expect(t.events).toEqual(["reload"]);
  expect(t.model.state.items.some((i) => JSON.stringify(i).includes("once you send or clear"))).toBe(false);
});

test("the waiting line shows in the chat", async () => {
  const t = await mount(dir());
  await t.mockInput.typeText("draft");
  t.gate.request();
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain(RELOAD_WAITING);
});

test("the draft comes back with its text and cursor, and an empty input leaves no file", async () => {
  const repo = dir();
  const a = await mount(repo);
  await a.mockInput.typeText("hello world");
  a.mockInput.pressArrow("left");
  a.mockInput.pressArrow("left");
  await settle(a);
  saveDraft(repo, a.read());
  a.renderer.destroy();
  const b = await mount(repo);
  expect(b.captureCharFrame()).toContain("hello world");
  expect(b.read()).toMatchObject({ text: "hello world", cursor: 9 });
  // Read once, so the file is gone.
  expect(existsSync(join(repo, ".ratchet/state/draft.json"))).toBe(false);
  expect(takeDraft(repo)).toBeUndefined();
  saveDraft(repo, undefined);
  expect(existsSync(join(repo, ".ratchet/state/draft.json"))).toBe(false);
});

test("a restored draft sends its images and long pastes", async () => {
  const repo = dir();
  saveDraft(repo, { text: "see [Image 1] and [Pasted Text #1]", cursor: 5, images: [{ data: "ZGF0YQ", mimeType: "image/png" }], longPastes: ["l1\nl2\nl3"] });
  const t = await mount(repo);
  expect(t.read()?.cursor).toBe(5);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "see [Image 1] and l1\nl2\nl3", images: [{ data: "ZGF0YQ", mimeType: "image/png" }] }]);
});

test("a committed /restart saves the draft typed while it waited, then exits with RESTART_EXIT", async () => {
  const repo = mkdtempSync(join(tmpdir(), "ratchet-restart-"));
  const done = Promise.withResolvers<boolean>();
  let typed: Draft | undefined;
  const calls: string[] = [];
  const exits: number[] = [];
  const restart = restarter({
    demo: false, notice: () => {}, isReloading: () => false,
    rt: { restart: () => ({ waitingFor: 1, done: done.promise }), cancelRestart: () => false },
    saveDraft: () => { calls.push("save"); saveDraft(repo, typed); },
    quit: async (code) => { calls.push("quit"); exits.push(code); },
  });
  const pending = restart(false);
  // Typed while the restart waited.
  typed = { text: "half a thought", cursor: 14, images: [], longPastes: [] };
  expect(exits).toEqual([]);
  done.resolve(true);
  await pending;
  expect(exits).toEqual([RESTART_EXIT]);
  expect(calls).toEqual(["save", "quit"]);
  expect(takeDraft(repo)?.text).toBe("half a thought");
});

test("a cancelled /restart wait neither saves the draft nor exits", async () => {
  const repo = mkdtempSync(join(tmpdir(), "ratchet-restart-"));
  const exits: number[] = [];
  const restart = restarter({
    demo: false, notice: () => {}, isReloading: () => false,
    rt: { restart: () => ({ waitingFor: 0, done: Promise.resolve(false) }), cancelRestart: () => true },
    saveDraft: () => { throw new Error("saved"); },
    quit: async (code) => { exits.push(code); },
  });
  await restart(false);
  expect(exits).toEqual([]);
});
