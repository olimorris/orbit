// What the chat shows: its sections, notices, records, shell commands and PR links.
import { RGBA, TextAttributes } from "@opentui/core";
import { expect, test } from "bun:test";
import { renderUntil } from "./poll.ts";
import { App } from "../src/tui/app.tsx";
import { createModel, recordReply } from "../src/tui/model.ts";
import type { Task } from "../src/tui/model.ts";
import { helperText } from "../src/tui/tools.ts";
import { namedLine } from "../src/tui/tools.ts";
import { closeRenders, testRender, setup, toTasks, still, settle, askAgain, chat } from "./fixtures/tui.tsx";

closeRenders();

test("the chat follows new messages", async () => {
  const { model, renderOnce, captureCharFrame } = await setup(130, 20);
  for (let i = 0; i < 30; i++) model.notice("line " + i);
  await renderOnce();
  await renderOnce();
  expect(captureCharFrame()).toContain("line 29");
  model.stream("streamed reply");
  await renderOnce();
  await renderOnce();
  expect(captureCharFrame()).toContain("streamed reply");
});

test("a full chat still shows the Tasks count, and your message brings you back to the bottom", async () => {
  const { model, renderOnce, captureCharFrame, mockMouse } = await setup(130, 20);
  for (let i = 0; i < 30; i++) model.notice("line " + i);
  await renderOnce();
  await renderOnce();
  expect(captureCharFrame().split("\n")[0]).toContain("Tasks ◆ 3");
  for (let i = 0; i < 3; i++) {
    await mockMouse.scroll(20, 5, "up");
    await renderOnce();
  }
  model.say("my question");
  await renderOnce();
  await renderOnce();
  expect(captureCharFrame()).toContain("my question");
});

test("the chat stays put while you're scrolled up, and follows again at the bottom", async () => {
  const t = await setup(130, 20);
  for (let i = 0; i < 30; i++) t.model.notice("line " + i);
  await settle(t);
  for (let i = 0; i < 3; i++) await t.mockMouse.scroll(20, 5, "up");
  await settle(t);
  const read = t.captureCharFrame();
  expect(read).not.toContain("line 29");
  // The panel and the input's rule carry spinners, so only the chat's scrolled rows are compared.
  const rows = (f: string) =>
    f
      .split("\n")
      .map((l) => l.slice(0, 130 - 36))
      .filter((l) => /line \d+/.test(l));
  expect(rows(read)).not.toEqual([]);
  t.model.notice("a new notice");
  t.model.stream("streamed reply");
  t.model.stream("\n\nand more of it");
  t.model.tool("x1", "ls", "pending");
  t.model.warn("a warning");
  await settle(t);
  await settle(t);
  expect(rows(t.captureCharFrame())).toEqual(rows(read));
  for (let i = 0; i < 40; i++) await t.mockMouse.scroll(20, 5, "down");
  await settle(t);
  expect(t.captureCharFrame()).toContain("a warning");
  t.model.notice("followed again");
  await settle(t);
  await settle(t);
  expect(t.captureCharFrame()).toContain("followed again");
});

for (const how of ["ctrl+u", "the mouse wheel"] as const) {
  test(`a thread scrolled up with ${how} stays put, follows again at the bottom, and your reply jumps there`, async () => {
    const t = await setup(130);
    const add = (text: string) => t.model.addThread("T3", { kind: "say", from: "orchestrator", text });
    const shown = async () => {
      await settle(t);
      await settle(t);
      return t.captureCharFrame();
    };
    const up = async () => {
      if (how === "ctrl+u") t.mockInput.pressKey("u", { ctrl: true });
      else for (let i = 0; i < 10; i++) await t.mockMouse.scroll(20, 8, "up");
      return shown();
    };
    askAgain(t.model);
    for (let i = 0; i < 60; i++) add("line " + i);
    // Far enough ahead that a slow run's new lines still count as seen. Unread ones change the thread's height.
    t.model.loadSeen({ T3: Date.now() + 60_000 });
    await toTasks(t);
    const read = await up();
    expect(read).not.toContain("line 59");
    add("a new event");
    // The header above the thread may change, so only the scrolled rows are compared.
    const rows = (f: string) =>
      f
        .split("\n")
        .map((l) => l.slice(0, 94))
        .filter((l) => /line \d+|a new event/.test(l));
    expect(rows(await shown())).toEqual(rows(read));
    for (let i = 0; i < 40; i++) await t.mockMouse.scroll(20, 8, "down");
    expect(await shown()).toContain("a new event");
    add("followed again");
    expect(await shown()).toContain("followed again");
    expect(await up()).not.toContain("followed again");
    t.mockInput.pressKey("i");
    await settle(t);
    await t.mockInput.typeText("my reply");
    t.mockInput.pressEnter();
    const replied = await shown();
    expect(t.replies).toEqual(["T3: my reply"]);
    expect(replied).toContain("my reply");
    add("after the reply");
    expect(await shown()).toContain("after the reply");
  });
}

