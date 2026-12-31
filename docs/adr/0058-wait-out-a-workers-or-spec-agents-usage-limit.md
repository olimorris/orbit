---
date: 2026-12-27
topics: ["orchestrator"]
paths: ["src/tasks/engine.ts", "src/tasks/queue.ts", "src/tasks/reviewer-seat.ts", "src/tasks/worker-seat.ts", "src/tasks/moves.ts", "src/tasks/live.ts", "src/merge/stage.ts"]
amends: [56, 24]
amended_by: [68]
---

# Wait out a worker's or spec agent's usage limit

## Status

Changes two earlier decisions:

- [0056](0056-wait-out-a-reviewers-usage-limit.md) saved only a reviewer's limit, and only a review waited. Now a worker's and a spec agent's do too.
- [0024](0024-set-how-involved-you-are-with-one-autonomy-level.md) lists a usage limit as a block no move can clear. For these agents that's now true only when Orbit can't read a reset time.

## Context

Since 0056 a run left alone gets through a reviewer's usage limit. A worker or a spec agent that ran out still blocked its task until the user retried it. The retry also lost what the turn was for, such as a review's findings, because that was only in memory.

## Decision

**A worker's or spec agent's limit with a reset time is a wait, by 0056's rules.** The task is saved as `queued` at the stage it was on, with `limited` set. This covers a build, a fix round, a send-back, and a worker's turn in a rebase at build or merge.

- The limit is saved in `limits.json` under the agent and model that ran. The file is shared by every role, so a worker's limit also sends a review to its fallback.
- While a limit stands, a worker or spec agent on that agent and model waits without a try.
- They have no fallback. They only wait.
- With no reset time, the task blocks as before.

**The job is saved with the wait**, in the task's `waited.json`: the fix round's findings, the send-back's note, or the words and images a spec was being revised for. The stage reads it when it starts again, so a restart keeps it. A rebase needs no copy. It stays owed in `rebase-due.json` at build, and the merge finds the conflict again.

**A task at `spec` or `merge` starts from the queue without a slot.** The queue (`src/tasks/queue.ts`) starts it once the limit has reset. It needs no free worker and waits for no `after` task and no paths, as before a wait. A halt or a spent budget still holds it.

**The user's retry belongs to the agent that waited.** A later review doesn't take it as its own.

**Research and design still block.** So does the orchestrator's own limit.

## Alternatives rejected

- **A fallback agent for workers.** Another model would take over half-finished work without the user having chosen it. `/model` already lets them choose.
- **Keep the job in `step.json`.** A full restart clears that file.
- **Keep the agent's session and prompt it again.** It doesn't always outlive a wait of hours. The work is in the worktree, so a new session can carry on from it.
- **Send a waiting fix round back to review**, as a retry of a blocked one does. The reviewers would judge the same code again and use up a review.

## Consequences

- A run left alone gets through a usage limit at any stage but research and design.
- A limit in the middle of a rebase's conflict aborts the rebase. It runs again from the start, with the task's commits kept.
- A new stage agent that should wait must be added to the roles `Engine.openSession` and `Engine.handoff` check. Otherwise its limit blocks.
- What a worker's turn is for has to be in `unfinished` before the turn starts, or the wait loses it.
