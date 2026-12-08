import type { Model, Task } from "./model.ts";

export const demoTasks: Task[] = [
  { id: "T1", title: "Parse workflow.yaml", stage: "merge", status: "done", owned: [] },
  { id: "T2", title: "Owned-paths hook", stage: "review", status: "working", owned: [] },
  { id: "T3", title: "ACP session wrapper", stage: "review", status: "needs-you", owned: [],
    tokens: { spec: { input: 12_000, output: 3_000, cacheRead: 40_000 }, implement: { input: 90_000, output: 30_000, cacheRead: 1_400_000 }, review: { input: 35_000, output: 6_000, cacheRead: 210_000 } },
    models: { spec: ["claude/opus"], implement: ["claude/sonnet", "claude/opus"], review: ["claude/opus", "codex/gpt-6.2"] } },
  { id: "T4", title: "Factory panel", stage: "build", status: "working", owned: [] },
  { id: "T5", title: "Dashboard panel", stage: "build", status: "working", owned: [] },
  { id: "T6", title: "Key bar and modes", stage: "build", status: "blocked", owned: [] },
  { id: "T7", title: "Task drawer", stage: "spec", status: "working", owned: [] },
];

/** A message that was answered a while ago, so a thread has history to read. */
type Past = { id: string; stage: "spec" | "review"; from: string; title: string; summary: string; ago: number; answer: ["yes" | "no" | "reply", string] };

