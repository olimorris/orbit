---
date: 2026-12-18
topics: ["permissions", "config"]
paths: ["src/config/autonomy.ts", "src/guard/owned.ts", "src/tasks/engine.ts"]
amends: [5, 24]
---
# Let workers edit the existing tests their change breaks

## Status

Supersedes the `owned.alsoEditable` row of [ADR 0024](0024-set-how-involved-you-are-with-one-autonomy-level.md)'s table. The rest of 0024 stands.

## Context

`owned.alsoEditable` was empty at `hands-on` and `balanced`. A worker whose change broke an old test outside its owned paths was denied by the edit hook and blocked. Task T122 stopped this way. At `hands-off` the list was `test/**`, which misses layouts such as `tests/interactions/...`.

## Decision

At every level, `owned.alsoEditable` defaults to globs for common test layouts: `test/**`, `tests/**`, `spec/**`, `specs/**`, `**/__tests__/**`, `**/*.test.*`, `**/*.spec.*`, `**/*_test.*`, `**/*_spec.*` and `**/test_*.*`. `hands-off` adds `README.md`. The globs hold no commas or braces, because the edit hook gets the list joined with commas.

Orbit adds the exact file a worker changes to the task's owned paths and says so in the thread, as before. The reviewer sees the edit in the diff. A written `owned.alsoEditable` still wins, and `[]` turns this off.

Orbit can't tell a new test file from an existing one. Any file that matches is editable.

## Consequences

- A change that breaks an old test no longer blocks on it.
- Reviewers carry the check that no test was weakened.
- A repo that wants the old behaviour writes `owned.alsoEditable: []`.
