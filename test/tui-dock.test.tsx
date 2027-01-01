// The dock: the open ask and its evidence, built from what the task record and thread hold.
import { setFallbackLifecycle } from "../src/tui/stages.ts";
import { defaultWorkflow } from "../src/config/workflow.ts";
import { CliRenderEvents, RGBA } from "@opentui/core";
import { expect, test } from "bun:test";
import { testRender as render } from "@opentui/solid";
import { renderUntil } from "./poll.ts";
import { App } from "../src/tui/app.tsx";
import { createModel, recordDecision, recordReply } from "../src/tui/model.ts";
import { loadDemo } from "../src/tui/demo.ts";
import {
  dockOf,
  heldReasons,
  liveParts,
  liveText,
  midCut,
  onStep,
  movedAt,
  specDiff,
  withoutReasons,
} from "../src/tui/thread/dock.ts";
import type { Task } from "../src/tasks/store.ts";
import { heldText } from "../src/merge/gate.ts";
import { answerKeys, threadItems } from "../src/tui/thread/thread.tsx";
import {
  closeRenders,
  darkTerminal,
  testRender,
  setup,
  toTasks,
  settle,
  askAgain,
  base,
  openQuestion,
  HELD,
} from "./fixtures/tui.tsx";

closeRenders();
darkTerminal();

const msg = (id: string, stage: "spec" | "build" | "review" | "merge", title: string, summary = "x") => ({
  id,
  taskId: "T1",
  stage,
  from: "Orbit",
  title,
  summary,
  at: 1,
});

test("a review ask with no PR shows only the rows it has data for", () => {
  const events = [
    {
      kind: "result" as const,
      at: 1,
      stage: "review" as const,
      role: "review" as const,
      reviewer: "codex/gpt-6",
      verdict: "changes",
      risk: "medium",
      text: "",
    },
  ];
  const d = dockOf({ ...base }, msg("T1-review-a", "review", "T1 Add a - reviewers still want changes"), events)!;
  expect(d.ask).toBe("reviewers still want changes");
  expect(d.rows.map((r) => r.label)).toEqual(["reviews"]);
  // The model leads, then its verdict and its own risk rating, behind a ✗ for changes.
  expect(d.rows[0]!.text).toBe("codex/gpt-6  changes · medium risk");
  expect(d.rows[0]!.mark).toEqual({ text: "✗", tone: "fail" });
});

test("a held PR's dock shows its size, checks and risk, and no reasons", () => {
  const task = {
    ...base,
    stage: "merge" as const,
    risk: "low" as const,
    gate: {
      files: 2,
      lines: 950,
      checks: [
        { name: "ci", state: "fail" as const },
        { name: "lint", state: "pass" as const },
      ],
      reasons: [
        { why: "max-risk" as const, risk: "low" as const, max: "low" as const },
        { why: "user-merges" as const },
      ],
    },
  };
  const d = dockOf(task, msg("T1-merge-a", "merge", "T1 Add a - PR held for you"))!;
  expect(d.rows.map((r) => [r.label, r.text])).toEqual([
    ["size", "2 files · 950 lines"],
    ["checks", "1 passed · 1 failed (ci)"],
    ["risk", "low"],
  ]);
  // Why it's held is in the thread.
  expect(d.lead).toBeUndefined();
  expect(heldReasons(task)).toEqual([
    'Its risk is low (merge.maxRisk is "low").',
    'merge.maxRisk is "none", so you merge every PR.',
  ]);
  expect(heldReasons({ ...task, status: "done" })).toEqual([]);
});

test("the dock says the reviews came before the latest changes, only with commits no reviewer saw", () => {
  const review = (reviewer: string) => ({
    kind: "result" as const,
    at: 1,
    stage: "review" as const,
    role: "review" as const,
    reviewer,
    verdict: "approve",
    risk: "low",
    text: "",
  });
  const task = {
    ...base,
    stage: "merge" as const,
    pr: "https://github.com/o/r/pull/116",
    gate: { reasons: [], checks: [], commits: ["3f9c2ab fix"] },
  };
  const m = msg("T1-merge-a", "merge", "T1 Add a - PR held for you");
  const reviews = (t: typeof task, events: ReturnType<typeof review>[]) =>
    dockOf(t, m, events)!.rows.filter(
      (r) => r.label === "reviews" || r.text.includes("approve") || r.text === "before the latest changes",
    );
  expect(reviews(task, [review("a")]).map((r) => r.note)).toEqual(["before the latest changes"]);
  expect(reviews(task, [review("a"), review("b")]).map((r) => r.text)).toEqual([
    "a  approve · low risk",
    "b  approve · low risk",
    "before the latest changes",
  ]);
  for (const commits of [[], undefined]) {
    const rows = reviews({ ...task, gate: { ...task.gate, commits: commits as string[] } }, [review("a")]);
    expect(rows.map((r) => [r.text, r.note])).toEqual([["a  approve · low risk", undefined]]);
  }
  expect(dockOf(task, m)!.rows.find((r) => r.label === "PR")).toEqual({
    label: "PR",
    text: "↗\u00a0#116",
    tone: "dim",
    urls: [task.pr],
  });
});

test("a held message loses only its Held because section", () => {
  const text = heldText({
    reasons: [{ why: "user-merges" }, { why: "overruled", note: "one\n### not a heading" }],
    checks: [{ name: "ci", state: "pass" }],
    verdicts: [],
    waivers: [],
  });
  const left = withoutReasons(text);
  expect(left).not.toContain("Held because");
  expect(left).not.toContain("not a heading");
  expect(left.startsWith("### Not re-reviewed")).toBe(true);
  expect(left).toContain("### Checks\n- ci: pass");
  expect(left).toContain("### What to try");
});

test("a block shows the command, 3 errors, rounds and owned paths, and counts the rest", () => {
  const task = {
    ...base,
    stage: "build" as const,
    status: "blocked" as const,
    rounds: 2,
    owned: ["a", "b", "c", "d", "e"],
    failure: { cmd: "bun test", lines: ["e1", "e2", "e3", "e4", "e5"], cause: "1 file outside the owned paths: x" },
  };
  const d = dockOf(task, msg("T1-blocked-a", "build", "T1 Add a - blocked"))!;
  expect(d.tone).toBe("blocked");
  expect(d.rows.map((r) => [r.label, r.text])).toEqual([
    ["command", "bun test"],
    ["errors", "e1"],
    ["", "e2"],
    ["", "e3"],
    ["", "+ 2 more · l for the full log"],
    ["rounds", "2/2"],
    ["owned", "a"],
    ["", "b"],
    ["", "c"],
    ["", "+ 2 more · l for the full log"],
    ["cause", "1 file outside the owned paths: x"],
  ]);
  // Checks that still fail come as a needs-you, but have the block's evidence, in the needs-you colour.
  const still = dockOf(
    { ...task, status: "needs-you" },
    msg("T1-review-b", "build", "T1 Add a - checks still fail after 2 rounds"),
  )!;
  expect(still.tone).toBe("needsYou");
  expect(still.rows[0]!.label).toBe("command");
});

