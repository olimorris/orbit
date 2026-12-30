// One-line tool calls, the fold line and what is cut to fit.
import { expect, test } from "bun:test";
import { App } from "../src/tui/app.tsx";
import { createModel } from "../src/tui/model.ts";
import {
  fitText,
  foldSpans,
  pathCut,
  shellTarget,
  shortenPaths,
  splitTool,
  toolLine,
  toolText,
} from "../src/tui/tools.ts";
import { holdToolTick, toolTickRunning, ActivityLine } from "../src/tui/lines.tsx";
import { markLinks } from "../src/tui/tools.ts";
import { createSignal } from "solid-js";
import { closeRenders, darkTerminal, testRender, setup, toTasks, settle, chat } from "./fixtures/tui.tsx";

closeRenders();
darkTerminal();

test("a wide-character tool title is cut with … inside the row", async () => {
  const { clip } = await import("../src/tui/tools.ts");
  const c = clip("日本語のとても長いタイトル", 9);
  expect(c.endsWith("…")).toBe(true);
  expect(Bun.stringWidth(c)).toBeLessThanOrEqual(9);
});

test("a long multiline tool title in the chat is one line ending with …", async () => {
  const t = await setup(80);
  t.model.toggleTools();
  t.model.tool("long1", "Run cat <<EOF\nbody line\n\n  " + "x".repeat(200), "completed");
  await settle(t);
  const rows = t
    .captureCharFrame()
    .split("\n")
    .filter((l) => l.includes("cat <<EOF"));
  expect(rows).toHaveLength(1);
  // The heredoc shows its first line and how many follow.
  expect(rows[0]).toMatch(/\d\d:\d\d ✓ cat <<EOF ⏎ \+3 lines\s*$/);
  expect(t.captureCharFrame()).not.toContain("body line");
  // A command with no heredoc is cut in the middle, and keeps its end.
  t.model.tool("long2", "Run cd /tmp/work && bun test " + "x".repeat(200), "failed");
  await settle(t);
  const cut = t
    .captureCharFrame()
    .split("\n")
    .find((l) => l.includes("bun test"))!;
  expect(cut).toMatch(/\d\d:\d\d ✗ bun test x+…x+\s*$/);
});
const folds = (f: string) => [...f.matchAll(/^ *│? ?(.+?) · ctrl\+t/gm)].map((x) => x[1]);

test("the chat folds each turn's tool calls into one line, counting live, and keeps the rest of the block", async () => {
  const t = await chat();
  t.model.say("go");
  t.model.setBusy(true);
  t.model.tool("a", "Read a.ts", "completed");
  await settle(t);
  expect(folds(t.captureCharFrame())).toEqual(["✓ 1 tool call"]);
  t.model.notice("T1 started");
  t.model.shell("ls", "shell output", 0);
  // A message sent mid-turn doesn't start a new turn.
  t.model.setBusy(true);
  t.model.tool("b", "Read b.ts", "completed");
  t.model.stream("Here is what I found.");
  t.model.tool("c", "Read c.ts", "completed");
  t.model.setBusy(false);
  // A wake-up turn: no message of yours, only tool calls.
  t.model.setBusy(true);
  t.model.tool("d", "Read d.ts", "completed");
  t.model.tool("e", "Read e.ts", "completed");
  t.model.setBusy(false);
  await settle(t);
  const f = t.captureCharFrame();
  expect(folds(f)).toEqual(["✓ 3 tool calls", "✓ 2 tool calls"]);
  expect(f).not.toContain("Read a.ts");
  expect(f.indexOf("✓ 3 tool calls")).toBeLessThan(f.indexOf("T1 started"));
  expect(f.indexOf("T1 started")).toBeLessThan(f.indexOf("shell output"));
  expect(f.indexOf("shell output")).toBeLessThan(f.indexOf("Here is what I found."));
});