test("background steps share one block, apart from what you read", async () => {
  const { groupItems } = await import("../src/tui/lines.tsx");
  expect(groupItems(["you", "tool", "notice", "record", "orchestrator", "notice", "warning"])).toEqual([
    { activity: false, items: [0] },
    { activity: true, items: [1, 2, 3] },
    { activity: false, items: [4] },
    { activity: true, items: [5] },
    { activity: false, items: [6] },
  ]);
});

/** Where each of the words starts on screen. */
const columns = (frame: string, words: string[]) =>
  words.map((w) =>
    frame
      .split("\n")
      .find((l) => l.includes(w))
      ?.indexOf(w),
  );

test("every line of your multi-line message lines up under the first, in the chat and a thread", async () => {
  const long = "wrapstart " + "word ".repeat(40) + "wrapend";
  const t = await setup(100, 60);
  t.model.say("first\nsecond\n\nthird");
  t.model.say(long);
  await settle(t);
  const check = () => {
    const f = t.captureCharFrame();
    const [first, second, third] = columns(f, ["first", "second", "third"]);
    // Under You, indented like every section.
    expect(f).toMatch(/^ {3}first/m);
    expect([second, third]).toEqual([first, first]);
  };
  check();
  const rows = t.captureCharFrame().split("\n");
  const start = rows.findIndex((l) => l.includes("wrapstart"));
  const end = rows.findIndex((l) => l.includes("wrapend"));
  expect(end).toBeGreaterThan(start);
  for (const row of rows.slice(start + 1, end + 1)) expect(row.search(/\S/)).toBe(rows[start]!.indexOf("wrapstart"));

  const thread = await setup(130, 60);
  await toTasks(thread);
  recordReply(thread.model, "T3", "alpha\nbravo\n\ncharlie");
  await settle(thread);
  const f = thread.captureCharFrame();
  const [alpha, bravo, charlie] = columns(f, ["alpha", "bravo", "charlie"]);
  expect(f).toMatch(/You  \d\d:\d\d/);
  expect(f).not.toContain("› alpha");
  expect([bravo, charlie]).toEqual([alpha, alpha]);
});

test("markdown renders", async () => {
  const { model, renderOnce, captureCharFrame } = await setup(130);
  model.stream("\n\n**Bold** and `code`");
  await renderOnce();
  const f = captureCharFrame();
  expect(f).toContain("Bold and code");
  expect(f).not.toContain("**Bold**");
});

test("! runs a shell command and shows it in the chat's dimmed block, and the orchestrator hears of it with your next message", async () => {
  const model = createModel();
  const sent: string[] = [];
  const t = await testRender(() => <App model={model} onSubmit={(x) => sent.push(x)} onQuit={() => {}} />, {
    width: 130,
    height: 24,
  });
  await t.renderOnce();
  await t.mockInput.typeText("!echo orbit-shell");
  await settle(t);
  t.mockInput.pressEnter();
  await renderUntil(t, (f) => f.includes("! echo orbit-shell") && f.split("orbit-shell").length > 2);
  expect(sent).toEqual([]);
  const f = t.captureCharFrame();
  expect(f).toContain("! echo orbit-shell");
  expect(f).toContain("orbit-shell");
  const msg = model.withShell("what next?");
  expect(msg).toContain("$ echo orbit-shell\norbit-shell");
  expect(msg.endsWith("what next?")).toBe(true);
  expect(model.withShell("again")).toBe("again");
});