test("a spec ask says it is the first version, or what changed since the last", () => {
  const first = msg("T1-spec-a", "spec", "T1 Add a - approve the spec", "## A\nline one\nline two");
  const events = [{ kind: "message" as const, at: 1, message: first }];
  const d1 = dockOf({ ...base, stage: "spec" }, first, events)!;
  expect(d1.rows.map((r) => [r.label, r.text])).toEqual([
    ["size", "3 lines · 6 words"],
    ["changes", "first version"],
  ]);
  const second = msg("T1-spec-b", "spec", "T1 Add a - approve the revised spec", "## A\nline one\nline 2\nline three");
  const d2 = dockOf({ ...base, stage: "spec" }, second, [
    ...events,
    { kind: "message" as const, at: 2, message: second },
  ])!;
  expect(d2.rows.map((r) => r.text)).toEqual([
    "4 lines · 8 words",
    "+2 −1 lines since the last version",
    "+ line 2",
    "+ line three",
    "− line two",
  ]);
  expect(specDiff("a\nb\nb", "b\nc")).toEqual({ added: ["c"], removed: ["a", "b"] });
});

test("an answered or missing message has no dock", () => {
  expect(dockOf(base, undefined)).toBeUndefined();
  expect(dockOf(base, { ...msg("T1-blocked-a", "build", "x"), answer: { kind: "yes", text: "ok" } })).toBeUndefined();
});

test("the live line has the round and time on the step, with the step only when it isn't the stage, and no file", () => {
  const task = {
    ...base,
    stage: "build" as const,
    status: "working" as const,
    step: "research",
    rounds: 1,
    stepAt: 1000,
  };
  expect(liveParts(task, 1000 + 192_000)).toEqual(["research", "round 2", "3m12s"]);
  expect(liveParts({ ...task, step: "build" }, 1000 + 192_000)).toEqual(["round 2", "3m12s"]);
  expect(liveParts({ ...task, step: undefined, rounds: undefined, stepAt: undefined }, 5)).toEqual(["round 1"]);
  expect([onStep(8000), onStep(192_000), onStep(3_900_000)]).toEqual(["8s", "3m12s", "1h05m"]);
  expect(midCut("src/tui/deeply/nested/render.tsx", 20)).toBe("src/…/render.tsx");
  expect(midCut("src/a.ts", 20)).toBe("src/a.ts");
});

test("the live line starts with the agent, which is cut before the round and time", () => {
  const task = { ...base, stage: "review" as const, status: "working" as const, stepAt: 1000 };
  const line = (width: number, agent?: string) => liveText(task, 23_000, agent, width);
  expect(line(80, "claude (opus-5.6)")).toBe("claude (opus-5.6) · round 1 · 22s");
  expect(line(80, "claude (opus-5.6), codex (gpt-6.2)")).toBe("claude (opus-5.6), codex (gpt-6.2) · round 1 · 22s");
  expect(liveText({ ...task, step: "research", rounds: 1 }, 193_000, "claude (opus-5.6)", 80)).toBe(
    "claude (opus-5.6) · research · round 2 · 3m12s",
  );
  expect(line(26, "claude (opus-5.6)")).toBe("claude (o… · round 1 · 22s");
  expect(line(17, "claude (opus-5.6)")).toBe("round 1 · 22s");
  expect(line(10, "claude (opus-5.6)")).toBe("round 1 ·…");
  expect(line(80)).toBe("round 1 · 22s");
});

test("the agent is on the live line while it shows, and on the header's ladder otherwise", async () => {
  const model = createModel({ quiet: false });
  loadDemo(model);
  setFallbackLifecycle(defaultWorkflow.lifecycle);
  const agent = "claude (opus-5.6), codex (gpt-6.2)";
  const t = await render(() => <App model={model} agentFor={() => agent} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 130,
    height: 40,
  });
  try {
    const rows = () => t.captureCharFrame().split("\n");
    const named = () => rows().filter((r) => r.includes(agent));
    model.openThread("T4");
    await until(t, "▸ " + agent + " · round 2");
    expect(named()).toHaveLength(1);
    expect(rows().find((r) => r.includes("── "))).not.toContain("claude");
    // An open ask: no live line, so the ladder names it.
    model.openThread("T6");
    await until(t, "┃ rounds");
    expect(named()).toHaveLength(1);
    expect(named()[0]).toContain("── ");
  } finally {
    t.renderer.destroy();
  }
});

/** Renders until the frame has the text, so a loaded machine can't beat the first render. */
const until = (t: { renderOnce(): Promise<void>; captureCharFrame(): string }, text: string) =>
  renderUntil(t, (f) => f.includes(text));

test("a task's thread pins the ask above the keys, and a working task gets the live line", async () => {
  const t = await setup(130, 40);
  t.model.openThread("T6");
  await until(t, "┃ rounds");
  const f = t.captureCharFrame();
  expect(f).toMatch(/┃ blocked · from Orbit/);
  expect(f).toMatch(/┃ errors {4}src\/tui\/keys\.ts:41:7/);
  expect(f).toMatch(/┃ rounds {4}2\/2/);
  // The dock sits just above the keys.
  expect(f.indexOf("┃ rounds")).toBeLessThan(f.indexOf("a retry"));
  t.model.setQuiet(false);
  t.model.openThread("T4");
  await until(t, "▸ round 2 · 3m");
  const g = t.captureCharFrame();
  expect(g).toMatch(/▸ round 2 · 3m\d\ds(?! ·)/);
  expect(g).not.toContain("editing");
  expect(g).not.toContain("┃");
});