test("ctrl+t shows and folds tool calls from the chat's input and the rail, without typing", async () => {
  const t = await chat();
  t.model.say("go");
  t.model.setBusy(true);
  t.model.tool("a", "Read a.ts", "completed");
  t.model.tool("b", "Read b.ts", "completed");
  t.model.setBusy(false);
  await settle(t);
  await t.mockInput.typeText("hi");
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(t.model.state.showTools).toBe(true);
  const f = t.captureCharFrame();
  expect(f).toMatch(/\d\d:\d\d ✓ Read a\.ts/);
  expect(f).toMatch(/\d\d:\d\d ✓ Read b\.ts/);
  expect(folds(f)).toEqual([]);
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(folds(t.captureCharFrame())).toEqual(["✓ 2 tool calls"]);
  // Plain t only types.
  t.mockInput.pressKey("t");
  await settle(t);
  expect(t.model.state.showTools).toBe(false);
  t.mockInput.pressEnter();
  await settle(t);
  expect(t.sent).toEqual(["hit"]);
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(t.model.state.showTools).toBe(true);
});

test("ctrl+t toggles on a thread and in its reply input, and plain t doesn't", async () => {
  const t = await setup(130, 40);
  await toTasks(t);
  t.mockInput.pressKey("t");
  await settle(t);
  expect(t.model.state.showTools).toBe(false);
  t.mockInput.pressKey("i");
  await settle(t);
  expect(t.model.state.replying).toBe(true);
  await t.mockInput.typeText("not");
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(t.model.state.showTools).toBe(true);
  t.mockInput.pressKey("t");
  await settle(t);
  expect(t.model.state.showTools).toBe(true);
  expect(t.captureCharFrame()).toContain("nott");
});

test("the chat and threads share the tool-call toggle, both ways", async () => {
  const t = await setup(130, 40);
  t.model.setQuiet(false);
  t.model.setBusy(true);
  t.model.tool("chat1", "Read chat.ts", "completed");
  t.model.setBusy(false);
  t.model.feed("T3", { kind: "tool", id: "f1", title: "Read thread.ts", status: "completed" });
  await settle(t);
  // Shown from the chat's panel, so threads list them too.
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/\d\d:\d\d ✓ Read chat\.ts/);
  t.model.openThread("T3");
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/\d\d:\d\d ✓ Read thread\.ts/);
  // Folded from the thread, so the chat folds too.
  t.mockInput.pressKey("t", { ctrl: true });
  await settle(t);
  expect(t.captureCharFrame()).not.toMatch(/\d\d:\d\d ✓ Read thread\.ts/);
  t.model.openTab("chat");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).not.toMatch(/\d\d:\d\d ✓ Read chat\.ts/);
  expect(f).toContain("✓ 1 tool call · ctrl+t");
});

test("a path is cut in the middle: as many leading folders as fit, then …, then the file", () => {
  expect(pathCut("src/tui/deeply/nested/file3.ts", 40)).toBe("src/tui/deeply/nested/file3.ts");
  expect(pathCut("src/tui/deeply/nested/file3.ts", 20)).toBe("src/tui/…/file3.ts");
  expect(pathCut("src/tui/deeply/nested/file3.ts", 25)).toBe("src/tui/deeply/…/file3.ts");
  // The first folder always stays, then the file's own end when even that is too long.
  expect(pathCut("src/tui/deeply/nested/file3.ts", 14)).toBe("src/…/file3.ts");
  expect(pathCut("src/a/very-long-file-name.ts", 14)).toBe("…-file-name.ts");
  // An absolute path keeps its first folder.
  expect(pathCut("/Users/oli/work/orbit/src/app.tsx", 24)).toBe("/Users/oli/…/app.tsx");
  for (const n of [8, 14, 20, 30])
    expect(Bun.stringWidth(pathCut("src/tui/deeply/nested/file3.ts", n))).toBeLessThanOrEqual(n);
});

test("a tool call is a verb and a target, and a shell target is one line", () => {
  expect(splitTool("Read src/a.ts")).toEqual({ verb: "Read", target: "src/a.ts" });
  expect(splitTool("Compact")).toEqual({ verb: "Compact", target: "" });
  expect(shellTarget("cd /work/tree && bun   test\n  --bail")).toEqual({ text: "bun test --bail", more: 0 });
  expect(shellTarget("cd '/my dir' && ls")).toEqual({ text: "ls", more: 0 });
  expect(shellTarget("cat <<EOF > a.md\nline\n\nend\nEOF")).toEqual({ text: "cat <<EOF > a.md", more: 4 });
  expect(shellTarget("cd x && cat > p.ts <<'EOF'\nbody\nEOF\nbun p.ts")).toEqual({
    text: "cat > p.ts <<'EOF'",
    more: 3,
  });
});

