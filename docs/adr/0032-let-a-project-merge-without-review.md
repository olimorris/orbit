---
date: 2026-12-21
topics: ["merging", "config"]
paths: ["src/merge/gate.ts", "src/config/lifecycle.ts", "src/commands/doctor.ts"]
amends: [22, 24]
---
# Let a project merge without review

## Status

Supersedes the line "Orbit merges nothing by itself without a reviewer's verdict" in [ADR 0022](0022-let-users-define-the-lifecycle.md) and the matching row of the guarantee table in [ADR 0024](0024-set-how-involved-you-are-with-one-autonomy-level.md). The rest of both stands.

## Context

With no `review` stage in a lifecycle, there is no verdict, so the gate held every PR for the user. A project with a cheap lifecycle for small, safe changes could not merge them by itself.

## Decision

`merge.withoutReview` (`true` or `false`) is a `merge` key, valid top-level, under `stages.merge` and per lifecycle. It is `false` by default, at every autonomy level.

When it is `true` and the task's own lifecycle has no stage of kind `review`, the gate drops the `no-review` hold. Nothing else changes: `maxRisk` (including `none`), required checks, proof, `protect`, `maxLines`, `maxFiles`, cooldown, halt, overrule and bad config all still hold the PR.

With no reviewer there is no risk. The gate's existing rule counts a missing risk as `medium`. So the PR merges by itself only when `maxRisk` is `medium` or `high`. At `balanced` (`maxRisk: low`) the user must raise `maxRisk` too.

A lifecycle with a `review` stage ignores the setting. A task there with no verdicts is still held. A task whose lifecycle can't be found stays held.

A non-boolean value makes the block a `problem`, which turns merging off. `orbit doctor` warns when any lifecycle turns it on.

## Consequences

- The guarantee now reads: nothing merges by itself without a reviewer's verdict, unless the project sets `merge.withoutReview` for a lifecycle with no review stage.
- A project opts in on purpose. Nothing changes without it.