test("a thread with two spec versions folds both, and the latest opens in full with what changed", async () => {
  const t = await setup(130, 70);
  t.model.setQuiet(false);
  t.model.openThread("T3");
  await settle(t);
  expect(t.captureCharFrame().match(/more lines?/g)!.length).toBeGreaterThan(1);
  t.model.setOpen("T3/spec:2", true);
  await settle(t);
  const f = t.captureCharFrame();
  const rows = f.split("\n").map((l) => l.split("│")[0]!.trimEnd());
  // The earlier version folds under its label, and the latest has its label with the counts.
  expect(rows).toContain("   Spec v1 · replaced");
  expect(rows).toContain("   Spec v2 · 3 added, 2 removed");
  expect(f).not.toContain("A failed call comes back as one AgentError.\n\n## Owned paths");
  // Added criteria carry +, removed ones -, and the unchanged one neither.
  expect(rows).toContain("     1. prompt streams text and tool calls.");
  expect(rows).toContain("   + 2. close stops the process, also when initialize fails.");
  expect(rows).toContain("   + 3. A test starts a fake agent and checks both.");
  expect(rows).toContain("   - 2. close stops the process.");
  expect(rows).toContain("   - 3. A failed call comes back as one AgentError.");
  // Owned paths one per line, the added one with +. Then the checks one per line.
  const paths = rows.indexOf("   Owned paths");
  expect(rows.slice(paths + 1, paths + 3)).toEqual(["     src/acp/session.ts", "   + test/session.test.ts"]);
  const checks = rows.indexOf("   Checks");
  expect(rows.slice(checks + 1, checks + 3)).toEqual(["     bun test", "     bun run typecheck"]);
  // The prose stays, and the spec shows once: the old v1 text isn't drawn in full.
  expect(rows).toContain("   One class that owns an agent process and its session.");
  expect(f.match(/Acceptance criteria/g)).toHaveLength(1);
  expect(rows).toContain("   ▾ less");
});

test("a spec message's card leaves its body out when the thread holds a spec version, and keeps it otherwise", async () => {
  const t = await setup(130, 70);
  const waiting = (taskId: string) =>
    t.model.message({
      id: taskId + "-spec-x",
      taskId,
      stage: "spec",
      from: "Spec agent",
      title: `${taskId} thing - approve the spec`,
      actions: ["approve", "reject"],
      summary: "THE SPEC BODY",
    });
  waiting("T3");
  waiting("T6");
  t.model.openThread("T3");
  await settle(t);
  // The dock may quote the spec's lines, so only the card's own rows count: its body sits behind the card's rail.
  const inCard = () =>
    t
      .captureCharFrame()
      .split("\n")
      .some((l) => /^ +│ THE SPEC BODY/.test(l));
  expect(t.captureCharFrame()).toContain("Needs you · From Spec agent");
  expect(inCard()).toBe(false);
  t.model.openThread("T6");
  await settle(t);
  expect(inCard()).toBe(true);
});

test("a scrolled thread gives its lines at the top and counts the lines below, which only the bottom leaves out", async () => {
  const t = await setup(130, 40);
  askAgain(t.model);
  for (let i = 0; i < 60; i++) t.model.addThread("T3", { kind: "say", from: "orchestrator", text: "line " + i });
  t.model.loadSeen({ T3: Date.now() + 60_000 });
  await toTasks(t);
  const frame = async () => {
    await settle(t);
    return t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.split("│")[0]!.trimEnd());
  };
  const sticky = (rows: string[]) => rows.find((l) => /lines \d+–\d+ of \d+/.test(l));
  const more = (rows: string[]) => rows.find((l) => /↓ \d+ more lines?$/.test(l));
  const bottom = await frame();
  const [, shown, all] = /lines \d+–(\d+) of (\d+)$/.exec(sticky(bottom)!)!;
  expect(shown).toBe(all!);
  expect(more(bottom)).toBeUndefined();
  for (let i = 0; i < 6; i++) await t.mockMouse.scroll(20, 8, "up");
  const up = await frame();
  // Only the range, right-aligned: no item that folds is at the top.
  expect(sticky(up)).toMatch(/^ +lines \d+–\d+ of \d+$/);
  expect(sticky(up)!.length).toBeGreaterThan(80);
  const [from, to, total] = /lines (\d+)–(\d+) of (\d+)/.exec(sticky(up)!)!.slice(1).map(Number) as [
    number,
    number,
    number,
  ];
  expect(to).toBeGreaterThan(from);
  expect(to).toBeLessThan(total);
  // Below the body, right-aligned, and it counts what the view leaves out.
  const row = more(up)!;
  expect(row).toMatch(/^ *↓ \d+ more lines$/);
  expect(row.length).toBeGreaterThan(80);
  expect(Number(/↓ (\d+)/.exec(row)![1])).toBe(total - to);
  // The sticky row is the one above the body, so the body is where it was at the bottom.
  for (let i = 0; i < 40; i++) await t.mockMouse.scroll(20, 8, "down");
  const end = await frame();
  expect(end).toEqual(bottom);
  expect(more(end)).toBeUndefined();
});

test("the live line is the thread's last line: it scrolls away, comes back at the bottom, and never moves a scrolled thread", async () => {
  const t = await setup(130, 30);
  for (let i = 0; i < 60; i++) t.model.addThread("T4", { kind: "say", from: "orchestrator", text: "line " + i });
  t.model.loadSeen({ T4: Date.now() + 60_000 });
  t.model.openThread("T4");
  const frame = async () => {
    await Bun.sleep(150);
    await settle(t);
    return t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.split("│")[0]!.trimEnd());
  };
  const liveAt = (rows: string[]) => rows.findIndex((l) => /^ +▸ round 2 · /.test(l));
  const lastLine = (rows: string[], text: string) => rows.findIndex((l) => l.trim() === text);
  const range = (rows: string[]) =>
    /lines (\d+)–(\d+) of (\d+)/.exec(rows.join("\n"))!.slice(1).map(Number) as [number, number, number];
  const below = (rows: string[]) => Number(/↓ (\d+) more lines?/.exec(rows.join("\n"))![1]);
  const body = (rows: string[]) => rows.filter((l) => /^ +line \d+$/.test(l));

  // At the bottom, under the newest message and the running tool call's line, and it stays there as work arrives.
  const start = await frame();
  expect(liveAt(start)).toBe(lastLine(start, "line 59") + 4);
  t.model.addThread("T4", { kind: "say", from: "orchestrator", text: "line 60" });
  const grown = await frame();
  expect(liveAt(grown)).toBe(lastLine(grown, "line 60") + 4);

  for (let i = 0; i < 6; i++) await t.mockMouse.scroll(20, 8, "up");
  const up = await frame();
  expect(liveAt(up)).toBe(-1);
  const [from, to, total] = range(up);
  expect(below(up)).toBe(total - to);

  // It goes, then comes back: the lines in view hold still, and the count below changes by its row and the blank above it.
  t.model.upsertTask({ ...t.model.state.tasks.find((x) => x.id === "T4")!, status: "queued" });
  const gone = await frame();
  expect(range(gone)).toEqual([from, to, total - 2]);
  expect(below(gone)).toBe(below(up) - 2);
  expect(body(gone)).toEqual(body(up));
  t.model.upsertTask({ ...t.model.state.tasks.find((x) => x.id === "T4")!, status: "working" });
  // Longer than a second, so it ticks too.
  await Bun.sleep(1100);
  const back = await frame();
  expect(range(back)).toEqual([from, to, total]);
  expect(body(back)).toEqual(body(up));

  for (let i = 0; i < 40; i++) await t.mockMouse.scroll(20, 8, "down");
  const end = await frame();
  expect(liveAt(end)).toBe(lastLine(end, "line 60") + 4);
  expect(end.join("\n")).not.toMatch(/↓ \d+ more line/);
});