const WT = "/Users/me/repo/.orbit/state/worktrees/T7";

test("a tool call's text drops the cd, and its paths are relative to the worktree or start with ~", () => {
  const o = { task: "T7", home: "/Users/me" };
  expect(toolText(`Run cd ${WT} && bun test test/prune.test.ts`, o)).toBe("bun test test/prune.test.ts");
  expect(toolText(`Run cd ${WT}; bun test test/prune.test.ts`, o)).toBe("bun test test/prune.test.ts");
  expect(toolText(`Read ${WT}/src/tui/tools.ts`, o)).toBe("Read src/tui/tools.ts");
  expect(toolText(`Run ls ${WT}`, o)).toBe("ls .");
  expect(toolText("Read /Users/me/notes/a.md", o)).toBe("Read ~/notes/a.md");
  // Another task's worktree is just a path under home.
  expect(shortenPaths("Read /Users/me/repo/.orbit/state/worktrees/T70/a.ts", o)).toBe(
    "Read ~/repo/.orbit/state/worktrees/T70/a.ts",
  );
  expect(toolText("Run cat <<EOF\na\nb", o)).toBe("cat <<EOF ⏎ +2 lines");
});

test("a row too long cuts its paths in the middle, longest first, then the middle of the text, never the end", () => {
  const read = "Read src/tui/deeply/nested/file3.ts";
  expect(fitText(read, 40)).toBe(read);
  expect(fitText(read, 25)).toBe("Read src/tui/…/file3.ts");
  const two = "diff src/tui/deeply/nested/a.ts src/x.ts";
  expect(fitText(two, 36)).toBe("diff src/tui/deeply/…/a.ts src/x.ts");
  const cmd = "bun test --bail --timeout 20000 --coverage --reporter=junit test/queue.test.ts";
  const cut = fitText(cmd, 40);
  expect(Bun.stringWidth(cut)).toBeLessThanOrEqual(40);
  expect(cut).toContain("…");
  expect(cut.endsWith("queue.test.ts")).toBe(true);
});

test("a tool line is time, status, tool, with no right-aligned result", () => {
  const at = new Date(2026, 0, 2, 9, 5).getTime();
  const l = toolLine({ title: "Read src/tui/tools.ts", status: "completed", at }, 60);
  expect(l).toEqual({ time: "09:05 ", state: "ok", text: "Read src/tui/tools.ts" });
  expect(toolLine({ title: "Run x", status: "failed", at }, 60).state).toBe("fail");
  expect(toolLine({ title: "Run x", status: "in_progress", at }, 60).state).toBe("run");
  expect(toolLine({ title: "Run ls" }, 30).time).toBe("");
  const long = toolLine({ title: "Run " + "x".repeat(100), status: "failed", at }, 40);
  expect(Bun.stringWidth(long.time + "✗ " + long.text)).toBe(40);
});

test("the fold line is a running call, a count, or the failed latest call, then the hint", () => {
  const text = (t: ReturnType<typeof foldSpans>) => t.map((s) => s.text).join("");
  const done = [
    { title: "Read a.ts", status: "completed" },
    { title: "Run bun test test/prune.test.ts", status: "completed" },
  ];
  expect(text(foldSpans(done, 80))).toBe("✓ 2 tool calls · ctrl+t");
  expect(foldSpans(done, 80)[0]).toEqual({ text: "✓", tone: "ok" });
  expect(
    foldSpans(done, 80)
      .slice(1)
      .every((s) => !s.tone),
  ).toBe(true);
  expect(text(foldSpans(done.slice(1), 80))).toBe("✓ 1 tool call · ctrl+t");
  // Every call counts, not only the ones ctrl+t lists.
  expect(
    text(
      foldSpans(
        Array.from({ length: 40 }, () => done[0]!),
        80,
      ),
    ),
  ).toBe("✓ 40 tool calls · ctrl+t");
  const bad = foldSpans([...done, { title: "Run bun test", status: "failed" }], 80);
  expect(text(bad)).toBe("✗ bun test · ctrl+t");
  expect(bad[0]).toEqual({ text: "✗", tone: "fail" });
  const running = foldSpans([...done, { title: "Run bun test", status: "in_progress" }], 80, { spin: "⠹" });
  expect(text(running)).toBe("⠹ bun test · ctrl+t");
  expect(running.every((s) => !s.tone)).toBe(true);
  // The latest running call shows, though later calls have finished or failed.
  const side = [
    { title: "Run a", status: "in_progress" },
    { title: "Run b", status: "pending" },
    { title: "Run c", status: "completed" },
    { title: "Run d", status: "failed" },
  ];
  expect(text(foldSpans(side, 80))).toBe("⠋ b · ctrl+t");
  // An earlier failure followed by a completed call shows the count.
  expect(
    text(
      foldSpans(
        [
          { title: "Run a", status: "failed" },
          { title: "Run c", status: "completed" },
        ],
        80,
      ),
    ),
  ).toBe("✓ 2 tool calls · ctrl+t");
});

