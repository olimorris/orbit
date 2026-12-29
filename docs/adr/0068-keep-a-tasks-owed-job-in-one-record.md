---
date: 2026-12-29
topics: ["orchestrator"]
paths: ["src/tasks/engine.ts", "src/tasks/store.ts", "src/tasks/live.ts"]
amends: [58]
---

# Keep a task's owed job in one record

## Status

Changes one part of [0058](0058-wait-out-a-workers-or-spec-agents-usage-limit.md): `waited.json` is gone, and the job of a task that waits is in the record below. How a task waits stands.

## Context

The job for a task's next turn had several copies: a note in memory and in `step.json`, the job of a usage-limit wait in `waited.json`, and the note again in `rebase-due.json`. The build merged them in order. Each new reason to send a task back had to set the right ones, and one that missed a copy lost its note on a restart (#548).

## Decision

**What a task's next turn is owed is in one file, `next-job.json` in its folder.** It holds a `Job` (a note, a fix round or a spec reply), and `waited` when the task waited for a usage limit. There's no copy in memory. `TaskStore` is the only way to set, read or clear it, and each is synchronous.

**The turn that carries the job clears the record, as its prompt goes out.** Nothing before that clears the job: a rebase's own turn, a pause for a reload and a look at which agent comes next all leave it. `waited` goes sooner when a rebase's turn is the one that tells the worker of the work already there.

**A stop clears it, and a wait doesn't.** A task that blocks or waits for approval in the job's turn is owed nothing. A usage limit with a reset time, or an outside error Orbit retries, saves the job again. Two kinds of stop leave a job that's still saved, because no turn has it: a block before the build reads it, such as a spent budget, and a halt, which carries on once it's lifted.

**A newer note replaces the job.** `waited` stays, so the next worker is still told of the work already there.

**A done or dropped task has no record.**

An older Orbit's files are read once, as Orbit starts, by `TaskStore.adoptOldJob`.

## Alternatives rejected

- **A field in `step.json`.** A full restart clears most of that file, so the field would need an exception there, as the note did.
- **Keep the copies and set them in one function.** They'd still be cleared at different times, and the order between them would still decide which one wins.
- **Clear the job when the build reads it.** A restart during the rebase before the job's turn would lose it. That's why `rebase-due.json` had a copy.

## Consequences

- A new reason to send a task back saves one record, and a reload, a restart and a rebase all keep it.
- A fix round or a spec reply now outlives a restart while Orbit waits to retry an outside error. Only a note did before.
- Must stay true: a worker's turn that doesn't have the job in its prompt must not clear it. `Engine.runTurn` decides that with `carries`.
- An older Orbit doesn't read `next-job.json`, so going back a version loses a job that's still owed.
