import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { testRender as render } from "@opentui/solid";
import { App } from "../src/tui/app.tsx";
import { restarter } from "../src/tui/run.tsx";
import { RESTART_EXIT } from "../src/reload.ts";
import {
  RELOAD_QUIET_MS,
  RELOAD_WAITING,
  reloadGate,
  saveDraft,
  takeDraft,
  type Draft,
} from "../src/tui/input/draft.ts";
import { createModel } from "../src/tui/model.ts";
import { ConfigReload, Reload } from "../src/tasks/reload.ts";
import { tempDir } from "./temp.ts";

const open: { renderer: { destroy(): void } }[] = [];
const testRender: typeof render = async (...args) => {
  const t = await render(...args);
  open.push(t);
  return t;
};
afterEach(() => {
  for (const t of open.splice(0)) t.renderer.destroy();
});
const settle = async (t: { renderOnce(): Promise<void> }) => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 5));
    await t.renderOnce();
  }
};

/** The app wired as run.tsx wires it, with fakes for the reload. */
async function mount(repo: string, auto = true) {
  const clock = fakeClock();
  const model = createModel();
  const sent: { text: string; images?: unknown[] }[] = [];
  let read: () => Draft | undefined = () => undefined;
  const events: string[] = [];
  const gate = reloadGate({
    ...clock.opts,
    hasText: () => !!read(),
    notice: (t) => model.notice(t),
    start: () => {
      events.push("reload");
      saveDraft(repo, read());
    },
  });
  const t = await testRender(
    () => (
      <App
        model={model}
        draft={takeDraft(repo)}
        onDraftReader={(r) => (read = r)}
        onDraftChange={() => gate.changed()}
        onQuit={() => {}}
        onSubmit={(text, images) => sent.push({ text, images })}
      />
    ),
    { width: 160, height: 24, exitOnCtrlC: false },
  );
  await t.renderOnce();
  return { model, sent, events, gate, clock, read: () => read(), ...t };
}
/** A controllable clock and timers for the gate. */
function fakeClock() {
  let t = 1_000_000;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let id = 0;
  const api = {
    advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        t = next[1].at;
        next[1].fn();
      }
      t = end;
    },
    pending: () => timers.size,
    opts: {
      now: () => t,
      setTimer: (fn: () => void, ms: number) => {
        timers.set(++id, { at: t + ms, fn });
        return id;
      },
      clearTimer: (h: unknown) => void timers.delete(h as number),
    },
  };
  return api;
}
const dir = () => tempDir("draft-");

test("an automatic reload waits for unsent text, says so once, and goes a quiet spell after the send", async () => {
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
  // Not straight after the send.
  expect(t.events).toEqual([]);
  t.clock.advance(RELOAD_QUIET_MS - 1);
  expect(t.events).toEqual([]);
  t.clock.advance(1);
  expect(t.events).toEqual(["reload"]);
  t.clock.advance(RELOAD_QUIET_MS * 3);
  expect(t.events).toEqual(["reload"]);
  expect(t.clock.pending()).toBe(0);
});

test("clearing the input starts the quiet spell, and a keystroke during it pushes the reload back", async () => {
  const t = await mount(dir());
  await t.mockInput.typeText("abc");
  t.gate.request();
  await settle(t);
  t.mockInput.pressCtrlC();
  await settle(t);
  expect(t.events).toEqual([]);
  t.clock.advance(RELOAD_QUIET_MS - 1000);
  await t.mockInput.typeText("x");
  await settle(t);
  t.clock.advance(RELOAD_QUIET_MS * 2);
  // Text in the input holds the reload however long it waits.
  expect(t.events).toEqual([]);
  t.mockInput.pressCtrlC();
  await settle(t);
  t.clock.advance(RELOAD_QUIET_MS - 1);
  expect(t.events).toEqual([]);
  t.clock.advance(1);
  expect(t.events).toEqual(["reload"]);
});

test("a keystroke that leaves the input empty still pushes the reload back", () => {
  let text = "";
  const clock = fakeClock();
  const events: string[] = [];
  const gate = reloadGate({
    ...clock.opts,
    hasText: () => !!text,
    notice: () => {},
    start: () => events.push("reload"),
  });
  gate.changed();
  gate.request();
  clock.advance(RELOAD_QUIET_MS - 1);
  gate.changed();
  clock.advance(RELOAD_QUIET_MS - 1);
  expect(events).toEqual([]);
  clock.advance(1);
  expect(events).toEqual(["reload"]);
});

