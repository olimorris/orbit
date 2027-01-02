---
date: 2026-12-22
topics: ["agents"]
paths: ["src/agents/registry.ts", "src/commands/doctor.ts", "package.json"]
amends: [15]
amended_by: [64]
---
# Prefer the adapter on PATH over the pinned copy

## Status

Partly supersedes [0015](superseded/0015-run-every-session-on-acp-v2.md): its "adapter versions are pinned" bullet.

## Context

Orbit always started Claude and Codex through the adapter pinned in its own `node_modules`. To get a new model, a user had to wait for Orbit to move its pin, even after upgrading the adapter globally.

## Decision

- For an agent with a `package` (claude-agent-acp, codex-acp), Orbit runs the bin found on PATH first. It falls back to the bundled `node_modules/.bin` copy when PATH has none. A PATH hit that is Orbit's own `node_modules/.bin` (as under `bun run`) counts as bundled.
- The pin in `package.json` stays. It is the fallback, and the version Orbit is tested against.
- `orbit doctor` says which copy each agent runs (PATH or bundled) and its version. It reads a PATH copy's version from the `package.json` its bin's symlink resolves into, else from `--version`.
- A PATH copy that isn't the pin, or whose version can't be read, gets a warning that it's untested. It never fails.
- With no PATH copy, doctor's bundled checks are as before: a missing pin or install, or a version that isn't the pin, fails (warns when no role uses the agent).
- Agents with no `package` (Gemini) start as before.

## Consequences

- A user can upgrade an adapter globally and use it at once.
- The risk: an untested adapter version can break Orbit (a changed ACP surface, config option or usage report). Doctor's warning is the only guard.
- The pin can't be dropped: without it there is no fallback and no tested version to compare with.
- There is no setting to force the bundled copy. To get it, remove the adapter from PATH.
- `agentCommand` runs in the supervisor, so a change needs a full restart, not `/reload`.
