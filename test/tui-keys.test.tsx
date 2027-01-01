// The keys: the ? list, quitting, what the input takes, and tui.keys, the user's own keys by action name.
import { setFallbackLifecycle } from "../src/tui/stages.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { join } from "node:path";
import { $ } from "bun";
import type { StartAgent } from "../src/tasks/engine.ts";
import { expect, test } from "bun:test";
import { KeyCodes } from "@opentui/core/testing";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import { foldSpans } from "../src/tui/tools.ts";
import {
  closeRenders,
  testRender,
  setup,
  toTasks,
  still,
  settle,
  pasting,
  img,
  openQuestion,
  landOnSpec,
  highlightThread,
  longChat,
  withKeys,
} from "./fixtures/tui.tsx";
import { tempDir } from "./temp.ts";

closeRenders();

test("? lists the keys for the screen you're on, and any key closes it", async () => {
  // Tall, so the list's blank cells don't show the thread's text behind them.
  const t = await setup(130, 80);
  await t.renderOnce();
  expect(t.captureCharFrame().split("\n")[0]).toContain("? keys");
  t.mockInput.pressKey("?");
  await settle(t);
  const chat = t.captureCharFrame();
  expect(chat).toContain("run a shell command");
  expect(chat).not.toContain("approve or reject");
  t.mockInput.pressKey("q");
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("any key closes this");
  await toTasks(t);
  t.mockInput.pressKey("?");
  await settle(t);
  const tasks = t.captureCharFrame();
  expect(tasks).toContain("approve or reject");
  expect(tasks).not.toContain("run a shell command");
});

// Each screen's own marker row, and the rows of the screens it must not show.
const KEY_MARKS = { chat: "scroll to latest", tasks: "approve or reject", orbit: "type to the orch" } as const;
for (const width of [80, 130])
  for (const screen of ["chat", "tasks", "orbit"] as const) {
    test(`? on ${screen} at ${width}x24 shows its group and Anywhere, whole, with no row twice`, async () => {
      const t = await setup(width, 24);
      if (screen !== "chat") t.model.openTab(screen);
      await settle(t);
      t.mockInput.pressKey("?");
      await settle(t);
      const f = t.captureCharFrame();
      const lines = f.split("\n");
      // The whole box: its last line and its bottom border are on screen.
      // (The char frame keeps what's under the box in cells the box leaves blank, so the footer's own words can blur.)
      const bottom = lines.findIndex((l) => l.includes("└") && l.includes("┘"));
      expect(bottom).toBeGreaterThan(0);
      // The footer, read from the spans rather than the blurred char frame: the box's last line.
      const footer = t
        .captureSpans()
        .lines[bottom - 1]!.spans.map((x) => x.text)
        .join("");
      // Only the box's blank cells blur, so its letters are all there, in order.
      let at = 0;
      for (const ch of "anykeyclosesthis") at = footer.indexOf(ch, at) + 1 || Infinity;
      expect(at).toBeLessThan(Infinity);
      expect(f).toContain("Anywhere");
      // What's under the box can show through its blank cells, so any one character counts as a row's space.
      expect(f).toMatch(/ctrl\+c.{6}clear,.or.quit.x2/u);
      expect(f).not.toMatch(/q.{8,14}quit/u);
      for (const [name, mark] of Object.entries(KEY_MARKS))
        expect(new RegExp(mark.replaceAll(" ", "."), "u").test(f), name).toBe(name === screen);
      // The rail has no keys.
      expect(f).not.toContain("go in, or");
      // No key and label pair twice.
      for (const row of [/\bd +done tasks/g, /\bl +Orbit/g, /next or previous task/g])
        expect((f.match(row) ?? []).length).toBeLessThanOrEqual(1);
    });
  }

/** The input's rule: the row just above the input. */
const ruleOf = (f: string) => {
  const rows = f.trimEnd().split("\n");
  return rows[rows.length - 2]!;
};

