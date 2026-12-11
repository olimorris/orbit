# Fix the stages and make only their contents configurable

## Status

Superseded by [0022](0022-let-users-define-the-lifecycle.md), 2026-12-10

## Context

Every leader runs work differently, so the lifecycle has to be configurable. But a lifecycle where any stage can be removed lets someone turn review off, and a free-form graph, like Archon's YAML workflows, can't be checked against one definition of done or drawn as one line in the TUI.

## Decision

Every task goes plan, spec, build (research, design, implement), review, merge. You choose each stage's agent, model, instructions, checks and whether a move needs your approval. You can't add, remove or reorder stages, so `workflow.yaml` has no `depends_on`.

## Consequences

- Easier: code enforces the same gates on every run, and runs are comparable.
- Easier: the Factory draws the lifecycle as a single line of stations.
- Harder: a team that wants an extra stage, such as a security review, has to fit it inside an existing one, for example as another reviewer.