test("a checks stop has a third key, e, which answers it and does nothing on other messages", async () => {
  const model = createModel();
  model.upsertTask({ ...base, stage: "build" });
  model.message({ ...msg("T1-spec-a", "spec", "T1 Add a - approve the spec"), actions: ["approve", "reject"] });
  model.openThread("T1");
  const decided: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        onDecide={(id, choice) => {
          decided.push(id + " " + choice);
          recordDecision(model, id, choice);
        }}
      />
    ),
    { width: 130, height: 40 },
  );
  await settle(t);
  expect(t.captureCharFrame()).not.toContain("run checks again");
  t.mockInput.pressKey("e");
  await settle(t);
  expect(decided).toEqual([]);
  model.message({
    ...msg("T1-review-b", "build", "T1 Add a - checks still fail after 2 rounds"),
    actions: ["open PR anyway", "stop", "run checks again"],
  });
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/a open PR anyway +r stop +e run checks again/);
  t.mockInput.pressKey("e");
  await settle(t);
  expect(decided).toEqual(["T1-review-b again"]);
  expect(model.state.messages.find((m) => m.id === "T1-review-b")?.answer).toEqual({
    kind: "yes",
    text: "run checks again",
  });
  expect(JSON.stringify(model.chatSince())).toContain("You ran T1's checks again");
  expect(t.captureCharFrame()).toContain("You ran the checks again");
  t.renderer.destroy();
});

test("e on a PR held because its reviews ran out allows one more, and nothing calls it a checks run", async () => {
  const model = createModel();
  model.upsertTask({ ...base, stage: "merge", status: "needs-you", pr: "https://github.com/o/r/pull/1" });
  const held = {
    ...msg("T1-merge-a", "merge", "T1 Add a - PR held for you"),
    actions: ["merge", "leave it", "review again"] as [string, string, string],
  };
  model.message(held);
  model.openThread("T1");
  const decided: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        onDecide={(id, choice) => {
          decided.push(id + " " + choice);
          recordDecision(model, id, choice);
        }}
      />
    ),
    { width: 130, height: 40 },
  );
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/a merge +r leave it +e review again/);
  // The room at 60 columns, with a walkthrough to open: every key still fits.
  const withWalkthrough = {
    ...model.state.tasks[0]!,
    walkthrough: [{ title: "A", why: "b", refs: [] }] as unknown as Task["walkthrough"],
  };
  const narrow = answerKeys({ message: held, task: withWalkthrough }, 58);
  expect(narrow.map((k) => k.join(" ")).join("   ")).toBe("a merge   r reject   e re-review   w walkthrough   i reply");
  t.mockInput.pressKey("e");
  await settle(t);
  expect(decided).toEqual(["T1-merge-a again"]);
  expect(JSON.stringify(model.chatSince())).toContain("You allowed one more review of T1");
  expect(t.captureCharFrame()).toContain("You allowed one more review");
  expect(t.captureCharFrame()).not.toContain("check");
  t.renderer.destroy();
});

test("the last-review line shows in quiet, which is the default", () => {
  const text = "This is the task's last review. Changes after it won't be reviewed unless you allow another.";
  const model = createModel();
  model.upsertTask({ ...base, stage: "review", status: "working" });
  model.addThread("T1", { kind: "move", stage: "review", text: "Moved to review", what: "stage" });
  model.addThread("T1", { kind: "move", stage: "review", text, what: "last-review" });
  const quiet = threadItems(model.state.threads.T1!, [], [], undefined, false, true);
  expect(quiet).toContainEqual(expect.objectContaining({ kind: "answered", text }));
});

for (const width of [130, 60]) {
  test(`the question about the sandbox keeps its yes and no at ${width} columns, and r answers no`, async () => {
    const model = createModel();
    model.upsertTask({ ...base, stage: "build", status: "blocked" });
    model.message({
      ...msg(
        "T1-sandbox-a",
        "build",
        "T1 Add a - turn the sandbox off for this repo's workers?",
        "The worker says the sandbox stopped it.",
      ),
      actions: ["yes", "no"],
    });
    model.openThread("T1");
    const decided: string[] = [];
    const t = await testRender(
      () => (
        <App
          model={model}
          onSubmit={() => {}}
          onQuit={() => {}}
          onDecide={(id, choice) => {
            decided.push(id + " " + choice);
            recordDecision(model, id, choice);
          }}
        />
      ),
      { width, height: 40 },
    );
    await settle(t);
    expect(t.captureCharFrame()).toMatch(/a yes +r no/);
    t.mockInput.pressKey("r");
    await settle(t);
    expect(decided).toEqual(["T1-sandbox-a reject"]);
    expect(JSON.stringify(model.chatSince())).toContain("You chose to keep the sandbox on");
    t.renderer.destroy();
  });
}

async function convo(width: number, height = 40) {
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
  model.addThread("T3", { kind: "say", at: 2, from: "you", text: "use a map" });
  model.addThread("T3", { kind: "say", at: 3, from: "orchestrator", text: "Sure, **a map** it is." });
  model.addThread("T3", { kind: "say", at: 4, from: "orchestrator", text: "Second orchestrator line." });
  model.addThread("T3", { kind: "say", at: 5, from: "worker", text: "Done, it's a map now." });
  model.message({
    id: "T3-merge-a",
    taskId: "T3",
    stage: "merge",
    from: "Orbit",
    title: "T3 Add a - PR held for you",
    summary: "held",
  });
  model.openThread("T3");
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        autonomy={() => "hands-on"}
        onReply={(id, text) => recordReply(model, id, text)}
      />
    ),
    { width, height },
  );
  await settle(t);
  return { model, ...t };
}

