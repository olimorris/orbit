---
date: 2026-12-04
topics: ["lifecycle", "config"]
paths: ["src/commands/budget.ts", "src/tasks/store.ts", "src/tasks/engine.ts", "src/runtime.ts", "src/orchestrator/**"]
---
# Budget in tokens

## Context

Budgets stop a task or run that's spending too much. One run mixes agents and logins: an API key has a price per call, but a subscription login has none, and not every agent reports a price. Every agent reports tokens over ACP.

## Decision

Budgets are set per task and per run in tokens, counting input, cache writes and output (thought tokens count as output). Claude reports most of its input as cache writes, so leaving them out made budgets barely count. Cache reads are recorded separately and don't count, since they're cheap and can be huge. A task that hits its budget stops and comes to you.

## Consequences

- Easier: one budget works whatever agent, model and login a stage uses.
- Easier: Orbit records tokens per stage and step, so you can see where they go.
- Harder: a budget means different money on different models. A run mixing Haiku and Opus spends it unevenly.
