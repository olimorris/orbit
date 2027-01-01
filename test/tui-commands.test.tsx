// The / lists in the chat and in a thread, the /resume picker, and the prompts you sent before.
import { setFallbackLifecycle } from "../src/tui/stages.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { join } from "node:path";
import { RGBA } from "@opentui/core";
import { expect, test } from "bun:test";
import { renderUntil } from "./poll.ts";
import { App, slashMatches } from "../src/tui/app.tsx";
import { filePrompts, memoryPrompts, type Prompt, type Prompts } from "../src/tui/input/past-prompts.ts";
import { createModel, recordDecision } from "../src/tui/model.ts";
import { loadDemo } from "../src/tui/demo.ts";
import { colour } from "../src/tui/theme.ts";
import {
  closeRenders,
  darkTerminal,
  open,
  testRender,
  type Setup,
  toTasks,
  settle,
  landOnSpec,
} from "./fixtures/tui.tsx";
import { tempDir } from "./temp.ts";

closeRenders();
darkTerminal();

test("/ lists the commands, and a one-word match runs the first; anything else is a message", async () => {
  expect(slashMatches("/").map((c) => c.name)).toEqual([
    "reload",
    "restart",
    "new",
    "clear",
    "model",
    "agents",
    "resume",
    "setup",
    "run",
    "halt",
    "summary",
    "mcp",
    "keys",
    "quit",
  ]);
  expect(slashMatches("/re").map((c) => c.name)).toEqual(["reload", "restart", "resume"]);
  expect(slashMatches("/reload now")).toEqual([]);
  expect(slashMatches("/src/app.tsx")).toEqual([]);
  expect(slashMatches("hi")).toEqual([]);

  const model = createModel();
  const sent: string[] = [];
  const commands: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n) => commands.push(n)} />,
    { width: 130, height: 30 },
  );
  await t.renderOnce();
  await t.mockInput.typeText("/re");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("/reload");
  expect(f).not.toContain("/summary");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual(["reload"]);
  expect(sent).toEqual([]);
  expect(t.captureCharFrame()).not.toContain("/reload");
  // Tab completes the top command, and the chat stays open.
  await t.mockInput.typeText("/su");
  t.mockInput.pressTab();
  await settle(t);
  expect(model.state.screen).toBe("chat");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual(["reload", "summary"]);
  await t.mockInput.typeText("/new");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual(["reload", "summary", "new"]);
  await t.mockInput.typeText("/clear");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual(["reload", "summary", "new", "clear"]);
  expect(sent).toEqual([]);
  // With no command listed, tab still goes round Tasks and Orbit and back.
  t.mockInput.pressTab();
  await settle(t);
  expect(model.state.screen).toBe("tasks");
  t.mockInput.pressTab();
  await settle(t);
  t.mockInput.pressTab();
  await settle(t);
  await t.mockInput.typeText("/nope is a message");
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent).toEqual(["/nope is a message"]);
});

test("the empty chat points to /setup on one line, only while the hint is on, and it goes once the chat starts", async () => {
  const hint = "/setup plans this repo's config with you.";
  for (const width of [60, 80, 130]) {
    const model = createModel();
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
      width,
      height: 30,
    });
    await settle(t);
    expect(t.captureCharFrame()).toContain("Plan with the orchestrator.");
    expect(t.captureCharFrame()).not.toContain("/setup");
    model.setSetupHint(true);
    await settle(t);
    expect(t.captureCharFrame()).toContain(hint);
    const span = t
      .captureSpans()
      .lines.flatMap((l) => l.spans)
      .find((s) => s.text.includes(hint))!;
    expect(span.fg.toInts()).toEqual(RGBA.fromHex(colour.dim).toInts());
    model.say("hello");
    await settle(t);
    expect(t.captureCharFrame()).not.toContain(hint);
    t.renderer.destroy();
  }
});

test("/resume and /new show in the / menu, and Orbit's win over the agent's own", async () => {
  const model = createModel();
  model.setCommands([
    { name: "resume", desc: "agent's resume" },
    { name: "new", desc: "agent's new" },
    { name: "clear", desc: "agent's clear" },
    { name: "compact", desc: "agent's compact" },
  ]);
  const commands: [string, string | undefined][] = [];
  const sent: string[] = [];
  const t = await testRender(
    () => (
      <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n, a) => commands.push([n, a])} />
    ),
    { width: 130, height: 30 },
  );
  await t.renderOnce();
  await t.mockInput.typeText("/");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("start a fresh orchestrator conversation");
  expect(f).toContain("pick a past orchestrator conversation to resume");
  expect(f).not.toContain("agent's resume");
  expect(f).not.toContain("agent's new");
  expect(f).toContain("empty the chat and start a fresh conversation");
  // Orbit's own commands fill the list, so the agent's show once you narrow it.
  await t.mockInput.typeText("c");
  await settle(t);
  const narrowed = t.captureCharFrame();
  expect(narrowed).toContain("empty the chat and start a fresh conversation");
  expect(narrowed).toContain("agent's compact");
  expect(narrowed).not.toContain("agent's clear");
  t.mockInput.pressBackspace();
  await t.mockInput.typeText("resume");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual([["resume", undefined]]);
  expect(sent).toEqual([]);
});

