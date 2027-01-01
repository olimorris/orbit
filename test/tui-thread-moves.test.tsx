// What follows your message in a thread, and the merge heading.
import { expect, test } from "bun:test";
import { type ThreadEvent } from "../src/tasks/thread.ts";
import { App } from "../src/tui/app.tsx";
import { createModel, recordReply } from "../src/tui/model.ts";
import { closeRenders, darkTerminal, testRender, settle, HELD } from "./fixtures/tui.tsx";

closeRenders();
darkTerminal();

for (const [width, quiet] of [
  [130, true],
  [80, false],
] as const) {
  test(`a click on the PR's number opens it, in the dock and in the ask's details in the thread, at ${width} columns`, async () => {
    const url = "https://github.com/you/repo/pull/97";
    const model = createModel({ quiet });
    model.upsertTask({
      id: "T3",
      title: "Add a",
      stage: "merge",
      status: "needs-you",
      owned: [],
      pr: url,
      gate: { reasons: [{ why: "user-merges" }], checks: [], commits: ["3f9c2ab fix"] },
    });
    model.addThread("T3", {
      kind: "result",
      stage: "review",
      role: "review",
      reviewer: "claude/a-very-long-reviewer-model-name",
      verdict: "approve",
      risk: "medium",
      text: "Fine.",
      at: 1,
    });
    model.addThread("T3", { kind: "move", stage: "merge", text: "Moved to merge", at: 2 });
    model.message({ ...HELD, id: "T3-merge-a", actions: ["merge", "leave it"] });
    model.openThread("T3");
    const opened: string[] = [];
    const t = await testRender(
      () => (
        <App
          model={model}
          onSubmit={() => {}}
          onQuit={() => {}}
          onOpenUrl={(u) => opened.push(u)}
          onReply={(id, text) => recordReply(model, id, text)}
        />
      ),
      { width, height: 45 },
    );
    await settle(t);
    const click = async (bar: string) => {
      const rows = t.captureCharFrame().split("\n");
      const y = rows.findIndex((l) => l.includes(bar) && /PR +↗/.test(l));
      await t.mockMouse.click(rows[y]!.indexOf("#97") + 1, y);
      await settle(t);
    };
    // The words stay readable beside a long reviewer name.
    expect(t.captureCharFrame()).toMatch(/┃.*before the latest changes/);
    await click("┃");
    expect(opened).toEqual([url]);
    t.mockInput.pressKey("i");
    await settle(t);
    await t.mockInput.typeText("why");
    t.mockInput.pressEnter();
    await settle(t);
    await click("│");
    expect(opened).toEqual([url, url]);
    t.renderer.destroy();
  });
}

test("quiet keeps the merge heading and its reasons when the last round's work comes after it", async () => {
  const { threadItems } = await import("../src/tui/thread/thread.tsx");
  const task = {
    stage: "merge" as const,
    status: "needs-you" as const,
    gate: { reasons: [{ why: "user-merges" as const }], checks: [] },
  };
  const message = {
    ...HELD,
    id: "T1-merge-a",
    taskId: "T1",
    at: 3,
    actions: ["merge", "leave it"] as [string, string],
  };
  const events: ThreadEvent[] = [
    { kind: "move", stage: "merge", text: "Moved to merge", at: 1 },
    { kind: "move", stage: "build", text: "Moved to build", at: 2 },
    { kind: "result", stage: "build", role: "implement", text: "Built.", at: 2 },
    { kind: "message", at: 3, message },
  ];
  for (const quiet of [true, false]) {
    const items = threadItems(events, [message], [], undefined, true, quiet, task);
    expect(items.flatMap((i) => (i.kind === "stage" && i.held ? [i.held] : []))).toEqual([
      ['merge.maxRisk is "none", so you merge every PR.'],
    ]);
    // Once it's no longer held, the reasons go.
    const after = threadItems(events, [message], [], undefined, true, quiet, { ...task, status: "done" as never });
    expect(after.some((i) => i.kind === "stage" && !!i.held)).toBe(false);
  }
});

