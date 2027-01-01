---
date: 2026-12-26
topics: ["tui"]
paths: ["src/tui/orbit-geometry.ts", "src/tui/orbit.tsx", "src/tui/stages.ts"]
amends: [26]
---

# Give the default lifecycle's stages a ring each, and add rings for other kinds

## Status

Supersedes the part of [ADR 0026](0026-bring-the-lifecycle-back-as-the-orbit.md) that gives one ring to each stage kind a live task uses. The rest of 0026 stands.

## Context

ADR 0026 drew one ring for each stage kind in use. PR #250 changed that to a ring for each stage of the repo's lifecycle, so empty stages show, and no ADR recorded it. A task whose kind had no ring went on the build ring as a stopgap.

With several lifecycles (ADR 0025) that stopgap is wrong. A task in review under `secure` sat on the build ring when the default lifecycle had no review stage. A task could also land on a ring of the wrong kind, because rings were matched by name first.

## Decision

- Every stage of the default lifecycle has its own ring, in its order, with or without a task on it. In a repo without `lifecycles:`, the default is the repo's one lifecycle.
- A stage kind the default lacks gets one added ring while a waiting or running task's saved stages include it. The task doesn't have to be in that stage yet.
- An added ring is named for its kind. It goes before the first ring of a later kind, in the order spec, report, build, review, merge. It goes away when no waiting or running task's lifecycle has the kind.
- Tasks that need the same kind share its added ring, whatever their stages are called.
- A task sits on a ring of its current stage's kind, read from its saved stages and never from the config. Of the rings of that kind it takes the one with its stage's name, else the first.

## Alternatives rejected

- **A ring for each stage of every lifecycle.** Most would be empty, and the rings stop fitting a normal terminal.
- **A set of rings per lifecycle.** It splits the one picture ADR 0026 is for.
- **One ring per kind, as 0026 had it.** Research and design would share a ring, and a stage with no task would vanish.
- **Keep the other kinds on the build ring.** It shows a task in a stage it isn't in.

## Consequences

- Easier: a task's ring always has its stage's colour and kind.
- Easier: a config edit never moves a task that has already started.
- Harder: the rings move when an added one comes or goes.
- Harder: an added ring needs room. On a small terminal it can bring up the "Make the terminal larger" notice.