test("the /resume picker moves with ↑/↓, enter resumes the row, esc closes without resuming", async () => {
  const model = createModel();
  const picked: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onResume={(a) => picked.push(a)} />,
    { width: 80, height: 24 },
  );
  await t.renderOnce();
  model.openResumePicker([
    { acp: "a1", at: Date.UTC(2026, 11, 14, 12, 0), first: "first thing" },
    { acp: "a2", at: Date.UTC(2026, 11, 13, 12, 0), first: "second thing " + "x".repeat(120) },
  ]);
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("Resume a conversation");
  expect(f).toContain("Past conversations, newest first");
  expect(f).toContain("1. ");
  expect(f).toContain("first thing");
  expect(f).toContain("…");
  expect(f).toMatch(/↑\/↓ move · enter.resume · esc cancel/);
  t.mockInput.pressKey("ARROW_DOWN");
  await settle(t);
  expect(model.state.resumePicker!.row).toBe(1);
  t.mockInput.pressEscape();
  await renderUntil(t, () => model.state.resumePicker === undefined);
  expect(model.state.resumePicker).toBeUndefined();
  expect(picked).toEqual([]);
  model.openResumePicker([
    { acp: "a1", at: 1, first: "one" },
    { acp: "a2", at: 0, first: "two" },
  ]);
  await settle(t);
  t.mockInput.pressKey("ARROW_DOWN");
  t.mockInput.pressEnter();
  await settle(t);
  expect(picked).toEqual(["a2"]);
  expect(model.state.resumePicker).toBeUndefined();
});

test("the /resume picker with nothing to resume says so", async () => {
  const model = createModel();
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 80,
    height: 24,
  });
  await t.renderOnce();
  model.openResumePicker([]);
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/No past.conversations.to resume\./);
  expect(t.captureCharFrame()).toContain("esc close");
});

test("/mcp with arguments is a command, never a message, and / lists it", async () => {
  const model = createModel();
  const sent: string[] = [];
  const commands: [string, string | undefined][] = [];
  const t = await testRender(
    () => (
      <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n, a) => commands.push([n, a])} />
    ),
    { width: 130, height: 30 },
  );
  await t.renderOnce();
  await t.mockInput.typeText("/");
  await settle(t);
  expect(t.captureCharFrame()).toContain("list or add the orchestrator's MCP servers");
  expect(t.captureCharFrame()).toContain("agent on|off");
  await t.mockInput.typeText("mcp add docs https://example.com/mcp");
  t.mockInput.pressEnter();
  await settle(t);
  await t.mockInput.typeText("/mcp");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual([
    ["mcp", "add docs https://example.com/mcp"],
    ["mcp", undefined],
  ]);
  expect(sent).toEqual([]);
  await t.mockInput.typeText("/quit now");
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent).toEqual(["/quit now"]);
});

test("/run alone is a command, and /run with a name is sent as typed, which starts that saved prompt", async () => {
  const model = createModel();
  const sent: string[] = [];
  const commands: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n) => commands.push(n)} />,
    { width: 130, height: 30 },
  );
  await t.renderOnce();
  await t.mockInput.typeText("/run");
  await settle(t);
  expect(t.captureCharFrame()).toContain("run a saved prompt: /run <name>");
  t.mockInput.pressEnter();
  await settle(t);
  await t.mockInput.typeText("/run weak-tests");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual(["run"]);
  expect(sent).toEqual(["/run weak-tests"]);
});

test("/restart is a command, and /restart cancel is the same command with cancel", async () => {
  const model = createModel();
  const sent: string[] = [];
  const commands: [string, string | undefined][] = [];
  const t = await testRender(
    () => (
      <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n, a) => commands.push([n, a])} />
    ),
    { width: 130, height: 30 },
  );
  await t.renderOnce();
  await t.mockInput.typeText("/restart");
  t.mockInput.pressEnter();
  await settle(t);
  await t.mockInput.typeText("/restart cancel");
  t.mockInput.pressEnter();
  await settle(t);
  expect(commands).toEqual([
    ["restart", undefined],
    ["restart", "cancel"],
  ]);
  expect(sent).toEqual([]);
});

