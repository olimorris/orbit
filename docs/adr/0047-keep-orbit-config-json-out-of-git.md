---
date: 2026-12-22
topics: ["config"]
paths: ["src/tasks/git.ts", "src/commands/init.ts"]
---
# Keep .orbit/config.json out of git

## Context

Orbit's docs said to commit all the `.orbit/` files, so a team shares one setup. But `.orbit/config.json` holds each person's own choices for the repo: agents, budgets, worker count, MCP servers and skills. Those differ by person, and some hold secrets. Committing it made personal edits show up as changes in every PR.

## Decision

`.orbit/workflow.yaml` stays the shared team file, with the optional `.orbit/spec.md`. `.orbit/config.json` is personal and never committed.

- Orbit adds `.orbit/config.json` to the repo's `.git/info/exclude`, next to `.orbit/state/`. It does this at `orbit init` and when it makes a worktree, once per line.
- Orbit never edits the user's `.gitignore`.
- `.git/info/exclude` has no effect on a file git already tracks. A repo that committed `config.json` needs `git rm --cached .orbit/config.json` by hand.

## Consequences

- Orbit still reads `.orbit/config.json` from the repo root, so nothing depends on a committed copy.
- A teammate who wants shared settings puts them in `workflow.yaml`.
- This supersedes the "commit the three `.orbit/` files" advice in the configuration guide. No earlier ADR is reversed.
