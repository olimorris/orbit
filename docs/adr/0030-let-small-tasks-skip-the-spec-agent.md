---
date: 2026-12-16
topics: ["lifecycle"]
paths: ["src/tasks/engine.ts", "src/tasks/results/spec.ts", "src/config/lifecycle.ts", "src/config/workflow.ts", "src/mcp/server.ts", "prompts/orchestrator.md"]
amends: [10, 22]
---
# Let small tasks skip the spec agent

## Status

Supersedes the part of [ADR 0022](0022-let-users-define-the-lifecycle.md) that has the spec agent write every task's spec. The rest of 0022 stands.

## Context

Every task went through the spec agent, however small. For a one-line fix, the orchestrator's brief already said what to build, and the spec agent only restated it in the template's shape. That costs a session, tokens and minutes before the user can approve anything.

## Decision

`create_task` takes an optional `small`. The orchestrator marks a task small when it's a small change whose brief can already be the spec, and writes the brief in the spec template's shape.

For a small task, Orbit checks the brief with `checkSpec` against the repo's spec template, then runs the spec stage's `checks`. If both pass, Orbit saves the brief word for word as `spec.md` and opens no spec session. Owned paths, the thread result and the stage's `advance` (approve, delegate, auto) work as for a drafted spec. The thread says the spec came from the brief, and the log records `spec_from_brief`.

If either check fails, the spec agent drafts the spec from the same brief. The thread says why the brief didn't pass, and the log records `spec_brief_fallback`. The brief doesn't go back to the orchestrator.

The spec stage takes `smallTasks`, default `true`, in `stages.spec` and in a written or named lifecycle's `spec` stage. With `false`, `small` is ignored, not refused, and the orchestrator's prompt doesn't mention it. A non-boolean value is a config error that names the stage.

Orbit makes no model call to turn a brief into a spec. Review, the merge gate and `recreate_task` are unchanged: a recreated task always goes through the spec stage.

## Alternatives Considered

- **Let Orbit decide a task is small.** Code can't judge size, and a guess would skip the spec agent on the wrong tasks. The orchestrator knows the task.
- **Send a failing brief back to the orchestrator.** It adds a round trip. The spec agent already exists to fix a spec.
- **Skip the user's approval for small tasks.** `advance` already says who approves a spec. Small tasks keep it.
- **A top-level switch.** Lifecycles differ in how much they trust a spec, so each spec stage has its own.

## Consequences

- Easier: a small task reaches approval in seconds, with no spec session.
- Harder: the orchestrator now writes a spec for small tasks, so a thin brief costs a fallback and gains nothing.
- The same checks guard both paths, so a spec from a brief meets the bar of a drafted one.
