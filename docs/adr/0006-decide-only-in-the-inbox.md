# Decide only in the Inbox, and never talk to a worker

## Status

Superseded by [0010](0010-give-each-task-a-thread.md), 2026-12-05

## Context

You're the CEO and the orchestrator is your chief of staff. It owns every task's state and the definition of done. If you could steer a worker directly, the work would change behind the orchestrator's back, and the checks and reviews it planned would no longer match. If decisions could be made from several places, the chat would stop being the record of what you decided.

## Decision

You can open any task and watch its worker's live feed, but the drawer is read-only. Everything that needs you arrives in the Inbox. You answer with `a` or `r`, or write a reply, which goes to the orchestrator with the message attached. Each answer leaves a one-line record in the chat.

## Consequences

- Easier: one place to look for what needs you, and one record of what you decided.
- Harder: a quick nudge to a worker has to go through the orchestrator, which costs a turn.
- A task drawer shows "decision waiting" instead of its own buttons.
- The orchestrator can't approve a spec for you. Only `a` approves. Whether a reply like "This is fine" should count is still open in SPEC.md.
