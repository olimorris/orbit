# Ratchet owns every check run

## Status

Accepted, 2026-12-11.

## Context

Every check ran as soon as it was asked for. With two workers running, load passed 100. Ratchet runs any repo, so the fix can't depend on a project's test command or its parallel flags. Ratchet starts every check itself, so it can limit them itself.

## Decision

Ratchet owns every check run.

- **Shared slots.** All tasks share a fixed number of check slots, `checks.concurrency`, 1 by default. A check takes one, or waits in line for one. It gives the slot back when it ends, whether it passes, fails or times out.
- **Low priority.** Checks run under `nice -n 10`, so agents and the TUI stay responsive.
- **The timer starts at the slot.** `checks.minutes` counts from when a check gets its slot. Waiting doesn't count.

This also covers the `run_checks` tool that comes next. It lets agents run checks through the same slots, at the same priority and with the same timer, instead of in their own shell.

The pool lives in the reloadable part, next to the code that runs checks, not in the supervisor (ADR 0019).

## Consequences

- Easier: the load from checks stays bounded however many workers run, in any repo and with any agent.
- Harder: with one slot, a task can wait behind another task's slow check, so a run can take longer.
- Harder: a reload waits for the checks in line as well as the one running.
- Not covered: what an agent runs in its own shell.
- A change to `checks.concurrency` takes effect after a restart or reload.
