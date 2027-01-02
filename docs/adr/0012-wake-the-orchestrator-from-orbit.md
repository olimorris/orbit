---
date: 2026-12-06
topics: ["orchestrator"]
paths: ["src/runtime.ts", "src/mcp/server.ts", "prompts/orchestrator.md", "src/orchestrator/**"]
supersedes: [4]
amended_by: [16, 19, 39, 55, 95]
---
# Wake the orchestrator from Orbit

## Status

Where a wake-up is answered is superseded by [0016](0016-answer-wake-ups-in-the-chat.md): in the chat, not the task's thread.

When a task wakes the orchestrator is changed by [0055](0055-wake-the-orchestrator-when-the-run-goes-idle.md): a task that ends wakes it only when the run goes idle.

"Every session runs on ACP v2" is superseded by [0095](0095-run-every-session-on-acp-v1.md): every session runs on v1, and a turn ends with its prompt's reply.

## Context

The orchestrator has to hear when a task stops (done, dropped, blocked or waiting on you) without polling. 0004 did it with MCP tasks: a tool answered with a task handle, and Claude Code woke the session when the handle completed. That only works in Claude Code, and only through the Claude adapter with `CLAUDE_AUTO_BACKGROUND_TASKS=1`. A wake-up arrived as a turn with no `session/prompt` open, so Orbit couldn't tell where it ended or route its answer. Orbit must work with any agent as the orchestrator.

ACP v2 changes what a prompt is. `session/prompt` returns at once, and a turn ends with an idle `state_update` that carries its stop reason and token usage. So Orbit can start a turn on any agent, and see when it ends. A prompt sent mid-turn behaves differently by agent (Claude answers both, Codex steers and answers only the newer), so Orbit can't rely on inserting one.

## Decision

- Orbit wakes the orchestrator itself. When a task stops, the engine tells the runtime, which starts a turn on the orchestrator with the news as a "[Orbit updates]" prompt. This is the only path, for every agent.
- Every Orbit tool answers at once. `create_task` returns the task's ID. `follow_task`, the MCP tasks extension and `CLAUDE_AUTO_BACKGROUND_TASKS` are removed.
- Orchestrator turns run one at a time, queued behind each other. A turn ends at the idle that follows its prompt.
- Every turn is Orbit's, so Orbit knows where its answer belongs. A wake-up about one task answers in that task's thread. Chat messages, and wake-ups that carry news about several tasks, answer in the chat.
- Every session runs on ACP v2.

## Consequences

- Easier: any ACP agent can be the orchestrator. Nothing depends on Claude Code's MCP-task support or one adapter's environment variable.
- Easier: the TUI knows when every orchestrator turn starts and ends, and can route its text and tool calls.
- Harder: Orbit owns the queue. A burst of stops queues several turns, though news that piles up while a turn runs goes in one prompt.
- Harder: ACP v2 is a Preview. Its wire format and the SDK's entry point (`experimental/v2/unstable`, needed for token usage) can change in any release, so Orbit pins the SDK and adapter versions.
