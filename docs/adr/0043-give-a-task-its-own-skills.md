---
date: 2026-12-23
topics: ["skills", "orchestrator"]
paths: ["src/tasks/engine.ts", "src/tasks/store.ts", "src/config/load.ts", "src/mcp/server.ts", "src/acp/session.ts"]
amends: [33]
amended_by: [51, 53, 92]
---
# Give a task its own skills

## Status

Adds to [ADR 0033](0033-give-each-role-only-the-skills-it-is-chosen.md). It isn't superseded. [ADR 0051](0051-bundle-skills-with-a-model.md) adds a model's skills after the task's. [ADR 0053](0053-let-stage-agents-turn-on-chosen-plugins.md) lets `create_task` take a `plugin:skill` name when the plugin is on for the role. [ADR 0092](0092-give-named-skills-as-text-to-agents-that-cant-load-a-list.md) gives a task's skills to every agent, and checks each name on every agent.

## Context

Stage agents start with only the skills the config gives their role. So when the user said "use the X skill" in the chat, the agent doing the work didn't have it. Turning it on in the config gives it to every task, and each skill costs tokens in every session.

## Decision

`create_task` takes an optional `skills` list of `{ name, roles? }`, for that task alone.

- Roles are `spec`, `report`, `worker` and `reviewer`. No `roles` means the worker. Named roles replace the worker, so a skill for both names both. The config's default differs: there, no `roles` means every stage role.
- A session gets the config's skills for its role, then the task's. Its instructions end with a "Use these skills" line naming the task's.
- An agent that can't limit skills is only told the names. They stay out of its session's list, because a list stops it starting. It keeps all its skills, so it can still use them. A `skills` entry or `instructions.skills` for a role on such an agent still stops it starting.
- `create_task` refuses a skill that can't load, and creates no task. A `plugin:skill` name is always refused, because stage sessions start with plugins off. A name in neither the user's skills folder nor the repo's `.claude/skills` is refused when an agent that limits skills can run a named role, as its fallback or escalation too. Only `src/acp/session.ts` knows how to tell.
- The list is saved on the task with its roles filled in. `recreate_task` copies it.
- The task's thread shows the skills and who gets them, with the brief.

## Consequences

- The user can ask for a skill in the chat, with no config change.
- The orchestrator may also pick skills itself, only when `orchestrator.useRelevantSkills` is on. It's off by default, because each skill costs tokens. Its prompt then keeps that to ones that clearly fit. Skills the user names are passed on either way.
- Orbit can't check a plain name for an agent that keeps all its skills, so a typo there reaches the agent.
- A skill built into Claude Code is refused, because it's in neither folder.
- A task's skills can't change once it's created.
