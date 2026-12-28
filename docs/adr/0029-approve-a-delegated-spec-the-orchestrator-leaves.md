---
date: 2026-12-15
topics: ["orchestrator", "lifecycle"]
paths: ["src/tasks/engine.ts", "src/runtime.ts", "prompts/orchestrator.md", "src/orchestrator/**"]
amends: [24]
---
# Approve a delegated spec the orchestrator leaves

## Status

Supersedes the part of [ADR 0024](0024-set-how-involved-you-are-with-one-autonomy-level.md) that says a turn ending with neither `approve_spec` nor `revise_spec` puts the spec in Needs you. The rest of 0024 stands.

## Context

With `advance: delegate` on the spec stage, the orchestrator reads each draft first. A silent turn sent the spec to the user, so a delegated spec still reached them whenever the orchestrator said nothing.

## Decision

When the orchestrator's turn ends with neither call, Orbit approves the spec itself. It moves on as `approve_spec` does: the hold clears, the shown draft becomes `spec.md`, the card is answered and the task queues for a worker. The thread gets `Approved for you: the orchestrator didn't decide`, and the log gets `spec_auto_approved`.

The spec still goes to the user when an owned path is protected by the merge policy, or when the user has written in the task's thread. A turn that failed, hit a usage limit or never started didn't read the draft, so the spec goes to the user. A held spec found after a restart still goes to the user: the orchestrator had no turn to decide.

The orchestrator is told: a spec that isn't routine must go back with `revise_spec`.

## Consequences

- At `hands-off`, a delegated spec reaches the user only for a protected path or after they write.
- A silent orchestrator is no longer a safety net. The prompt carries that rule.
