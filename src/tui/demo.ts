import { REVIEW_AGAIN } from "../tasks/thread.ts";
import type { Model, Task } from "./model.ts";
import type { PickGroup } from "./windows/picker-state.ts";
import { setFallbackLifecycle } from "./stages.ts";
import { defaultWorkflow } from "../config/workflow.ts";
import type { Stage as LifecycleStage, StageKind } from "../config/lifecycle.ts";

/** A stage list for a demo task. The demo runs nothing, so only each stage's name and kind matter. */
const lifecycle = (...list: (StageKind | [name: string, kind: StageKind])[]): LifecycleStage[] =>
  list.map((s) => (typeof s === "string" ? { name: s, kind: s } : { name: s[0], kind: s[1] }) as LifecycleStage);

/** The sample repo has two lifecycles, so threads name the task's one and a spec can switch. */
const demoLifecycles = [
  { name: "feature", when: "New behaviour, or a change that needs a design." },
  { name: "bugfix", when: "A fix for something that's broken, with no new behaviour." },
];

/** What the held demo PR's walkthrough (w) holds. */
const demoWalkthrough: NonNullable<Task["walkthrough"]> = [
  {
    title: "Say why a task waits",
    why: "A queued task sat in the list with no reason. The queue now returns one with every task it holds back, so the list can show `waits on T4`.",
    blocks: [
      {
        path: "src/engine/queue.ts",
        lines: [
          " export function next(tasks: Task[]) {",
          "-  return tasks.find((t) => ready(t));",
          "+  for (const t of tasks) {",
          "+    const holder = overlaps(t, running(tasks));",
          "+    if (holder) t.note = `waits on ${holder.id}`;",
          "+    else if (ready(t)) return t;",
          "+  }",
          " }",
        ],
        numbers: [12, 13, 13, 14, 15, 16, 17, 18],
      },
    ],
  },
  {
    title: "Keep shared docs out of the overlap check",
    why: "Two tasks that both add a glossary term no longer block each other.",
    blocks: [
      {
        path: "src/engine/locks.ts",
        lines: [
          " const owns = (t: Task) => t.owned;",
          '+const SHARED = ["docs/GLOSSARY.md", "docs/ROADMAP.md"];',
          "+const locked = (t: Task) => owns(t).filter((p) => !SHARED.includes(p));",
          "-export const overlaps = (a: Task, b: Task) => owns(a).some((p) => owns(b).includes(p));",
          "+export const overlaps = (a: Task, b: Task) => locked(a).some((p) => locked(b).includes(p));",
        ],
        numbers: [4, 5, 6, 5, 7],
      },
    ],
  },
  {
    title: "Show the reason in the task list",
    why: "The row under a waiting task says what it waits for, and the old spinner is gone.",
    blocks: [
      {
        path: "src/tui/panel.tsx",
        lines: [
          '-<text fg={colour.dim} wrapMode="none">{clip("waiting", width)}</text>',
          '+<text fg={colour.dim} wrapMode="none">{clip(task.note ?? "queued", width)}</text>',
        ],
        numbers: [41, 41],
      },
      { path: "src/tui/spinner.tsx", lines: ["-export const Spinner = () => <text>…</text>;"], numbers: [1] },
    ],
  },
];

export const demoTasks: Task[] = [
  // T1 merged a moment ago, so it is still drifting out of the orbit.
  {
    id: "T1",
    lifecycleName: "feature",
    title: "Parse workflow.yaml",
    stage: "merge",
    status: "done",
    owned: [],
    stepAt: 500,
  },
  {
    id: "T2",
    lifecycleName: "bugfix",
    title: "Owned-paths hook",
    stage: "review",
    status: "working",
    owned: [],
    pr: "https://github.com/o/r/pull/147",
    stepAt: 360_000,
  },
  {
    id: "T3",
    lifecycleName: "feature",
    title: "ACP session wrapper",
    stage: "review",
    status: "needs-you",
    owned: ["src/acp/session.ts"],
    risk: "low",
    stepAt: 1_200_000,
    tokens: {
      spec: { input: 12_000, output: 3_000, cacheRead: 40_000 },
      build: { input: 90_000, output: 30_000, cacheRead: 1_400_000 },
      review: { input: 35_000, output: 6_000, cacheRead: 210_000 },
    },
    models: {
      spec: ["claude/opus"],
      build: ["claude/sonnet", "claude/opus"],
      review: ["claude/opus", "codex/gpt-6.2"],
    },
  },
  {
    id: "T4",
    lifecycleName: "feature",
    title: "Rail 2: give each task name its own line",
    stage: "build",
    status: "working",
    step: "build",
    rounds: 1,
    owned: ["src/tui/panel.tsx"],
    stepAt: 192_000,
  },
  {
    id: "T5",
    lifecycleName: "feature",
    title: "Lifecycle track",
    stage: "build",
    step: "research",
    status: "working",
    owned: [],
    stepAt: 840_000,
    lifecycle: lifecycle("spec", ["research", "report"], "build", "review", "merge"),
    tokens: {
      spec: { input: 8_000, output: 2_000, cacheRead: 15_000 },
      research: { input: 21_000, output: 4_000, cacheRead: 130_000 },
    },
    models: { spec: ["claude/opus"], research: ["claude/sonnet"] },
  },
  {
    id: "T6",
    lifecycleName: "bugfix",
    title: "Key bar and modes",
    stage: "build",
    status: "blocked",
    rounds: 2,
    stepAt: 600_000,
    owned: ["src/tui/keys.ts", "test/keys.test.ts"],
    failure: {
      cmd: "bun run typecheck",
      lines: [
        "src/tui/keys.ts:41:7 - error TS2322: Type 'Mode' is not assignable to type 'Bindings'.",
        "src/tui/keys.ts:58:3 - error TS2304: Cannot find name 'fallback'.",
        "src/tui/keys.ts:60:9 - error TS2339: Property 'on' does not exist on type 'Bindings'.",
      ],
    },
  },
  {
    id: "T7",
    lifecycleName: "feature",
    title: "Task drawer",
    stage: "spec",
    status: "working",
    owned: [],
    stepAt: 60_000,
  },
  {
    id: "T8",
    lifecycleName: "feature",
    title: "Orbit view",
    stage: "spec",
    status: "queued",
    owned: [],
    after: ["T4"],
  },
  {
    id: "T9",
    lifecycleName: "feature",
    title: "Say why a task waits",
    stage: "merge",
    status: "needs-you",
    owned: ["src/engine/queue.ts"],
    risk: "medium",
    stepAt: 90_000,
    pr: "https://github.com/o/r/pull/152",
    gate: {
      files: 4,
      lines: 18,
      checks: [{ name: "test", state: "pass" }],
      reasons: [{ why: "max-risk", risk: "medium", max: "low" }],
    },
    walkthrough: demoWalkthrough,
  },
];

