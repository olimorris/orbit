---
date: 2026-12-26
topics: ["orchestrator"]
paths: ["src/runtime.ts", "src/tasks/engine.ts", "src/tasks/queue.ts", "src/tasks/moves.ts", "src/tasks/store.ts", "prompts/orchestrator.md", "src/orchestrator/**"]
amends: [12]
---

# Wake the orchestrator when the run goes idle

## Status

Changes when a wake-up is sent in [0012](0012-wake-the-orchestrator-from-orbit.md). How it's sent stands. Nothing in [0024](0024-set-how-involved-you-are-with-one-autonomy-level.md) changes: each level keeps its approvals.

## Context

0012 woke the orchestrator each time a task stopped or ended. #307 took out the wake-ups for tasks that ended (done, merged or dropped), as no move is left on them. Their news waits for the next prompt.

That left a hole. A user agreed 21 roadmap items at `hands-off` and left. The orchestrator created one task and planned to create the rest as each finished. T1 merged, nothing woke it, and the run stood still.

## Decision

Orbit wakes the orchestrator for two reasons, at every autonomy level:

- **A task stopped and needs a decision.** It's blocked or waiting on the user, as before. A spec that goes to the user for approval still wakes nobody.
- **The run went idle.** A task has just ended or stopped, nothing is working and nothing queued can start.

A task that ends while other work runs, or while a queued task can start, wakes nobody. That's #307's rule, and it stays.

What counts as idle:

- A task that's blocked or waiting on the user isn't busy. Nor is one queued behind it, or a merge held behind a fix task that waits.
- A drop counts as an end, whoever made it.
- Orbit judges it after the queue has settled, and again just before the prompt goes.

The orchestrator is told once:

- The first prompt to go carries it: the stop's own wake-up, a user's message or a wake-up of its own. No second one follows.
- If it starts nothing, it isn't told again until another task ends or stops.

A halt or a spent `budget.run` holds the news back, since no work could start. No prompt says the run is idle meanwhile. Once the halt is lifted, or the budget is raised or reset, Orbit sends it if the run is still idle. If work has started, it's discarded.

The news waits in `.orbit/state/idle-wake.json`, which a reload, a restart and a quit all keep. It's cleared as the prompt goes.

Orbit says that the run is idle. The orchestrator decides what was agreed and starts it. Orbit's code never reads the roadmap for that.

## Alternatives rejected

- **Wake it for every finished task.** That's what #307 removed: each wake-up costs a turn, and most have nothing to decide.
- **Only tell it to queue everything up front.** The prompt now says so, but some briefs depend on how an earlier task turns out. A rule in a prompt can also be missed, and then the run stalls with nobody told.
- **Have Orbit create the next task from the roadmap.** The roadmap holds backlog notes too. Code can't tell which items the user agreed.
- **Keep the news in the orchestrator's queue file.** A restart and a quit delete that file.

## Consequences

- A user can agree a roadmap and leave. The run carries on until the agreed work is done or needs them.
- Every run ends with one more orchestrator turn, which costs tokens.
- A crash between clearing the news and sending the prompt loses that wake-up. Sending it twice would be worse, as the orchestrator could start the same work twice.
- Any new task state must be placed in `runIsIdle` as busy or not. A wrong answer either stalls the run or wakes the orchestrator while work goes on.
