---
date: 2026-12-15
topics: ["merging", "config"]
paths: ["src/merge/gate.ts", "src/merge/record.ts", "src/config/autonomy.ts", "src/config/lifecycle.ts"]
amends: [24, 25]
---
# Remove the merge cap per run

## Status

Supersedes the `merge.perRun` row of the level table in [ADR 0024](0024-set-how-involved-you-are-with-one-autonomy-level.md). The rest of 0024 stands.

## Context

`merge.perRun` held a PR once Orbit had merged that many in a run. It was `3` at `hands-on` and `balanced`, and `10` at `hands-off`.

The count was volume, not risk. Whether a PR is safe to merge depends on what it touches, and `maxRisk`, `protect`, `maxLines`, `maxFiles` and halt already cover that. The count also reset on every reload, so it capped nothing for long.

## Decision

`merge.perRun` is gone, and so is the `quota-reached` hold reason. The gate never holds a PR because of how many Orbit has merged.

No backwards compatibility. A top-level `merge:` block ignores a leftover `perRun`, as it ignores any unknown key. A written lifecycle's merge stage reports it as an unknown key.

`merge.cooldown` stays. It still counts the gate's merges in this run, to find the last one. `merges.jsonl` is unchanged.

## Consequences

- Easier: one less setting, and no hold the user can't explain.
- Harder: nothing caps how many PRs the gate merges in a run. Lower `maxRisk` or add `protect` paths to hold more of them.
