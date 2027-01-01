---
date: 2026-12-11
topics: ["checks"]
paths: ["src/tasks/results/checks.ts", "src/tasks/git.ts", "src/tasks/engine.ts", "src/tasks/results/hand-in.ts", "src/mcp/server.ts", "prompts/worker.md"]
amends: [13]
amended_by: [36, 60, 61, 75]
---
# Orbit owns every check run

## Status

Changed in part by [0075](0075-run-workers-and-orbits-checks-inside-the-sandbox.md): on macOS a check on a task's code runs inside the sandbox, where it ran as the user. The slots, priority, timer and reuse stand.

## Context

Every check ran as soon as it was asked for. With two workers running, load passed 100. Orbit runs any repo, so the fix can't depend on a project's test command or its parallel flags. Orbit starts every check itself, so it can limit them itself.

## Decision

Orbit owns every check run.

- **Shared slots.** All tasks share a fixed number of check slots, `checks.concurrency`, 1 by default. A check takes one, or waits in line for one. It gives the slot back when it ends, whether it passes, fails or times out.
- **Low priority.** Checks run under `nice -n 10`, so agents and the TUI stay responsive.
- **The timer starts at the slot.** `checks.minutes` counts from when a check gets its slot. Waiting doesn't count.

Workers run checks through Orbit too, instead of in their own shell.

- **`run_checks`.** A worker's MCP tool. It runs `done.checks` in the task's worktree, through the same slots, at the same priority and with the same timer. It isn't a hand-in.
- **A 45-second answer.** A call answers within 45 seconds, so it doesn't hit an agent's tool-call timeout. A run that isn't finished carries on, and the next call waits on that same run.
- **Reuse by tree.** At hand-in, a passing run stands for the done checks if the git tree of the worktree's files is the same as when the run started. Untracked files count, ignored files don't, and commits don't matter. A failed run is never reused. The owned-paths check and a build stage's own checks still run.

The pool lives in the reloadable part, next to the code that runs checks, not in the supervisor (ADR 0019).

## Consequences

- Easier: the load from checks stays bounded however many workers run, in any repo and with any agent.
- Harder: with one slot, a task can wait behind another task's slow check, so a run can take longer.
- Harder: a reload waits for the checks in line as well as the one running. (Since [0036](0036-stop-checks-on-a-reload.md), it stops them instead.)
- Easier: after a passing `run_checks` with no change since, the done checks run once, not again at hand-in.
- Harder: a check that writes files git doesn't ignore changes the tree, so its run is never reused.
- Harder: runs and their results are in memory, so after a reload the checks run again.
- Not covered: what an agent runs in its own shell. The worker prompt asks it to use `run_checks`, but an agent can still run the suite itself.
- A change to `checks.concurrency` takes effect after a restart or reload.
