---
date: 2026-12-04
topics: ["supervisor", "memory"]
paths: ["src/tasks/store.ts", "src/tasks/thread.ts", "src/merge/record.ts", "src/halt/state.ts", "src/knowledge.ts", "src/log.ts"]
amended_by: [19, 60]
---
# Keep all state in plain files

## Context

A run lasts hours and spans many agents. Its state has to survive Orbit closing, and the user has to be able to see what happened and fix it when something goes wrong. Archon, the closest prior art, keeps its state in a database.

## Decision

All state lives in files under `.orbit/`: the run's state, each task's spec, step results, reviews and events, merges, the halt flag and shared knowledge. There's no database.

## Consequences

- Easier: reading, diffing and repairing state by hand, and resuming a run after a restart.
- Easier: restarting the orchestrator from the run's files and a summary when its context grows large.
- Harder: Orbit has no transactions, so every write must leave the files consistent if it dies mid-run.
- Harder: queries across tasks mean reading many files, which is fine at tens of tasks but would need revisiting at thousands.