test("! turns the input rule's labels yellow, and clearing it turns them dim again", async () => {
  const { colour } = await import("../src/tui/theme.ts");
  const model = createModel();
  model.upsertTask({
    id: "T1",
    title: "Add login",
    stage: "build",
    status: "blocked",
    owned: [],
    tokens: { build: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 } },
  });
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 24,
  });
  await t.renderOnce();
  const tokens = () =>
    t
      .captureSpans()
      .lines.flatMap((l) => l.spans)
      .filter((x) => x.text.includes("tokens"))
      .at(-1)!
      .fg.toInts();
  const ints = (hex: string) => RGBA.fromHex(hex).toInts();
  expect(tokens()).toEqual(ints(colour.dim));
  await t.mockInput.typeText("!");
  await settle(t);
  expect(tokens()).toEqual(ints(colour.needsYou!));
  t.mockInput.pressBackspace();
  await settle(t);
  expect(tokens()).toEqual(ints(colour.dim));
  t.renderer.destroy();
});

test("a command's output shows its last 20 lines", async () => {
  const { shellTail } = await import("../src/tui/lines.tsx");
  const out = Array.from({ length: 30 }, (_, i) => "line " + (i + 1)).join("\n") + "\n";
  const lines = shellTail(out).split("\n");
  expect(lines.length).toBe(20);
  expect(lines[0]).toBe("line 11");
  expect(lines[19]).toBe("line 30");
});

test("! shows in the key list", async () => {
  const t = await setup(130);
  t.mockInput.pressKey("?");
  await settle(t);
  expect(t.captureCharFrame()).toContain("run a shell command");
});

