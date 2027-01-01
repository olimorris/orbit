---
date: 2026-12-05
topics: ["orchestrator", "tui", "lifecycle"]
paths: ["src/tasks/thread.ts", "src/tasks/engine.ts", "src/tui/thread/thread.tsx", "src/tui/thread/thread-view.tsx", "src/runtime.ts", "prompts/orchestrator.md", "src/orchestrator/**"]
supersedes: [6]
amends: [8]
amended_by: [21, 24, 30]
---
# Give each task a thread, and let stage agents do the talking

## Status

[0024](0024-set-how-involved-you-are-with-one-autonomy-level.md) changes two points: you can message a worker at hands-on, and the orchestrator sees a spec before it's approved when it may approve it.

## Context

0006 put every decision in an Inbox, with replies going to the orchestrator and its answers landing in the chat. The first live test showed the cost. Everything about T1 (its spec, revisions, your replies, the orchestrator's answers) was spread across the chat, and the Inbox lost the history once a message was answered. The chat would grow without end, and a task's audit trail was gone.

The orchestrator also wrote every spec itself. The orchestrator is a conductor: it gets the best out of each stage's agent, and it shouldn't play their part or carry the context of every spec.

## Decision

- Every task has a thread, a small chat about that task alone, and the thread is its record. The Tasks tab replaces the Inbox, and opening a task from the Factory opens its thread instead of a drawer.
- The thread passes from agent to agent as the task moves through the stages.
- The spec stage has its own agent. You refine the spec with it directly in the thread, and the orchestrator only sees the approved spec. The orchestrator gives each task a brief and never writes a spec, builds or reviews.
- Outside the spec stage, your replies in a thread go to the orchestrator, and it answers in the same thread. The chat gets one line per answer.
- You still don't message a worker that edits code.

## Consequences

- Easier: one place holds a task's whole history, and the chat stays about the roadmap.
- Easier: the spec stage can use its own model, skills and template, and the orchestrator's context stays small.
- Harder: the orchestrator writes in two places, the chat and threads, so Orbit has to route each of its turns to the right one.
- Harder: every message needs its own ID. A revised spec reusing the old card's ID broke approval in the live test.
- Open: whether one agent may do every stage, keeping a task in the chat.