/** The demo tasks' stepAt is how long ago the step began, in ms. A copy turns it into a time, so a long-lived process doesn't age it. */
const began = (t: Task): Task => ({ ...t, ...(t.stepAt ? { stepAt: Date.now() - t.stepAt } : {}) });

/** A message that was answered a while ago, so a thread has history to read. */
type Past = {
  id: string;
  stage: "spec" | "review";
  from: string;
  title: string;
  summary: string;
  ago: number;
  answer: ["yes" | "no" | "reply", string];
};

/** The states a demo can open in, to see each one: `orbit --demo halted`. All but lifecycles change the header. */
export const demoStates = ["halted", "spent", "reloading", "outdated", "lifecycles"] as const;
export type DemoState = (typeof demoStates)[number];

/** A repo whose default lifecycle has no review stage. Three live tasks run `secure`, so the orbit adds a review ring. Only a queued task runs `complex`, so its report adds none. */
const lifecyclesDemo = {
  standard: { when: "Everyday work.", stages: lifecycle("spec", "build", "merge") },
  complex: {
    when: "Work that needs a design first.",
    stages: lifecycle("spec", ["design", "report"], "build", "review", "merge"),
  },
  secure: {
    when: "Anything that touches keys or permissions.",
    stages: lifecycle("spec", "build", ["security", "review"], "merge"),
  },
};
const lifecyclesDemoTasks: Record<string, Partial<Task> & { lifecycleName: keyof typeof lifecyclesDemo }> = {
  T2: { lifecycleName: "secure", step: "security" },
  T3: { lifecycleName: "secure", step: "security" },
  T5: { lifecycleName: "secure", step: "build" },
  T8: { lifecycleName: "complex" },
};

/** Puts the demo in a state: one that stops work (halted, budget spent, reloading, or the supervisor out of date), or a repo with several lifecycles. */
export function setDemoState(m: Model, s: DemoState) {
  if (s === "halted") {
    m.setHalted(true);
    // T5 was working when the halt came: it waits in line, with nothing for you to answer.
    m.setTasks(
      m.state.tasks.map((t) =>
        t.id === "T5"
          ? {
              ...t,
              status: "blocked" as const,
              halted: true,
              note: "Stopped by orbit halt (since 9 Dec 2026 at 12:43). It carries on when the halt is lifted.",
            }
          : t,
      ),
    );
  } else if (s === "spent") {
    const budget = m.state.run.budget ?? 500_000;
    m.setRun(budget, budget);
  } else if (s === "reloading") m.setReloading(true);
  else if (s === "lifecycles") {
    setFallbackLifecycle(lifecyclesDemo.standard.stages, "standard");
    m.setLifecycles(Object.entries(lifecyclesDemo).map(([name, l]) => ({ name, when: l.when })));
    m.setTasks(
      m.state.tasks.map((t) => {
        const over = lifecyclesDemoTasks[t.id] ?? { lifecycleName: "standard" as const };
        return { ...t, ...over, lifecycle: lifecyclesDemo[over.lifecycleName].stages };
      }),
    );
  } else m.setOutOfDate(true);
}

/** The sample repo's lifecycle: research and design between spec and build. */
const sampleLifecycle = lifecycle("spec", ["research", "report"], ["design", "report"], "build", "review", "merge");