test("/ lists Orbit's commands then the agent's, and a later list replaces it", async () => {
  const model = createModel({ planning: false });
  const sent: string[] = [];
  const commands: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n) => commands.push(n)} />,
    { width: 100, height: 30 },
  );
  await t.renderOnce();
  /** The listed rows, each marked with › when highlighted. */
  const rows = () =>
    t
      .captureCharFrame()
      .split("\n")
      .flatMap((l) => {
        const x = /^\s*?(›| )\/([\w:-]+)\s{2,}[a-zA-Z]/.exec(l);
        return x ? [(x[1] === "›" ? "›" : "") + x[2]] : [];
      });
  const type = async (text: string) => {
    await t.mockInput.typeText(text);
    await settle(t);
  };
  const enter = async () => {
    t.mockInput.pressEnter();
    await settle(t);
  };

  await type("/");
  expect(rows()).toEqual([
    "›reload",
    "restart",
    "new",
    "clear",
    "model",
    "agents",
    "resume",
    "setup",
    "run",
    "halt",
    "summary",
    "mcp",
    "keys",
    "quit",
  ]);
  // The list arrives while you're typing.
  model.setCommands([
    { name: "review", desc: "review\na PR" },
    { name: "halt", desc: "the agent's halt" },
    { name: "re", desc: "short" },
  ]);
  await settle(t);
  // Orbit's own fill the list, so the agent's are below it.
  expect(rows()).toEqual([
    "›reload",
    "restart",
    "new",
    "clear",
    "model",
    "agents",
    "resume",
    "setup",
    "run",
    "halt",
    "summary",
    "mcp",
    "keys",
    "quit",
  ]);
  expect(t.captureCharFrame()).toContain("… 2 more");
  t.mockInput.pressArrow("up");
  await settle(t);
  expect(rows()).toEqual(
    [
      "restart",
      "new",
      "clear",
      "model",
      "agents",
      "resume",
      "setup",
      "run",
      "halt",
      "summary",
      "mcp",
      "keys",
      "quit",
      "review",
      "›re",
    ].slice(-14),
  );
  expect(t.captureCharFrame()).toContain("review a PR");
  expect(t.captureCharFrame()).not.toContain("the agent's halt");
  t.mockInput.pressArrow("down");
  await settle(t);
  await type("rel");
  expect(rows()).toEqual(["›reload"]);
  await enter();
  expect(commands).toEqual(["reload"]);

  await type("/halt");
  await enter();
  expect(commands).toEqual(["reload", "halt"]);
  expect(sent).toEqual([]);

  // A name typed in full is highlighted, even below one that starts with it.
  await type("/re");
  expect(rows()).toEqual(["reload", "restart", "resume", "review", "›re"]);
  await enter();
  await type("/rev");
  expect(rows()).toEqual(["›review"]);
  t.mockInput.pressTab();
  await settle(t);
  await type(" 12");
  expect(rows()).toEqual(["›review"]);
  // Tab keeps the arguments and stays on the chat.
  t.mockInput.pressTab();
  await settle(t);
  expect(model.state.screen).toBe("chat");
  await enter();
  await type("/revi");
  await enter();
  expect(sent).toEqual(["/re", "/review 12", "/review"]);

  model.setCommands([{ name: "compact", desc: "shrink" }]);
  await type("/");
  t.mockInput.pressArrow("up");
  await settle(t);
  expect(rows()).toEqual([
    "restart",
    "new",
    "clear",
    "model",
    "agents",
    "resume",
    "setup",
    "run",
    "halt",
    "summary",
    "mcp",
    "keys",
    "quit",
    "›compact",
  ]);
});