/** The lines drawn under your message "use a map" in a thread, trimmed. With `unread`, the bar is taken off each. */
async function underYou(
  after: ThreadEvent[],
  o: {
    width?: number;
    quiet?: boolean;
    unread?: boolean;
    prepare?: (model: ReturnType<typeof createModel>) => void;
  } = {},
) {
  const model = createModel({ quiet: o.quiet ?? false });
  model.upsertTask({ id: "T1", title: "a", stage: "build", status: "working", owned: [] });
  model.addThread("T1", { kind: "move", at: 1, stage: "build", text: "Moved to build" });
  model.addThread("T1", { kind: "say", at: 2, from: "you", text: "use a map" });
  for (const e of after) model.addThread("T1", e);
  o.prepare?.(model);
  if (o.unread) model.loadSeen({ T1: 2 });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: o.width ?? 100,
    height: 40,
  });
  await settle(t);
  const lines = t.captureCharFrame().split("\n");
  t.renderer.destroy();
  const at = lines.findIndex((l) => l.includes("use a map"));
  expect(at).toBeGreaterThan(-1);
  return lines.slice(at + 1).map((l) => (o.unread ? l.trim().replace(/^│/, "") : l).trim());
}
const built = (at: number, text = "It is a map now."): ThreadEvent => ({
  kind: "result",
  at,
  stage: "build",
  role: "implement",
  text,
});
const reviewed = (at: number, reviewer: string): ThreadEvent => ({
  kind: "result",
  at,
  stage: "build",
  role: "review",
  reviewer,
  verdict: "pass",
  risk: "low",
  text: "Fine.",
});
const TIME = /\d\d:\d\d$/;

for (const quiet of [true, false])
  for (const unread of [true, false]) {
    const view = `${quiet ? "quiet" : "full"}${unread ? ", unread" : ""}`;

    test(`a hand-in after your message has its own heading, label or verdict (${view})`, async () => {
      const build = await underYou([built(3)], { quiet, unread });
      expect(build.slice(0, 3)).toEqual(["", expect.stringMatching(/^Worker  \d\d:\d\d$/), "It is a map now."]);
      for (const [role, label] of [
        ["research", "Research notes"],
        ["design", "Design"],
      ] as const) {
        const report = await underYou([{ kind: "result", at: 3, stage: "build", role, text: "Found it." }], {
          quiet,
          unread,
        });
        expect(report.slice(0, 3)).toEqual(["", label, "Found it."]);
      }
      const review = await underYou([reviewed(3, "codex")], { quiet, unread });
      expect(review.slice(0, 3)).toEqual(["", expect.stringMatching(/^. codex · pass$/), "Fine."]);
      const reviews = await underYou([reviewed(3, "codex"), reviewed(4, "claude")], { quiet, unread });
      expect(reviews.slice(0, 2)).toEqual(["", expect.stringMatching(/^. codex · pass$/)]);
      for (const from of ["orchestrator", "worker"] as const) {
        const said = await underYou([{ kind: "say", at: 3, from, text: "On it." }, built(4)], { quiet, unread });
        const rest = said.slice(said.indexOf("On it.") + 1);
        // The worker's own heading already covers its summary.
        expect(rest.slice(0, 3)).toEqual(
          from === "worker"
            ? ["", "It is a map now.", ""]
            : ["", expect.stringMatching(/^Worker  \d\d:\d\d$/), "It is a map now."],
        );
      }
    });
  }

test("a build summary keeps its heading when a marked line comes between it and your message", async () => {
  const between: ThreadEvent[] = [
    { kind: "progress", at: 3, stage: "build", role: "implement", text: "Running the tests" },
    { kind: "answer", at: 3, id: "T1-merge-a", answer: { kind: "handled", text: "noted" } },
  ];
  for (const e of between) {
    const lines = await underYou([e, built(4)]);
    expect(lines.slice(0, 4)).toEqual([
      expect.stringMatching(TIME),
      "",
      expect.stringMatching(/^Worker  \d\d:\d\d$/),
      "It is a map now.",
    ]);
  }
});

