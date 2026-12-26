---
date: 2026-12-26
topics: ["orchestrator", "agents"]
paths: ["src/helpers/**", "src/mcp/server.ts"]
amends: [45]
---

# Let the orchestrator stop one helper

## Status

Amends one consequence of [ADR 0045](0045-run-long-reading-in-orbits-own-helpers.md): that there's no way to stop just one helper. The rest stands.

## Context

Only `orbit halt` stopped a helper, and it stopped them all, along with every task. A user who no longer wanted one audit had to let it run and pay for it, or stop everything.

## Decision

The orchestrator can stop one running helper with `stop_helper`, when the user asks in the chat or its work is no longer needed.

- It names the helper by its ID, which `start_helper` returns. An ID that matches no running helper is refused, with a list of the running ones by ID and title.
- The orchestrator isn't sent news of the stop, then or after a reload or restart. It made the call, so it already knows.
- A stopped helper doesn't run again.

## Alternatives rejected

- **Name it by title.** Two helpers can share one, so a title could stop the wrong helper.
- **Send news, as `orbit halt` does.** The user runs a halt, so the orchestrator has to be told. Here the tool's result already says it.

## Consequences

- The user stops a helper by asking. There's no key or command for it.
- An orchestrator that has lost an ID, such as after a compaction, gets it back from the refusal's list.
- What a helper had read but not handed in is lost. The user can ask for it again.
