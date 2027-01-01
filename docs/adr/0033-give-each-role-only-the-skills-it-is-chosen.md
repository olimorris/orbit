---
date: 2026-12-21
topics: ["skills", "config"]
paths: ["src/config/load.ts", "src/acp/session.ts", "src/tasks/engine.ts", "src/runtime.ts", "src/commands/doctor.ts"]
amends: [1, 17]
amended_by: [43, 51, 53, 92]
---
# Give each role only the skills it is chosen

## Status

Supersedes the "keeps the user's skills" part of [0017](0017-start-agents-lean.md). [0043](0043-give-a-task-its-own-skills.md) adds skills for one task. [0051](0051-bundle-skills-with-a-model.md) adds skills for one model. [0053](0053-let-stage-agents-turn-on-chosen-plugins.md) lets a plugin's skills reach stage agents, when the config turns the plugin on. [0092](0092-give-named-skills-as-text-to-agents-that-cant-load-a-list.md) gives a list to an agent that can't limit its skills as text, where it used to stop the session.

## Context

Every Claude session loaded all of the user's skills, about 11.4k tokens at start-up (docs/findings.md, T127 and T131). A stage agent uses few or none of them.

## Decision

- Stage agents (spec, report, worker, reviewer) start with no user skills. The orchestrator keeps all of them.
- A top-level `skills` list in either `config.json` turns skills on per role: `{ "name", "roles"? }`. Roles are `orchestrator`, `spec`, `report`, `worker` and `reviewer`. No `roles` means every stage role. Lists merge by name and the personal file wins.
- An entry that names `orchestrator` limits the orchestrator to the entries that name it. Other entries never limit it.
- A skill in a stage's `instructions.skills` is also on for that stage's session.
- The engine passes the list to the session as `SessionOptions.skills`. Only `src/acp/session.ts` knows how an agent applies it. Claude gets the adapter's `skills` option, and `Skill` leaves its tool list when the list is empty.
- An agent that can only keep all skills or none fails closed: a non-empty list stops the session starting. `orbit doctor` says what each agent does.

## Consequences

- Cheaper stage sessions.
- A stage that needs a skill must be given it.
- Plugin skills can't reach stage agents, because lean sessions turn plugins off (ADR 0017).
- `orbit run` sessions are unchanged.
