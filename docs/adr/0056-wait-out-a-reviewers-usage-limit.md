---
date: 2026-12-26
topics: ["orchestrator"]
paths: ["src/acp/limits.ts", "src/tasks/engine.ts", "src/tasks/queue.ts", "src/tasks/reviewer-seat.ts", "src/tasks/moves.ts", "src/tasks/store.ts"]
amends: [24]
amended_by: [58]
---

# Wait out a reviewer's usage limit

## Status

Changes one point of [0024](0024-set-how-involved-you-are-with-one-autonomy-level.md), which lists a usage limit as a block no move can clear. A reviewer's limit with a reset time is now a wait, not a block. A limit with no time is still that block, and so is one the orchestrator hits. [0058](0058-wait-out-a-workers-or-spec-agents-usage-limit.md) later made a worker's or spec agent's limit a wait too.

## Context

A reviewer that ran out of quota, with no fallback free, blocked its task until the user retried it. The limit message often says when the quota is back, so the user was only acting as a timer. Each task also found out about the same limit for itself, with a failed try.

The messages say little. Antigravity's names no group or model, though its docs show quota by model group. Claude's 5-hour limit may cover every model, but the message doesn't say so. Codex's gives no time.

## Decision

**A limit covers one agent and model**, as `refName` names it. Orbit saves its reset time in `.orbit/state/limits.json`, and every task's reviews read it.

- Until then, a review by that agent and model goes straight to the stage's `fallback`. After it, reviews go back to the reviewer, in a new session.
- Orbit reads a time only when the message is one it knows in full. A reset with a date, or any other wording, counts as no time.
- ~~Only a reviewer's limit is saved.~~ Superseded by [0058](0058-wait-out-a-workers-or-spec-agents-usage-limit.md): a worker's and a spec agent's are saved too.

**With nobody to go to, the task waits.** It's saved as `queued` at `review`, with the time and the agent in `limited`.

- The queue (`src/tasks/queue.ts`) starts it when the first of the reviewer and the fallback is due. When several reviewers are held up, that's once each of them has an agent to go to.
- The wait, the skip to the fallback and the retry change no count. Tries are at least a minute apart.
- It has a card with retry and drop, which sends no signal while other work runs. The orchestrator isn't woken.
- The user's retry tries the reviewer at once, whatever is on record.

**With no time from any of them, the task blocks**, as in 0024.

## Why `queued`

A waiting task is work that will start by itself, which is what `queued` means. So the rules that exist already fit:

- It holds no worker slot and no owned paths.
- It counts as busy in `runIsIdle` ([0055](0055-wake-the-orchestrator-when-the-run-goes-idle.md)), so nobody is told the run has stopped.
- A halt holds it, and the lift lets it go on.
- It's in the task's file, so a reload and a restart keep it.

## Alternatives rejected

- **Treat the whole agent as limited.** It could skip a model that still works. A wrong guess the other way costs one failed try, which then records that model's own limit.
- **Keep the task `working` on a timer**, as a retry of an outside error does. That wait is 2 minutes at most. This one can be hours, and would hold a worker slot and paths.
- **Keep it `blocked` and unblock it later.** The orchestrator would be woken, and the run would look idle.
- **A new status.** Every place that reads a status would need to learn it, for the same behaviour as `queued`.
- **Guess at a message with a date.** A wrong time holds a task for hours or days with nothing to show why.

## Consequences

- A run left alone gets through a usage limit.
- A new wording from an agent reads as no time, so the task blocks until `resetTime` learns it.
- A task can wait for days on a weekly limit. Its card is how the user finds out.
- The review's other verdicts are lost in a round that ends in a wait. Orbit checks the known limits before the round starts, so this happens only when a limit is first met.
- When the fallback is also one of the reviewers, both verdicts come from one model.
