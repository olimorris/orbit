---
date: 2026-12-04
topics: ["permissions"]
paths: ["src/guard/owned.ts", "src/acp/session.ts", "src/tasks/engine.ts"]
amended_by: [14, 31, 40, 52]
---
# Block edits outside owned paths before they happen

## Context

Several workers build in parallel. If one edits a file another task owns, the work clashes. Checking only the diff at the end of `build` would catch it after a whole build was spent, and the work would be thrown away.

Each agent exposes edits differently. Claude Code runs hooks, which Orbit passes through the adapter's settings. Codex in `workspace-write` mode and OpenCode with `edit` set to `ask` send a permission request for each edit.

## Decision

Each task owns a list of paths, set in its spec. Orbit blocks an edit outside them before it happens: a PreToolUse hook for Claude Code, and a denied permission request for Codex and OpenCode. An agent that can't route every edit to Orbit can research and review, but can't be a worker. The diff check at the end of `build` stays as a backstop.

## Consequences

- Easier: two tasks whose owned paths don't overlap can build at once safely.
- Harder: adding a worker agent means finding how it routes each edit. `orbit doctor` says which agents qualify.
- Harder: a worker that needs another file has to ask, and the orchestrator or you releases it.
