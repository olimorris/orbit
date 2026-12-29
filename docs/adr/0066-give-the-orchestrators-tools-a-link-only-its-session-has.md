---
date: 2026-12-29
topics: ["supervisor", "permissions"]
paths: ["src/mcp/server.ts", "src/runtime.ts", "src/orchestrator/conversation.ts", "src/supervisor/**"]
amends: [13, 19]
---

# Give the orchestrator's tools a link only its session has

## Context

Orbit's MCP server listens on a localhost port. Stage agents reach it on `/stage/<token>`, but the orchestrator's tools were on plain `/mcp`, and on any path the router didn't know. So any local process that found the port could call `create_task`, `overrule` or `update_config`. [0028](superseded/0028-seal-every-run-in-the-sandbox-runtime.md) would open that port to sandboxed reviewers.

The orchestrator's session outlives a reload with the URL it started with, and a session can't be given a new URL while it runs.

## Decision

- **The orchestrator's tools are on `/mcp/<token>`.** The token is 24 random bytes, as a stage link's is. One link is open at a time: the live session's. A new session gets a new one, and the last stops working.
- **The router allows only paths it knows.** `/knowledge`, an open `/stage/<token>` and the orchestrator's open link have tools. Anything else gets a 404. The supervisor and the listener used without one both go through it.
- **The token lives in the session's `meta`,** which goes to the supervisor with `session.start`. A reload reads it back from `welcome`. A restart makes a new one. No file, log line, prompt or process argument holds it.
- **A session with no token in its `meta` is from an older Orbit, so it's resumed on a new link.** The runtime closes `/mcp`, closes that session and resumes the same conversation. A turn it was on is cut off, and the resumed session is asked to carry on.

## ADRs this changes

- [0013](0013-stage-agents-submit-through-tools.md): the orchestrator's URL carries a token too, not only a stage agent's.
- [0019](0019-keep-agents-in-a-supervisor-across-a-reload.md): `/mcp` no longer stays good for as long as the supervisor runs. The link stays good for as long as its session, and `meta` carries its token.

## Alternatives rejected

- **A token in a header.** The path needs no agent-specific code and the supervisor already refuses paths that aren't open. The live test found the path in no log, argument or agent file.
- **A token in a file with `0600`.** Every agent runs as the same user, so it could read the file.
- **Keep `/mcp` open until the old session ends.** That leaves the hole open for as long as the session lives.
- **Wait for the old session's turn to end before resuming it.** Its tools would be refused until then. A spec it was reading would count as approved, because it couldn't call `revise_spec`.
- **Ask for a full restart.** Someone who only reloads would have an orchestrator with no tools.

## Consequences

- Easier: finding the port isn't enough to act as the orchestrator, which clears one of 0028's blockers.
- Harder: the first reload onto this version cuts off a running orchestrator turn. It happens once.
- A reload back onto an older version still works, and opens the hole again: that version gives every tool to any path.
- This doesn't stop a process running as the user that sets out to find another way in, such as `orbit serve`'s socket or Orbit's files.
- `/knowledge` still has no token.
- What must stay true: a new path gets no tools until the router names it, and nothing logs a link.
