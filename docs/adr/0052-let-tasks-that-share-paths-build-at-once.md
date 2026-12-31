---
date: 2026-12-26
topics: ["orchestrator", "config", "merging"]
paths: ["src/tasks/engine.ts", "src/tasks/queue.ts", "src/config/workflow.ts", "src/tasks/rebase.ts"]
amends: [5]
---

# Let tasks that share paths build at once

## Status

Changes part of [ADR 0005](0005-block-edits-outside-owned-paths.md): only tasks whose owned paths didn't overlap built at once. Each worker's owned-path guard is unchanged.

## Context

A queued task waited while a running task owned any of the same paths. One task with many paths could hold up the whole queue while workers sat idle. Owning the same path often doesn't mean changing the same lines, so much of that waiting avoided no conflict.

## Decision

`workers.sharePaths` in either `config.json` is `true` by default. Each time Orbit fills its free workers:

1. Ready tasks that share no paths with a running task, or with a waiting task first in line, start first. This is the whole rule when the setting is `false`.
2. Workers still free take the ready tasks left over, whatever paths they share.

Both steps go by `prioritise`, then ID. A prioritised task that shares paths still waits for step 2, because sharing is only for a worker that would sit idle. Orbit never asks first, and a running task doesn't say it shares paths.

It's safe because:

- Each task has its own worktree and branch, so two workers never write to the same copy of a file.
- Before a PR opens or updates, Orbit replays the task's commits onto origin's branch. A conflict goes to that task's worker, then `done.checks` run again (`src/tasks/rebase.ts`).
- If the worker can't resolve it, the task blocks with its branch as it was.
- The merge gate still decides every merge.

## Alternatives rejected

- Keeping the wait as the only behaviour. It costs time on every shared path to avoid a conflict that may never happen.
- Asking the user before each shared start. The user has nothing to go on, and an unattended run would stop there.
- Letting a prioritised task share paths before unshared tasks start. It risks a conflict when another task could use the worker with none.

## Consequences

- Workers sit idle less, and one task with many paths no longer holds the queue.
- Some tasks cost an extra worker turn and check run to resolve a conflict.
- A rebase with no conflict runs no local checks. Two changes that merge cleanly but break each other are caught by the PR's own checks, if the repo has any. Shared paths make this more likely.
- The orchestrator should still give independent tasks separate paths.
- The rebase must keep sending conflicts to the worker and running the checks after them. Without that, this setting isn't safe.