test("Orbit's lines in the chat mark good outcomes with a check and bad ones with a cross", async () => {
  const t = await setup(130, 40);
  t.model.notice("T9 merged: https://example.com/pull/1", "good");
  t.model.notice("T8 is blocked at build. It's waiting in its thread.", "bad");
  t.model.notice("The spec agent is drafting T7's spec.");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toMatch(/✓ T9 \(#\d+\) merged/);
  expect(f).toContain("✗ T8 is blocked at build");
  expect(f).toContain("· The spec agent is drafting T7's spec.");
});

test("a notice that wraps keeps its later rows under its first word", async () => {
  const t = await setup(60, 30);
  t.model.notice(
    "The spec agent drafted T168's spec. It's queued: waiting for T162, which owns some of the same paths.",
  );
  await settle(t);
  const rows = t.captureCharFrame().split("\n");
  const i = rows.findIndex((r) => r.includes("· The spec agent"));
  expect(i).toBeGreaterThanOrEqual(0);
  const first = rows[i]!.indexOf("The spec agent");
  expect(first).toBeGreaterThan(0);
  const next = rows[i + 1]!;
  expect(next.trim().length).toBeGreaterThan(0);
  expect(next.length - next.trimStart().length).toBe(first);
});

test("the orchestrator's thread history skips progress lines, and labels and trims results", () => {
  const m = createModel();
  m.addThread("T1", { kind: "brief", text: "Do a." });
  m.addThread("T1", {
    kind: "result",
    stage: "review",
    role: "review",
    reviewer: "codex",
    verdict: "changes",
    risk: "medium",
    text: "x".repeat(2000),
  });
  for (let i = 0; i < 20; i++)
    m.addThread("T1", { kind: "progress", stage: "build", role: "implement", text: "Step " + i });
  const history = m.history("T1");
  expect(history).toBe("Brief: Do a.\n\nReview from codex · changes · medium risk:\n" + "x".repeat(1500) + "…");
});

test("a run of the same notice for different tasks is one line, and a different one starts a new line", async () => {
  const m = createModel({ planning: false });
  m.notice("The spec agent drafted T1's spec. A worker is starting.");
  for (const id of ["T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12"])
    m.notice(`The spec agent drafted ${id}'s spec. It's queued: waiting for a free worker. 2 are busy.`);
  m.notice("T5 merged: https://x/pull/5", "good");
  expect(m.state.items.map((x) => (x.kind === "notice" ? (x.ids?.length ?? 1) : 0))).toEqual([1, 11, 1]);
  const t = await testRender(() => <App model={m} onSubmit={() => {}} onQuit={() => {}} />, { width: 80, height: 20 });
  await t.renderOnce();
  const rows = t
    .captureCharFrame()
    .split("\n")
    .filter((l) => l.includes("spec agent drafted"));
  expect(rows).toHaveLength(2);
  expect(rows[1]).toMatch(/· T2 T3 .* \+\d+ · The spec agent drafted its spec\. It's queued/);
});

test("the chat is in sections by turn: YOU, ORCHESTRATOR with its reply's tokens, and ORBIT between them", async () => {
  const t = await chat();
  t.model.say("go");
  t.model.shell("ls", "a.ts", 0);
  t.model.setBusy(true);
  t.model.stream("On it.\n\n- one\n\n- two");
  t.model.replyTokens(2_150);
  t.model.setBusy(false);
  t.model.notice("T1 merged: https://x/pull/1", "good");
  await settle(t);
  const main = () =>
    t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.split("│")[0]!.trimEnd())
      .join("\n");
  const f = main();
  expect(f).toMatch(/^ YOU {2}\d\d:\d\d$/m);
  // Your ! command sits under YOU, its output under it.
  expect(f).toMatch(/^ {3}go\n\n {3}! ls\n {5}a\.ts/m);
  expect(f).toMatch(/^ ORCHESTRATOR {2}\d\d:\d\d · 2k tokens$/m);
  // A loose list reads tight.
  expect(f).toMatch(/^ {3}- one\n {3}- two/m);
  expect(f).toMatch(/^ ORBIT {2}\d\d:\d\d\n {3}✓ T1 merged/m);
  // The orchestrator thinking: its own section, with the spinner under it.
  t.model.setBusy(true);
  await settle(t);
  expect(still(main())).toMatch(/^ ORCHESTRATOR\n {3}⠋ thinking/m);
});

test("a reply's tokens show once, on the last section of its turn", async () => {
  const t = await chat();
  t.model.setBusy(true);
  t.model.stream("First.");
  t.model.notice("T1 started");
  t.model.tool("a", "Read a.ts", "completed");
  t.model.stream("Second.");
  t.model.replyTokens(41_800);
  t.model.setBusy(false);
  await settle(t);
  const heads = t
    .captureCharFrame()
    .split("\n")
    .filter((l) => /ORCHESTRATOR/.test(l));
  expect(heads).toHaveLength(2);
  expect(heads[0]).not.toContain("tokens");
  expect(heads[1]).toContain("42k tokens");
});

test("a record, notice or warning that lands mid-reply goes below the reply, which keeps every line under its heading", async () => {
  const t = await chat();
  const para = (i: number) => `Paragraph ${i}: pressing a letter sends it as your reply.`;
  const text = Array.from({ length: 40 }, (_, i) => para(i)).join("\n\n");
  // Cut mid-word, as a streamed chunk can be.
  const cut = text.indexOf(para(30)) + "Paragraph 30: press".length;
  t.model.say("go");
  t.model.setBusy(true);
  t.model.stream(text.slice(0, cut));
  await settle(t);
  t.model.record("yes", "You approved T1's spec");
  t.model.notice("T1 started");
  t.model.warn("a warning");
  const before = Date.now();
  await Bun.sleep(2);
  t.model.stream(text.slice(cut));
  // Headless reads get the reply again, since it grew.
  expect(t.model.chatSince(before).map((x) => x.kind)).toEqual(["orchestrator"]);
  t.model.setBusy(false);
  await settle(t);
  expect(t.captureCharFrame()).not.toContain(para(0));
  const lines = () =>
    t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.split("│")[0]!.trim());
  for (let i = 0; i < 100; i++) await t.mockMouse.scroll(20, 5, "up");
  await settle(t);
  for (let i = 0; i < 100 && !lines().some((l) => l.startsWith("ORCHESTRATOR")); i++)
    await t.mockMouse.scroll(20, 5, "down");
  const head = lines().findIndex((l) => l.startsWith("ORCHESTRATOR"));
  expect(lines()[head + 1]).toBe(para(0));
  const seen: string[] = [];
  for (let i = 0; i < 100; i++) {
    for (const l of lines()) if (l && !seen.includes(l)) seen.push(l);
    await t.mockMouse.scroll(20, 5, "down");
    await settle(t);
  }
  expect(seen.filter((l) => l.startsWith("Paragraph"))).toEqual(Array.from({ length: 40 }, (_, i) => para(i)));
  // Scrolled to the bottom: what landed mid-reply is below its last line.
  expect(lines().join("\n")).toMatch(/Paragraph 39.*\n\nORBIT.*\n.*You approved T1's spec\n.*T1 started\n.*a warning/);
});

test("a new turn's reply doesn't join the last one across a notice", async () => {
  const t = await chat();
  t.model.setBusy(true);
  t.model.stream("First.");
  t.model.setBusy(false);
  t.model.notice("T1 started");
  t.model.setBusy(true);
  t.model.stream("Second.");
  expect(t.model.state.items.map((x) => x.kind)).toEqual(["orchestrator", "notice", "orchestrator"]);
});

test("the chat records your answers in plain words, naming the task", async () => {
  const { answerWordsFor } = await import("../src/tui/model.ts");
  expect(answerWordsFor("merge", "T96-merge-1", "T96")).toBe("approved T96's merge");
  expect(answerWordsFor("approved", "T3-spec-1", "T3")).toBe("approved T3's spec");
  expect(answerWordsFor("retry", "T3-blocked-1", "T3")).toBe("retried T3");
  expect(answerWordsFor("leave it", "T3-merge-1", "T3")).toBe("left T3's PR for you to merge");
  expect(answerWordsFor("ship", "T3-x-1", "T3")).toBe("ship T3");
  // Turning the sandbox off is about the repo, so it names no task.
  expect(answerWordsFor("chose to turn the sandbox off", "T3-sandbox-1", "T3")).toBe("chose to turn the sandbox off");
});

test("a speaker's run keeps one heading across the unread marker, and the lines after it keep their bar", async () => {
  const { speakerGroups } = await import("../src/tui/thread.tsx");
  const kinds = ["move", "orchestrator", "new", "orchestrator", "you"];
  const groups = speakerGroups(
    [
      { activity: true, items: [0] },
      { activity: false, items: [1] },
      { activity: false, items: [2] },
      { activity: false, items: [3] },
      { activity: false, items: [4] },
    ],
    kinds,
  );
  expect(groups.filter((g) => g.voice === "orchestrator").map((g) => !!g.continued)).toEqual([false, true]);
  expect(groups.filter((g) => g.voice === "you").map((g) => !!g.continued)).toEqual([false]);

  const model = createModel({ quiet: false });
  model.upsertTask({
    id: "T3",
    title: "Add a",
    stage: "merge",
    status: "needs-you",
    owned: [],
    pr: "https://github.com/you/repo/pull/222",
  });
  model.addThread("T3", { kind: "move", stage: "build", text: "Moved to build", at: 1 });
  model.addThread("T3", { kind: "say", at: 2, from: "orchestrator", text: "Seen before." });
  model.addThread("T3", { kind: "say", at: 3, from: "orchestrator", text: "Unread after." });
  model.message({
    id: "T3-merge-a",
    taskId: "T3",
    stage: "merge",
    from: "Orbit",
    title: "T3 Add a - PR held for you",
    summary: "held",
  });
  // The thread was last open after the first line.
  model.loadSeen({ T3: 2 });
  model.openThread("T3");
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} autonomy={() => "hands-on"} />,
    { width: 100, height: 40 },
  );
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).toContain("Seen before.");
  expect(f).toContain("Unread after.");
  expect(f.match(/Orchestrator  \d\d:\d\d/g)).toHaveLength(1);
  t.renderer.destroy();
});