test("up and down move through the / list, which scrolls to the highlight", async () => {
  const model = createModel({ planning: false });
  model.setCommands(Array.from({ length: 10 }, (_, i) => ({ name: `extra${i}`, desc: "more" })));
  const commands: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onCommand={(n) => commands.push(n)} />,
    { width: 100, height: 20 },
  );
  await t.renderOnce();
  const rows = () =>
    t
      .captureCharFrame()
      .split("\n")
      .flatMap((l) => {
        const x = /^\s*?(›| )\/([\w:-]+)\s{2,}[a-zA-Z]/.exec(l);
        return x ? [(x[1] === "›" ? "›" : "") + x[2]] : [];
      });
  const on = () => rows().filter((r) => r.startsWith("›"));
  const type = async (text: string) => {
    await t.mockInput.typeText(text);
    await settle(t);
  };
  const press = async (...keys: ("up" | "down")[]) => {
    for (const k of keys) t.mockInput.pressArrow(k);
    await settle(t);
  };
  const enter = async () => {
    t.mockInput.pressEnter();
    await settle(t);
  };

  // 24 commands, 6 rows.
  await type("/");
  expect(rows()).toEqual(["›reload", "restart", "new", "clear", "model", "agents"]);
  await press("down");
  expect(on()).toEqual(["›restart"]);
  await press("up");
  expect(on()).toEqual(["›reload"]);
  // Before the first wraps to the last, and past the last to the first.
  await press("up");
  expect(rows()).toEqual(["extra4", "extra5", "extra6", "extra7", "extra8", "›extra9"]);
  expect(t.captureCharFrame()).toContain("… 18 more");
  await press("down");
  expect(rows()).toEqual(["›reload", "restart", "new", "clear", "model", "agents"]);
  await press("down", "down", "down", "down", "down", "down", "down", "down", "down", "down", "down", "down", "down");
  expect(rows()).toEqual(["run", "halt", "summary", "mcp", "keys", "›quit"]);
  expect(t.captureCharFrame()).toContain("… 18 more");

  // Typing puts the highlight back on the first row.
  await type("h");
  expect(rows()).toEqual(["›halt"]);
  t.mockInput.pressBackspace();
  await settle(t);
  expect(on()).toEqual(["›reload"]);
  await press("down", "down", "down", "down", "down", "down", "down", "down", "down");
  await enter();
  expect(commands).toEqual(["halt"]);

  // Tab completes the moved highlight.
  await type("/");
  await press("down", "down", "down", "down", "down", "down", "down", "down", "down", "down");
  t.mockInput.pressTab();
  await settle(t);
  expect(model.state.screen).toBe("chat");
  expect(rows()).toEqual(["›summary"]);
  await enter();
  expect(commands).toEqual(["halt", "summary"]);
});

test("a long / list is capped and cut to fit", async () => {
  const model = createModel();
  model.setCommands(
    Array.from({ length: 40 }, (_, i) => ({
      name: `plugin-name:a-very-long-command-name-${i}`,
      desc: "long ".repeat(60),
    })),
  );
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 60,
    height: 30,
  });
  await t.renderOnce();
  await t.mockInput.typeText("/");
  await settle(t);
  expect(t.captureCharFrame()).toContain("… 40 more, type to narrow");
  await t.mockInput.typeText("p");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("… 26 more, type to narrow");
  expect(f).toMatch(/\/plugin-name:a-very-long\S*… +long/);
});

/** A chat with an empty input, and what you do in it. */
async function promptChat(props: { prompts?: Prompts } = {}) {
  const model = createModel({ planning: false });
  const sent: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} {...props} />, {
    width: 100,
    height: 24,
  });
  await t.renderOnce();
  const input = () => t.renderer.currentFocusedEditor!;
  const type = async (text: string) => {
    await t.mockInput.typeText(text);
    await settle(t);
  };
  const press = async (...keys: ("up" | "down")[]) => {
    for (const k of keys) {
      t.mockInput.pressArrow(k);
      await settle(t);
    }
  };
  const enter = async () => {
    t.mockInput.pressEnter();
    await settle(t);
  };
  const send = async (text: string) => {
    await type(text);
    await enter();
  };
  const newline = async () => {
    t.mockInput.pressKey("j", { ctrl: true });
    await settle(t);
  };
  return { ...t, model, sent, input, text: () => input().plainText, type, press, enter, send, newline };
}

test("up and down step through the prompts you sent", async () => {
  const c = await promptChat();
  await c.type("?");
  expect(c.captureCharFrame()).toMatch(/↑\/↓\s+past prompts/);
  c.mockInput.pressEnter();
  await settle(c);
  await c.press("up");
  expect(c.text()).toBe("");
  await c.send("first prompt");
  await c.send("second prompt");
  await c.press("up");
  expect(c.text()).toBe("second prompt");
  await c.press("up");
  expect(c.text()).toBe("first prompt");
  // The oldest is the end of the line.
  await c.press("up");
  expect(c.text()).toBe("first prompt");
  await c.press("down");
  expect(c.text()).toBe("second prompt");
  await c.press("down");
  expect(c.text()).toBe("");
});

test("down past the newest prompt puts back your draft", async () => {
  const c = await promptChat();
  await c.send("sent");
  await c.type("half typed");
  await c.press("up");
  expect(c.text()).toBe("sent");
  await c.press("down");
  expect(c.text()).toBe("half typed");
  // Down again is the input's own.
  await c.press("down");
  expect(c.text()).toBe("half typed");
});

test("an edited prompt is the new draft, and sending it records it as the newest", async () => {
  const c = await promptChat();
  await c.send("one");
  await c.send("two");
  await c.press("up", "up");
  await c.type(" more");
  await c.press("down");
  expect(c.text()).toBe("one more");
  await c.press("up");
  expect(c.text()).toBe("two");
  await c.press("down");
  expect(c.text()).toBe("one more");
  await c.enter();
  expect(c.sent).toEqual(["one", "two", "one more"]);
  await c.press("up");
  expect(c.text()).toBe("one more");
});