test("the fold line never passes its width, and keeps ' · ctrl+t' whole wherever it fits", () => {
  const text = (t: ReturnType<typeof foldSpans>) => t.map((s) => s.text).join("");
  const long = "Run " + "x".repeat(60);
  for (const status of ["completed", "failed", "in_progress"]) {
    for (let w = 1; w <= 40; w++) {
      const out = text(foldSpans([{ title: long, status }], w));
      expect(Bun.stringWidth(out)).toBeLessThanOrEqual(w);
      expect(out).not.toContain("\n");
      if (w >= Bun.stringWidth(" · ctrl+t")) expect(out.endsWith(" · ctrl+t")).toBe(true);
    }
  }
  expect(text(foldSpans([{ title: long, status: "failed" }], 30))).toMatch(/^✗ x+…x+ · ctrl\+t$/);
});

test("a leading cd goes from a call with or without Run in its title", () => {
  for (const run of ["", "Run "]) {
    for (const sep of [";", " &&"]) {
      const title = `${run}cd /some/dir${sep} grep -rn x src`;
      expect(toolText(title)).toBe("grep -rn x src");
      expect(toolLine({ title }, 60).text).toBe("grep -rn x src");
      expect(
        foldSpans([{ title, status: "failed" }], 60)
          .map((s) => s.text)
          .join(""),
      ).toBe("✗ grep -rn x src · ctrl+t");
    }
  }
  // Only a leading cd goes.
  expect(toolText("ls; cd /some/dir && pwd")).toBe("ls; cd /some/dir && pwd");
});

test("the chat and a thread draw the same fold line for the same calls", async () => {
  const model = createModel({ quiet: false });
  model.setTasks([{ id: "T7", title: "Title T7", stage: "build", status: "working", owned: [] }]);
  const calls: [string, string, string][] = [
    ["a", "Read a.ts", "completed"],
    ["b", "cd /some/dir; grep -rn x src", "in_progress"],
  ];
  model.setBusy(true);
  for (const [id, title, status] of calls) {
    model.tool(id, title, status);
    model.feed("T7", { kind: "tool", id, title, status });
  }
  model.setBusy(false);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 30,
  });
  try {
    const fold = async () => {
      await settle(t);
      return t
        .captureCharFrame()
        .split("\n")
        .find((l) => l.includes("· ctrl+t"))!;
    };
    const both = async (want: RegExp) => {
      model.openTab("chat");
      expect(await fold()).toMatch(want);
      model.openThread("T7");
      expect(await fold()).toMatch(want);
    };
    await both(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] grep -rn x src · ctrl\+t/);
    expect(toolTickRunning()).toBe(true);
    const done = (status: string) => {
      model.tool("b", "", status);
      model.feed("T7", { kind: "tool", id: "b", title: "", status });
    };
    done("failed");
    await both(/✗ grep -rn x src · ctrl\+t/);
    expect(toolTickRunning()).toBe(false);
    done("completed");
    await both(/✓ 2 tool calls · ctrl\+t/);
  } finally {
    t.renderer.destroy();
  }
});

