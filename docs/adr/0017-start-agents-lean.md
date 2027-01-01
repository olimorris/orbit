---
date: 2026-12-06
topics: ["agents", "skills"]
paths: ["src/acp/session.ts", "src/agents/registry.ts"]
amends: [1]
amended_by: [33, 53]
---
# Start agents lean

## Status

Narrows [0001](0001-drive-every-agent-over-acp.md): sessions keep the user's rules, not their whole setup. The "keeps the user's skills" part is superseded by [0033](0033-give-each-role-only-the-skills-it-is-chosen.md): stage agents start with no skills unless the config gives them some. [0053](0053-let-stage-agents-turn-on-chosen-plugins.md) lets the config turn on a plugin for a stage role.

## Context

0001 promised every session the user's own setup. For Claude that means every plugin, MCP server and claude.ai connector the user has, loaded into each of the six or seven sessions a task starts. None of it helps a worker build one task, and Orbit gives every agent the tools it needs.

Measured on 2026-12-06 with a one-line prompt: a Claude session with the user's full setup counted 23.8k tokens before any work, and 17.3k without plugins, MCP servers and connectors. Over one task's sessions that's about 40k tokens.

## Decision

- Every session Orbit starts is lean by default. It keeps the user's rules (CLAUDE.md files), skills, settings and hooks, and the repo's own.
- Claude sessions leave out the user's plugins (turned off by name), their MCP servers (`strictMcpConfig`) and claude.ai connectors (`ENABLE_CLAUDEAI_MCP_SERVERS=false`). Orbit's own MCP server is the only one.
- Codex sessions are unchanged.
- This lives in `src/acp/session.ts`, like everything agent-specific.

## Consequences

- Easier: each Claude session starts about 6.5k tokens lighter, and a plugin's hook can't change how a stage agent behaves.
- Harder: a skill that ships in a plugin isn't available to stage agents. Put skills a repo needs in its `.claude/skills/`.
- Harder: an MCP server the user relies on, such as an issue tracker, isn't there for the orchestrator. Orbit can add a setting for that if it's missed.