test("with the / list open, up and down move its highlight, not through prompts", async () => {
  const c = await promptChat();
  await c.send("earlier");
  await c.type("/");
  await c.press("down", "down");
  expect(c.captureCharFrame()).toContain("›/new");
  await c.press("up", "up");
  expect(c.captureCharFrame()).toContain("›/reload");
  await c.press("up");
  expect(c.text()).toBe("/");
});

test("a recalled / or ! line doesn't stop you going further back", async () => {
  const c = await promptChat();
  await c.send("hello");
  await c.send("/keys");
  c.mockInput.pressEscape();
  await Bun.sleep(30);
  await settle(c);
  await c.press("up");
  expect(c.text()).toBe("/keys");
  await c.press("up");
  expect(c.text()).toBe("hello");
});

test("up moves the cursor until it's on the input's first line", async () => {
  const c = await promptChat();
  await c.send("earlier");
  await c.type("top");
  await c.newline();
  await c.type("bottom");
  await c.press("up");
  expect(c.text()).toBe("top\nbottom");
  expect(c.input().logicalCursor.row).toBe(0);
  await c.press("up");
  expect(c.text()).toBe("earlier");
  await c.press("down");
  expect(c.text()).toBe("top\nbottom");
});

test("a wrapped line counts as several: up moves the cursor first", async () => {
  const c = await promptChat();
  await c.send("earlier");
  const long = "word ".repeat(40).trim();
  await c.type(long);
  await c.press("up");
  expect(c.text()).toBe(long);
});

test("replies in a task's thread aren't recorded, and up there recalls nothing", async () => {
  const added: Prompt[] = [];
  const t = await setupPrompts(memoryPrompts(["from the chat"], (x) => added.push(x)));
  await toTasks(t);
  await t.mockInput.typeText("i");
  await settle(t);
  await t.mockInput.typeText("a reply");
  t.mockInput.pressArrow("up");
  await settle(t);
  expect(t.renderer.currentFocusedEditor!.plainText).toBe("a reply");
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.replies).toEqual(["a reply"]);
  expect(added).toEqual([]);
});

async function setupPrompts(prompts: Prompts) {
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const replies: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        prompts={prompts}
        onReply={(_id, text) => replies.push(text)}
      />
    ),
    { width: 130, height: 30 },
  );
  await t.renderOnce();
  return { ...t, replies };
}

test("prompts are kept one JSON string per line under .orbit/state, and read back", async () => {
  const repo = tempDir("prompts-");
  const path = join(repo, ".orbit/state/prompts.jsonl");
  const c = await promptChat({ prompts: filePrompts(repo) });
  await c.send("hello");
  await c.type("two");
  await c.newline();
  await c.send("lines");
  await c.send("two");
  await c.send("two");
  expect(await Bun.file(path).text()).toBe('"hello"\n"two\\nlines"\n"two"\n');
  expect(filePrompts(repo).all()).toEqual(["hello", "two\nlines", "two"]);

  // A line cut short is skipped, and the next prompt gets a line of its own.
  await Bun.write(path, '"kept"\n"cut');
  filePrompts(repo).add("next");
  expect(filePrompts(repo).all()).toEqual(["kept", "next"]);
});

test("a prompt with a long paste follows the older lines, and a line of any other shape is skipped", async () => {
  const repo = tempDir("prompts-");
  const path = join(repo, ".orbit/state/prompts.jsonl");
  const old = '"one"\n"[Pasted Text #1]"\n';
  await Bun.write(path, old);
  const prompts = filePrompts(repo);
  // The old prompt lost its paste, so the same words with one are a new prompt.
  prompts.add("[Pasted Text #1]", ["long"]);
  prompts.add("[Pasted Text #1]", ["long"]);
  prompts.add("[Pasted Text #1]", ["other"]);
  prompts.add("last");
  const added =
    '{"text":"[Pasted Text #1]","longPastes":["long"]}\n{"text":"[Pasted Text #1]","longPastes":["other"]}\n"last"\n';
  expect(await Bun.file(path).text()).toBe(old + added);
  await Bun.write(path, `${old}null\n3\n{"text":"x"}\n{"text":"x","longPastes":[1]}\n${added}`);
  expect(filePrompts(repo).all()).toEqual([
    "one",
    "[Pasted Text #1]",
    { text: "[Pasted Text #1]", longPastes: ["long"] },
    { text: "[Pasted Text #1]", longPastes: ["other"] },
    "last",
  ]);
});