test("the fold line's spinner turns on the shared timer, which stops with the last running call", async () => {
  const [status, setStatus] = createSignal("in_progress");
  const t = await testRender(
    () => (
      <ActivityLine item={{ kind: "fold", tools: [{ title: "Run bun run typecheck", status: status() }] }} width={60} />
    ),
    { width: 60, height: 3 },
  );
  try {
    const mark = async () => {
      await t.renderOnce();
      return t.captureCharFrame().trimStart()[0]!;
    };
    await settle(t);
    const first = await mark();
    expect("⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏").toContain(first);
    let next = first;
    for (let i = 0; i < 40 && next === first; i++) {
      await Bun.sleep(20);
      next = await mark();
    }
    expect(next).not.toBe(first);
    setStatus("completed");
    await settle(t);
    expect(toolTickRunning()).toBe(false);
    expect(t.captureCharFrame()).toContain("✓ 1 tool call · ctrl+t");
  } finally {
    t.renderer.destroy();
  }
});

test("markLinks puts ↗ before a link's text and leaves code, images and marked links alone", () => {
  expect(markLinks("see [docs](https://x.y/z) now")).toBe("see ↗ [docs](https://x.y/z) now");
  expect(markLinks("`[a](b)` and [c](d)")).toBe("`[a](b)` and ↗ [c](d)");
  expect(markLinks("![img](a.png)")).toBe("![img](a.png)");
  expect(markLinks("[↗ done](u)")).toBe("[↗ done](u)");
  expect(markLinks("↗ [done](u)")).toBe("↗ [done](u)");
});

test("a Markdown link shows ↗ in the chat and in a thread, and inline code is unchanged", async () => {
  const model = createModel({ quiet: false });
  model.setTasks([{ id: "T1", title: "Title T1", stage: "build", status: "working", owned: [] }]);
  model.addThread("T1", {
    kind: "say",
    from: "orchestrator",
    text: "Thread link [thread docs](https://x.y/t) and `[code](c)`.",
  });
  model.setBusy(true);
  model.stream("Chat link [chat docs](https://x.y/c) and `[code](c)`.");
  model.setBusy(false);
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 30,
  });
  try {
    await settle(t);
    const chat = t.captureCharFrame();
    expect(chat).toContain("↗ chat docs");
    expect(chat).toContain("[code](c)");
    expect(chat).not.toContain("↗ code");
    model.openThread("T1");
    await settle(t);
    const thread = t.captureCharFrame();
    expect(thread).toContain("↗ thread docs");
    expect(thread).toContain("[code](c)");
  } finally {
    t.renderer.destroy();
  }
});

test("foldSpans keeps ' · ctrl+t' whole when the room before it is under 4 columns", () => {
  const text = (x: ReturnType<typeof foldSpans>) => x.map((s) => s.text).join("");
  const done = [{ title: "Run bun test test/prune.test.ts", status: "completed" }];
  const running = [{ title: "Run bun test test/prune.test.ts", status: "in_progress" }];
  for (const w of [9, 10, 11, 12, 13]) {
    const out = text(foldSpans(done, w));
    expect(out.endsWith(" · ctrl+t")).toBe(true);
    expect(Bun.stringWidth(out)).toBeLessThanOrEqual(w);
  }
  // Running, with room for the status but not the tool: the status goes before the hint does.
  for (const w of [9, 14, 17, 19]) {
    const out = text(foldSpans(running, w));
    expect(out.endsWith(" · ctrl+t")).toBe(true);
    expect(Bun.stringWidth(out)).toBeLessThanOrEqual(w);
  }
});

test("no tool-line timer runs for a finished row, and one timer serves every running row", async () => {
  expect(toolTickRunning()).toBe(false);
  const [a, setA] = createSignal<{ kind: "tool"; id: string; title: string; status: string; at: number }>({
    kind: "tool",
    id: "a",
    title: "Run ls",
    status: "in_progress",
    at: 1,
  });
  const done = { kind: "tool", id: "b", title: "Run pwd", status: "completed", at: 2 } as const;
  const t = await testRender(
    () => (
      <box flexDirection="column">
        <ActivityLine item={a() as never} width={40} />
        <ActivityLine item={a() as never} width={40} />
        <ActivityLine item={done as never} width={40} />
      </box>
    ),
    { width: 40, height: 5 },
  );
  try {
    await settle(t);
    expect(toolTickRunning()).toBe(true);
    setA({ ...a(), status: "completed" });
    await settle(t);
    expect(toolTickRunning()).toBe(false);
  } finally {
    t.renderer.destroy();
  }
  expect(toolTickRunning()).toBe(false);
  const stop = holdToolTick();
  expect(toolTickRunning()).toBe(true);
  stop();
  stop();
  expect(toolTickRunning()).toBe(false);
});