test("tokens sit on the input's rule, the keys hint in the header, and no running count", async () => {
  const wide = (await setup(130)).captureCharFrame();
  expect(wide.split("\n")[0]).toContain("? keys");
  // The header carries the run's tokens, and the rule the orchestrator's.
  expect(wide.split("\n")[0]).toContain("480k tokens");
  expect(ruleOf(wide)).toContain("0 tokens");
  expect(ruleOf(wide)).not.toContain("running");
  const narrow = (await setup(80)).captureCharFrame();
  expect(ruleOf(narrow)).not.toContain("running");
  expect(narrow.split("\n")[0]).not.toContain("running");
});

test("there's no status line: the input is the last thing on screen", async () => {
  const t = await setup(130);
  const rows = t.captureCharFrame().trimEnd().split("\n");
  expect(rows.at(-1)).toContain("Tell the orchestrator what to build");
});

test("a short rule drops the model first, and keeps tokens", async () => {
  const { ruleStatus } = await import("../src/tui/app.tsx");
  const { shortTokens } = await import("../src/tui/thread/dock.ts");
  expect(shortTokens(950)).toBe("950");
  expect(shortTokens(45_200)).toBe("45k");
  expect(shortTokens(1_234_567)).toBe("1.2M");
  expect(shortTokens(1_234_567_890)).toBe("1.2B");
  expect(shortTokens(1_500_000_000_000)).toBe("1.5T");
  expect(shortTokens(1_000_000_000_000)).toBe("1.0T");
  const { shortTokens: fromDock } = await import("../src/tui/thread/dock.ts");
  expect(fromDock).toBe(shortTokens);
  const a = "claude (opus)";
  expect(ruleStatus(80, 1_234_567, a)).toBe("claude (opus) · 1.2M tokens");
  expect(ruleStatus(32, 1_234_567, a)).toBe("claude (opus) · 1.2M tokens");
  expect(ruleStatus(20, 1_234_567, a)).toBe("1.2M tokens");
});

test("ctrl+c twice quits", async () => {
  const model = createModel();
  let quit = false;
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => (quit = true)} />, {
    width: 100,
    height: 20,
    exitOnCtrlC: false,
  });
  t.mockInput.pressKey("c", { ctrl: true });
  await t.renderOnce();
  expect(quit).toBe(false);
  expect(t.captureCharFrame()).toContain("ctrl+c again to quit");
  t.mockInput.pressKey("c", { ctrl: true });
  expect(quit).toBe(true);
});

test("q doesn't quit from a thread, the narrow task list or the Orbit tab", async () => {
  for (const [place, width] of [
    ["thread", 130],
    ["list", 80],
    ["orbit", 130],
  ] as const) {
    const model = createModel();
    model.setTasks([{ id: "T1", title: "Title T1", stage: "build", status: "working", owned: [] }]);
    let quit = false;
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => (quit = true)} />, {
      width,
      height: 24,
      exitOnCtrlC: false,
    });
    if (place === "thread") model.openThread("T1");
    else if (place === "list") {
      model.openTab("tasks");
      model.list();
    } else model.openTab("orbit");
    await settle(t);
    // Nothing is being typed, so q reaches the place's own keys.
    expect(model.typing(), place).toBe(false);
    expect(model.state.screen, place).toBe(place === "orbit" ? "orbit" : "tasks");
    expect(model.state.listed, place).toBe(place === "list");
    t.mockInput.pressKey("q");
    await settle(t);
    expect(quit, place).toBe(false);
    t.renderer.destroy();
  }
});

test("ctrl+c clears an input with text and disarms quitting, then twice on the empty input quits", async () => {
  const model = createModel();
  let quit = false;
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => (quit = true)} />, {
    width: 100,
    height: 20,
    exitOnCtrlC: false,
  });
  const ctrlC = async () => {
    t.mockInput.pressKey("c", { ctrl: true });
    await settle(t);
  };
  // Armed first, so the press that clears has something to disarm.
  await ctrlC();
  await t.mockInput.typeText("half a thought");
  await ctrlC();
  expect(quit).toBe(false);
  expect(t.captureCharFrame()).not.toContain("half a thought");
  expect(t.captureCharFrame()).not.toContain("ctrl+c again to quit");
  await ctrlC();
  expect(quit).toBe(false);
  expect(t.captureCharFrame()).toContain("ctrl+c again to quit");
  await ctrlC();
  expect(quit).toBe(true);
});