test("resumeLine pads the number so 10+ rows keep their columns", async () => {
  const { resumeLine, when } = await import("../src/tui/windows/resume-state.ts");
  const c = { acp: "a", at: Date.UTC(2026, 11, 14, 12, 0), first: "hello" };
  const d = when(c.at);
  expect(resumeLine(c, 0, 80, 12)).toBe(` 1. ${d}  hello`);
  expect(resumeLine(c, 9, 80, 12)).toBe(`10. ${d}  hello`);
  expect(resumeLine(c, 0, 80, 9)).toBe(`1. ${d}  hello`);
  expect(resumeLine(c, 0, 80)).toBe(`1. ${d}  hello`);
});

test("a mid-line /word lists only agent commands, and tab completes just that word", async () => {
  const agent = [
    { name: "worthwhile-tests", desc: "tests" },
    { name: "reload-skill", desc: "x" },
  ];
  expect(slashMatches("please use /wor", agent).map((c) => c.name)).toEqual(["worthwhile-tests"]);
  expect(slashMatches("fix this /reload", agent).map((c) => c.name)).toEqual(["reload-skill"]);
  expect(slashMatches("fix this /reload", []).length).toBe(0);
  expect(slashMatches("a /wor b", agent, 1)).toEqual([]);
  expect(slashMatches("a /wor b", agent, 6).map((c) => c.name)).toEqual(["worthwhile-tests"]);

  const model = createModel();
  model.setCommands(agent);
  const sent: string[] = [];
  const commands: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} onCommand={(n) => commands.push(n)} />,
    { width: 100, height: 24 },
  );
  await t.renderOnce();
  await t.mockInput.typeText("please use /wor");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("/worthwhile-tests");
  expect(f).not.toContain("/reload ");
  t.mockInput.pressTab();
  await settle(t);
  expect(t.captureCharFrame()).toContain("please use /worthwhile-tests");
  await t.mockInput.typeText(" now");
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent).toEqual(["please use /worthwhile-tests now"]);

  await t.mockInput.typeText("fix this /reload");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent[1]).toBe("fix this /reload-skill");
  expect(commands).toEqual([]);
  await t.mockInput.typeText("and /restart");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent[2]).toBe("and /restart");
  expect(commands).toEqual([]);
});

test("a ! shell line's /word isn't completed, and a long paste before a mid-line /word doesn't shift the completion", async () => {
  const agent = [
    { name: "readme", desc: "r" },
    { name: "worthwhile-tests", desc: "tests" },
  ];
  expect(slashMatches("!ls /", agent)).toEqual([]);
  const model = createModel();
  model.setCommands(agent);
  const sent: string[] = [];
  const ran: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={(x) => sent.push(x)}
        onQuit={() => {}}
        onShell={async (c) => {
          ran.push(c);
          return { code: 0, output: "" };
        }}
      />
    ),
    { width: 100, height: 24 },
  );
  await t.renderOnce();
  await t.mockInput.typeText("!ls /");
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("/readme");
  t.mockInput.pressEnter();
  await settle(t);
  expect(ran).toEqual(["ls /"]);
  expect(sent).toEqual([]);

  const long = Array.from({ length: 12 }, (_, i) => `pasted /wor${i}`).join("\n");
  await t.mockInput.pasteBracketedText(long);
  await settle(t);
  await t.mockInput.typeText(" use /wor");
  await settle(t);
  t.mockInput.pressEnter();
  await settle(t);
  expect(sent).toEqual([`${long} use /worthwhile-tests`]);
});

// A thread's own slash commands. The agent's commands and Orbit's are loaded too, and never show there.
async function threadCommands(id: string, width = 130, height = 40) {
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  model.setCommands([
    { name: "compact", desc: "agent's compact" },
    { name: "cost-report", desc: "agent's report" },
  ]);
  const calls: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={(x) => calls.push("submit " + x)}
        onQuit={() => {}}
        onCommand={(n) => calls.push("chat /" + n)}
        onChangeModel={(x) => calls.push("model " + x)}
        onReply={(x, text) => calls.push(`reply ${x}: ${text}`)}
        onDecide={(x, choice) => {
          calls.push(`${choice} ${x}`);
          recordDecision(model, x, choice);
        }}
      />
    ),
    { width, height },
  );
  open.push(t);
  model.openThread(id);
  await settle(t);
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      if (key === "esc") {
        t.mockInput.pressEscape();
        await Bun.sleep(50);
      } else if (key === "enter") t.mockInput.pressEnter();
      else if (key === "tab") t.mockInput.pressTab();
      else if (key === "up" || key === "down") t.mockInput.pressArrow(key);
      else t.mockInput.pressKey(key);
      await settle(t);
    }
  };
  const type = async (text: string) => {
    await t.mockInput.typeText(text);
    await settle(t);
  };
  /** The list's rows: each command's name, with › before the highlighted one. */
  const rows = () => {
    const lines = t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.trim());
    return lines.flatMap((l) => /^(›?\/[a-z-]+) {2,}[^\s│]/.exec(l)?.[1] ?? []);
  };
  const input = () => t.renderer.currentFocusedEditor?.plainText;
  return { model, calls, press, type, rows, input, ...t };
}