test("two orchestrator replies from different turns don't run together", async () => {
  const { model, renderOnce, captureCharFrame } = await setup(130, 20);
  model.setBusy(true);
  model.stream("...useAgentsOwnMcpServers: false");
  model.setBusy(false);
  model.setBusy(true);
  model.stream("Night. I'll keep the tasks moving");
  await renderOnce();
  await renderOnce();
  const lines = captureCharFrame().split("\n");
  expect(lines.join("\n")).not.toContain("falseNight");
  expect(lines.some((l) => l.includes("Night.") && !l.includes("false"))).toBe(true);
});

// T225: PR links in Orbit's chat lines.
test("a PR's URL in a notice, record or warning shows as ↗ #N, and a click on the number opens it", async () => {
  const model = createModel();
  const url = (n: number) => "https://github.com/olimorris/agentsdk.nvim/pull/" + n;
  model.notice("T55 done: its PR was merged outside Orbit: " + url(113), "good");
  model.record("handled", "T56 - see " + url(114) + ".");
  model.warn("T57 is stuck on " + url(115));
  const opened: string[] = [];
  const t = await testRender(
    () => (
      <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} onCopy={() => {}} />
    ),
    { width: 130, height: 30 },
  );
  try {
    await settle(t);
    const frame = t.captureCharFrame();
    expect(frame).not.toContain("github.com");
    const rows = frame.split("\n");
    for (const n of [113, 114, 115]) {
      const at = rows.findIndex((l) => l.includes("#" + n));
      expect(rows[at]).toContain("↗\u00a0#" + n);
      const spans = t.captureSpans().lines[at]!.spans;
      const underlined = spans.filter((s) => s.attributes & TextAttributes.UNDERLINE).map((s) => s.text);
      expect(underlined).toEqual(["#" + n]);
      // The icon isn't a link. Both ends of the number are.
      const col = rows[at]!.indexOf("#" + n);
      await t.mockMouse.click(col - 2, at);
      await t.mockMouse.click(col, at);
      await t.mockMouse.click(col + 3, at);
      await t.mockMouse.click(col + 4, at);
      await settle(t);
      expect(opened.splice(0)).toEqual([url(n), url(n)]);
    }
    expect(model.state.items.map((i) => (i as { text: string }).text).join(" ")).toContain(url(113));
    expect(model.state.focus).toBe("input");
  } finally {
    t.renderer.destroy();
  }
});