test("ctrl+c drops the input's pasted images and long pastes", async () => {
  const t = await pasting([img(1), img(2)]);
  const long = Array.from({ length: 12 }, (_, i) => "pasted line " + i).join("\n");
  await t.mockInput.pasteBracketedText("");
  await settle(t);
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  expect(t.captureCharFrame()).toContain("[Image 1][Pasted Text #1]");
  t.mockInput.pressKey("c", { ctrl: true });
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("[Image 1]");
  // Typed by hand, the placeholders are only text.
  await t.mockInput.typeText("[Image 1] [Pasted Text #1]");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual([{ text: "[Image 1] [Pasted Text #1]", images: undefined }]);
});

test("ctrl+j adds a line and enter sends both", async () => {
  const { sent, mockInput, renderOnce } = await setup(130);
  await mockInput.typeText("one");
  mockInput.pressKey("j", { ctrl: true });
  await mockInput.typeText("two");
  mockInput.pressEnter();
  await renderOnce();
  expect(sent).toEqual(["one\ntwo"]);
});

test("typing sends to the orchestrator", async () => {
  const { sent, mockInput, renderOnce } = await setup(130);
  await mockInput.typeText("ship it");
  mockInput.pressEnter();
  await renderOnce();
  expect(sent).toEqual(["ship it"]);
});

test("the reply box has no placeholder", async () => {
  const t = await setup(130);
  await toTasks(t);
  t.mockInput.pressKey("i");
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("Reply about");
  expect(t.captureCharFrame()).not.toContain("The orchestrator acts on it");
});

test("the rule ends with how full the context is, and drops it after the agent", async () => {
  const { ruleStatus } = await import("../src/tui/app.tsx");
  const a = "claude (opus)";
  const status = (room: number, context?: number) => ruleStatus(room, 45_000, a, context);
  expect(status(80, 38)).toBe("claude (opus) · 45k tokens (38%)");
  expect(status(80)).toBe("claude (opus) · 45k tokens");
  expect(status(80, 0)).toEndWith("45k tokens (0%)");
  expect(status(45, 38)).toBe("claude (opus) · 45k tokens (38%)");
  expect(status(30, 38)).toBe("45k tokens (38%)");
  expect(status(17, 38)).toBe("45k tokens");
  expect(status(5, 38)).toBe("45k tokens");
});

test("a notice takes the rule's place for a moment", async () => {
  const model = createModel();
  const t = await testRender(() => <App model={model} agent="claude (opus)" onSubmit={() => {}} onQuit={() => {}} />, {
    width: 100,
    height: 16,
  });
  await t.renderOnce();
  expect(ruleOf(t.captureCharFrame())).toContain("claude (opus) · 0 tokens");
  t.mockInput.pressKey("c", { ctrl: true });
  await t.renderOnce();
  expect(ruleOf(t.captureCharFrame())).toContain("ctrl+c again to quit");
  expect(ruleOf(t.captureCharFrame())).not.toContain("tokens");
});

test("the key list comes from the keymap's own bindings", async () => {
  const { keyList } = await import("../src/tui/app.tsx");
  const groups = keyList(
    [
      {
        enabled: () => true,
        bindings: [
          { key: "j", cmd: () => {}, desc: "next or previous", group: "Orbit" },
          { key: "k", cmd: () => {}, desc: "next or previous", group: "Orbit" },
          { key: "down", cmd: () => {} },
        ],
      },
    ],
    { Chat: [["enter", "send"]] },
  );
  expect(groups.find((g) => g.title === "Orbit")!.keys).toEqual([["j/k", "next or previous"]]);
  expect(groups.find((g) => g.title === "Chat")!.keys).toEqual([["enter", "send"]]);
});

test("a long line grows the input instead of scrolling out of sight", async () => {
  const t = await setup(100);
  await t.mockInput.typeText("word ".repeat(40));
  await settle(t);
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("word word");
  expect(f.split("\n").filter((l) => l.includes("word")).length).toBeGreaterThan(1);
});

test("? types once the input has text", async () => {
  const { sent, mockInput, renderOnce } = await setup(130);
  await mockInput.typeText("why?");
  mockInput.pressEnter();
  await renderOnce();
  expect(sent).toEqual(["why?"]);
});

