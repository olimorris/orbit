---
date: 2026-12-23
topics: ["agents"]
paths: ["src/agents/registry.ts", "src/acp/session.ts"]
amends: [12, 15]
superseded_by: [98]
amended_by: [72]
---
# Run sessions on ACP v2 or v1

## Status

Supersedes "Every session runs on ACP v2" in [ADR 0015](0015-run-every-session-on-acp-v2.md). The rest of it stands: config options set the model, mode and effort, and anything agent-specific stays in `src/acp/session.ts`.

Partly changed by [0072](../0072-let-any-acp-agent-review-inside-the-sandbox.md): an agent the user adds has no `protocol`, so Orbit asks it which version it speaks.

## Context

ADR 0015 put every session on ACP v2, because both adapters spoke it. Other agents don't. Gemini CLI and Antigravity (`agy acp`) speak only v1, so Orbit could probe them but not run them.

v1 can carry what Orbit needs. Its unstable schema has config options, `session/resume`, a system prompt and token usage on a prompt's reply. The main difference is the turn: a v1 prompt returns when the turn ends, and v2 sends state updates.

## Decision

- A session runs on v2 or v1. The registry's `protocol` says which. It isn't negotiated: an agent that speaks both is run on v2.
- `session.ts` makes a v1 session look like a v2 one, then runs both through the same code. So there's one set of rules for turns, stalls, limits, permissions and errors.
- The guard comes first, whatever the version. An agent with guard `none` never starts, so Gemini still runs no role.
- Mode is set only through a config option, and resume uses only `session/resume`. v1's `session/set_mode` and `session/load` aren't used.
- A v1 reply's `usage` counts as that turn's tokens.

## Consequences

- A v1 agent needs a registry entry and a verified guard, and no new session code.
- Orbit depends on two SDK clients. A change to either can break it.
- The v1 schema describes `usage` as a total "across all turns". Antigravity reports each turn's own (docs/findings.md). An agent that sends a running total would be over-counted, so check it when adding one.
- An agent with only `session/load` starts fresh after a restart.