test("a wrapped record lines up under its text, and its PR number still opens on a later line", async () => {
  const model = createModel();
  const pr = "https://github.com/o/r/pull/113";
  model.record(
    "handled",
    "T55 " + "Document what an ACP agent does without asking - ".repeat(2) + "it was merged outside Orbit: " + pr,
  );
  const opened: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} />,
    { width: 70, height: 30 },
  );
  try {
    await settle(t);
    const rows = t.captureCharFrame().split("\n");
    const first = rows.findIndex((l) => l.includes("T55"));
    const last = rows.findIndex((l) => l.includes("#113"));
    expect(last).toBeGreaterThan(first);
    const indent = rows[first]!.indexOf("T55");
    for (const row of rows.slice(first + 1, last + 1)) expect(row.search(/\S/)).toBe(indent);
    await t.mockMouse.click(rows[last]!.indexOf("#113") + 1, last);
    await settle(t);
    expect(opened).toEqual([pr]);
  } finally {
    t.renderer.destroy();
  }
});

test("a merged run of notices shows ↗ #N too, and its number opens the PR", async () => {
  const model = createModel();
  const pr = "https://github.com/o/r/pull/9";
  model.notice("T1: merged " + pr, "good");
  model.notice("T2: merged " + pr, "good");
  const opened: string[] = [];
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} />,
    { width: 130, height: 30 },
  );
  try {
    await settle(t);
    const rows = t.captureCharFrame().split("\n");
    const at = rows.findIndex((l) => l.includes("T1 T2 ·"));
    expect(rows[at]).toContain("↗\u00a0#9");
    await t.mockMouse.click(rows[at]!.indexOf("#9"), at);
    await settle(t);
    expect(opened).toEqual([pr]);
  } finally {
    t.renderer.destroy();
  }
});

test("a moved reply streams above the divider, without being last, and only new lines have the bar", async () => {
  const { threadItems } = await import("../src/tui/thread.tsx");
  const model = createModel({ quiet: false });
  model.upsertTask({ id: "T3", title: "Add a", stage: "merge", status: "working", owned: [] });
  model.addThread("T3", { kind: "say", from: "you", text: "did it pass?", at: 1 });
  model.addThread("T3", { kind: "move", stage: "build", text: "Moved to build", at: 2 });
  model.addThread("T3", { kind: "progress", stage: "build", role: "implement", text: "read already", at: 3 });
  model.loadSeen({ T3: 4 });
  model.openThread("T3");
  model.setBusy(true);
  model.threadStream("T3", "Yes, it passed.");
  const last = () => threadItems(model.state.threads.T3!, model.state.messages, [], 4);
  expect(last().find((i) => i.kind === "orchestrator")!.tail).toBe(true);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 100,
    height: 40,
  });
  await settle(t);
  const lines = t
    .captureCharFrame()
    .split("\n")
    .map((l) => l.split("│  ")[0]!);
  const at = (text: string) => lines.findIndex((l) => l.includes(text));
  expect(at("Yes, it passed.")).toBeGreaterThan(at("did it pass?"));
  expect(at("Yes, it passed.")).toBeLessThan(at("── build"));
  expect(lines[at("Yes, it passed.")]).toMatch(/^ │ /);
  expect(lines[at("read already")]).not.toContain("│");
  t.renderer.destroy();
});