test("the rule's tokens are the latest context reading, not the run's total", async () => {
  const { startRuntime } = await import("../src/runtime.ts");
  const { TaskStore } = await import("../src/tasks/store.ts");
  const dir = tempDir();
  await $`git init -q -b main`.cwd(dir);
  new TaskStore(dir).addOrchestratorTokens({ input: 900_000, output: 0, cacheRead: 0, cacheWrite: 0 });
  let emit!: Parameters<StartAgent>[0]["onEvent"];
  const orchestrator: StartAgent = async (o) => {
    emit = o.onEvent;
    return { async prompt() {}, async cancel() {}, close() {} };
  };
  const r = await startRuntime({ cwd: dir, demo: false, home: tempDir("orbit-home-"), agents: { orchestrator } });
  try {
    const t = await testRender(() => <App model={r.model} onSubmit={() => {}} onQuit={() => {}} />, {
      width: 100,
      height: 16,
    });
    const rule = async () => {
      await t.renderOnce();
      return ruleOf(t.captureCharFrame());
    };
    expect(await rule()).toContain("0 tokens");
    expect(await rule()).not.toContain("%");
    emit({ kind: "usage", used: 45_000, size: 1_000_000 });
    expect(await rule()).toContain("45k tokens (5%)");
    emit({ kind: "tokens", input: 100, output: 50, cacheRead: 0, cacheWrite: 0 });
    r.model.upsertTask({ id: "T1", title: "Add login", stage: "build", status: "working", owned: [] });
    expect(await rule()).toContain("45k tokens (5%)");
    expect((await new TaskStore(dir).orchestratorTokens()).input).toBe(900_100);
    emit({ kind: "usage", used: 12_000, size: 0 });
    expect(await rule()).toContain("12k tokens (5%)");
  } finally {
    r.stop();
  }
});

test("the input grows to 6 lines then scrolls, and the rule never shows a line count", async () => {
  const t = await setup(100, 30);
  await settle(t);
  expect(t.captureCharFrame()).not.toMatch(/\d+ lines/);
  await t.mockInput.typeText("one");
  t.mockInput.pressKey("j", { ctrl: true });
  await t.mockInput.typeText("two");
  await settle(t);
  expect(t.captureCharFrame()).not.toMatch(/\d+ lines/);
  expect(t.captureCharFrame()).toMatch(/─ [^─]*tokens ─/);
  for (const w of ["three", "four", "five", "six", "seven", "eight"]) {
    t.mockInput.pressKey("j", { ctrl: true });
    await t.mockInput.typeText(w);
  }
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).not.toMatch(/\d+ lines/);
  // Six rows of text under the rule, then the screen's end: the first lines have scrolled out of view.
  const rows = f.split("\n");
  const rule = rows.findIndex((r) => /tokens ─/.test(r));
  expect(rows.slice(rule + 1).filter((r) => r.trim()).length).toBeLessThanOrEqual(6);
  expect(f).toContain("eight");
  expect(f).not.toMatch(/^ one +/m);
});

test("chat scroll keys: ctrl+u/d and End when the input is empty, PgUp/PgDn always", async () => {
  const t = await setup(130);
  for (let i = 0; i < 60; i++) t.model.notice("note " + i);
  await settle(t);
  const bottom = still(t.captureCharFrame());
  expect(bottom).toContain("note 59");
  t.mockInput.pressKey("u", { ctrl: true });
  await settle(t);
  const up = still(t.captureCharFrame());
  expect(up).not.toBe(bottom);
  t.mockInput.pressKey("d", { ctrl: true });
  await settle(t);
  expect(still(t.captureCharFrame())).toBe(bottom);
  t.mockInput.pressKey("\x1b[5~");
  await settle(t);
  const page = still(t.captureCharFrame());
  expect(page).not.toContain("note 59");
  // A new message doesn't move a chat scrolled up.
  t.model.notice("note 60");
  await settle(t);
  expect(still(t.captureCharFrame())).toBe(page);
  t.mockInput.pressKey(KeyCodes.END);
  await settle(t);
  expect(still(t.captureCharFrame())).toContain("note 60");
  // PgUp works with text, and leaves the text alone.
  await t.mockInput.typeText("hello");
  t.mockInput.pressKey("\x1b[5~");
  await settle(t);
  expect(still(t.captureCharFrame())).not.toContain("note 60");
  expect(still(t.captureCharFrame())).toContain("hello");
  t.mockInput.pressKey("\x1b[6~");
  await settle(t);
  expect(still(t.captureCharFrame())).toContain("note 60");
  // With text, ctrl+u deletes to line start and the chat stays put.
  t.mockInput.pressKey("\x1b[5~");
  await settle(t);
  const held = still(t.captureCharFrame());
  t.mockInput.pressKey("u", { ctrl: true });
  await settle(t);
  const f = still(t.captureCharFrame());
  expect(f).not.toContain("hello");
  expect(f.split("\n").slice(0, 10)).toEqual(held.split("\n").slice(0, 10));
});