for (const width of [130, 80]) {
  test(`a thread's speakers are plain names with the time, at ${width} columns`, async () => {
    const { stageColour } = await import("../src/tui/theme.ts");
    const t = await convo(width);
    const f = t.captureCharFrame();
    expect(f).toMatch(/You  \d\d:\d\d[^\n]*\n[^\n]*use a map/);
    expect(f).not.toContain("› use a map");
    expect(f.match(/Orchestrator  \d\d:\d\d/g)).toHaveLength(1);
    expect(f).toContain("Second orchestrator line.");
    expect(f).toMatch(/Worker  \d\d:\d\d/);
    expect(f).toContain("Done, it's a map now.");
    const spans = t.captureSpans().lines.flatMap((l) => l.spans);
    const fg = (name: string) => spans.find((s) => s.text.includes(name))!.fg.toInts();
    expect(fg("You")).toEqual(RGBA.fromHex(stageColour.spec).toInts());
    expect(fg("Orchestrator")).toEqual(RGBA.fromHex(stageColour.review).toInts());
    expect(fg("Worker")).toEqual(RGBA.fromHex(stageColour.build).toInts());
    t.renderer.destroy();
  });

  test(`the dock folds to one line while you reply, and comes back on esc and goes on send, at ${width} columns`, async () => {
    const t = await convo(width);
    const dockLines = () =>
      t
        .captureCharFrame()
        .split("\n")
        .filter((l) => l.includes("┃"));
    expect(dockLines().length).toBeGreaterThan(1);
    t.mockInput.pressKey("i");
    await settle(t);
    expect(t.model.state.replying).toBe(true);
    const folded = dockLines();
    expect(folded).toHaveLength(1);
    expect(folded[0]).toContain("◆ PR held for you · #222");
    if (width >= 100) expect(folded[0]).toMatch(/a approve {3}r reject/);
    else expect(folded[0]!.trimEnd().length).toBeLessThanOrEqual(width);
    t.mockInput.pressEscape();
    await Bun.sleep(50);
    await t.renderOnce();
    expect(t.model.state.replying).toBe(false);
    expect(dockLines().length).toBeGreaterThan(1);
    t.mockInput.pressKey("i");
    await settle(t);
    expect(dockLines()).toHaveLength(1);
    await t.mockInput.typeText("hello");
    t.mockInput.pressEnter();
    await settle(t);
    expect(t.model.state.replying).toBe(false);
    // Sending takes it away. The ask is in the thread, and its keys stay.
    expect(dockLines()).toEqual([]);
    expect(t.captureCharFrame().match(/PR held for you · from Orbit/g)).toHaveLength(1);
    expect(t.captureCharFrame()).toMatch(/a (approve|merge)/);
    t.renderer.destroy();
  });
}

test("a folded dock is one line for a block and a question too, cut with … when narrow", async () => {
  const q = await openQuestion(["keep it", "warn"], 60);
  q.model.setReplying(true);
  await settle(q);
  const lines = q
    .captureCharFrame()
    .split("\n")
    .filter((l) => l.includes("┃"));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/◆ .*enter pick/);
  q.renderer.destroy();

  const model = createModel({ quiet: false });
  model.upsertTask({ ...base, status: "blocked", failure: { cmd: "bun test", lines: ["boom"] } } as never);
  model.message({
    id: "T1-blocked-a",
    taskId: "T1",
    stage: "build",
    from: "Orbit",
    title: "T1 Add a - blocked, with a very long ask that will not fit in a narrow dock at all",
    summary: "x",
  });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 60,
    height: 40,
  });
  await settle(t);
  t.mockInput.pressKey("i");
  await settle(t);
  const b = t
    .captureCharFrame()
    .split("\n")
    .filter((l) => l.includes("┃"));
  expect(b).toHaveLength(1);
  expect(b[0]).toContain("■ ");
  expect(b[0]).toContain("…");
  t.renderer.destroy();
});

// The dock's lead folds to 3 lines (x), and a folded review has one blank row before its hint.
const LONG_NOTE =
  "The worker stopped because the build fails in a way it cannot fix alone, so it needs a decision from you before it goes on. " +
  "More detail follows here about the failing step and why it matters to this task. ".repeat(4);

async function blockedLead(width: number, note = LONG_NOTE) {
  const model = createModel({ quiet: false });
  model.upsertTask({ id: "T3", title: "Add a", stage: "build", step: "build", status: "blocked", owned: [], note });
  model.message({
    id: "T3-blocked-a",
    taskId: "T3",
    stage: "build",
    from: "Orbit",
    title: "T3 Add a - blocked",
    summary: "x",
  });
  model.openThread("T3");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, { width, height: 40 });
  await settle(t);
  const press = async (key: string) => {
    t.mockInput.pressKey(key);
    await settle(t);
  };
  return { model, press, ...t };
}

for (const width of [100, 60]) {
  test(`a long block reason folds to 3 lines at ${width} columns, and x expands and folds it`, async () => {
    const { wrapAll } = await import("../src/tui/thread/dock.ts");
    const t = await blockedLead(width);
    const hidden = (n: number) => `+ ${n} more lines · x expand`;
    const frame = () =>
      t
        .captureCharFrame()
        .split("\n")
        .map((l) => l.trimEnd());
    let f = frame();
    const at = f.findIndex((l) => l.includes("· x expand"));
    expect(at).toBeGreaterThan(3);
    const n = Number(/\+ (\d+) more lines · x expand/.exec(f[at]!)![1]);
    expect(f[at]).toContain(hidden(n));
    // Three lead lines sit above the hint, each cut at a word.
    const lead = f.slice(at - 3, at).map((l) => l.replace(/^\s*┃?\s*/, ""));
    expect(lead[0]).toMatch(/^The worker stopped/);
    for (const l of lead.slice(0, 2)) expect(l).toMatch(/\S$/);
    expect(f[at - 4]).not.toMatch(/^\s*(Moved|The worker|More detail)/);
    expect(n).toBeGreaterThan(0);
    expect(wrapAll(LONG_NOTE, 40).length).toBeGreaterThan(3);
    await t.press("x");
    expect(t.model.state.leadOpen).toBe("T3-blocked-a");
    f = frame();
    expect(f.join("\n")).not.toContain("x expand");
    expect(f.join("\n")).toContain("x fold");
    expect(f.join("\n")).toContain("why it matters to this task.");
    await t.press("x");
    f = frame();
    expect(f.join("\n")).toContain(hidden(n));
    expect(f.join("\n")).not.toContain("x fold");
    t.renderer.destroy();
  });

  test(`a lead of 3 lines or fewer has no hint, and x does nothing at ${width} columns`, async () => {
    const t = await blockedLead(width, "Short reason.");
    await t.press("x");
    const f = t.captureCharFrame();
    expect(f).toContain("Short reason.");
    expect(f).not.toContain("x expand");
    expect(f).not.toContain("x fold");
    expect(t.model.state.leadOpen).toBeUndefined();
    t.renderer.destroy();
  });

  test(`a new open message folds the lead again at ${width} columns`, async () => {
    const t = await blockedLead(width);
    await t.press("x");
    expect(t.captureCharFrame()).toContain("x fold");
    t.model.message({
      id: "T3-blocked-b",
      taskId: "T3",
      stage: "build",
      from: "Orbit",
      title: "T3 Add a - blocked",
      summary: "y",
    });
    await settle(t);
    expect(t.captureCharFrame()).toContain("x expand");
    expect(t.captureCharFrame()).not.toContain("x fold");
    t.renderer.destroy();
  });
}

