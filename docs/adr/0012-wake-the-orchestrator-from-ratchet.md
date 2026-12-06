# Wake the orchestrator from Ratchet

## Status

Accepted, 2026-12-06. Supersedes [0004](0004-track-work-with-mcp-tasks.md).

Where a wake-up is answered is superseded by [0016](0016-answer-wake-ups-in-the-chat.md): in the chat, not the task's thread.

## Context

The orchestrator has to hear when a task stops (done, dropped, blocked or waiting on you) without polling. 0004 did it with MCP tasks: a tool answered with a task handle, and Claude Code woke the session when the handle completed. That only works in Claude Code, and only through the Claude adapter with `CLAUDE_AUTO_BACKGROUND_TASKS=1`. A wake-up arrived as a turn with no `session/prompt` open, so Ratchet couldn't tell where it ended or route its answer. Ratchet must work with any agent as the orchestrator.

ACP v2 changes what a prompt is. `session/prompt` returns at once, and a turn ends with an idle `state_update` that carries its stop reason and token usage. So Ratchet can start a turn on any agent, and see when it ends. A prompt sent mid-turn behaves differently by agent (Claude answers both, Codex steers and answers only the newer), so Ratchet can't rely on inserting one.

## Decision

- Ratchet wakes the orchestrator itself. When a task stops, the engine tells the runtime, which starts a turn on the orchestrator with the news as a "[Ratchet updates]" prompt. This is the only path, for every agent.
- Every Ratchet tool answers at once. `create_task` returns the task's ID. `follow_task`, the MCP tasks extension and `CLAUDE_AUTO_BACKGROUND_TASKS` are removed.
- Orchestrator turns run one at a time, queued behind each other. A turn ends at the idle that follows its prompt.
- Every turn is Ratchet's, so Ratchet knows where its answer belongs. A wake-up about one task answers in that task's thread. Chat messages, and wake-ups that carry news about several tasks, answer in the chat.
- Every session runs on ACP v2.

## Consequences

- Easier: any ACP agent can be the orchestrator. Nothing depends on Claude Code's MCP-task support or one adapter's environment variable.
- Easier: the TUI knows when every orchestrator turn starts and ends, and can route its text and tool calls.
- Harder: Ratchet owns the queue. A burst of stops queues several turns, though news that piles up while a turn runs goes in one prompt.
- Harder: ACP v2 is a Preview. Its wire format and the SDK's entry point (`experimental/v2/unstable`, needed for token usage) can change in any release, so Ratchet pins the SDK and adapter versions.