test("/ in a thread opens the reply holding / with only that task's commands, and typing / there does the same", async () => {
  const t = await threadCommands("T3");
  await t.press("/");
  expect(t.model.state.replying).toBe(true);
  expect(t.input()).toBe("/");
  expect(t.rows()).toEqual(["›/model", "/spec", "/review", "/cost"]);
  await t.press("esc", "esc");
  expect(t.model.state.replying).toBe(false);
  await t.press("i");
  t.mockInput.pressBackspace();
  await settle(t);
  expect(t.rows()).toEqual([]);
  await t.type("/");
  expect(t.rows()).toEqual(["›/model", "/spec", "/review", "/cost"]);
});

test("each command is listed only when it can run on the open task", async () => {
  const listed = async (id: string, change?: (m: Setup["model"]) => void) => {
    const t = await threadCommands(id);
    change?.(t.model);
    await t.press("/");
    return t.rows().map((r) => r.replace("›", ""));
  };
  // Held at merge with steps, and done.
  expect(await listed("T9")).toEqual(["/walkthrough", "/review", "/cost"]);
  expect(await listed("T1")).toEqual(["/review", "/cost"]);
  // At spec in a repo with other lifecycles, and with no spec yet.
  expect(await listed("T7")).toEqual(["/model", "/cost", "/lifecycle"]);
  expect(await listed("T7", (m) => m.setLifecycles([]))).toEqual(["/model", "/cost"]);
  // Blocked with only retry and drop, then with checks to run again.
  expect(await listed("T6")).not.toContain("/checks");
  expect(
    await listed("T6", (m) =>
      m.message({
        id: "T6-again",
        taskId: "T6",
        stage: "build",
        from: "Orbit",
        title: "x",
        summary: "x",
        actions: ["open PR anyway", "stop", "run checks again"],
      }),
    ),
  ).toContain("/checks");
  // A held PR's third action is a review, not a checks run.
  expect(
    await listed("T6", (m) =>
      m.message({
        id: "T6-merge-a",
        taskId: "T6",
        stage: "merge",
        from: "Orbit",
        title: "x",
        summary: "x",
        actions: ["merge", "leave it", "review again"],
      }),
    ),
  ).not.toContain("/checks");
  expect(
    await listed("T6", (m) => m.upsertTask({ ...m.state.tasks.find((x) => x.id === "T6")!, status: "dropped" })),
  ).not.toContain("/model");
});

test("a thread's / list filters, moves, completes with tab and closes with the first esc", async () => {
  const t = await threadCommands("T3");
  await t.press("/", "down");
  expect(t.rows()).toEqual(["/model", "›/spec", "/review", "/cost"]);
  await t.press("up", "up");
  expect(t.rows()).toEqual(["/model", "/spec", "/review", "›/cost"]);
  await t.type("r");
  expect(t.rows()).toEqual(["›/review"]);
  await t.press("tab");
  expect(t.input()).toBe("/review");
  expect(t.model.state.screen).toBe("tasks");
  await t.press("esc");
  expect(t.rows()).toEqual([]);
  expect(t.model.state.replying).toBe(true);
  expect(t.input()).toBe("/review");
  await t.press("esc");
  expect(t.model.state.replying).toBe(false);
  // The draft is still there, and / lists it again as it is.
  await t.press("/");
  expect(t.input()).toBe("/review");
  expect(t.rows()).toEqual(["›/review"]);
  await t.press("enter");
  expect(t.model.state.highlight).toStartWith("result:");
  expect(t.calls).toEqual([]);
});

test("/ keeps an unsent draft as it is", async () => {
  const t = await threadCommands("T3");
  await t.press("i");
  await t.type("half a thought");
  await t.press("esc", "/");
  expect(t.model.state.replying).toBe(true);
  expect(t.input()).toBe("half a thought");
  expect(t.rows()).toEqual([]);
});