test("a chat line about one task has its PR number at the first mention, and one naming several keeps bare IDs", () => {
  const pr = "https://github.com/o/r/pull/441";
  const tasks = [
    { id: "T259", pr },
    { id: "T260", pr: "https://github.com/o/r/pull/442" },
    { id: "T3" },
    { id: "T4", pr: "https://github.com/o/r/pulls" },
  ];
  const text = (s: string) =>
    namedLine(s, tasks)
      .map((p) => p.text)
      .join("");
  const links = (s: string) =>
    namedLine(s, tasks)
      .filter((p) => p.url)
      .map((p) => [p.text, p.url]);
  // Its own PR's URL goes from the end, with what led to it.
  expect(text(`T259 merged: ${pr}`)).toBe("T259 (#441) merged");
  expect(text(`T259 draft PR opened - ${pr}`)).toBe("T259 (#441) draft PR opened");
  expect(links(`T259 merged: ${pr}`)).toEqual([["#441", pr]]);
  // Another PR's URL stays, and so does its own mid-line.
  expect(text("T259 waits on https://github.com/o/r/pull/9")).toBe("T259 (#441) waits on ↗\u00a0#9");
  expect(links(`T259: ${pr} is held`)).toEqual([
    ["#441", pr],
    ["#441", pr],
  ]);
  // Only the first mention, wherever it is.
  expect(text("You approved T259's spec. T259 starts.")).toBe("You approved T259 (#441)'s spec. T259 starts.");
  // A branch or path isn't a mention, nor does it make a line name two tasks.
  expect(text("Kept orbit/T259 and .orbit/worktrees/T259/src and T259-notes.md and T259.md")).toBe(
    "Kept orbit/T259 and .orbit/worktrees/T259/src and T259-notes.md and T259.md",
  );
  expect(text("Kept .orbit/worktrees/T260 for T259.")).toBe("Kept .orbit/worktrees/T260 for T259 (#441).");
  // Several tasks, no PR, a PR with no number to read, and a task Orbit doesn't have.
  for (const line of [
    "T259's checks fail too. Orbit created T260 to fix it.",
    "T259, T3: merged",
    "T3 is blocked.",
    "T4 merged: https://github.com/o/r/pulls",
    "T99 merged",
  ])
    expect(text(line)).toBe(line);
  // "(#12)" someone wrote isn't a link.
  expect(links("T3: fix the gate (#12)")).toEqual([]);
});

test("notices, records and warnings show the PR number, and only it is underlined and opens the PR", async () => {
  const model = createModel();
  const pr = (n: number) => "https://github.com/o/r/pull/" + n;
  model.notice("T51 merged: " + pr(151), "good");
  model.record("reply", "You replied about T52");
  model.warn("T53 needs a look");
  model.notice("The spec agent drafted T51's spec.");
  model.notice("The spec agent drafted T52's spec.");
  model.notice("T54 is blocked.", "bad");
  const task = (n: number, url?: string): Task => ({
    id: "T" + n,
    title: "Title",
    stage: "merge",
    status: "done",
    owned: [],
    pr: url,
  });
  model.setTasks([task(51, pr(151)), task(52, pr(152)), task(53, pr(153)), task(54)]);
  const saved = JSON.stringify(model.state.items);
  const opened: string[] = [];
  const t = await testRender(
    () => (
      <App model={model} onSubmit={() => {}} onQuit={() => {}} onOpenUrl={(u) => opened.push(u)} onCopy={() => {}} />
    ),
    { width: 100, height: 30 },
  );
  try {
    await settle(t);
    const rows = () => t.captureCharFrame().split("\n");
    expect(rows().some((l) => l.includes("✓ T51 (#151) merged") && !l.includes("↗"))).toBe(true);
    expect(rows().some((l) => l.includes("You replied about T52 (#152)"))).toBe(true);
    expect(rows().some((l) => l.includes("⚠ T53 (#153) needs a look"))).toBe(true);
    expect(rows().some((l) => l.includes("T51 T52 · The spec agent drafted its spec."))).toBe(true);
    for (const n of [151, 152, 153]) {
      const at = rows().findIndex((l) => l.includes("#" + n));
      expect(
        t
          .captureSpans()
          .lines[at]!.spans.filter((s) => s.attributes & TextAttributes.UNDERLINE)
          .map((s) => s.text),
      ).toEqual(["#" + n]);
      const col = rows()[at]!.indexOf("#" + n);
      for (const x of [col - 1, col, col + 3, col + 4]) await t.mockMouse.click(x, at);
      await t.mockMouse.click(col, at, 2);
      expect(opened.splice(0)).toEqual([pr(n), pr(n)]);
    }
    // An older line gains the number once the task's PR opens. What's saved doesn't change.
    expect(rows().some((l) => l.includes("✗ T54 is blocked."))).toBe(true);
    model.upsertTask(task(54, pr(154)));
    await settle(t);
    expect(rows().some((l) => l.includes("✗ T54 (#154) is blocked."))).toBe(true);
    expect(JSON.stringify(model.state.items)).toBe(saved);
  } finally {
    t.renderer.destroy();
  }
});

