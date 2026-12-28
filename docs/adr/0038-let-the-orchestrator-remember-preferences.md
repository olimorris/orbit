---
date: 2026-12-23
topics: ["memory", "orchestrator"]
paths: ["src/memory.ts", "src/mcp/server.ts", "src/runtime.ts", "src/orchestrator/**"]
amends: [14, 22]
amended_by: [44, 48]
---
# Let the orchestrator remember what you tell it

## Status

Amended by [ADR 0048](0048-remember-preferences-per-project-too.md): memory has a project level as well as the file shared by every repo. Amended by [ADR 0044](0044-ship-a-skill-that-says-where-to-save.md): the rule on what to save lives in the `saving-knowledge` skill, and the prompt and the tool's description point to it.

Makes a second exception to "the orchestrator never writes files" in [ADR 0022](0022-let-users-define-the-lifecycle.md) and AGENTS.md, after [ADR 0034](0034-let-the-orchestrator-change-config-after-you-confirm.md). The rest stands.

## Context

A lasting preference, such as "always put #wk:personal at the very bottom of my Bear notes", was lost on `/clear`, a restart or a move to another repo. The user had to say it again.

## Decision

The orchestrator has an `update_memory` tool, on `/mcp` only. It takes `add` and `remove`, both optional. Orbit's code (`src/memory.ts`) writes `~/.config/orbit/memory.md`, one file shared by every repo, with a `- ` bullet per preference.

- There is no yes/no question. A preference is small, the user has just said it, and a question each time would cost more than a wrong save. Each change shows one line in the chat, so the user sees it and can have it undone.
- "Save only what the user said themselves" is a rule in the orchestrator's prompt and the tool's description. Code doesn't check it. The chat line is how the user catches a wrong save.
- Orbit gives the file's text to each new orchestrator session in its instructions. A live session gets it again in front of its next ordinary turn when the file has changed, and after a `/compact`, a resume or a reload.
- The memory isn't part of the orchestrator's fingerprint, so a change to it never asks for `/new`.
- Stage agents get neither the tool nor the memory.

This differs from a config change (ADR 0034), which asks first: config decides what runs and what merges, and the memory only guides the orchestrator, which can't edit files or merge.

## Consequences

- Text the orchestrator read somewhere could end up saved, and would then reach every repo's orchestrator. The chat line shows it, and the user can have it forgotten or edit the file.
- Every orchestrator reads the file, so a long one costs tokens in each.
- Nothing locks the file across repos. If two orchestrators change it at the very same moment, one change could be lost.