test("each command does its key's job on the open task and clears the reply, leaving its view open", async () => {
  const run = async (id: string, name: string, key?: string) => {
    const t = await threadCommands(id);
    if (key) await t.press(key);
    await t.press("/");
    await t.type(name);
    await t.press("enter");
    expect(t.model.state.replying, name).toBe(false);
    const { calls, model } = t;
    await t.press("i");
    // Nothing is left in the reply.
    expect(t.input(), name).toBe("");
    return { calls, model };
  };
  const view = async (id: string, name: string, key: string, open: "walkOpen" | "breakdown") => {
    for (const first of [undefined, key]) {
      const t = await threadCommands(id);
      if (first) {
        await t.press(first);
        expect(t.model.state[open]).toBe(true);
      }
      await t.press("/");
      await t.type(name);
      await t.press("enter");
      expect(t.model.state[open], `/${name}`).toBe(true);
      expect(t.model.state.replying).toBe(false);
      expect(t.calls).toEqual([]);
    }
  };
  for (const [name, mark] of [
    ["spec", "spec:2"],
    ["review", "result:"],
  ] as const) {
    const t = await threadCommands("T3");
    await t.press("/");
    await t.type(name);
    await t.press("enter");
    expect(t.model.state.highlight, `/${name}`).toStartWith(mark);
    expect(t.model.state.replying).toBe(false);
    expect(t.calls).toEqual([]);
  }
  await view("T9", "walkthrough", "w", "walkOpen");
  await view("T3", "cost", "c", "breakdown");
  expect((await run("T3", "model")).calls).toEqual(["model T3"]);
  const t = await threadCommands("T7");
  await t.press("/");
  await t.type("li");
  await t.press("enter");
  expect(t.model.state.picking).toBe("T7");
  expect(t.model.state.replying).toBe(false);
  const c = await threadCommands("T6");
  c.model.message({
    id: "T6-again",
    taskId: "T6",
    stage: "build",
    from: "Orbit",
    title: "x",
    summary: "x",
    actions: ["open PR anyway", "stop", "run checks again"],
  });
  await c.press("/");
  await c.type("checks");
  await c.press("enter");
  expect(c.calls).toEqual(["again T6-again"]);
});

test("a command that can't run now sends nothing and says so, even with its list closed", async () => {
  const t = await threadCommands("T3");
  await t.press("/");
  await t.type("walkthrough");
  await t.press("enter");
  expect(t.calls).toEqual([]);
  expect(t.captureCharFrame()).toContain("/walkthrough can't run on T3 now");
  expect(t.model.state.walkOpen).toBe(false);
  // esc closed the list, but the whole name is still a command.
  const c = await threadCommands("T3");
  await c.press("/");
  await c.type("model");
  await c.press("esc", "enter");
  expect(c.calls).toEqual(["model T3"]);
});

test("other text that starts with / is a reply, and / in a note or your own answer is only text", async () => {
  const t = await threadCommands("T3");
  for (const text of ["/src/app.ts is wrong", "/model is too slow", "/compact", "/quit"]) {
    await t.press("/");
    await t.type(text.slice(1));
    expect(t.rows()).toEqual([]);
    await t.press("enter");
    expect(t.calls.splice(0)).toEqual(["reply T3: " + text]);
  }
  // A line comment's note.
  await landOnSpec(t);
  await t.press("n", "enter");
  expect(t.model.state.comment?.typing).toBeDefined();
  await t.type("/cost");
  expect(t.rows()).toEqual([]);
  await t.press("enter");
  expect(t.calls).toHaveLength(1);
  expect(t.calls[0]).toStartWith("reply T3: ");
  expect(t.calls[0]).toEndWith("/cost");
  // A question's own-answer row.
  const q = await threadCommands("T6");
  q.model.message({
    id: "T6-question-1",
    taskId: "T6",
    stage: "build",
    from: "Orchestrator",
    title: "x",
    summary: "Which?\n\na) One\nb) Two",
  });
  await settle(q);
  await q.press("down", "down", "/");
  expect(q.model.state.replying).toBe(false);
  expect(q.rows()).toEqual([]);
  await q.type("cost");
  await q.press("enter");
  expect(q.calls).toEqual(["reply T6: /cost"]);
});

test("in Chat and on Orbit, / still lists Orbit's commands and the agent's, even after a thread", async () => {
  const t = await threadCommands("T3");
  for (const tab of ["chat", "orbit"] as const) {
    t.model.openTab(tab);
    t.model.setFocus("input");
    await settle(t);
    await t.type("/mo");
    expect(t.captureCharFrame()).toContain("pick the orchestrator's model and effort");
    await t.press("enter");
    expect(t.calls.splice(0)).toEqual(["chat /model"]);
    await t.type("/comp");
    expect(t.captureCharFrame()).toContain("agent's compact");
    await t.press("enter");
    expect(t.calls.splice(0)).toEqual(["submit /compact"]);
  }
});

test("on the narrow task list / does nothing", async () => {
  const t = await threadCommands("T3", 80, 24);
  t.model.list();
  await settle(t);
  await t.press("/");
  expect(t.model.state.replying).toBe(false);
  expect(t.rows()).toEqual([]);
});
