---
date: 2026-12-23
topics: ["orchestrator", "permissions", "config"]
paths: ["src/config/outside-write.ts", "src/config/load.ts", "src/mcp/server.ts", "src/acp/session.ts", "src/runtime.ts", "src/orchestrator/**"]
amends: [14, 22]
amended_by: [42]
---
# Write files outside the repo after you confirm

## Status

Makes a third exception to "the orchestrator never writes files" in [ADR 0022](0022-let-users-define-the-lifecycle.md) and AGENTS.md, after [ADR 0034](0034-let-the-orchestrator-change-config-after-you-confirm.md) and [ADR 0038](0038-let-the-orchestrator-remember-preferences.md). The rest stands.

[ADR 0042](0042-replace-part-of-a-file.md) adds `replacements`, so the tool no longer has to be sent the whole file.

## Context

The user is in one repo and says "put #112 in my demos folder and load it in ai.lua". A task can't do that: its worktree, checks and PR all belong to this repo. The orchestrator could only paste the files and ask the user to save them by hand.

## Decision

The orchestrator has a `write_files` tool, on `/mcp` only. It takes `files`, a list of `{ path, content }`. `path` is absolute or starts with `~/`, and `content` is the whole new file. It creates and edits. It never deletes.

- One plan question shows every file's real path and diff, with yes and no. The tool returns at once.
- Only yes writes. Orbit's code does the writing, with the code `update_config` uses.
- The files are saved in `.orbit/state/file-change.json`, so a reload or restart keeps them.
- There's no task, branch, PR or review. The diff the user reads is the review.

A file is allowed only inside a folder in `writeFolders`, now named `orchestrator.editableFolders`, in `~/.config/orbit/config.json`. The default is none. A repo's own files can't grant a folder, because anyone who can commit to the repo could then open up the user's home folder. The setting is read when a change is proposed and again when it's written.

Every rule is judged by real path, after links, since a path's text doesn't say where a write lands. On a disk that ignores letter case, so do the rules.

These are refused even inside a listed folder:

- **The current repo.** A write there would skip the spec, checks, review and merge gate. It needs a task.
- **Orbit's config and memory files:** everything in `~/.config/orbit/`, anything in a folder named `.orbit`, and wherever a link among them leads. They decide what Orbit runs and what it may do, `writeFolders` included. `update_config` and `update_memory` check those changes, and this tool doesn't.
- **`.git` and anything in it.** A hook or a config entry there runs commands the next time the user uses git. Only Orbit's code commits.
- **A file that isn't UTF-8 text.** Its diff wouldn't show what changes.

One refused file refuses the whole proposal, so the user is never asked about half a change.

On yes, Orbit checks every path again and compares every file with the text its diff was made from, before it writes any. The question can wait for hours. If anything differs, it writes nothing, because the user said yes to a different diff.

## Consequences

- The guard, hooks and sandbox rules for the orchestrator don't change. It still edits no file itself.
- Several files aren't written as one step. If a write fails partway, the earlier files stay, and the line names what was written, what wasn't and the error.
- `write_files` is in `orbitTool` in `src/acp/session.ts`, or a Codex orchestrator's call is refused. The supervisor loads that file, so the tool needs a full restart of Orbit there, not a `/reload`.
- A `.git` file that points to a git folder with another name isn't followed, so that folder isn't protected.
- [ADR 0028](superseded/0028-seal-every-run-in-the-sandbox-runtime.md)'s sandbox must let the orchestrator read the listed folders.
- One plan question is open at a time, so `write_files` waits for any other.
