---
date: 2026-12-23
topics: ["memory"]
paths: ["src/memory.ts", "src/tasks/git.ts", "src/mcp/server.ts"]
amends: [38]
---
# Remember preferences per project as well as globally

## Status

Amends the single shared file of [ADR 0038](0038-let-the-orchestrator-remember-preferences.md). The rest stands.

## Context

ADR 0038 gave every preference to every repo. Many hold in one repo only: "put #wk:personal at the bottom of my Bear notes" is right in one repo, and another wants a different tag.

## Decision

Memory has two levels, each a file with a `- ` bullet per preference.

- **Project:** `.orbit/memory.md` in the main repo, never a task's worktree. It's the user's own, so Orbit keeps it out of git through `.git/info/exclude`, and makes sure of that line on each project change.
- **Global:** `~/.config/orbit/memory.md`, as before. Existing files keep working, and nothing is moved out of them unless the user asks.

`update_memory` takes a `level`, `project` when left out. The orchestrator saves to the project unless the user's words say it's for everywhere. A plain "always" isn't enough. It picks without asking, and the chat line names the level. A preference wrongly kept to one repo is cheap to fix by saying so, while a wrong global one changes how every repo's orchestrator works.

The orchestrator gets both levels, labelled, and is told the project's wins where they disagree. Code doesn't compare or merge them.

A move is two calls, the add first, so a failed second call never loses the preference.

## Consequences

- A preference that should hold everywhere stays in one repo unless the user says so.
- Facts about a repo still go in knowledge notes, which every agent reads. Memory is only how the user likes to work, and only orchestrators read it.
- Orbit doesn't untrack a `.orbit/memory.md` someone committed. A cloned repo's committed file reaches the orchestrator as the user's own preferences.