test("a helper's line ends with its step, which gives way before the title, and the time stays whole", () => {
  const line = (step: string | undefined, width: number, title = "Architecture review") =>
    helperText(title, "3m12s", step, width);
  expect(line("Read src/runtime.ts", 80)).toBe("Architecture review · 3m12s · Read src/runtime.ts");
  // A shell call is only its command, on one line.
  expect(line("Run cd /tmp/x && bun test\n  test/a.test.ts", 80)).toBe(
    "Architecture review · 3m12s · bun test test/a.test.ts",
  );
  for (const none of [undefined, "", "  "]) expect(line(none, 80)).toBe("Architecture review · 3m12s");
  // At most 40 columns, however wide the terminal is.
  const long = "Run grep -rn " + "needle ".repeat(20) + "src";
  const step = line(long, 200).slice("Architecture review · 3m12s · ".length);
  expect(Bun.stringWidth(step)).toBe(40);
  expect(step).toMatch(/^grep .*….*src$/);
  // The head is 27 columns and a separator 3, so 38 leaves the step 8.
  expect(line(long, 38)).toMatch(/^Architecture review · 3m12s · .*…/);
  expect(line(long, 37)).toBe("Architecture review · 3m12s");
  // A short step that fits whole shows in less.
  expect(line("Run ls", 32)).toBe("Architecture review · 3m12s · ls");
  expect(line("Run ls", 31)).toBe("Architecture review · 3m12s");
  expect(line(long, 27)).toBe("Architecture review · 3m12s");
  expect(line(long, 26)).toBe("Architecture revi… · 3m12s");
  for (const title of ["Architecture review", "設計レビュー".repeat(4)])
    for (let w = 12; w < 100; w++) {
      expect(Bun.stringWidth(line(long, w, title))).toBeLessThanOrEqual(w);
      expect(line(long, w, title)).toContain(" · 3m12s");
    }
});

test("each running helper's line follows its own step, with no separator before the first", async () => {
  const model = createModel();
  model.say("Audit it");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 100,
    height: 30,
  });
  const at = Date.now() - 3_900_000;
  const lines = async () => {
    await settle(t);
    return still(t.captureCharFrame())
      .split("\n")
      .filter((l) => l.includes("1h05m"))
      .map((l) => l.trim());
  };
  model.setHelpers([
    { id: "a", title: "Review", at },
    { id: "b", title: "Audit", at },
  ]);
  expect(await lines()).toEqual(["⠋ Review · 1h05m", "⠋ Audit · 1h05m"]);
  model.setHelpers([
    { id: "a", title: "Review", at, step: "Read src/a.ts" },
    { id: "b", title: "Audit", at, step: "Run bun test" },
  ]);
  expect(await lines()).toEqual(["⠋ Review · 1h05m · Read src/a.ts", "⠋ Audit · 1h05m · bun test"]);
  model.setHelpers([{ id: "b", title: "Audit", at, step: "Grep needle" }]);
  expect(await lines()).toEqual(["⠋ Audit · 1h05m · Grep needle"]);
});