export function loadDemo(m: Model) {
  setFallbackLifecycle(sampleLifecycle, "feature");
  const at = (min: number) => Date.now() - min * 60_000;
  m.setRun(480_000);
  m.setLifecycles(demoLifecycles);
  m.say("Build the TUI shell for Orbit");
  m.setBusy(true);
  m.stream("Split into 7 tasks. T1 has merged. T3's review is ready for you.");
  m.replyTokens(12_300);
  m.setBusy(false);
  m.setHelpers([{ id: "h1", title: "Architecture review", at: Date.now() - 192_000 }]);

  /** Answers quietly: the demo's chat keeps only the lines above. */
  const past = (taskId: string, p: Past) => {
    m.message({
      id: p.id,
      taskId,
      stage: p.stage,
      from: p.from,
      title: p.title,
      summary: p.summary,
      actions: ["approve", "reject"],
      at: at(p.ago),
    });
    m.answer(p.answer[0], p.answer[1], p.id, true, at(p.ago - 1));
  };
  const move = (taskId: string, stage: Task["stage"], ago: number) =>
    m.addThread(taskId, { kind: "move", stage, text: "Moved to " + stage, at: at(ago) });

  // T1: all the way through.
  m.addThread("T1", {
    kind: "brief",
    at: at(95),
    text: "Parse .orbit/workflow.yaml into typed stages, with defaults for anything left out.",
  });
  past("T1", {
    id: "T1-spec-a",
    stage: "spec",
    from: "Spec agent",
    title: "T1 Parse workflow.yaml - approve the spec",
    ago: 92,
    answer: ["yes", "approved"],
    summary:
      "## What to build\nRead `workflow.yaml` and return typed stages.\n\n## Acceptance criteria\n1. Missing stages fall back to the defaults.\n2. A bad key names the line it is on.\n\nOwned paths you approve: src/config/workflow.ts",
  });
  move("T1", "build", 91);
  // Sent back once, so the end of its thread has a path with a reason to open.
  move("T1", "review", 84);
  m.addThread("T1", {
    kind: "result",
    stage: "review",
    role: "review",
    reviewer: "claude (opus)",
    verdict: "changes",
    risk: "medium",
    at: at(82),
    text: "A bad key is reported, but not where it is.\n\n- src/config/workflow.ts:88: the error names the key and leaves out its line, so criterion 2 isn't met.\n- test/workflow.test.ts:31 checks only that an error is thrown.",
  });
  move("T1", "build", 81);
  move("T1", "review", 70);
  m.addThread("T1", {
    kind: "result",
    stage: "review",
    role: "review",
    reviewer: "claude (opus)",
    verdict: "approve",
    risk: "medium",
    at: at(66),
    text: "Meets the spec. Medium risk: per-task spec queue, stale-copy checks.\n\n- src/config/workflow.ts:42 returns the defaults before the keys are checked, so a bad key can slip past.\n- A missing `stages:` key falls back quietly (src/config/workflow.ts:57-61) and the user never hears of it.\n- The error for a bad key has no line number in test/workflow.test.ts:12.",
  });
  move("T1", "merge", 62);
  m.addThread("T1", { kind: "move", stage: "merge", text: "Done", at: at(58) });

  // T3: a spec revised with the spec agent, built, and now in review.
  m.addThread("T3", {
    kind: "brief",
    at: at(80),
    text: "Wrap one ACP session: start, prompt, stream updates, close. Workers, reviewers and the orchestrator all use it.\n\nDecided:\n\n- One class owns the agent's process and its session, so nothing else starts or stops one.\n- A call the agent refuses comes back as an error the caller can show, never as a crash.\n- It speaks ACP only. Which agent is behind it is the config's business.\n- The permission prompts stay where they are for now.",
  });
  past("T3", {
    id: "T3-spec-a",
    stage: "spec",
    from: "Spec agent",
    title: "T3 ACP session wrapper - approve the spec",
    ago: 78,
    answer: ["reply", "Also cover the case where initialize fails."],
    summary:
      "## What to build\nOne class that owns an agent process and its session.\n\n## Acceptance criteria\n1. `prompt` streams text and tool calls.\n2. `close` stops the process.\n\nOwned paths you approve: src/acp/session.ts",
  });
  past("T3", {
    id: "T3-spec-b",
    stage: "spec",
    from: "Spec agent",
    title: "T3 ACP session wrapper - approve the revised spec",
    ago: 74,
    answer: ["yes", "approved"],
    summary:
      "## What to build\nOne class that owns an agent process and its session.\n\n## Acceptance criteria\n1. `prompt` streams text and tool calls.\n2. `close` stops the process, also when `initialize` fails.\n\nOwned paths you approve: src/acp/session.ts",
  });
  // Each version the spec agent drafted is in the thread. The second adds a criterion and a path, rewords one and drops one.
  const specChecks = ["bun test", "bun run typecheck"];
  m.addThread("T3", {
    kind: "result",
    stage: "spec",
    role: "spec",
    at: at(79),
    checks: specChecks,
    owned: ["src/acp/session.ts"],
    text: "# ACP session wrapper\n\n## What to build\nOne class that owns an agent process and its session.\n\n## Acceptance criteria\n1. `prompt` streams text and tool calls.\n2. `close` stops the process.\n3. A failed call comes back as one `AgentError`.\n\n## Owned paths\n- `src/acp/session.ts`\n\n## Out of scope\n- The orchestrator's prompts.\n",
  });
  m.addThread("T3", {
    kind: "result",
    stage: "spec",
    role: "spec",
    at: at(75),
    checks: specChecks,
    owned: ["src/acp/session.ts", "test/session.test.ts"],
    text: "# ACP session wrapper\n\n## What to build\nOne class that owns an agent process and its session.\n\n## Acceptance criteria\n1. `prompt` streams text and tool calls.\n2. `close` stops the process, also when `initialize` fails.\n3. A test starts a fake agent and checks both.\n\n## Owned paths\n- `src/acp/session.ts`\n- `test/session.test.ts`\n\n## Out of scope\n- The orchestrator's prompts.\n",
  });
  move("T3", "build", 73);
  move("T3", "review", 9);
  m.addThread("T3", {
    kind: "result",
    stage: "review",
    role: "review",
    reviewer: "claude (opus)",
    verdict: "pass",
    risk: "low",
    at: at(5),
    text: "Looks right. The session starts, streams and closes as the spec says, and the tests cover each step.\n\n- src/acp/session.ts:88 closes the process twice when the agent exits first.",
  });
  m.addThread("T3", {
    kind: "result",
    stage: "review",
    role: "review",
    reviewer: "claude (sonnet)",
    verdict: "pass",
    risk: "low",
    at: at(5),
    text: "One nit: the session leaks its process if initialize fails.\n\n- src/acp/session.ts:31-40 never kills the child when initialize throws.\n- A note with no file reference sits in an empty column.",
  });
  m.message({
    id: "T3-review",
    taskId: "T3",
    stage: "review",
    from: "Reviewers",
    title: "T3 ACP session wrapper - review ready",
    actions: ["approve", "reject"],
    at: at(4),
    summary:
      "Both reviewers pass. Sonnet flags one nit: the session leaks its process if initialize fails. Opus agrees, low risk.",
  });

  // T6: blocked while building.
  m.addThread("T6", {
    kind: "brief",
    at: at(50),
    text: "Show the keys that work right now, and none that don't. No modes.",
  });
  past("T6", {
    id: "T6-spec-a",
    stage: "spec",
    from: "Spec agent",
    title: "T6 Key bar and modes - approve the spec",
    ago: 48,
    answer: ["yes", "approved"],
    summary:
      "## What to build\nA key bar above the input that follows where the keys go.\n\nOwned paths you approve: src/tui/keys.ts",
  });
  move("T6", "build", 47);
  m.message({
    id: "T6-blocked",
    taskId: "T6",
    stage: "build",
    from: "Orbit",
    title: "T6 Key bar and modes - blocked",
    actions: ["retry", "drop"],
    at: at(1),
    summary:
      "Checks failed twice: `bun run typecheck` reports 3 errors in src/tui/keys.ts.\n\nFix it, then retry. Or drop the task.",
  });

  // T2, T4, T5: being worked. T7: its spec is being drafted.
  m.addThread("T2", {
    kind: "brief",
    at: at(40),
    text: "Block any edit outside a task's owned paths, before it happens.",
  });
  past("T2", {
    id: "T2-spec-a",
    stage: "spec",
    from: "Spec agent",
    title: "T2 Owned-paths hook - approve the spec",
    ago: 38,
    answer: ["yes", "approved"],
    summary:
      "## What to build\nA PreToolUse hook that denies edits outside the owned paths.\n\nOwned paths you approve: src/guard/owned.ts",
  });
  move("T2", "build", 37);
  m.addThread("T2", { kind: "progress", stage: "build", role: "implement", at: at(12), text: "Running the tests" });
  m.addThread("T2", {
    kind: "result",
    stage: "build",
    role: "implement",
    at: at(4),
    text: "Added the hook in `src/guard/owned.ts`. All tests pass.",
    shots: [
      { name: "hook denies an edit", size: "130x36", path: "/demo/shots/denied.png" },
      { name: "thread folded", size: "80x24", path: "/demo/shots/folded.png" },
    ],
  });
  move("T2", "review", 3);
  m.addThread("T2", {
    kind: "say",
    from: "orchestrator",
    at: at(2),
    text: "Both reviewers are on T2 now. I'll tell you when they've both answered.",
  });
  m.feed("T2", { kind: "tool", id: "r1", title: "Review by claude (opus)", status: "in_progress" });
  m.feed("T2", { kind: "tool", id: "r2", title: "Review by claude (sonnet): approve, low risk", status: "completed" });
  m.addThread("T4", {
    kind: "brief",
    at: at(30),
    text: "Draw each task as a row in one list, with a track of its stages.",
  });
  move("T4", "build", 25);
  // At hands-on you message the worker, and it answers in the thread.
  m.addThread("T4", { kind: "say", from: "you", at: at(9), text: "Keep the track to one line per task." });
  m.addThread("T4", {
    kind: "say",
    from: "worker",
    at: at(8),
    text: "Done. The track is one line per task, cut with `…` when it's too wide.",
  });
  m.feed("T4", {
    kind: "tool",
    id: "h0",
    title: "Run cat <<EOF > notes.md\nsome heredoc body that goes on\n\n   and on EOF",
    status: "completed",
  });
  for (const [i, title] of ["Read src/tui/panel.tsx", "Edit src/tui/panel.tsx", "Run bun test"].entries())
    m.feed("T4", {
      kind: "tool",
      id: "t" + i,
      title,
      status: i < 2 ? "completed" : "in_progress",
      ...(title.startsWith("Edit ") ? { toolKind: "edit", locations: [{ path: title.slice(5) }] } : {}),
    });
  m.addThread("T5", {
    kind: "brief",
    at: at(30),
    text: "Show where a task is in its lifecycle as a cell per stage, with the status you can read at a glance.",
  });
  move("T5", "build", 24);
  m.addThread("T7", {
    kind: "brief",
    at: at(1),
    text: "Remove the task drawer. Opening a task shows its thread in the Tasks tab.",
  });

  // T9: its PR is held, with a walkthrough.
  m.addThread("T9", { kind: "brief", at: at(20), text: "Say in the task list why each queued task waits." });
  move("T9", "build", 18);
  m.addThread("T9", {
    kind: "result",
    stage: "build",
    role: "implement",
    at: at(9),
    text: "The queue now says why it holds a task back, and the task list shows it. `next` returns a reason with each task it skips: `waits on T4` when a running task owns the same path, or `waits for a free worker`. Shared docs, the glossary and the roadmap, no longer count as an overlap, so two tasks that both add a term run side by side.\n\nThe old spinner beside a waiting task is gone, as the reason takes its place. Tests cover both reasons, shared docs and a task that waits on two others. I haven't tried it with more than 12 tasks queued.",
  });
  move("T9", "review", 8);
  m.addThread("T9", {
    kind: "result",
    stage: "review",
    role: "review",
    reviewer: "claude (opus)",
    verdict: "approve",
    risk: "medium",
    at: at(3),
    text: "Meets the spec. Medium risk: it changes what the queue starts next.\n\n- src/engine/queue.ts:16 names only the first task it waits on, so a task held by two reads as held by one.\n- src/engine/locks.ts:5 lists the shared docs by hand. A setting would let a repo add its own.",
  });
  move("T9", "merge", 2);
  m.message({
    id: "T9-merge-a",
    taskId: "T9",
    stage: "merge",
    from: "Orbit",
    title: "T9 Say why a task waits - PR waiting",
    actions: ["merge", "leave it"],
    at: at(0.5),
    summary: "Held: its risk is medium, and Orbit merges low or less.",
  });

  // You last had T3 open half an hour ago, so its review round is new. T2's thread has nothing new.
  m.loadSeen({ T3: at(30), T2: at(1) });

  // Last, since answering a message sets its task working. Copies, so one run's changes never leak into the next.
  m.setTasks(demoTasks.map(began));
}