test("a changed model's line wraps in a narrow thread, so its end still says when it takes over", async () => {
  const model = createModel();
  model.setTasks([{ id: "T1", title: "Add a", stage: "build", status: "working", owned: [] }]);
  model.addThread("T1", {
    kind: "move",
    stage: "build",
    text: "Model changed: reviewer claude/haiku runs Claude sonnet at high effort from its next session.",
  });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 60,
    height: 24,
  });
  for (let i = 0; i < 3; i++) {
    await Bun.sleep(20);
    await t.renderOnce();
  }
  expect(t.captureCharFrame().replace(/\s+/g, " ")).toContain(
    "· Model changed: reviewer claude/haiku runs Claude sonnet at high effort from its next session.",
  );
  t.renderer.destroy();
});

test("everything else that can follow your message has its own heading, label or mark", async () => {
  const card = (model: ReturnType<typeof createModel>) =>
    model.message({
      id: "T1-merge-a",
      taskId: "T1",
      stage: "merge",
      from: "Orbit",
      title: "PR held for you",
      summary: "held",
    });
  const moved = (model: ReturnType<typeof createModel>) => {
    card(model);
    model.addThread("T1", { kind: "say", from: "you", text: "and test it" });
  };
  const move = (text: string, stage: "build" | "review" = "build"): ThreadEvent => ({
    kind: "move",
    at: 3,
    stage,
    text,
  });
  const cases: [string, ThreadEvent[], RegExp[], Parameters<typeof underYou>[1]?][] = [
    ["brief", [{ kind: "brief", at: 3, text: "Do a." }], [/^$/, /^── spec ─/, /^$/, /^Brief$/]],
    [
      "orchestrator",
      [{ kind: "say", at: 3, from: "orchestrator", text: "On it." }],
      [/^$/, /^Orchestrator  \d\d:\d\d$/],
    ],
    ["worker", [{ kind: "say", at: 3, from: "worker", text: "On it." }], [/^$/, /^Worker  \d\d:\d\d$/]],
    ["stage", [move("Moved to review", "review")], [/^$/, /^── review ─/]],
    ["outcome", [move("Done")], [/^✓ Done/]],
    ["switch", [move("Switched to bugfix")], [/^· Switched to bugfix/]],
    [
      "model",
      [move("Model changed: the worker runs Claude opus now.")],
      [/^· Model changed: the worker runs Claude opus now\./],
      { quiet: true },
    ],
    ["note", [move("The push failed.")], [/^› The push failed\./]],
    [
      "progress",
      [{ kind: "progress", at: 3, stage: "build", role: "implement", text: "Running the tests" }],
      [/^› Running the tests/],
    ],
    [
      "answered",
      [{ kind: "answer", at: 3, id: "T1-merge-a", answer: { kind: "handled", text: "noted" } }],
      [/^· Noted/],
    ],
    [
      "spec",
      [{ kind: "result", at: 3, stage: "build", role: "spec", text: "## What to build\nA map.", owned: ["a.ts"] }],
      [/^$/, /^Spec v1/],
    ],
    [
      "shot",
      [
        {
          kind: "result",
          at: 3,
          stage: "build",
          role: "implement",
          text: "It is a map now.",
          shots: [{ name: "the map", path: "/tmp/map.png" }],
        },
      ],
      [/^$/, /^Worker  \d\d:\d\d$/],
    ],
    ["message card", [], [/^$/, /PR held for you|Needs you|held/], { prepare: card }],
    // Writing again after the ask moves it: its details move to where it was asked, under your first message.
    ["ask", [], [/^$/, /^│ Needs you · From Orbit/], { prepare: moved }],
    // Quiet leaves the label out, so the ask line leads.
    ["ask, quiet", [], [/^$/, /^│ PR held for you · from Orbit/], { quiet: true, prepare: moved }],
    [
      "tool calls",
      [],
      [/^$/, /^│ . Read a\.ts/],
      { prepare: (m) => m.feed("T1", { kind: "tool", id: "1", title: "Read a.ts" }) },
    ],
  ];
  for (const [name, after, expected, options] of cases) {
    const lines = await underYou(after, options);
    expected.forEach((line, i) => expect(lines[i], name).toMatch(line));
  }
});