test("one task working in its spec stage counts in no header, and the rule shows no running", async () => {
  const model = createModel({ quiet: false });
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  model.setTasks([{ id: "T1", title: "a", stage: "spec", status: "working", owned: [] }]);
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onDecide={() => {}} onReply={() => {}} />,
    { width: 80, height: 30 },
  );
  await t.renderOnce();
  const f = t.captureCharFrame();
  expect(f.split("\n")[0]).not.toContain("running");
  expect(ruleOf(f)).not.toContain("running");
});

test("a click on the rail or the chat history leaves the input focused, and typing lands in it", async () => {
  const t = await setup(130, 40);
  expect(t.model.state.focus).toBe("input");
  const editor = () => t.renderer.currentFocusedEditor;
  // The Needs you heading in the rail, then a row in the chat history.
  await t.mockMouse.click(t.renderer.width - 4, 1);
  await settle(t);
  await t.mockMouse.click(20, 4);
  await settle(t);
  expect(t.model.state.focus).toBe("input");
  expect(t.model.state.screen).toBe("chat");
  t.mockInput.pressKey("h");
  t.mockInput.pressKey("i");
  await settle(t);
  expect(editor()!.plainText).toBe("hi");
});

test("changed thread keys do their jobs, and the old keys no longer do", () =>
  withKeys(
    {
      toggleQuiet: "z",
      toggleDone: "u",
      openOrbit: "m",
      openCost: "y",
      nextTask: "ctrl+n",
      previousTask: "ctrl+p",
      openMarked: "t",
    },
    async () => {
      const { t, model } = await highlightThread();
      const press = async (key: string, mods?: { ctrl?: boolean }) => {
        t.mockInput.pressKey(key, mods);
        await settle(t);
      };
      const s = model.state;
      const quiet = s.quiet;
      await press("f");
      expect(s.quiet).toBe(quiet);
      await press("z");
      expect(s.quiet).toBe(!quiet);
      await press("z");
      await press("d");
      expect(s.showDone).toBe(false);
      await press("u");
      expect(s.showDone).toBe(true);
      await press("c");
      expect(s.breakdown).toBe(false);
      await press("y");
      expect(s.breakdown).toBe(true);
      await press("y");
      await press(" ");
      expect(s.highlight).toBeUndefined();
      await press("t");
      expect(s.highlight).toBeDefined();
      expect(t.captureCharFrame()).toContain("t open or close");
      t.mockInput.pressEscape();
      await Bun.sleep(50);
      await settle(t);
      await press("j");
      expect(s.thread).toBe("T1");
      await press("n", { ctrl: true });
      expect(s.thread).toBe("T2");
      await press("p", { ctrl: true });
      expect(s.thread).toBe("T1");
      await press("l");
      expect(s.screen).toBe("tasks");
      await press("m");
      expect(s.screen).toBe("orbit");
      t.renderer.destroy();
    },
  ));