/** The worst case, for `orbit --demo heavy` and the layout test: 32 tasks, long titles, full threads, long tool calls and tokens in the millions. */
// Plenty finished, so the done footer has more IDs than fit.
const heavyStatuses = [
  "done",
  "done",
  "done",
  "dropped",
  "dropped",
  "working",
  "needs-you",
  "blocked",
  "queued",
] as const;
export const heavyTitle =
  "Rework the authentication middleware so session tokens rotate on every request and expire cleanly";
// The last six push Running past its 6 rows and Queued past its 2, and two queued tasks wait on others.
const extraStatuses = ["working", "working", "working", "working", "queued", "queued"] as const;
const waitsOn: Record<number, string[]> = { 17: ["T16"], 30: ["T27", "T28"], 31: ["T3"] };
/**
 * The dock's worst cases, by task number: T2's PR held by the gate with crowded checks and reasons, T8 blocked on a long
 * command with 47 errors and 21 owned paths, and T24 working, for the live line, with a deep path being edited.
 */
/** A written lifecycle at its longest: 8 stages, with reports, two reviews and a long name. */
export const writtenLifecycle = lifecycle(
  "spec",
  ["research", "report"],
  ["threat-model", "report"],
  "build",
  ["accessibility-notes", "report"],
  ["security", "review"],
  "review",
  "merge",
);
const writtenStages = writtenLifecycle.slice(0, 6).map((s) => s.name);
/** More lifecycles than a picker needs, with a long name and long lines saying what each is for. */
const heavyLifecycles = ["feature", "bugfix", "dependency-upgrades-and-security-patches", "chore", "docs"].map(
  (name) => ({
    name,
    when: `For ${name}: ${"work that needs its own stages, reviewers and merge policy, ".repeat(3)}and nothing else.`,
  }),
);
const crowdedPaths = Array.from({ length: 21 }, (_, i) => `src/engine/queue/${"nested/".repeat(i % 4)}part-${i}.ts`);
const crowdedErrors = Array.from(
  { length: 47 },
  (_, i) =>
    `src/tui/keys.ts:${40 + i}:7 - error TS2322: Type '{ mode: Mode; bindings: Record<Key, Action>; fallback?: Action }' is not assignable to type 'Bindings'.`,
);
/** A walkthrough past any terminal: long titles, prose and paths, a long block and lines longer than any row. */
const heavyWalkthrough: NonNullable<Task["walkthrough"]> = Array.from({ length: 5 }, (_, n) => ({
  title: `Step ${n + 1}: ${heavyTitle}`,
  why: `${heavyTitle}. `.repeat(4).trim(),
  blocks: [
    {
      path: "src/engine/queue/" + "deeply/nested/".repeat(8) + `part-${n}.ts`,
      lines: Array.from(
        { length: 12 },
        (_, i) => `${[" ", "-", "+"][i % 3]}const line${i} = "${"a long value ".repeat(14)}";`,
      ),
      numbers: Array.from({ length: 12 }, (_, i) => 98 + i),
    },
  ],
}));
const crowdedChecks: NonNullable<Task["gate"]>["checks"] = [
  { name: "build", state: "pass" },
  { name: "lint", state: "pass" },
  { name: "test (ubuntu-latest, bun-1.3.1)", state: "fail" },
  { name: "test (macos-latest, bun-1.3.1)", state: "fail" },
  { name: "e2e", state: "pending" },
];
const crowdedReasons: NonNullable<Task["gate"]>["reasons"] = [
  { why: "failed-checks", checks: ["test (ubuntu-latest, bun-1.3.1)", "test (macos-latest, bun-1.3.1)"] },
  { why: "max-lines", lines: 12_340, max: 800 },
  { why: "max-files", files: 148, max: 25 },
  { why: "protect", files: [".github/workflows/ci.yml", "package.json", "bun.lock"] },
  { why: "max-risk", risk: "medium", max: "low" },
];
const dockEvidence: Record<number, Partial<Task>> = {
  2: {
    risk: "medium",
    owned: crowdedPaths,
    gate: { files: 148, lines: 12_340, checks: crowdedChecks, reasons: crowdedReasons },
  },
  7: { owned: crowdedPaths, lifecycleName: "feature" },
  8: {
    rounds: 2,
    owned: crowdedPaths,
    failure: {
      cmd: "bun run typecheck && bun test --timeout 20000 test/keys.test.ts test/layout.test.tsx test/tui.test.tsx",
      lines: crowdedErrors.slice(0, 12),
      cause: "3 files changed outside the owned paths: package.json, bun.lock, src/engine/queue.ts",
    },
  },
  // T16 is on the written lifecycle, at its second-last review.
  // T17 is a held PR with a walkthrough, several long reasons and commits no reviewer saw.
  17: {
    stage: "merge",
    status: "needs-you",
    risk: "medium",
    pr: "https://github.com/o/r/pull/215",
    walkthrough: heavyWalkthrough,
    gate: {
      files: 148,
      lines: 12_340,
      checks: crowdedChecks,
      commits: ["3f9c2ab fix: rotate the token on every request"],
      reasons: [
        ...crowdedReasons,
        {
          why: "reviews-ran-out",
          stages: [{ reviews: 3, lastPassed: true, changedAfter: true }],
        },
      ],
    },
  },
  16: {
    lifecycle: writtenLifecycle,
    lifecycleName: heavyLifecycles[2]!.name,
    stage: "review",
    step: "security",
    risk: "medium",
    tokens: Object.fromEntries(
      writtenStages.map((name, i) => [
        name,
        { input: 40_000 * (i + 1), output: 5_000, cacheRead: 900_000 * i, cacheWrite: 0 },
      ]),
    ),
    models: Object.fromEntries(
      writtenStages.map((name) => [
        name,
        name === "security" ? ["codex/gpt-6.2-codex-max", "claude/claude-opus-5-5"] : ["claude/claude-sonnet-5-5"],
      ]),
    ),
  },
  24: { lifecycleName: "bugfix", stage: "build", step: "build", rounds: 1, stepAt: 754_000, owned: crowdedPaths },
};
// T33 to T64 are queued, so the Orbit tab's Queued list overflows its rows at 130x36 and ends in "+N more".
export const heavyTasks: Task[] = Array.from({ length: 64 }, (_, i) => ({
  id: "T" + (i + 1),
  title: i === 7 ? "Lifecycles 5: " + heavyTitle : i % 2 ? heavyTitle : "Short " + i,
  owned: [],
  stage: (["spec", "spec", "build", "review", "merge"] as const)[i % 5]!,
  status: i >= 32 ? ("queued" as const) : i >= 26 ? extraStatuses[i - 26]! : heavyStatuses[i % heavyStatuses.length]!,
  ...(waitsOn[i] ? { after: waitsOn[i] } : {}),
  // Spread over the rings and the clock. T3 merged a moment ago, so it is drifting out of the orbit.
  stepAt: i === 2 ? 800 : (((i * 7) % 13) + 1) * 90_000,
  // T25 needs you from a report stage, so the orbit has a report ring.
  ...(i === 24
    ? {
        lifecycle: writtenLifecycle,
        lifecycleName: "dependency-upgrades-and-security-patches",
        stage: "build" as const,
        step: "research",
      }
    : {}),
  ...dockEvidence[i + 1],
  // T2, whose thread the layout test opens, has used millions. The others have recorded none.
  ...(i === 1
    ? {
        stage: "review" as const,
        tokens: {
          spec: { input: 5_000, output: 1_000, cacheRead: 0, cacheWrite: 0 },
          research: { input: 8_000, output: 2_000, cacheRead: 0, cacheWrite: 0 },
          design: { input: 6_000, output: 3_000, cacheRead: 0, cacheWrite: 0 },
          build: { input: 3_000_000, output: 400_000, cacheRead: 0, cacheWrite: 0 },
          review: { input: 1_000, output: 0, cacheRead: 123_400_000, cacheWrite: 0 },
        },
        models: {
          spec: ["claude/claude-opus-5-5"],
          research: ["claude/claude-sonnet-5-5"],
          design: ["claude/claude-opus-5-5"],
          build: ["claude/claude-sonnet-5-5"],
          review: ["claude/claude-opus-5-5", "codex/gpt-6.2-codex-max"],
        },
      }
    : {}),
}));