test("a merge outside Orbit is said once in the thread, as the outcome", async () => {
  const { threadItems } = await import("../src/tui/thread/thread.tsx");
  const words = "The PR was merged outside Orbit.";
  const msg = (id: string, at: number) => ({
    id,
    taskId: "T1",
    stage: "merge" as const,
    from: "Orbit",
    title: id,
    summary: "s",
    at,
  });
  const a = msg("T1-merge-a", 2),
    b = msg("T1-merge-b", 3);
  const closed = (id: string, text: string) => ({
    kind: "answer" as const,
    at: 4,
    id,
    answer: { kind: "handled" as const, text },
  });
  const events = (other: string) => [
    { kind: "move" as const, at: 1, stage: "merge" as const, text: "Moved to merge" },
    { kind: "message" as const, at: 2, message: a },
    { kind: "message" as const, at: 3, message: b },
    closed(a.id, words),
    closed(b.id, other),
    { kind: "move" as const, at: 5, stage: "merge" as const, text: "Done: " + words },
  ];
  const messages = [a, b].map((m) => ({ ...m, answer: { kind: "handled" as const, text: words } }));
  for (const quiet of [false, true]) {
    const items = threadItems(events(words), messages, [], undefined, true, quiet);
    expect(items.map((i) => i.kind)).toEqual(["stage", "outcome"]);
    expect(items[1]).toMatchObject({ text: words });
    // Other words still show.
    const differs = threadItems(events("The orchestrator dealt with it."), messages, [], undefined, true, quiet);
    expect(differs.map((i) => i.kind)).toEqual(["stage", "answered", "outcome"]);
  }
});

test("a click on a path's reason lands on the review it came from, with every reviewer open", async () => {
  const model = createModel();
  model.setTasks([{ id: "T1", title: "Add a", stage: "merge", status: "done", owned: [] }]);
  const move = (stage: "build" | "review" | "merge", text = "Moved to " + stage) =>
    model.addThread("T1", { kind: "move", stage, text });
  const review = (reviewer: string, verdict: string, text: string) =>
    model.addThread("T1", { kind: "result", stage: "review", role: "review", reviewer, verdict, risk: "low", text });
  move("build");
  move("review");
  review("claude/opus", "approve", "First round, all good.");
  review("codex", "changes", "First round, one bug.\n\n- src/a.ts:7: the flag is ignored.");
  move("build");
  model.addThread("T1", { kind: "result", stage: "build", role: "implement", text: "Fixed." });
  move("review");
  review("claude/opus", "approve", "Second round.");
  review("codex", "approve", "Second round too.");
  move("merge");
  move("merge", "Sent back to the worker: check test failed again.");
  move("build");
  model.addThread("T1", { kind: "result", stage: "build", role: "implement", text: "Fixed again." });
  move("merge");
  move("merge", "Done: Merged by Orbit: the merge gate passed.");
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 100,
    height: 40,
  });
  await settle(t);
  const rows = () =>
    t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.trim());
  for (const quiet of [true, false]) {
    model.setQuiet(quiet);
    await settle(t);
    const at = rows().findIndex((l) => l.startsWith("✓ Merged by Orbit"));
    expect(rows().slice(at + 1, at + 4)).toEqual([
      "spec → build → review ✗ → build → review ✓ → merge → build → merge",
      "↗ src/a.ts:7: the flag is ignored.",
      "check test failed again.",
    ]);
    // A failed check has nothing to open.
    await t.mockMouse.click(10, at + 3);
    await settle(t);
    expect(model.state.highlight).toBeUndefined();
    // Halfway through a reply, too: that closes, and the draft waits.
    model.setReplying(true);
    await settle(t);
    const link = rows().findIndex((l) => l.startsWith("↗ src/a.ts:7"));
    await t.mockMouse.click(10, link);
    await settle(t);
    expect(model.state.replying).toBe(false);
    const open = Object.entries(model.state.opened)
      .filter(([, v]) => v)
      .map(([k]) => k);
    expect(open).toEqual([expect.stringContaining("claude/opus"), expect.stringContaining("codex")]);
    expect(open[0]).toEndWith(model.state.highlight!);
    expect(rows()).toContain("› ✓ claude/opus · approve");
    t.mockInput.pressEscape();
    await Bun.sleep(60);
    await settle(t);
    expect(model.state.highlight).toBeUndefined();
  }
  t.renderer.destroy();
});
