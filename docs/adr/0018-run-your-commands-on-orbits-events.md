---
date: 2026-12-08
topics: ["config", "merging"]
paths: ["src/hooks.ts", "src/config/workflow.ts", "src/merge/stage.ts", "src/merge/sync.ts"]
amended_by: [19]
---
# Run your commands on Orbit's events

## Context

After its own merges Orbit fast-forwards your local base branch, and reloads when that changed its own source. That suits a repo you only keep up to date. Other repos want something else after a merge, such as a deploy, or a notification when a task finishes or blocks.

## Decision

- `hooks:` in `.orbit/workflow.yaml` runs your shell commands on `postMerge`, `taskDone` and `taskBlocked`.
- The fast-forward and reload are now postMerge's default. They run only when `hooks.postMerge` is unset.
- Setting `postMerge` to anything, `[]` included, replaces the default. It doesn't add to it.
- A hook never changes a task. A failure is a red line in the chat and a log entry.

Setting it replaces the default because a default that always ran first would move your checkout before your own script saw it, with no way to turn it off. This way, what happens after a merge is what the file says, and `[]` means nothing.

## Consequences

- Easier: a repo can deploy after a merge, or leave the checkout alone.
- Harder: you can't keep the default and add commands. A `postMerge` that wants the update does it itself, and gets no reload.
- A hook that hangs holds the hooks behind it. There's no timeout.
