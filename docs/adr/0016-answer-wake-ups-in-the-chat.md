---
date: 2026-12-06
topics: ["orchestrator"]
paths: ["src/runtime.ts", "prompts/orchestrator.md", "src/orchestrator/**"]
amends: [12]
---
# Answer wake-ups in the chat

## Status

Supersedes the routing bullet of [0012](0012-wake-the-orchestrator-from-orbit.md).

## Context

0012 sent the orchestrator's answer to a wake-up about one task into that task's thread. In a live run the user asked for a task in the chat, and the orchestrator said there it would report back. When the task merged, its report went to the task's thread. The user was in the chat, saw only Orbit's one-line notices, and had to ask whether it was done.

The orchestrator is one conversation partner. Splitting its words across the chat and every thread makes the user hunt for them.

## Decision

- Wake-ups are answered in the chat, like your chat messages.
- A reply you write in a task's thread is still answered in that thread, since that's where you asked.
- Threads hold each task's record: the brief, spec drafts, hand-ins, stage moves, messages waiting on you and your answers.

## Consequences

- Easier: the orchestrator's news is always where you talk to it.
- Harder: a busy roadmap puts every task's news in one stream. The Tasks tab and the chips are there for following one task.
