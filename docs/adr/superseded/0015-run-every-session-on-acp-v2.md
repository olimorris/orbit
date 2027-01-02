---
date: 2026-12-06
topics: ["agents"]
paths: ["src/acp/**", "src/commands/doctor.ts"]
amends: [1]
superseded_by: [95]
amended_by: [19, 35, 39]
---
# Run every session on ACP v2

## Status

Builds on [0001](../0001-drive-every-agent-over-acp.md). The "adapter versions are pinned" bullet is superseded by [0035](../0035-prefer-the-adapter-on-path.md): the pin stays as the fallback, but an adapter on PATH runs first. "Every session runs on ACP v2" is superseded by [0039](0039-run-sessions-on-acp-v2-or-v1.md): an agent that only speaks v1 runs on v1.

## Context

Orbit must work with any agent, not just Claude Code. On ACP v1 it leaned on Claude-only features: MCP tasks to wake the orchestrator, `_meta` to set the model, an env var to set Codex's model, and a prompt that only resolved when the turn ended.

ACP v2 is in Preview. Its wire protocol and the SDK's v2 API may change in any release. But both adapters Orbit uses already speak it (claude-agent-acp 0.114.0, codex-acp 2.13.0), checked live on 2026-12-06:

- `session/prompt` returns at once. A turn's progress comes as `state_update` (running, idle, requires_action), and the idle carries the stop reason and token usage.
- Each session lists config options. Both adapters offer `model` and `mode`, and an effort option (`effort` or `reasoning_effort`).
- Both advertise a client system prompt.
- Permission requests carry a structured subject: a tool call by ID, or a command with its `cwd`.

## Decision

- Every session runs on ACP v2, through `@agentclientprotocol/sdk/experimental/v2/unstable`. The stable v2 entry point drops the idle `usage`, so it can't count tokens.
- Orbit sets model, mode and effort through session config options, the same way for every agent. A value the agent doesn't offer fails the session start and lists the values it does.
- Anything agent-specific lives in `src/acp/session.ts`. The engine, MCP server and TUI don't know which agent runs a session.
- The adapter versions are pinned, and `orbit doctor` checks them.

## Consequences

- A new ACP agent works if it speaks v2 and offers the config options Orbit needs. `orbit doctor` says what's missing.
- An SDK or adapter release can break Orbit. Upgrades need a live headless run before they land.
- Agents still differ in ways v2 doesn't settle. Codex steers on a mid-turn prompt where Claude answers both, and Codex names an MCP tool only in its tool call, not in the permission request. These go in `docs/findings.md` and are handled in `src/acp/session.ts`.
- Claude still gets its hooks and appended system prompt through `_meta`, since its v2 adapter reads them. That's the one place Orbit uses an agent's own extension, and it's in the same file.
