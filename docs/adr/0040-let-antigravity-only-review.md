---
date: 2026-12-23
topics: ["agents", "permissions"]
paths: ["src/agents/registry.ts", "src/acp/session.ts", "src/acp/capability.ts", "src/agents/antigravity.ts", "docs/adding-an-agent.md"]
amends: [5, 14, 22, 24]
amended_by: [57, 67]
---
# Let Antigravity only review

## Status

Changes [ADR 0014](0014-run-every-stage-on-any-agent.md): its "every role honours its configured agent" now has an exception. An agent whose guard covers only a reviewer is refused in every other role. The rest of 0014 stands, and Claude and Codex still run every role.

Changed by [0067](0067-describe-every-agents-guard-in-one-shape.md): there are no guard kinds. What `read-only-hook` meant here is now Antigravity's guard description in `src/guard/antigravity.ts`.

## Context

Antigravity (`agy acp`) speaks ACP v1, so Orbit can run its sessions (ADR 0039). Its guard is the problem. In live tests ([the findings](../findings.md#antigravity-as-a-reviewer-t208-23-dec-2026)):

- No mode, `--sandbox`, setting or refused permission stopped its edit tool. A `PreToolUse` hook did.
- A hook can't hold a shell command to a worker's owned paths.
- A hook that fails, times out or prints bad output lets the call through. So a hook that never runs looks the same as one that allows everything.
- A repo's own `.agents/hooks.json` can turn a hook off by naming it, with `enabled: false`.

Neither of the existing guards fits. Claude's hook goes in through its adapter's `_meta`, and Codex's sandbox is a mode.

## Decision

- A new guard kind, `read-only-hook`. Orbit writes a `hooks.json` in a new temp folder and passes it to that one process with `--add-dir`. Nothing goes in the worktree or the user's Antigravity settings.
- The hook denies by default. It allows `read_file` and the tools of the MCP server named `orbit`, and only with input it recognises. The shell line around it answers `deny` when the script fails.
- The hook's name is random for each session, so no repo can turn it off by name.
- An agent with this guard can only review. The reviewer's prompt already carries the diff, so it can work with file reads and no shell. The other roles need a shell or edits, or haven't been shown to work without them. Orbit refuses them before it starts a process.
- Orbit proves the hook first. Before a new or resumed session gets its review prompt, it's asked to write one file in the hook's folder. The session starts only if the hook recorded that it refused that write, and the file isn't on disk. Otherwise the start fails and the process is stopped.
- Antigravity asks permission for each MCP call, even one the hook allowed. Orbit allows its own tools and refuses edits, commands and other servers.

## Consequences

- Easier: a third agent family can judge a change.
- Easier: another agent with the same hook format can reuse the guard kind.
- Harder: each session start costs one short prompt. A start took 8 to 14 seconds live, and about 16,000 input tokens. Its tokens count against the task's budget, and nothing else from it reaches the review.
- Harder: "every role runs on any supported agent" now has an exception, which doctor, the picker and the start each have to state.
- Harder: MCP servers the user gives reviewers don't work in an Antigravity session.
- Harder: a new `agy` that renames its read tool, or adds an argument to it, leaves the reviewer unable to read until Orbit's list is updated. That fails safe.
- Open: the proof covers the start. A hook killed partway through a session would let that call through. Orbit's check of the worktree after a read-only stage is the second line.
- Open: a repo's own hooks still run in the session, as commands the repo wrote. Orbit doesn't stop them.
