---
date: 2026-12-30
topics: ["agents", "permissions"]
paths: ["src/sandbox/sandbox.ts", "src/acp/session.ts", "src/tasks/engine.ts"]
amends: [69]
---

# Let a reviewer read its task's screenshots inside the sandbox

## Status

Changes one part of [0069](0069-run-reviewers-inside-the-sandbox-where-its-installed.md): the policy hid all of `.orbit/` from a reviewer except its worktree. The rest of it stands.

## Context

A worker hands in screenshots, and Orbit keeps them in `.orbit/state/tasks/<id>/shots/`. A reviewer's prompt lists their paths. The sandbox hides `.orbit/`, so a reviewer inside it was given paths it couldn't open, and judged a UI change without seeing it.

The rest of `.orbit/` has to stay shut. It holds the config, the log and every other task's files.

## Decision

**A task's reviewer can read that task's `shots/` folder inside the sandbox.** Nothing else in `.orbit/` opens with it.

- **It's read-only.** A reviewer can't add, change, move or delete a file there.
- **Only a task's reviewers get it.** No other role does, and neither do checks or `orbit run`.
- **It's the same for every agent.** The engine names the folder in the session's options, and no shared code tests which agent it has.
- **The policy names the folder's real path, whether or not it exists.** Orbit makes the folder on the first hand-in with screenshots, and makes it again on each later one. A session that's already running can read the new files.

## Alternatives rejected

- **Copy the screenshots into the worktree.** They'd show in the task's changes, or need a rule to hide them.
- **Copy them into the session's temp folder.** A session outlives a round, so each hand-in would need another copy in every reviewer's folder.
- **Open the task's whole state folder.** It also holds the spec, the thread and the other reviewers' verdicts.

## Consequences

- Easier: a reviewer can judge a UI change by looking at it.
- Harder: the sidecar `.json` files open too. They hold only each screenshot's name and size.
- A change to this needs a full restart, because the supervisor loads the policy's code once.
- Must stay true: only Orbit writes to `shots/`, and nothing private is kept there.