test("changed decision, reply and dock keys work, and the key row shows them", () =>
  withKeys({ approve: "y", reject: "u", reply: "b", expandDock: "p" }, async () => {
    const model = createModel({ quiet: false });
    model.upsertTask({
      id: "T3",
      title: "Add a",
      stage: "build",
      step: "build",
      status: "blocked",
      owned: [],
      note: "a reason " + "far too long ".repeat(40),
    });
    model.message({
      id: "T3-blocked-a",
      taskId: "T3",
      stage: "build",
      from: "Orbit",
      title: "T3 Add a - blocked",
      summary: "x",
    });
    model.openThread("T3");
    const decided: string[] = [];
    const t = await testRender(
      () => (
        <App
          model={model}
          onSubmit={() => {}}
          onQuit={() => {}}
          onDecide={(_, choice) => {
            decided.push(choice);
          }}
        />
      ),
      { width: 100, height: 40 },
    );
    const press = async (key: string) => {
      t.mockInput.pressKey(key);
      await settle(t);
    };
    await settle(t);
    const f = t.captureCharFrame();
    expect(f).toContain("p expand");
    expect(f).toContain("y approve");
    expect(f).toContain("u reject");
    expect(f).toContain("b reply to the");
    await press("x");
    expect(model.state.leadOpen).toBeUndefined();
    await press("p");
    expect(t.captureCharFrame()).toContain("p fold");
    await press("a");
    await press("r");
    await press("i");
    expect(decided).toEqual([]);
    expect(model.state.replying).toBe(false);
    await press("b");
    expect(model.state.replying).toBe(true);
    // Replying, the dock is one line with the ask's keys and no reply key.
    const dockLine = t
      .captureCharFrame()
      .split("\n")
      .find((l) => l.includes("┃"))!;
    expect(dockLine).toContain("y approve   u reject");
    expect(dockLine).not.toContain("b reply");
    t.mockInput.pressEscape();
    await Bun.sleep(50);
    await settle(t);
    await press("y");
    await press("u");
    expect(decided).toContain("approve");
    t.renderer.destroy();
  }));

test("changed chat keys scroll, leave nothing on the old keys, and show in the key list", () =>
  withKeys(
    {
      scrollUp: "u",
      scrollDown: "d",
      jumpToTop: "t",
      jumpToLatest: "b",
      startTyping: "a",
      halfPageUp: "ctrl+b",
      halfPageDown: "ctrl+f",
      toggleTools: "ctrl+y",
      nextTab: "ctrl+n",
      showKeys: ",",
    },
    async () => {
      const t = await longChat(130);
      await t.press("esc");
      const top = () => t.rows()[0]!;
      const bottom = top();
      await t.press("k");
      await t.press("g");
      await t.press("g");
      await t.press("u", { ctrl: true });
      expect(top()).toBe(bottom);
      await t.press("u");
      expect(top()).toBeLessThan(bottom);
      await t.press("d");
      expect(top()).toBe(bottom);
      await t.press("b", { ctrl: true });
      expect(top()).toBeLessThan(bottom);
      await t.press("f", { ctrl: true });
      expect(top()).toBe(bottom);
      await t.press("t");
      expect(top()).toBe(0);
      await t.press("G");
      expect(top()).toBe(0);
      await t.press("b");
      expect(top()).toBe(bottom);
      await t.press("t", { ctrl: true });
      expect(t.model.state.showTools).toBe(false);
      await t.press("y", { ctrl: true });
      expect(t.model.state.showTools).toBe(true);
      await t.press("?");
      expect(t.captureCharFrame()).not.toContain("any key closes this");
      expect(t.captureCharFrame().split("\n")[0]).toContain(", keys");
      await t.press(",");
      const list = t.captureCharFrame();
      expect(list).toMatch(/u\/d|d\/u/);
      expect(list).toContain("ctrl+b/f");
      expect(list).toMatch(/Home\/t +scroll to top/);
      expect(list).toMatch(/End\/b +scroll to latest/);
      expect(list).toMatch(/a\/enter +back to typing/);
      expect(list).toContain("ctrl+n/shift+tab");
      expect(list).toContain("ctrl+y");
      await t.press("esc");
      t.mockInput.pressTab();
      await settle(t);
      expect(t.model.state.screen).toBe("chat");
      await t.press("n", { ctrl: true });
      expect(t.model.state.screen).toBe("tasks");
      t.model.openTab("chat");
      await settle(t);
      await t.press("esc");
      await t.press("i");
      expect(t.model.typing()).toBe(false);
      await t.press("a");
      expect(t.model.typing()).toBe(true);
      expect(t.textarea().plainText).toBe("");
      t.renderer.destroy();
    },
  ));