export function loadHeavyDemo(m: Model) {
  setFallbackLifecycle(writtenLifecycle, "feature");
  const long = heavyTitle;
  m.setTokens(1_234_567);
  // A run budget, so the header shows tokens against it. The 32 tasks overflow the rail.
  m.setRun(1_234_567, 5_000_000);
  m.setLifecycles(heavyLifecycles);
  m.setTasks(heavyTasks.map(began));
  // Three helpers, the second with a title no terminal fits.
  m.setHelpers([
    { id: "h1", title: "Test suite audit", at: Date.now() - 3_900_000 },
    { id: "h2", title: `Architecture review of ${long}, `.repeat(3).trim(), at: Date.now() - 192_000 },
    { id: "h3", title: "Why Orbit starts slowly", at: Date.now() - 71_000 },
  ]);
  // Your message and the reply to it each have a ts block with a line longer than the pane, for the syntax colours.
  m.say(
    'The queue needs a rethink. Right now a task with overlapping owned paths just sits there and nobody says why. I want priorities the orchestrator can set, a reason on every waiting task, and shared docs that never block.\nLook at how T12 and T13 fought over GLOSSARY.md yesterday. I\'d start from this:\n\n```ts\nexport function next(tasks: Task[], running: Task[], shared = ["docs/GLOSSARY.md", "docs/ROADMAP.md", "docs/findings.md", "docs/architecture.md"]) {\n  // The highest priority first, then the oldest\n  const waiting = tasks.filter((t) => t.status === "queued").sort((a, b) => b.priority - a.priority);\n  return waiting.find((t) => !overlaps(t, running, shared));\n}\n```\n\nKeep `next` pure, so it\'s **easy** to test.',
  );
  m.setBusy(true);
  m.stream(
    'Here\'s the split. Three things to know first:\n\n- T12 and T13 both own src/engine/queue.ts, so T13 waits on T12. The task list says "waits on T12" under it.\n- Shared docs stay out of the overlap check.\n- The log shows the fight started at 14:02:\n\n```\n14:02:11 queue_wait T13 paths=[src/engine/queue.ts,docs/GLOSSARY.md,docs/ROADMAP.md,src/engine/locks.ts,src/engine/queue/nested/part-3.ts] holder=T12\n14:02:11 queue_wait T12 paths=[docs/GLOSSARY.md] holder=T13\n```\n\nEach waiting task gets its reason here:\n\n```ts\nfor (const t of waiting) {\n  const holder = running.find((r) => overlaps(t, [r], shared)); // the task that owns the path it needs, if there is one\n  t.note = holder ? `waits on ${holder.id}` : "waits for a free worker";\n}\n```',
  );
  m.replyTokens(41_800);
  m.setBusy(false);
  m.say("Build it");
  // A reply with a short code block and a long log block, whose lines are longer than any terminal.
  const log = Array.from(
    { length: 12 },
    (_, i) =>
      `14:0${i % 10}:${10 + i} queue: T13 held by T12, both own src/engine/queue.ts, so ${"T13 stays queued, ".repeat(6)}step ${i}`,
  ).join("\n");
  m.setBusy(true);
  m.stream(
    "Working on it. The first check is the queue's own test:\n\n```sh\nbun test test/queue.test.ts\n```\n\nAnd this is the log from the fight, which shows why T13 waited:\n\n```\n" +
      log +
      "\n```\n\nI'll start with T12.",
  );
  m.replyTokens(2_150);
  m.setBusy(false);
  for (const t of heavyTasks.slice(0, 12)) {
    if (!["T1", "T2"].includes(t.id) && t.status !== "working" && t.status !== "needs-you") continue;
    m.message({
      id: t.id + "-m",
      taskId: t.id,
      stage: t.stage,
      from: "Reviewers and the orchestrator",
      title: t.id + " " + long + " - review ready",
      actions: ["approve and open the PR", "reject"],
      summary: "Both reviewers pass.",
    });
  }
  // Threads with a brief, moves and answers, and T2's agent at work with a long tool call.
  for (const t of heavyTasks) {
    m.addThread(t.id, { kind: "brief", text: long });
    // T2's, T10's, T16's and T17's own rounds are below.
    if (t.id !== "T2" && t.id !== "T10" && t.id !== "T16" && t.id !== "T17")
      m.addThread(t.id, { kind: "move", stage: t.stage, text: "Moved to " + t.stage });
  }
  m.answer("yes", "approved", "T1-m");
  m.answer("no", "rejected", "T2-m");
  // A turn in the chat with long tool calls.
  m.setBusy(true);
  for (let i = 0; i < 14; i++)
    m.tool("chat" + i, "Read src/" + "deeply/nested/".repeat(12) + "file" + i + ".ts", "completed");
  m.tool(
    "chat-run",
    "Run cd /Users/oli/work/orbit/.orbit/state/worktrees/T12 && bun test test/queue.test.ts test/engine.test.ts --timeout 20000 --bail --coverage --reporter=junit --reporter-outfile=/tmp/junit/queue-and-engine-results.xml",
    "completed",
  );
  m.tool("chat-bad", "Edit src/engine/queue.ts", "failed");
  m.setBusy(false);
  // T2: a build round, a review that asks for changes, a fix round and a second review, with long reviewer names.
  const now = Date.now();
  const done = (stage: "build" | "review", role: "research" | "design" | "implement", k: number) =>
    m.addThread("T2", {
      kind: "result",
      stage,
      role,
      at: now + k,
      text:
        k === 4
          ? `${long}. `.repeat(5) +
            "\n\n" +
            Array.from({ length: 12 }, (_, i) => `- src/tui/${"deeply/nested/".repeat(4)}file${i}.ts: ${long}`).join(
              "\n",
            )
          : "Done.",
    });
  const review = (reviewer: string, verdict: string, k: number) =>
    m.addThread("T2", {
      kind: "result",
      stage: "review",
      role: "review",
      reviewer,
      verdict,
      risk: "low",
      at: now + k,
      text:
        k < 10
          ? "Reviewed."
          : "Reviewed. " + long + "\n\n- " + "src/tui/" + "deeply/nested/".repeat(4) + "file.ts:120-148 " + long,
    });
  m.addThread("T2", { kind: "move", stage: "spec", text: "Moved to spec", at: now });
  m.addThread("T2", { kind: "move", stage: "build", text: "Moved to build", at: now + 1 });
  done("build", "research", 2);
  done("build", "design", 3);
  done("build", "implement", 4);
  m.addThread("T2", { kind: "move", stage: "review", text: "Moved to review", at: now + 5 });
  review("codex/gpt-6.2-codex-max", "changes", 6);
  review("claude/claude-opus-5-5", "pass", 7);
  m.addThread("T2", { kind: "move", stage: "build", text: "Moved to build", at: now + 8 });
  done("build", "implement", 9);
  // Rounds with stage headings, a long answer line, a new marker, and a message waiting on you at the end of T2's thread.
  m.addThread("T2", { kind: "move", stage: "review", text: "Moved to review", at: now + 10 });
  review("codex/gpt-6.2-codex-max", "pass", 11);
  review("claude/claude-opus-5-5-" + "long".repeat(8), "pass", 12);
  m.message({
    id: "T2-review-2",
    taskId: "T2",
    stage: "review",
    from: "Reviewers and the orchestrator",
    title: "T2 " + long + " - review ready",
    actions: ["approve and open the PR", "reject"],
    summary: "Both reviewers pass.",
  });
  m.addThread("T2", {
    kind: "result",
    stage: "review",
    role: "review",
    reviewer: "codex/gpt-6.2-codex-max-" + "long".repeat(10),
    verdict: "changes",
    risk: "medium",
    text: long,
  });
  m.addThread("T2", { kind: "progress", stage: "review", role: "review", text: long + " " + long });
  // T16 through its written stages, with a review ask open at the second-last.
  writtenStages.forEach((stage, i) =>
    m.addThread("T16", { kind: "move", stage, text: "Moved to " + stage, at: now + i }),
  );
  m.addThread("T16", {
    kind: "result",
    stage: "security",
    role: "review",
    reviewer: "codex/gpt-6.2-codex-max-" + "long".repeat(10),
    verdict: "changes",
    risk: "medium",
    at: now + 10,
    text:
      long +
      "\n\n- src/tui/thread.tsx:10 " +
      long +
      "\n- " +
      long +
      "\n- test/" +
      "deeply/nested/".repeat(6) +
      "file.test.ts:9 " +
      long,
  });
  // T10 merged after going back three times: two failed reviews, then a failed check. Its path and reasons are longer than most panes.
  const visit = (stage: "build" | "review" | "merge", k: number) =>
    m.addThread("T10", { kind: "move", stage, text: "Moved to " + stage, at: now + k });
  for (const [i, verdict] of ["changes", "changes", "approve", "approve"].entries()) {
    visit("build", i * 10);
    m.addThread("T10", { kind: "result", stage: "build", role: "implement", at: now + i * 10 + 1, text: "Done." });
    visit("review", i * 10 + 2);
    m.addThread("T10", {
      kind: "result",
      stage: "review",
      role: "review",
      reviewer: "codex/gpt-6.2-codex-max",
      verdict,
      risk: "low",
      at: now + i * 10 + 3,
      text:
        "Reviewed.\n\n- src/tui/" +
        "deeply/nested/".repeat(i ? 8 : 1) +
        "file.ts:" +
        (10 + i) +
        ": " +
        long +
        ", " +
        long,
    });
    if (i < 2) continue;
    visit("merge", i * 10 + 4);
    if (i === 2)
      m.addThread("T10", {
        kind: "move",
        stage: "merge",
        text:
          "Sent back to the worker: checks " +
          crowdedChecks.map((c) => c.name).join(", ") +
          " failed again after a rerun, " +
          long +
          ".\n\nThe output.",
        at: now + 25,
      });
  }
  m.addThread("T10", {
    kind: "move",
    stage: "merge",
    text: "Done: Merged by Orbit: the merge gate passed.",
    at: now + 40,
  });
  // T17 passed review, then its PR was held.
  m.addThread("T17", { kind: "move", stage: "review", text: "Moved to review", at: now });
  for (const reviewer of [
    "codex/gpt-6.2-codex-max-" + "long".repeat(10),
    "claude/claude-opus-5-5",
    "claude/claude-sonnet-5-5",
    "codex/gpt-6.2-mini",
  ])
    m.addThread("T17", {
      kind: "result",
      stage: "review",
      role: "review",
      reviewer,
      verdict: "approve",
      risk: "low",
      text: long,
    });
  m.addThread("T17", {
    kind: "move",
    stage: "review",
    what: "last-review",
    text: "This is the task's last review. Changes after it won't be reviewed unless you allow another.",
    at: now,
  });
  m.addThread("T17", { kind: "move", stage: "merge", text: "Moved to merge", at: now + 1 });
  m.loadSeen({ T2: 1, T1: 1 });
  for (let i = 0; i < 12; i++)
    m.feed("T2", {
      kind: "tool",
      id: "t" + i,
      title: "Edit src/tui/" + "deeply/nested/".repeat(8) + "file" + i + ".ts",
      status: i % 2 ? "completed" : "in_progress",
      toolKind: "edit",
      locations: [{ path: "src/tui/" + "deeply/nested/".repeat(8) + "file" + i + ".ts" }],
    });
  m.feed("T2", {
    kind: "tool",
    id: "nl",
    title: "Run cat <<EOF > notes.md\nline two of a heredoc " + "x".repeat(200) + "\n\n  end",
    status: "completed",
  });

  // The rest is the worst case beyond widths: long messages, a huge spec, a long failure and a tool-call storm.
  // The layout test's assertions are about T1 and T2, so these stay off them.
  heavyExtras(m);
  m.message({
    id: "T17-merge-a",
    taskId: "T17",
    stage: "merge",
    from: "Orbit",
    title: "T17 " + heavyTitle + " - PR waiting",
    actions: ["merge", "leave it", REVIEW_AGAIN],
    summary: "### Held because\n- it changes 12340 lines\n\n### Checks\n- test: pass",
  });
  // Last, so it waits behind the others in Needs you.
  m.message({
    id: "T16-review-a",
    taskId: "T16",
    stage: "security",
    from: "Reviewers",
    title: "T16 " + heavyTitle + " - review ready",
    actions: ["approve and open the PR", "reject"],
    summary: "The security review wants changes.",
  });
  // T25 asks a question, with a recommendation and options longer than any row.
  m.message({
    id: "T25-question-a",
    taskId: "T25",
    stage: "build",
    from: "Orchestrator",
    title: "T25 " + heavyTitle + " - question",
    summary: `Should ${long}, or keep the old flag?\nI recommend b: nothing breaks for users who still pass it.\na) ${long}\nb) keep the old flag and print a deprecation warning\nc) keep it silently`,
  });
  // A plan question with an option longer than any row, last so it ends the chat.
  m.setPlan({
    id: "plan-question-demo",
    at: Date.now(),
    text: `Should the rework ship now, or wait until the queue is rebuilt?\nI recommend a: it ships sooner.\na) ${long}\nb) wait for the queue`,
  });
}

