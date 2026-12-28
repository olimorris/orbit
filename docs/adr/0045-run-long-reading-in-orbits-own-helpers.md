---
date: 2026-12-24
topics: ["orchestrator", "agents"]
paths: ["src/helpers/**", "src/mcp/server.ts", "src/runtime.ts", "prompts/helper.md", "src/orchestrator/**"]
amended_by: [50]
---
# Run long reading in Orbit's own helpers

## Context

The user asks the orchestrator for work that isn't a code change: an audit, research, the cause of a bug. It did that reading itself. Its turn ran for minutes, so the user couldn't chat. Everything it read filled its context, which every later turn pays for.

A task doesn't fit. It has a spec, a branch, a PR and a roadmap line, and this work ends in an answer.

Claude Code has a sub-agent tool that does something like this. Orbit leaves it out of every session.

## Decision

The orchestrator starts a **Helper** with `start_helper`. A helper is an agent session over ACP that Orbit's code starts and runs.

- It isn't a task. It has no ID in the task list, no stages, worktree, branch or PR.
- It reads the user's checkout under the orchestrator's guard, so it can't write there.
- It hands in only through `submit_findings`. Orbit saves the findings to a file and wakes the orchestrator with a summary of at most 1,500 characters and the path.
- Its agent comes from `helper` in `config.json`, else `defaultAgent`. An agent whose guard doesn't cover the role is refused.
- `budget.run` and `orbit halt` apply to it.

An agent's own sub-agent tool stays off:

- Only some agents have one, and Orbit works the same on any agent.
- Orbit can't see when a sub-agent starts or ends. It couldn't show it, stop it, or carry it through a reload.
- Its result goes back as the agent's own text. Orbit takes work only through a tool.

ADR 0012 dropped MCP tasks for the same kind of reason: they woke the orchestrator only in Claude Code.

## Consequences

- The user can chat while a helper works, and the orchestrator's context grows by a summary.
- A helper costs a session of its own, so a quick question is still the orchestrator's to answer. Its prompt says which is which.
- A helper knows only its brief. What the user said in the chat reaches it only if the orchestrator writes it down.
- There's no limit on how many run at once, and no way to stop just one. The run budget is the brake.
- A helper doesn't resume after a quit or a crash. The next start says it failed, and the user can ask again.
- Its tokens are part of the orchestrator's total, so `orbit summary` has no line for helpers.