test("a request with an empty input waits out the rest of the quiet spell since the last change", () => {
  const clock = fakeClock();
  const events: string[] = [];
  const notes: string[] = [];
  const gate = reloadGate({
    ...clock.opts,
    hasText: () => false,
    notice: (x) => notes.push(x),
    start: () => events.push("reload"),
  });
  gate.changed();
  clock.advance(4000);
  gate.request();
  gate.request();
  expect(events).toEqual([]);
  expect(notes).toEqual([RELOAD_WAITING]);
  clock.advance(RELOAD_QUIET_MS - 4001);
  expect(events).toEqual([]);
  clock.advance(1);
  expect(events).toEqual(["reload"]);
});

test("an automatic reload with an untouched empty input starts at once", async () => {
  const t = await mount(dir());
  t.gate.request();
  expect(t.events).toEqual(["reload"]);
  expect(t.model.state.items.some((i) => JSON.stringify(i).includes(RELOAD_WAITING))).toBe(false);
});

test("the input empty for at least the quiet spell starts at once", () => {
  const clock = fakeClock();
  const events: string[] = [];
  const gate = reloadGate({
    ...clock.opts,
    hasText: () => false,
    notice: () => {},
    start: () => events.push("reload"),
  });
  gate.changed();
  clock.advance(RELOAD_QUIET_MS);
  gate.request();
  expect(events).toEqual(["reload"]);
});

test("a reload that comes due while an editor is open waits for it to close, then for the quiet spell", () => {
  const clock = fakeClock();
  const events: string[] = [];
  let held = false;
  const gate = reloadGate({
    ...clock.opts,
    hasText: () => false,
    held: () => held,
    notice: () => {},
    start: () => events.push("reload"),
  });
  gate.changed();
  gate.request();
  held = true;
  clock.advance(RELOAD_QUIET_MS * 3);
  gate.request();
  expect(events).toEqual([]);
  held = false;
  gate.changed();
  clock.advance(RELOAD_QUIET_MS - 1);
  expect(events).toEqual([]);
  clock.advance(1);
  expect(events).toEqual(["reload"]);
});

test("a /restart whose wait ends while an editor is open exits once it closes", async () => {
  const closed = Promise.withResolvers<void>();
  const calls: string[] = [];
  const pending = restarter({
    demo: false,
    notice: () => {},
    isReloading: () => false,
    rt: { restart: () => ({ waitingFor: 0, done: Promise.resolve(true) }), cancelRestart: () => false },
    editorClosed: () => closed.promise,
    saveDraft: () => {
      calls.push("save");
    },
    quit: async () => {
      calls.push("quit");
    },
  })(false);
  await Bun.sleep(5);
  expect(calls).toEqual([]);
  closed.resolve();
  await pending;
  expect(calls).toEqual(["save", "quit"]);
});

test("the waiting line shows in the chat", async () => {
  const t = await mount(dir());
  await t.mockInput.typeText("draft");
  t.gate.request();
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain(RELOAD_WAITING.slice(0, 60));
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
  expect(existsSync(join(repo, ".orbit/state/draft.json"))).toBe(false);
  expect(takeDraft(repo)).toBeUndefined();
  saveDraft(repo, undefined);
  expect(existsSync(join(repo, ".orbit/state/draft.json"))).toBe(false);
});

test("a restored draft sends its images and long pastes", async () => {
  const repo = dir();
  saveDraft(repo, {
    text: "see [Image 1] and [Pasted Text #1]",
    cursor: 5,
    images: [{ data: "ZGF0YQ", mimeType: "image/png" }],
    longPastes: ["l1\nl2\nl3"],
  });
  const t = await mount(repo);
  expect(t.read()?.cursor).toBe(5);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([
    { text: "see [Image 1] and l1\nl2\nl3", images: [{ data: "ZGF0YQ", mimeType: "image/png" }] },
  ]);
});

test("a draft with expanded pasted text comes back and sends as it reads", async () => {
  const repo = dir();
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
  const long = `${lines}\n[Pasted Text #1] and [Pasted Text #2]`;
  const a = await mount(repo);
  await a.mockInput.pasteBracketedText(long);
  await a.mockInput.pasteBracketedText(long);
  await a.mockInput.typeText(" ");
  await a.mockInput.pasteBracketedText(lines);
  await settle(a);
  const text = a.read()?.text;
  expect(text).toBe(`${long} [Pasted Text #3]`);
  saveDraft(repo, a.read());
  a.renderer.destroy();
  const b = await mount(repo);
  expect(b.read()?.text).toBe(text);
  b.mockInput.pressEnter();
  await settle(b);
  expect(b.sent).toEqual([{ text: `${long} ${lines}`, images: undefined }]);
});

