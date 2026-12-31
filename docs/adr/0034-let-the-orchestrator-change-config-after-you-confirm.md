---
date: 2026-12-21
topics: ["orchestrator", "config", "permissions"]
paths: ["src/config/change.ts", "src/mcp/server.ts", "src/runtime.ts", "src/orchestrator/**"]
amends: [14, 22, 24]
amended_by: [42, 79]
---
# Let the orchestrator change config after you confirm

## Status

Makes one exception to "the orchestrator never writes files" in [ADR 0022](0022-let-users-define-the-lifecycle.md) and AGENTS.md. The rest stands.

[ADR 0042](0042-replace-part-of-a-file.md) adds `replacements`, so the tool no longer has to be sent the whole file.

[ADR 0079](0079-reload-by-itself-after-a-confirmed-config-change.md) reloads Orbit by itself when the change needs it, so the line no longer names `/reload`.

## Context

The user says "remove the merge checks" in the chat. The orchestrator could only paste a snippet and ask the user to apply it by hand.

## Decision

The orchestrator has an `update_config` tool, on `/mcp` only. It takes `file` and `content`, the whole new file. `file` is one of `.orbit/workflow.yaml`, `.orbit/config.json` or `~/.config/orbit/config.json`. Any other file is refused.

- Orbit's code checks `content` with `checkConfig`, which uses the same reading of `workflow.yaml` as a start does. A change that doesn't parse, or that has any problem that stops launch, is refused with the reason. `skipped` warnings don't block: they show in the question.
- A valid change opens a plan question with a unified diff and two options, yes and no. The tool returns at once.
- The pending change is saved in `.orbit/state/config-change.json`, so a reload or restart keeps it.
- Only picking yes writes the file. Any other answer writes nothing. Either way the pending change is cleared and the orchestrator gets its usual plan-answer turn plus a line saying what Orbit did.
- The line says whether the change takes effect now (`autonomy` and `budget` in a `config.json`) or after `/reload` or a restart.

The write is Orbit's code, after the user's yes. The orchestrator still edits no file itself, and stage agents never get the tool.

## Consequences

- The guard, hooks and sandbox rules for the orchestrator don't change.
- A change the user didn't read can't land: the diff is in the question they answer.
- One plan question is open at a time, so `update_config` waits for any other plan question, as `ask_user` does.