test("tab still completes a / command when nextTab is another key", () =>
  withKeys({ nextTab: "ctrl+n" }, async () => {
    const t = await longChat();
    await t.type("/rel");
    t.mockInput.pressTab();
    await settle(t);
    expect(t.textarea().plainText).toBe("/reload");
    expect(t.model.state.screen).toBe("chat");
    t.renderer.destroy();
  }));

test("jumpToTop as a doubled letter counts two presses of it, with nothing in between", () =>
  withKeys({ jumpToTop: "zz" }, async () => {
    const t = await longChat();
    await t.press("esc");
    const top = () => t.rows()[0]!;
    const bottom = top();
    await t.press("g");
    await t.press("g");
    expect(top()).toBe(bottom);
    await t.press("z");
    expect(top()).toBe(bottom);
    await t.press("x");
    await t.press("z");
    expect(top()).toBe(bottom);
    await t.press("z");
    expect(top()).toBe(0);
    await t.press("?");
    expect(t.captureCharFrame()).toMatch(/Home\/zz +scroll to top/);
    t.renderer.destroy();
  }));

for (const action of ["openCost", "commentOnLine"] as const) {
  test(`an option's letter answers a question even when ${action} has that key`, () =>
    withKeys({ [action]: "b" }, async () => {
      for (const view of [false, true]) {
        const t = await openQuestion(["keep it", "warn", "remove it"]);
        // A mark takes the picker's keys, so the thread's own layer answers.
        if (view) t.model.setHighlight("spec:1");
        await settle(t);
        await t.press("b");
        expect(t.replies).toEqual(["T1: b"]);
        t.renderer.destroy();
      }
    }));
}

test("n is an answer while a spec is open only once commentOnLine has another key", async () => {
  const options = Array.from({ length: 14 }, (_, i) => "option " + i);
  for (const [own, replies, comments] of [
    [{}, [], true],
    [{ commentOnLine: "z" }, ["T1: n"], false],
  ] as const) {
    await withKeys(own, async () => {
      const t = await openQuestion(options);
      t.model.addThread("T1", {
        kind: "result",
        stage: "spec",
        role: "spec",
        text: "## What to build\nA thing.\n\n## Acceptance criteria\n1. It starts.",
        checks: [],
      });
      await landOnSpec(t);
      await t.press("n");
      expect(t.replies).toEqual([...replies]);
      expect(!!t.model.state.comment).toBe(comments);
      t.renderer.destroy();
    });
  }
});

test("hints show changed keys: the empty Tasks lines, the done hint, folded code and the tool fold", () =>
  withKeys(
    {
      toggleDone: "u",
      nextTask: "ctrl+n",
      previousTask: "ctrl+p",
      nextTab: "ctrl+y",
      openCode: "ctrl+e",
      toggleTools: "f5",
    },
    async () => {
      const model = createModel();
      const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
        width: 130,
        height: 30,
      });
      model.openTab("tasks");
      await settle(t);
      expect(t.captureCharFrame()).toContain("ctrl+y goes back to the chat.");
      model.setTasks([{ id: "T1", title: "Title T1", stage: "merge", status: "done", owned: [] }]);
      await settle(t);
      expect(t.captureCharFrame()).toContain("u shows the done tasks.");
      expect(t.captureCharFrame()).toContain("u to show");
      model.setTasks([{ id: "T2", title: "Title T2", stage: "build", status: "working", owned: [] }]);
      await settle(t);
      expect(t.captureCharFrame()).toContain("ctrl+n/ctrl+p moves between them.");
      model.openTab("chat");
      model.stream("```\n" + Array.from({ length: 20 }, (_, i) => "line " + i).join("\n") + "\n```");
      await settle(t);
      expect(t.captureCharFrame()).toContain("ctrl+e open");
      t.renderer.destroy();
      expect(
        foldSpans([{ title: "Read a", status: "completed" }], 40)
          .map((x) => x.text)
          .join(""),
      ).toEndWith(" · f5");
    },
  ));
