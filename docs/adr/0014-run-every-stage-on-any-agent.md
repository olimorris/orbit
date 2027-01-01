---
date: 2026-12-06
topics: ["agents", "permissions"]
paths: ["src/agents/registry.ts", "src/acp/session.ts", "src/tasks/engine.ts", "src/commands/doctor.ts"]
amends: [5, 11]
amended_by: [34, 38, 40, 41, 67]
---
# Run every stage on any agent

## Status

Changed by [0040](0040-let-antigravity-only-review.md): an agent whose guard covers only a reviewer, such as Antigravity, is refused in every other role.

Changed by [0067](0067-describe-every-agents-guard-in-one-shape.md): what holds each agent is in its guard description, in `src/guard/`.

## Context

Only reviewers could be Codex. The workflow loader forced `agent: "claude"` on research, design and implement, and the orchestrator always started on Claude. Codex was held back because it has no hooks: Claude is kept to its owned paths by a PreToolUse hook, and Codex's only lever was denying permission requests. In live runs neither adapter asked permission to run a plain command in its default mode, so that lever didn't hold.

Both adapters offer config options that the session can set. Codex has `mode` (`read-only`, `workspace-write`, `agent`, `agent-full-access`) and `reasoning_effort`. Claude has `mode` and `effort`.

## Decision

- Every role honours its configured agent: the spec agent, research, design, implement, each reviewer and the orchestrator. Every session starts through `startAgent`. `effort` is optional on each, and maps to `effort` for Claude and `reasoning_effort` for Codex. A value the agent doesn't offer fails the start.
- Each role has an access. A Codex session gets `mode` `read-only` or `workspace-write` through `session/set_config_option`, so its sandbox enforces it. If the adapter has no `mode` option, or not that value, the session never starts. Claude keeps the hook.
- The orchestrator is read-only on every agent. Its one write, `ROADMAP.md`, goes through a new MCP tool, `update_roadmap`, so no agent needs an edit tool.
- Orbit checks after the fact, for every agent, as a second line: after each worker turn, files changed outside the owned paths are put back and the worker gets one prompt, then the task blocks. A read-only step that changed the worktree is put back and fails. After a Codex worker's turn, the branch head and the remote branch must be unchanged, or the task blocks.
- The spec agent and the orchestrator work in the user's own checkout. Orbit doesn't revert there, because it can't tell its changes from the user's.

## Consequences

- Easier: a task can run on one agent end to end, and a team can put Codex or Claude on any step.
- Easier: the same two options and one error path cover mode, model and effort.
- Harder: Codex's guard is its sandbox plus checks after the fact, not a block before the edit. A Codex worker can briefly write outside its owned paths before Orbit puts it back.
- Harder: the checks rest on how the sandbox behaves (writes stay in the workspace, no network, the git directory is outside it). That is unchecked against a live Codex.
- Harder: an adapter version without `mode` can't run any Codex role. `orbit doctor` starts each agent and says so.
- Open: global permission rules that every agent honours would replace this two-way split. It's on the wishlist in SPEC.md.
