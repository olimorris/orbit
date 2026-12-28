---
date: 2026-12-28
topics: ["agents", "permissions"]
paths: ["src/acp/agents.ts", "src/acp/session.ts", "src/acp/capability.ts", "src/guard/opencode.ts", "docs/adding-an-agent.md"]
amends: [14]
---

# Let OpenCode only review, as an agent Orbit defines

## Context

OpenCode speaks ACP v1 and reaches models from many providers, so it makes a good second opinion. Neither existing kind of read-only guard fits it. It has no hook that Orbit can pass in, and its `mode` option picks an agent, not a sandbox.

What it has is permissions, set in its config. In live tests ([the findings](../findings.md#opencode-as-a-reviewer-28-dec-2026)):

- Permissions set for every agent held in a clean repo. A repo whose `opencode.json` allowed everything beat them, and every write landed.
- Permissions on an agent of Orbit's own, with a name the repo can't guess, held in that same repo.
- A file in the repo's `.opencode/tool` ran as OpenCode started, before any permission applied.

## Decision

- A new guard kind, `locked-agent`. Orbit defines an agent in `OPENCODE_CONFIG_CONTENT`, for that one process. Nothing goes in the worktree or the user's OpenCode config.
- The agent is denied everything, then allowed to read, search and call the tools Orbit gives a reviewer. Each tool is named in full.
- The agent's name is random for each session, so no config can add to its permissions.
- The project's OpenCode config is off, with `OPENCODE_DISABLE_PROJECT_CONFIG`, and external plugins are off, with `--pure`. A probe starts the same way.
- The session's `mode` must be Orbit's agent before it gets any work. If OpenCode doesn't offer it, the start fails as a guard failure and the process stops.
- An agent with this guard can only review, for the reasons in ADR 0040.

## Alternatives rejected

- **OpenCode's own `plan` agent:** a repo can change its permissions by naming it.
- **Refusing permission requests:** a tool the config allows never asks.
- **Asking for a write at each start, as Antigravity does:** OpenCode doesn't offer the model a write tool, so there's no refusal to record. It would cost a prompt and prove nothing.

## Consequences

- Easier: a reviewer can run on any model the user's OpenCode login reaches.
- Easier: a start costs no prompt.
- Harder: OpenCode enforces the permissions, and Orbit only checks that its agent is the one running. A new OpenCode that changes how permissions or these variables work could weaken the guard. Orbit's check of the worktree after a read-only stage is the second line.
- Harder: it can't read outside the worktree, so it can't open the file of a skill the worker had.
- Harder: MCP servers the user gives reviewers don't work in an OpenCode session.
- Must stay true: a tool Orbit adds for reviewers has to be added to the list in `src/guard/opencode.ts` too.
