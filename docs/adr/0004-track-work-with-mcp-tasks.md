# Track work with MCP tasks

## Status

Superseded by [0012](0012-wake-the-orchestrator-from-ratchet.md), 2026-12-06

## Context

The orchestrator hands work to workers that build for minutes or hours. It needs to hear when a task stops (done, dropped, blocked or waiting on you) without polling, since every poll is a turn that spends tokens while nothing changes.

Claude Code can follow MCP tasks: a tool answers with a task handle, the turn ends, and Claude Code wakes the session when the handle completes. This only works through the Claude ACP adapter with `CLAUDE_AUTO_BACKGROUND_TASKS=1` (Claude Code 2.1.333, adapter 0.114.0). Without it, a task tool blocks until its handler finishes. See `docs/findings.md`.

## Decision

`create_task`, `follow_task` and `send_back` answer at once with an MCP task handle, and the orchestrator ends its turn. When the Ratchet task next stops, the handle completes and the orchestrator wakes with the news. Ratchet sets `CLAUDE_AUTO_BACKGROUND_TASKS=1` for the orchestrator. An agent that can't follow MCP tasks gets the news as a "[Ratchet updates]" prompt instead.

## Consequences

- Easier: the orchestrator stays idle and spends nothing while workers build.
- Harder: a wake-up turn arrives with no `session/prompt` open and no stop reason, so the TUI can't rely on a prompt's reply to know a turn ended.
- Harder: the behaviour depends on an environment variable in one adapter, so an upgrade can break it. `ratchet doctor` should check it.