export function loadDemo(m: Model) {
  const at = (min: number) => Date.now() - min * 60_000;
  m.say("Build the TUI shell for Ratchet");
  m.stream("Split into 7 tasks. T1 has merged. T3's review is ready for you.");

  /** Answers quietly: the demo's chat keeps only the lines above. */
  const past = (taskId: string, p: Past) => {
    m.message({ id: p.id, taskId, stage: p.stage, from: p.from, title: p.title, summary: p.summary, actions: ["approve", "reject"], at: at(p.ago) });
    m.answer(p.answer[0], p.answer[1], p.id, true, at(p.ago - 1));
  };
  const move = (taskId: string, stage: Task["stage"], ago: number) => m.addThread(taskId, { kind: "move", stage, text: "Moved to " + stage, at: at(ago) });

  // T1: all the way through.
  m.addThread("T1", { kind: "brief", at: at(95), text: "Parse .ratchet/workflow.yaml into typed stages, with defaults for anything left out." });
  past("T1", { id: "T1-spec-a", stage: "spec", from: "Spec agent", title: "T1 Parse workflow.yaml - approve the spec", ago: 92, answer: ["yes", "approved"],
    summary: "## What to build\nRead `workflow.yaml` and return typed stages.\n\n## Acceptance criteria\n1. Missing stages fall back to the defaults.\n2. A bad key names the line it is on.\n\nOwned paths you approve: src/config/workflow.ts" });
  move("T1", "build", 91); move("T1", "review", 70); move("T1", "merge", 62);
  m.addThread("T1", { kind: "move", stage: "merge", text: "Done", at: at(58) });

  // T3: a spec revised with the spec agent, built, and now in review.
  m.addThread("T3", { kind: "brief", at: at(80), text: "Wrap one ACP session: start, prompt, stream updates, close. Workers, reviewers and the orchestrator all use it." });
  past("T3", { id: "T3-spec-a", stage: "spec", from: "Spec agent", title: "T3 ACP session wrapper - approve the spec", ago: 78, answer: ["reply", "Also cover the case where initialize fails."],
    summary: "## What to build\nOne class that owns an agent process and its session.\n\n## Acceptance criteria\n1. `prompt` streams text and tool calls.\n2. `close` stops the process.\n\nOwned paths you approve: src/acp/session.ts" });
  past("T3", { id: "T3-spec-b", stage: "spec", from: "Spec agent", title: "T3 ACP session wrapper - approve the revised spec", ago: 74, answer: ["yes", "approved"],
    summary: "## What to build\nOne class that owns an agent process and its session.\n\n## Acceptance criteria\n1. `prompt` streams text and tool calls.\n2. `close` stops the process, also when `initialize` fails.\n\nOwned paths you approve: src/acp/session.ts" });
  move("T3", "build", 73); move("T3", "review", 9);
  m.message({ id: "T3-review", taskId: "T3", stage: "review", from: "Reviewers", title: "T3 ACP session wrapper - review ready", actions: ["approve", "reject"], at: at(4),
    summary: "Both reviewers pass. Sonnet flags one nit: the session leaks its process if initialize fails. Opus agrees, low risk." });

  // T6: blocked while building.
  m.addThread("T6", { kind: "brief", at: at(50), text: "Show the keys that work right now, and none that don't. No modes." });
  past("T6", { id: "T6-spec-a", stage: "spec", from: "Spec agent", title: "T6 Key bar and modes - approve the spec", ago: 48, answer: ["yes", "approved"],
    summary: "## What to build\nA key bar above the input that follows where the keys go.\n\nOwned paths you approve: src/tui/keys.ts" });
  move("T6", "build", 47);
  m.message({ id: "T6-blocked", taskId: "T6", stage: "build", from: "Ratchet", title: "T6 Key bar and modes - blocked", actions: ["retry", "drop"], at: at(1),
    summary: "Checks failed twice: `bun run typecheck` reports 3 errors in src/tui/keys.ts.\n\nFix it, then retry. Or drop the task." });

  // T2, T4, T5: being worked. T7: its spec is being drafted.
  m.addThread("T2", { kind: "brief", at: at(40), text: "Block any edit outside a task's owned paths, before it happens." });
  past("T2", { id: "T2-spec-a", stage: "spec", from: "Spec agent", title: "T2 Owned-paths hook - approve the spec", ago: 38, answer: ["yes", "approved"], summary: "## What to build\nA PreToolUse hook that denies edits outside the owned paths.\n\nOwned paths you approve: src/guard/owned.ts" });
  move("T2", "build", 37);
  m.addThread("T2", { kind: "progress", stage: "build", role: "implement", at: at(12), text: "Running the tests" });
  m.addThread("T2", { kind: "result", stage: "build", role: "implement", at: at(4), text: "Added the hook in `src/guard/owned.ts`. All tests pass." });
  move("T2", "review", 3);
  m.addThread("T2", { kind: "say", from: "orchestrator", at: at(2), text: "Both reviewers are on T2 now. I'll tell you when they've both answered." });
  m.feed("T2", { kind: "tool", id: "r1", title: "Review by claude (opus)", status: "in_progress" });
  m.feed("T2", { kind: "tool", id: "r2", title: "Review by claude (sonnet): approve, low risk", status: "completed" });
  m.addThread("T4", { kind: "brief", at: at(30), text: "Draw the lifecycle as a line of stations, with each task at its current one." });
  move("T4", "build", 25);
  m.feed("T4", { kind: "tool", id: "h0", title: "Run cat <<EOF > notes.md\nsome heredoc body that goes on\n\n   and on EOF", status: "completed" });
  for (const [i, title] of ["Read src/tui/panel.tsx", "Edit src/tui/panel.tsx", "Run bun test"].entries()) m.feed("T4", { kind: "tool", id: "t" + i, title, status: i < 2 ? "completed" : "in_progress" });
  m.addThread("T5", { kind: "brief", at: at(30), text: "List tasks as a table, one row each, with the status you can read at a glance." });
  move("T5", "build", 24);
  m.addThread("T7", { kind: "brief", at: at(1), text: "Remove the task drawer. Opening a task shows its thread in the Tasks tab." });

  // You last had T3 open half an hour ago, so its review round is new. T2's thread has nothing new.
  m.loadSeen({ T3: at(30), T2: at(1) });

  // Last, since answering a message sets its task working. Copies, so one run's changes never leak into the next.
  m.setTasks(demoTasks.map((t) => ({ ...t })));
}