test("a restored draft keeps its session numbers, and an old draft file still loads", async () => {
  const repo = dir();
  const a = { data: "QQ", mimeType: "image/png" };
  const b = { data: "Qg", mimeType: "image/png" };
  saveDraft(repo, { text: "[Image 7] [Image 9]", cursor: 0, images: [a, b], imageNumbers: [7, 9], longPastes: [] });
  const t = await mount(repo);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "[Image 7] [Image 9]", images: [a, b] }]);
  // Today's format has no numbers: the images are 1, 2.
  const old = dir();
  mkdirSync(join(old, ".orbit/state"), { recursive: true });
  writeFileSync(
    join(old, ".orbit/state/draft.json"),
    JSON.stringify({ text: "[Image 2]", cursor: 0, images: [a, b], longPastes: [] }),
  );
  expect(takeDraft(old)).toMatchObject({ imageNumbers: [1, 2] });
  writeFileSync(
    join(old, ".orbit/state/draft.json"),
    JSON.stringify({ text: "[Image 2]", cursor: 0, images: [a, b], longPastes: [] }),
  );
  const t2 = await mount(old);
  t2.mockInput.pressEnter();
  await settle(t2);
  expect(t2.sent).toEqual([{ text: "[Image 2]", images: [b] }]);
});

test("a committed /restart saves the draft typed while it waited, then exits with RESTART_EXIT", async () => {
  const repo = tempDir("orbit-restart-");
  const done = Promise.withResolvers<boolean>();
  let typed: Draft | undefined;
  const calls: string[] = [];
  const exits: number[] = [];
  const restart = restarter({
    demo: false,
    notice: () => {},
    isReloading: () => false,
    rt: { restart: () => ({ waitingFor: 1, done: done.promise }), cancelRestart: () => false },
    saveDraft: () => {
      calls.push("save");
      saveDraft(repo, typed);
    },
    quit: async (code) => {
      calls.push("quit");
      exits.push(code);
    },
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
  const repo = tempDir("orbit-restart-");
  const exits: number[] = [];
  const restart = restarter({
    demo: false,
    notice: () => {},
    isReloading: () => false,
    rt: { restart: () => ({ waitingFor: 0, done: Promise.resolve(false) }), cancelRestart: () => true },
    saveDraft: () => {
      throw new Error("saved");
    },
    quit: async (code) => {
      exits.push(code);
    },
  });
  await restart(false);
  expect(exits).toEqual([]);
});

test("a config change's reload waits for an empty, quiet input and a closed editor, adds no line, and holds no checks meanwhile", async () => {
  const clock = fakeClock();
  const model = createModel();
  const work = new Reload();
  const own = new ConfigReload(work, clock.opts);
  let read: () => Draft | undefined = () => undefined;
  let editing = false;
  let reloads = 0;
  const lines: string[] = [];
  const gate = reloadGate({
    ...clock.opts,
    hasText: () => !!read(),
    held: () => editing,
    notice: (t) => lines.push(t),
    start: () => {},
  });
  own.attach({
    start: () => {
      reloads++;
    },
    userWait: gate.wait,
  });
  const changed = () => {
    gate.changed();
    own.userChanged();
  };
  const t = await testRender(
    () => (
      <App
        model={model}
        onDraftReader={(r) => (read = r)}
        onDraftChange={changed}
        onQuit={() => {}}
        onSubmit={() => own.request("it")}
      />
    ),
    { width: 160, height: 24, exitOnCtrlC: false },
  );
  await t.renderOnce();
  // A typed yes: the text it was isn't something the reload waits for, so checks are held from the start.
  await t.mockInput.typeText("yes");
  t.mockInput.pressEnter();
  await settle(t);
  expect(!!work.released).toBe(true);
  await t.mockInput.typeText("half a thought");
  await settle(t);
  expect(!!work.released).toBe(false);
  clock.advance(RELOAD_QUIET_MS * 5);
  expect(reloads).toBe(0);
  t.mockInput.pressCtrlC();
  await settle(t);
  editing = true;
  clock.advance(RELOAD_QUIET_MS * 5);
  expect([reloads, !!work.released]).toEqual([0, false]);
  editing = false;
  changed();
  clock.advance(RELOAD_QUIET_MS - 1);
  expect(reloads).toBe(0);
  clock.advance(1);
  expect(reloads).toBe(1);
  expect(lines).toEqual([]);
});
