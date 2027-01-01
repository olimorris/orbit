---
date: 2027-01-01
topics: ["skills", "agents"]
paths: ["src/agents/**", "src/acp/session.ts", "src/tasks/engine.ts", "src/tasks/results/review.ts", "src/commands/doctor.ts"]
amends: [33, 43, 51]
---

# Give named skills as text to agents that can't load a list

## Context

Claude's adapter takes a list of skills, loads those and hides the rest. No other agent Orbit runs can. A skill named for a role on Codex, Antigravity or an added agent stopped its sessions starting. A task's own skills were only named to it, so a skill the agent didn't have did nothing. The same config couldn't be used on every agent, and a review couldn't move to a fallback on another agent.

## Decision

**Each agent's registry entry says how it gets its skills, in `skillDelivery`.**

- `loadedByAgent`: Orbit sends the list, and the agent loads the skills itself. Only Claude has this. Nothing changes for it.
- `textInPrompt`: Orbit puts the full text of each skill's `SKILL.md` in the session's prompt, once, under its name.
- Left out, as an added agent does, it works as `textInPrompt`.

Shared code reads the field. It never works it out from `meta` or an agent's name.

**The rule covers every list.** That's the `skills` list, `instructions.skills`, `modelSkills`, a task's own skills, a helper's skills, and the orchestrator's when an entry names it. An orchestrator with no such entry keeps all its skills and gets no text.

**A skill in neither skills folder stops the session, on every agent.** The error names the skill and the folders. `create_task` refuses one on every agent, and `orbit doctor` fails the role.

**A plugin's skill is still refused on an agent that can't load plugins.**

**Reviewers are told when a worker's model skills were in its prompt.** There's nothing to open, so none is called "not opened".

This changes parts of three decisions:

- [0033](0033-give-each-role-only-the-skills-it-is-chosen.md): a list no longer stops an agent that can't limit its skills.
- [0043](0043-give-a-task-its-own-skills.md): a task's skills are on the session's list for every agent, and every plain name is checked.
- [0051](0051-bundle-skills-with-a-model.md): a model's skills no longer stop a session on such an agent, or a change to that model.

## Alternatives rejected

- **Keep refusing to start.** It's safe, but the user has to keep a separate config for each agent.
- **Tell the agent only the skills' names.** It works only if the agent has the same skill installed, and nothing says when it doesn't.
- **Copy the skills to where each agent looks for its own.** Orbit would need to know each agent's folders, and would write to the user's home folder or the repo.
- **A setting that picks text or a list.** The user would have to know how each agent loads skills.

## Consequences

- Easier: one config works on every agent, and a new agent needs nothing for skills.
- Harder: the whole `SKILL.md` is in the prompt from the start, where Claude reads it only when it uses the skill. A long skill costs tokens in every session.
- Orbit still can't hide the skills such an agent has of its own.
- The agent may not be able to open a skill's other files.
- A skill built into Claude Code is refused when the config names it, because it's in neither folder.
- Must stay true: an agent gets `loadedByAgent` only once a live session has shown that it hides the skills that aren't listed.
