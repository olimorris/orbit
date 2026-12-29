---
date: 2026-12-26
topics: ["agents", "permissions"]
paths: ["src/tasks/engine.ts", "src/tasks/reviewer-seat.ts", "src/acp/session.ts", "src/supervisor/wire.ts", "src/supervisor/client.ts"]
amends: [40]
---

# Hand a review to the fallback when the reviewer can't give a verdict

## Status

Changes what a failed proof does to the review in [0040](0040-let-antigravity-only-review.md). The proof asks and accepts what it did, and the session is still refused.

## Context

A review `fallback` took over only on a usage limit. A reviewer that errored twice, ended with no verdict or failed its guard check still blocked the task, with a working fallback set.

Antigravity makes this common. A model that calls no tool leaves nothing for its hook to refuse, so the guard check fails. Reading its reply for a reason would tie Orbit to each agent's wording.

The guard check runs in the supervisor, which sent the engine only an error's text.

## Decision

With a `fallback` set, code hands the review over for two more causes. Neither needs what the agent said.

- **A second failed try.** A try fails when the turn ends with no verdict or errors, when the reviewer reports it can't review, or when its session can't start.
- **A failed guard check.** At once. The unproven session gets no prompt.

A usage limit follows its own rules, in ADR 0056 (Wait out a reviewer's usage limit). It's never one of the two failed tries.

The rules around the two causes:

- An outside error as a session starts is waited out first (30, 60 and 120 seconds). If it outlasts the waits, the fallback takes over.
- The fallback gets two tries, and one review hands over at most once for these causes. If the fallback fails too, the task blocks and names both agents and both errors. That block is never retried as an outside error.
- The task stays on the fallback until Orbit restarts, the user picks the reviewer a new model, or the task blocks and is retried. A usage limit's reset time doesn't bring back a reviewer that was handed over because it failed. Other tasks aren't affected.
- A model the user picked while the failing turn ran goes before the fallback.
- A spent budget, a halt, a drop, a quit or a reload never hands over.
- The cause and its error, a usage limit's included, are saved in the task's `fallback.json`.
- The supervisor marks a failed guard check with an optional `guard` field beside the error's text, and the client rebuilds the typed error. `PROTOCOL` stays at 1.

With no `fallback`, nothing changes.

## Alternatives rejected

- **Match the guard error's text.** A reworded message would silently turn the handover off.
- **Raise `PROTOCOL`.** Every `/reload` onto the new code would then need a full restart, for one optional field.
- **Start the session unproven.** The proof is the only sign that the hook runs at all (0040).
- **Go back to the reviewer on the next review.** A broken agent would cost two failed tries each round.

## Consequences

- Easier: an agent that can't review no longer stops a task that has another to ask.
- Harder: a broken reviewer is easier to miss. The thread says so with one line per handover, with the cause and the error.
- Harder: a supervisor from before this change sends no marker. Its failed guard checks count as failed starts, so the reviewer gets a second try first. A full restart fixes that.
- Must stay true: a failed guard check always refuses the session, with or without a fallback.
