---
date: 2026-12-23
topics: ["orchestrator", "config"]
paths: ["src/config/change.ts", "src/config/outside-write.ts", "src/mcp/server.ts"]
amends: [34, 41]
---
# Replace part of a file with write_files and update_config

## Status

Adds to [ADR 0034](0034-let-the-orchestrator-change-config-after-you-confirm.md) and [ADR 0041](0041-write-files-outside-the-repo-after-you-confirm.md). Neither is superseded.

## Context

To change one line in a long file, the orchestrator had to retype the whole of it. That costs tokens and risks changing a line it didn't mean to.

## Decision

`update_config` takes `file` with either `content` or `replacements`. Each entry in `write_files`' `files` takes `path` with either. `replacements` is a list of `{ find, replace }`, both plain text.

- They apply in list order, each to the result of the one before. Each `find` must be there exactly once. There's no "replace all": to change repeated text, send a longer `find` for each place.
- A missing or repeated `find` refuses the call, and the reason names the file and the replacement.
- A file that doesn't exist takes only `content`.
- Orbit's code applies them to the file as it is when the tool is called. The result is whole content, so the checks, diff, question, pending files and write don't change.
- `write_files` applies them only after the path rules pass. A refused path mustn't reveal whether some text is in the file.

## Consequences

- The user sees no difference.
- The orchestrator can still send `content` for an existing file. It's told to prefer `replacements`.