function heavyExtras(m: Model) {
  // The first version of T7's spec, so the big one is a revision with many changes.
  m.message({
    id: "T7-spec-a",
    taskId: "T7",
    stage: "spec",
    from: "Spec agent",
    title: "T7 Queue engine rewrite - approve the spec",
    actions: ["approve", "reject"],
    at: Date.now() - 3_600_000,
    summary:
      "## What to build\nA queue that orders ready tasks by priority.\n\n## Acceptance criteria\n1. A task whose owned paths overlap a running task's waits.\n\nOwned paths you approve: src/engine/queue.ts",
  });
  m.answer("reply", "Add the dependency order and say why a task waits.", "T7-spec-a", true, Date.now() - 3_000_000);
  // T7's spec as two versions in the thread: 40 criteria and 21 deep paths, then a revision that changes some of both.
  const criterion = (i: number, extra = "") =>
    `A task whose owned paths overlap a running task's waits, and its row in the task list says which task it waits on, in under 30 characters, case ${i}${extra}.`;
  const deep = (i: number) => `src/engine/queue/${"nested/".repeat(i % 4)}part-${i}.ts`;
  const longChecks = [
    "bun run typecheck && bun test --timeout 20000 test/keys.test.ts test/layout.test.tsx test/tui.test.tsx",
    "bunx eslint --max-warnings 0 --config .eslintrc.heavy.json src/engine src/tui test/fixtures/heavy-run/tasks/T26/thread-with-every-kind-of-message.jsonl",
  ];
  const specText = (cs: string[], ps: string[]) =>
    `# Queue engine rewrite\n\n## What to build\nA queue that orders ready tasks by priority, dependencies and owned paths, and says why each waits.\n\n## Acceptance criteria\n${cs.map((c, i) => `${i + 1}. ${c}`).join("\n")}\n\n## Owned paths\n${ps.map((p) => `- \`${p}\``).join("\n")}\n\n## Out of scope\n- The task list's layout.\n`;
  const v1 = Array.from({ length: 40 }, (_, i) => criterion(i + 1));
  const p1 = Array.from({ length: 21 }, (_, i) => deep(i));
  // v2: criteria 5 and 9 reworded, 12 removed (so every later one is renumbered), two added at the end. One path out, two in.
  const v2 = [
    ...v1
      .filter((_, i) => i !== 11)
      .map((c, i) => (i === 4 || i === 8 ? c.replace(/\.$/, ", and it says so in the thread.") : c)),
    criterion(41, " when two tasks wait on each other"),
    criterion(42, " when a task's path is a glob"),
  ];
  const p2 = [...p1.slice(1), "src/engine/queue/priority.ts", "src/engine/queue/**/why-waiting.ts"];
  m.addThread("T7", {
    kind: "result",
    stage: "spec",
    role: "spec",
    at: Date.now() - 3_500_000,
    text: specText(v1, p1),
    owned: p1,
    checks: longChecks,
  });
  m.addThread("T7", {
    kind: "result",
    stage: "spec",
    role: "spec",
    at: Date.now() - 2_900_000,
    text: specText(v2, p2),
    owned: p2,
    checks: longChecks,
  });
  const criteria = Array.from(
    { length: 40 },
    (_, i) =>
      `${i + 1}. A task whose owned paths overlap a running task's waits, and its row in the task list says which task it waits on, in under 30 characters, case ${i + 1}.`,
  ).join("\n");
  const paths = Array.from({ length: 21 }, (_, i) => `src/engine/queue/${"nested/".repeat(i % 4)}part-${i}.ts`).join(
    ", ",
  );
  m.message({
    id: "T7-spec-big",
    taskId: "T7",
    stage: "spec",
    from: "Spec agent",
    title: "T7 Queue engine rewrite - approve the spec",
    actions: ["approve", "reject"],
    summary: `## What to build\nA queue that orders ready tasks by priority, dependencies and owned paths, and says why each waits.\n\n## Acceptance criteria\n${criteria}\n\nOwned paths you approve: ${paths}`,
  });
  const errors = Array.from(
    { length: 47 },
    (_, i) =>
      `src/tui/keys.ts:${40 + i}:7 - error TS2322: Type '{ mode: Mode; bindings: Record<Key, Action>; fallback?: Action }' is not assignable to type 'Bindings'.`,
  ).join("\n");
  m.message({
    id: "T8-blocked-big",
    taskId: "T8",
    stage: "build",
    from: "Orbit",
    title: "T8 " + heavyTitle + " - blocked",
    actions: ["retry", "drop"],
    summary:
      "Checks failed on the last round: `bun run typecheck && bun test --timeout 20000 test/keys.test.ts test/layout.test.tsx test/tui.test.tsx` exits 2.\n\n```\n" +
      errors +
      "\n```",
  });
  // A worker's storm of tool calls: long pipelines, a heredoc, a deep path, failures.
  const calls = [
    "Run cd /Users/oli/work/orbit/.orbit/state/worktrees/T24 && rg -n \"createSignal\\(\" src/tui | grep -v test | awk -F: '{print $1}' | sort | uniq -c | sort -rn | head -20",
    "Run bun test test/panel.test.tsx test/layout.test.tsx --timeout 20000 --bail",
    "Edit src/tui/components/thread/very/deeply/nested/message-renderer.tsx",
    "Write test/fixtures/heavy-run/tasks/T26/thread-with-every-kind-of-message.jsonl",
    "Run cat > /tmp/probe.ts <<'EOF'\nimport { stringWidth } from 'bun';\nconsole.log(stringWidth('◆'));\nEOF\nbun /tmp/probe.ts",
    "Run git diff --stat origin/main...HEAD -- src/tui",
    "Fetch https://github.com/sst/opentui/blob/main/packages/core/src/renderables/Text.ts#L212",
    "Read src/tui/panel.tsx",
    "Run bun test " + Array.from({ length: 14 }, (_, i) => `test/queue-${i}.test.ts`).join(" ") + " --timeout 20000",
  ];
  for (let i = 0; i < 142; i++) {
    const title = calls[i % calls.length]!;
    const file = /^(?:Edit|Write) (\S+)$/.exec(title)?.[1];
    m.feed("T24", {
      kind: "tool",
      id: "s" + i,
      title,
      status: i % 37 === 1 ? "failed" : "completed",
      ...(file ? { toolKind: "edit", locations: [{ path: file }] } : {}),
    });
  }
  // T24 is building on its approved spec: it folds to three lines, and opens headings and all.
  m.addThread("T24", {
    kind: "result",
    stage: "spec",
    role: "spec",
    at: Date.now() - 900_000,
    text: specText(v1.slice(0, 6), ["src/tui/panel.tsx"]),
    owned: ["src/tui/panel.tsx"],
    checks: longChecks,
  });
  // A burst of the same notice for eleven tasks, as when the spec agent drafts a batch and the workers are busy. It's one line.
  m.notice("The spec agent drafted T27's spec. A worker is starting.");
  for (const id of ["T29", "T30", "T31", "T32", "T18", "T9", "T26", "T25", "T17", "T16", "T15"])
    m.notice(`The spec agent drafted ${id}'s spec. It's queued: waiting for a free worker. 2 are busy.`);
  m.addThread("T24", {
    kind: "progress",
    stage: "review",
    role: "review",
    text: "The track width was read from the theme before the palette loaded, so every track came out one column short at 80 columns. Moved the read into the render, and asked for src/tui/theme.ts, which this task doesn't own.",
  });
}

