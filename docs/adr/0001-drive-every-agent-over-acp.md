# Drive every agent over ACP

## Status

Accepted, 2026-12-04

Every session now runs on ACP v2: see [0015](0015-run-every-session-on-acp-v2.md). Sessions keep the user's rules and skills, not their plugins or MCP servers: see [0017](0017-start-agents-lean.md).

## Context

Ratchet replaces Foreman, which is tied to Claude Code and to terminal tabs. We want one run to mix agents, such as Claude building and Codex reviewing, and every session to keep the user's own login, skills, permissions and hooks.

The options were: call model APIs directly with our own agent loop, drive each agent's CLI in a terminal tab like Foreman, or drive existing agents over the Agent Client Protocol (ACP). An agent loop of our own would rebuild tool use, permissions and context handling that each agent already does well, and users would lose their setup. Terminal tabs tie Ratchet to one agent and to terminal integrations.

## Decision

Ratchet drives the orchestrator, workers and reviewers over ACP, and never runs a model loop itself. All model work goes through an existing agent: Claude Code, Codex or OpenCode.

## Consequences

- Easier: adding an agent that speaks ACP, natively or through an adapter. Users keep their own agent setup in every session.
- Easier: showing every agent in one TUI, since they all stream the same updates.
- Harder: Ratchet can only see and block what ACP and each adapter expose, which shapes how owned paths are enforced ([0005](0005-block-edits-outside-owned-paths.md)).
- Harder: adapters change under us, so Ratchet pins the versions it supports and `ratchet doctor` checks them.