test("moving to another task starts the lead folded", async () => {
  const t = await blockedLead(100);
  t.model.upsertTask({
    id: "T4",
    title: "Other",
    stage: "build",
    step: "build",
    status: "blocked",
    owned: [],
    note: LONG_NOTE,
  });
  t.model.message({
    id: "T4-blocked-a",
    taskId: "T4",
    stage: "build",
    from: "Orbit",
    title: "T4 Other - blocked",
    summary: "x",
  });
  await t.press("x");
  expect(t.captureCharFrame()).toContain("x fold");
  t.model.openThread("T4");
  await settle(t);
  expect(t.captureCharFrame()).toContain("x expand");
  t.renderer.destroy();
});

test("a question's lead never folds, and x is not one of its letters", async () => {
  const { NEVER_ANSWER, questionOptions } = await import("../src/tui/model.ts");
  expect(NEVER_ANSWER).toContain("x");
  const opts = Array.from({ length: 24 }, (_, i) => `option number ${i} with some words`);
  const t = await openQuestion(opts, 60);
  const f = t.captureCharFrame();
  expect(f).not.toContain("x expand");
  expect(f).toContain("a) option number 0");
  await t.press("x");
  expect(t.model.state.leadOpen).toBeUndefined();
  expect(questionOptions(t.model.current()).map(([k]) => k)).not.toContain("x");
  t.renderer.destroy();
});

test("the ? list shows x", async () => {
  const t = await blockedLead(100);
  t.mockInput.pressKey("?");
  await settle(t);
  expect(t.captureCharFrame()).toMatch(/x\s+full dock text/);
  t.renderer.destroy();
});

test("a folded dock's … is not bold when the ask is cut, and the ask's own words are", async () => {
  const model = createModel({ quiet: false });
  model.upsertTask({ ...base, status: "blocked", failure: { cmd: "bun test", lines: ["boom"] } } as never);
  model.message({
    id: "T1-blocked-a",
    taskId: "T1",
    stage: "build",
    from: "Orbit",
    title: "T1 Add a - blocked, with a very long ask that will not fit in a narrow dock at all",
    summary: "x",
  });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 60,
    height: 40,
  });
  await settle(t);
  t.mockInput.pressKey("i");
  await settle(t);
  const row = t.captureSpans().lines.find((l) => l.spans.some((s) => s.text.includes("blocked")))!;
  const cut = row.spans.find((s) => s.text.includes("…"))!;
  expect(cut.text).toBe("…");
  expect(cut.attributes & 1).toBe(0);
  const ask = row.spans.find((s) => s.text.includes("blocked"))!;
  expect(ask.attributes & 1).toBe(1);
  t.renderer.destroy();
});

test("opening another thread folds the lead again when you come back", async () => {
  const t = await blockedLead(100);
  t.model.upsertTask({
    id: "T4",
    title: "Other",
    stage: "build",
    step: "build",
    status: "blocked",
    owned: [],
    note: LONG_NOTE,
  });
  t.model.message({
    id: "T4-blocked-a",
    taskId: "T4",
    stage: "build",
    from: "Orbit",
    title: "T4 Other - blocked",
    summary: "x",
  });
  await t.press("x");
  expect(t.model.state.leadOpen).toBe("T3-blocked-a");
  t.model.openThread("T4");
  expect(t.model.state.leadOpen).toBeUndefined();
  t.model.openThread("T3");
  await settle(t);
  expect(t.captureCharFrame()).toContain("x expand");
  expect(t.captureCharFrame()).not.toContain("x fold");
  t.renderer.destroy();
});

test("+ N more lines counts the rows the expanded Markdown lead shows, not plain wrapped text", async () => {
  const { mdRows, foldedLead } = await import("../src/tui/thread/thread.tsx");
  const { wrapAll } = await import("../src/tui/thread/dock.ts");
  // A code block's fences aren't drawn, so Markdown takes fewer rows than the plain lines.
  const lead =
    "The **worker** stopped because\nthe build fails in a way it\ncannot fix alone, so it\nneeds a `decision` from you.\n\n```\nbun test\nfailed: 2\n```\n\nBefore it goes on.";
  const width = 78;
  expect(wrapAll(lead, width).length).toBeGreaterThan(mdRows(lead, width).length);
  expect(foldedLead(lead, width).hidden).toBe(mdRows(lead, width).length - 3);

  const model = createModel({ quiet: false });
  model.upsertTask({
    id: "T3",
    title: "Add a",
    stage: "merge",
    status: "needs-you",
    owned: [],
    pr: "https://github.com/you/repo/pull/222",
  });
  model.message({
    id: "T3-note-a",
    taskId: "T3",
    stage: "merge",
    from: "Orbit",
    title: "T3 Add a - needs a look",
    summary: lead,
  });
  model.openThread("T3");
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} autonomy={() => "hands-on"} />,
    { width: width + 2, height: 40 },
  );
  await settle(t);
  const rows = () =>
    t
      .captureCharFrame()
      .split("\n")
      .map((l) => l.trimEnd());
  const hint = rows().find((l) => l.includes("more lines · x expand"));
  expect(hint).toBeDefined();
  const n = Number(/\+ (\d+) more lines/.exec(hint!)![1]);
  t.mockInput.pressKey("x");
  await settle(t);
  const after = rows();
  const start = after.findLastIndex((l) => l.includes("The worker stopped"));
  const end = after.findIndex((l) => l.includes("x fold"));
  expect(start).toBeGreaterThan(-1);
  expect(end - start).toBe(3 + n);
  t.renderer.destroy();
});

