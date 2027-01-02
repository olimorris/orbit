---
date: 2027-01-02
topics: ["agents"]
paths: ["src/acp/**", "src/agents/**"]
supersedes: [15, 39]
amends: [72, 12]
---

# Run every session on ACP v1

## Status

Replaces [0015](superseded/0015-run-every-session-on-acp-v2.md) and [0039](superseded/0039-run-sessions-on-acp-v2-or-v1.md), and carries over what still holds from them. Changes part of two more. The rest of each stands:

- [0072](0072-let-any-acp-agent-review-inside-the-sandbox.md): Orbit no longer asks an added agent for v2, or picks a client from its answer.
- [0012](0012-wake-the-orchestrator-from-orbit.md): its turns no longer run on v2. Orbit still starts each one and sees it end.

## Context

Orbit ran Claude and Codex on ACP v2, and Antigravity, Gemini and added agents on v1 or whichever they answered in. `session.ts` reshaped a v1 session to look like a v2 one, so each rule for turns, permissions and options had two versions to get right.

v2 is still a preview, and its wire format can change in any release. v1 is stable and every agent Orbit runs speaks it. It now has what 0015 went to v2 for: config options, `session/resume` and a client system prompt.

One thing is missing. Budgets need token counts, and stable v1 has none.

## Decision

- **Every session and probe runs on ACP v1, as its schema defines it.** Orbit sends `initialize` once, for version 1. An agent that answers with another version doesn't start, and the error names the agent and the version.
- **A turn ends when `session/prompt` replies or fails.** v1 has no state updates, so `session.ts` reports running, waiting on a permission and idle from the turn itself.
- **Model, mode and effort are set through config options,** the same way for every agent. A value the agent doesn't offer fails the start and lists the ones it does. `session/set_mode` isn't used. Effort is the option in the `thought_level` category, or else one with a known ID.
- **Instructions go in `systemPrompt`** when the agent advertises it, Claude included, and in front of the first prompt when it doesn't. Claude's `_meta` carries only Claude Code's own options.
- **A session is resumed with `session/resume`, or else `session/load`.** An agent with neither starts fresh, and so does one whose resume fails. Nothing that `session/load` replays is shown, logged as the agent's text or counted.
- **`token_usage` is the one draft feature Orbit uses.** It's why `session.ts` imports `@agentclientprotocol/sdk/unstable`. A turn that also has `usage` on its reply is counted once, from the updates.
- **Agent-specific session code stays in `src/acp/session.ts`.** The engine, the MCP server and the TUI don't know which agent runs a session.
- **The guard comes first.** An agent whose guard covers nothing never starts.

## Alternatives rejected

- **Keep both versions.** Every change to a session had to be made and tested twice, and nothing a user sees needed v2.
- **Run everything on v2.** Antigravity and Gemini don't speak it.
- **Use the stable SDK import.** It drops `token_usage` without an error, so budgets would never stop a Claude or Codex task.
- **Try `session/load` after a failed `session/resume`.** An agent that can't resume a session is unlikely to load it, and a fresh start already works.

## Consequences

- Easier: one client, one set of message shapes and no protocol field for each agent.
- Easier: an agent that has only `session/load` keeps its conversation over a restart.
- Harder: an agent that speaks only v2 can't run.
- Harder: `token_usage` can change in any SDK release. The SDK version stays exact, and an upgrade needs a live run that shows `tokens` lines in the log.
- A reply's `usage` is counted as that turn's own. An agent that sends a running total there would be over-counted, so check it when adding one.
- Agents still differ in ways v1 doesn't settle. Codex names an MCP tool only in its tool call, not in the permission request. These go in `docs/findings.md` and are handled in `session.ts`.
- A session saved while on v2 can be resumed on v1 (checked live for Claude).
- The change needs `/restart`, because the supervisor loads `session.ts` once.
