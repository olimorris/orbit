---
date: 2026-12-26
topics: ["skills", "config"]
paths: ["src/config/load.ts", "src/tasks/engine.ts", "src/acp/session.ts", "src/commands/doctor.ts", "src/commands/config.ts"]
amends: [33, 43]
amended_by: [92]
---

# Bundle skills with a model

## Status

Adds to [ADR 0033](0033-give-each-role-only-the-skills-it-is-chosen.md) and [ADR 0043](0043-give-a-task-its-own-skills.md). Neither is superseded. [ADR 0092](0092-give-named-skills-as-text-to-agents-that-cant-load-a-list.md) gives a model's skills as text to an agent that can't limit skills, where they used to stop it.

## Context

A less powerful model needs more help than a stronger one. The `skills` list goes by role, so giving Haiku a skill gave it to every model that role ran on. A role's model also changes: the user picks another, a build escalates or a reviewer hands over to its fallback.

## Decision

A top-level `models` list in either `config.json` gives a model its own skills: `{ "agent", "model", "skills" }`.

- Every stage session (spec, report, worker, reviewer) on that agent and model gets them, after the `skills` list's, `instructions.skills` and the task's own. The orchestrator and helpers never do.
- `model` matches the session's `model` value exactly. A role with no `model` matches no entry, because Orbit doesn't know the agent's default before the session starts.
- The engine reads both files each time it starts a session, and goes by the model that session starts on. A session switched live keeps the skills it started with.
- Entries merge by agent and model. The personal file's entry replaces the team's whole entry, so an empty `skills` list turns it off.
- The session's instructions name the skills and say to use each one when it fits. The line differs from "Use these skills", which tells the agent to use them outright. `instructionSkills` must never read it back.
- An agent that can't limit skills fails closed, as with the `skills` list and unlike a task's own skills. The session doesn't start, a change to that model is refused, and `orbit doctor` fails the role.

## Alternatives rejected

- A `models` filter on each `skills` entry. It splits one model's bundle over many entries, and leaves unclear how it combines with `roles`.
- Only telling an agent that can't limit skills their names, as ADR 0043 does. A config setting that half works is harder to notice than one that stops.
- Matching by model family, so `haiku` covers `claude-haiku-5-5`. Orbit would need to know each agent's model names.

## Consequences

- A weaker model gets help, and stronger ones don't pay for it.
- A user who writes a model two ways needs an entry for each.
- Each skill adds start-up tokens to every stage session on that model.
- Orbit doesn't check that an agent used a skill it should have.