test.each([60, 120])("+ N more lines counts the rows a long code line wraps to at %i columns", async (width) => {
  const lead =
    "The worker stopped because of this:\n\n```\n" +
    "bun test --only some/long/path.ts ".repeat(8) +
    "\n\n日本語 " +
    "日本語".repeat(30) +
    "\n```\n\nBefore it goes on.";
  const model = createModel({ quiet: false });
  model.upsertTask({
    id: "T3",
    title: "Add a",
    stage: "merge",
    status: "needs-you",
    owned: [],
    pr: "https://github.com/you/repo/pull/222",
  });
  model.message({
    id: "T3-note-a",
    taskId: "T3",
    stage: "merge",
    from: "Orbit",
    title: "T3 Add a - needs a look",
    summary: lead,
  });
  model.openThread("T3");
  const t = await testRender(
    () => <App model={model} onSubmit={() => {}} onQuit={() => {}} autonomy={() => "hands-on"} />,
    { width, height: 60 },
  );
  await settle(t);
  const rows = () => t.captureCharFrame().split("\n");
  const n = Number(/\+ (\d+) more lines · x expand/.exec(rows().join("\n"))![1]);
  t.mockInput.pressKey("x");
  await settle(t);
  const start = rows().findLastIndex((l) => l.includes("The worker stopped"));
  const end = rows().findIndex((l) => l.includes("x fold"));
  expect(end - start).toBe(3 + n);
  t.renderer.destroy();
});

async function held(width: number, quiet: boolean, height = 45) {
  const model = createModel({ quiet });
  model.upsertTask({
    id: "T3",
    title: "Add a",
    stage: "merge",
    status: "needs-you",
    owned: [],
    pr: "https://github.com/you/repo/pull/97",
    gate: {
      reasons: [{ why: "max-lines", lines: 900, max: 800 }],
      checks: [{ name: "ci", state: "pass" }],
      files: 3,
      lines: 900,
    },
  });
  model.addThread("T3", { kind: "result", stage: "build", role: "implement", text: "BUILT IT", at: 1 });
  model.addThread("T3", { kind: "move", stage: "merge", text: "Moved to merge", at: 2 });
  model.message({ ...HELD, id: "T3-merge-a", actions: [...HELD.actions] });
  model.openThread("T3");
  const decided: string[] = [];
  const t = await testRender(
    () => (
      <App
        model={model}
        onSubmit={() => {}}
        onQuit={() => {}}
        onDecide={(id, c) => void decided.push(id + " " + c)}
        onReply={(id, text) => recordReply(model, id, text)}
      />
    ),
    { width, height },
  );
  await settle(t);
  /** The dock's rows, without the rail beside them. */
  const dock = () =>
    t
      .captureCharFrame()
      .split("\n")
      .filter((l) => l.includes("┃"))
      .map((l) => l.split("│")[0]!);
  const reply = async (text: string) => {
    t.mockInput.pressKey("i");
    await settle(t);
    await t.mockInput.typeText(text);
    t.mockInput.pressEnter();
    await settle(t);
  };
  return { ...t, model, decided, dock, reply };
}
/** How many times the frame says the ask's size row, which only the ask's details do. */
const details = (f: string) => f.match(/3 files · 900 lines/g)?.length ?? 0;

for (const [width, quiet] of [
  [130, true],
  [130, false],
  [80, true],
  [80, false],
] as const) {
  test(`the ask isn't pinned once you reply, and its details are in the thread, at ${width} columns, ${quiet ? "quiet" : "full"}`, async () => {
    const t = await held(width, quiet);
    expect(t.dock().length).toBeGreaterThan(1);
    expect(details(t.captureCharFrame())).toBe(1);
    // The reasons are under the merge heading, once, and neither the dock nor the card says them again.
    const reasons = (f: string) => [
      f.match(/merge\.maxLines/g)?.length,
      f.includes("Held because"),
      f.indexOf("── merge") < f.indexOf("merge.maxLines"),
    ];
    expect(reasons(t.captureCharFrame())).toEqual([1, false, true]);
    expect(t.dock().join("\n")).not.toContain("merge.maxLines");
    expect(t.captureCharFrame()).not.toContain("x expand");
    await t.reply("WHY SO BIG");
    expect(t.dock()).toEqual([]);
    expect(reasons(t.captureCharFrame())).toEqual([1, false, true]);
    const f = t.captureCharFrame();
    expect(details(f)).toBe(1);
    expect(f.match(/PR held for you · from Orbit/g)).toHaveLength(1);
    expect(f).toMatch(/a merge +r leave it/);
    expect(f).toContain("merge.maxLines");
    expect(f).toMatch(/checks +1 passed/);
    expect(f).toMatch(/PR +↗\s#97/);
    expect(f).not.toContain("pull/97");
    expect(f.indexOf("3 files · 900 lines")).toBeLessThan(f.indexOf("WHY SO BIG"));
    expect(f.includes("HELD BODY TEXT")).toBe(!quiet);
    expect(f.includes("Needs you · From Orbit")).toBe(!quiet);
    // The keys work as before.
    t.mockInput.pressKey("a");
    await settle(t);
    expect(t.decided).toEqual(["T3-merge-a approve"]);
  });
}

test("the ask's details scroll with the thread, and replying again doesn't pin it", async () => {
  const t = await held(130, true, 24);
  await t.reply("WHY SO BIG");
  for (let i = 0; i < 30; i++) t.model.threadSay("T3", "orchestrator", "answer line " + i);
  await settle(t);
  expect(details(t.captureCharFrame())).toBe(0);
  t.mockInput.pressKey("HOME");
  await settle(t);
  expect(details(t.captureCharFrame())).toBe(1);
  t.mockInput.pressKey("i");
  await settle(t);
  expect(t.model.state.replying).toBe(true);
  expect(t.dock()).toEqual([]);
  t.mockInput.pressEscape();
  await Bun.sleep(50);
  await settle(t);
  expect(t.dock()).toEqual([]);
});

test("a new ask of the same kind is pinned in full, and a restored one stays in the thread", async () => {
  const t = await held(80, true);
  t.model.message({
    ...HELD,
    id: "T3-merge-b",
    title: "T3 Add a - PR held for you " + "and more ".repeat(20),
    actions: ["merge"],
  });
  await settle(t);
  await t.reply("hm");
  expect(t.dock()).toEqual([]);
  // Switching task and tab keeps it.
  t.model.openTab("chat");
  await settle(t);
  t.model.openThread("T3");
  await settle(t);
  expect(t.dock()).toEqual([]);
  // Posted again with a new ID, as after a reload: still not pinned, the details once, where it was first asked.
  t.model.message({ ...HELD, id: "T3-merge-c", actions: ["merge"], restored: true });
  await settle(t);
  expect(t.dock()).toEqual([]);
  let f = t.captureCharFrame();
  expect(details(f)).toBe(1);
  expect(f.indexOf("3 files · 900 lines")).toBeLessThan(f.indexOf("hm"));
  // The next ask of the same kind is new.
  t.model.message({ ...HELD, id: "T3-merge-d", actions: ["merge"] });
  await settle(t);
  expect(t.dock().length).toBeGreaterThan(1);
  f = t.captureCharFrame();
  expect(details(f)).toBe(1);
  // Restored before you wrote: still full.
  t.model.message({ ...HELD, id: "T3-merge-e", actions: ["merge"], restored: true });
  await settle(t);
  expect(t.dock().length).toBeGreaterThan(1);
});

test("an answered ask is one line, and a question stays pinned", async () => {
  const t = await held(130, true);
  await t.reply("hm");
  recordDecision(t.model, "T3-merge-a", "approve");
  await settle(t);
  expect(details(t.captureCharFrame())).toBe(0);
  expect(t.captureCharFrame()).toContain("You approved the merge");
  const q = {
    id: "T3-question-a",
    taskId: "T3",
    stage: "merge" as const,
    from: "Orchestrator",
    title: "q",
    summary: "Why?",
    at: 1,
  };
  expect(
    movedAt(
      [
        { kind: "message", at: 1, message: q },
        { kind: "say", at: 2, from: "you", text: "x" },
      ],
      q,
    ),
  ).toBeUndefined();
});

test("x does nothing once the ask is in the thread, as its lead is whole in the thread", async () => {
  const model = createModel({ quiet: true });
  model.upsertTask({
    id: "T1",
    title: "Add a",
    stage: "build",
    status: "blocked",
    owned: [],
    note: "word ".repeat(100) + "LASTWORD",
  });
  model.message({
    id: "T1-blocked-a",
    taskId: "T1",
    stage: "build",
    from: "Orbit",
    title: "T1 Add a - blocked",
    summary: "x",
    actions: ["retry", "drop"],
  });
  model.openThread("T1");
  const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
    width: 80,
    height: 40,
  });
  await settle(t);
  recordReply(model, "T1", "hm");
  await settle(t);
  const f = t.captureCharFrame();
  expect(f).not.toContain("┃");
  expect(f.match(/blocked · from Orbit/g)).toHaveLength(1);
  expect(f).toMatch(/a retry +r drop/);
  expect(f).toContain("LASTWORD");
  t.mockInput.pressKey("x");
  await settle(t);
  expect(model.state.leadOpen).toBeUndefined();
});