/** What the demo's picker shows as running. */
export const demoRunning = { agent: "claude", model: "claude-opus-4-7", effort: "medium" };

const demoEfforts = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
  { value: "xhigh", name: "Extra high" },
];
const demoModel = (value: string, desc: string) => ({ value, name: value, desc });

/** The sample agents and models for /model and /agents in the demo. The demo refuses to apply a pick. */
export const demoPickGroups: PickGroup[] = [
  {
    agent: "claude",
    label: "Claude",
    state: "ready",
    effort: "medium",
    efforts: demoEfforts,
    models: [
      demoModel("claude-fable-5-2", "Most capable, for the hardest work"),
      demoModel("claude-opus-4-7", "Capable, for complex work"),
      demoModel("claude-sonnet-5-5", "Fast and capable for everyday work"),
      demoModel("claude-haiku-5-5", "Fastest, for quick answers"),
      demoModel("claude-opus-4-6", "Previous Opus"),
      demoModel("claude-sonnet-4-6", "Previous Sonnet"),
      demoModel("claude-opus-4-5", "Older Opus"),
      demoModel("claude-haiku-4-5", "Older Haiku"),
    ],
  },
  {
    agent: "codex",
    label: "Codex",
    state: "ready",
    effort: "high",
    efforts: demoEfforts.slice(0, 3),
    models: [demoModel("gpt-5.5", "Frontier model for coding"), demoModel("gpt-5.5-mini", "Smaller and faster")],
  },
  {
    agent: "gemini",
    label: "Gemini",
    state: "unavailable",
    reason: "Gemini can't be kept in bounds, so it can't run the orchestrator.",
    models: [],
    efforts: [],
  },
];
