---
date: 2026-12-22
topics: ["checks", "supervisor"]
paths: ["src/tasks/reload.ts", "src/tasks/git.ts", "src/tasks/results/checks.ts", "src/tasks/engine.ts", "src/tasks/results/hand-in.ts"]
amends: [19, 23]
amended_by: [79]
---
# Stop checks on a reload

## Status

Changes the parts of [0019](0019-keep-agents-in-a-supervisor-across-a-reload.md) and [0023](0023-orbit-owns-every-check-run.md) that say a reload waits for checks.

[ADR 0079](0079-reload-by-itself-after-a-confirmed-config-change.md) makes the reload after a confirmed config change wait for checks that have started.

## Context

A reload waited for every running and queued check. With one check slot, several tasks' checks line up, and slow reloads took up to 13 minutes, nearly all of it test runs.

## Decision

A reload with a supervisor stops every check and the new Orbit runs it again from the start.

- A stopped check is never a result: no failure, no round, no fix prompt, no main-fix task, no proof.
- The worker keeps its session and its hand-in, so it isn't asked to build again.
- All of a hand-in's checks run again, not only the stopped one.
- `/restart`, a reload with no supervisor and quitting treat checks as before.

The checks don't move to the supervisor, where they could live through a reload. The supervisor holds what must not die and decides nothing about tasks (0019). Running checks there would put the slot queue, the time limit and each result's owner in code that only a full restart replaces. A check can be run again at no cost but time.

## Consequences

- Easier: a reload takes seconds, whatever checks are running.
- Harder: a reload late in a long test run repeats that run. Reloading often can keep a slow check from finishing.
- Unchanged: a reload still waits for commits, pushes, merges, rebases, PR openings and hooks.