/** A blocked task's thread, with where its open ask has moved to: the ID of the message it was asked at, or "full" while it's pinned. */
function blockedThread() {
  const model = createModel();
  model.upsertTask({ id: "T1", title: "Add a", stage: "build", status: "blocked", owned: [], note: "stuck" });
  const post = (kind: "blocked" | "question", id: string, restored = false) =>
    model.message({
      id: `T1-${kind}-${id}`,
      taskId: "T1",
      stage: "build",
      from: kind === "question" ? "Orchestrator" : "Orbit",
      title: `T1 Add a - ${kind}`,
      summary: "x",
      ...(kind === "question" ? {} : { actions: ["retry", "drop"] as ["retry", "drop"] }),
      ...(restored ? { restored } : {}),
    });
  const asked = () => {
    const events = model.state.threads.T1!;
    const at = movedAt(
      events,
      model.state.messages.findLast((m) => !m.answer),
    );
    const e = at === undefined ? undefined : events[at];
    return e?.kind === "message" ? e.message.id : "full";
  };
  return { model, post, asked, say: (text: string) => void recordReply(model, "T1", text) };
}

test("a restored ask is new once an earlier copy of the last one was answered", () => {
  const t = blockedThread();
  // An older block nobody answered, then the latest one.
  t.post("blocked", "old");
  t.post("blocked", "a");
  t.say("hm");
  t.post("blocked", "a2", true);
  expect(t.asked()).toBe("T1-blocked-a");
  recordDecision(t.model, "T1-blocked-a2", "approve");
  // It blocks again at hands-off: a question first, with no card until that's answered.
  t.post("question", "q");
  t.say("yes");
  t.post("blocked", "b", true);
  expect(t.asked()).toBe("full");
  // Moved into the thread, then posted again as after a reload: that first copy is where it was asked.
  t.say("why?");
  expect(t.asked()).toBe("T1-blocked-b");
  t.post("blocked", "b2", true);
  expect(t.asked()).toBe("T1-blocked-b");
});

test("a restored ask is new when the last one was dealt with while a question stood in for it", () => {
  const t = blockedThread();
  t.post("blocked", "a");
  t.say("hm");
  t.post("question", "q");
  // The orchestrator sends the task back, which closes the question. The ask it replaced has no answer of its own.
  t.model.handled("T1", "the orchestrator sent back: try again");
  t.post("question", "q2");
  t.say("yes");
  t.post("blocked", "b", true);
  expect(t.asked()).toBe("full");
});

test("an ask stays in the thread when the orchestrator closes the question that replaced it and it shows again", () => {
  const t = blockedThread();
  t.post("blocked", "a");
  t.say("hm");
  t.post("question", "q");
  t.model.handled("T1", "the orchestrator added owned paths b.txt: needed");
  t.post("blocked", "a2", true);
  expect(t.asked()).toBe("T1-blocked-a");
});

test("a resize while you read back doesn't use up OpenTUI's layout rounds", async () => {
  // Each word is over half the chat's width, so it takes a row of its own: a turn draws taller than its estimate. At
  // these sizes a turn at the edge of what's mounted moved the scroll position, which unmounted it, which moved it back.
  for (const c of [
    { words: 30, turns: 18, from: [149, 26], to: [130, 27], up: 32 },
    { words: 17, turns: 21, from: [207, 24], to: [128, 24], up: 54 },
  ] as const) {
    const model = createModel();
    const text = Array.from({ length: c.words }, () => "x".repeat(46)).join(" ");
    for (let i = 0; i < c.turns; i++) {
      model.say("message " + i);
      model.setBusy(true);
      model.stream(text);
      model.setBusy(false);
    }
    const t = await testRender(() => <App model={model} onSubmit={() => {}} onQuit={() => {}} />, {
      width: c.from[0],
      height: c.from[1],
    });
    const errors: string[] = [];
    t.renderer.on(CliRenderEvents.RENDER_ERROR, (e: { error: Error }) => errors.push(e.error.message));
    await settle(t);
    for (let i = 0; i < c.up; i++) await t.mockMouse.scroll(20, 8, "up");
    await settle(t);
    t.resize(c.to[0], c.to[1]);
    await settle(t);
    expect(errors).toEqual([]);
    expect(t.captureCharFrame()).toContain("x".repeat(46));
  }
});
