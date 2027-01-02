---
date: 2027-01-02
topics: ["skills", "agents"]
paths: ["src/built-in-skills.ts", "prompts/skills/**", "src/runtime.ts", "src/mcp/server.ts"]
amends: [44]
---

# A built-in skill can be always loaded into a role's instructions

## Context

Orbit ships a design skill for the orchestrator: plan the interface before splitting work into tasks. It applies each time the orchestrator plans, and only the orchestrator sees across tasks.

[0044](0044-ship-a-skill-that-says-where-to-save.md) covers the only built-in skill so far. An agent reads that one on demand, through `knowledge_read`, and can skip it. The ADR says it "isn't a general way to ship skills".

The agents' own skill loading can't carry a built-in skill either. It differs by agent, and the user's `skills` list controls it ([0033](0033-give-each-role-only-the-skills-it-is-chosen.md)).

## Decision

**A built-in skill can be always loaded into a role's instructions.** The skill is a file in `prompts/skills/`, and Orbit's code adds its body when it builds the instructions. The first is `orchestrator`, for the orchestrator.

**`builtInSkill(name)` in `src/built-in-skills.ts` is the one way to read a built-in skill.** It returns the body without the frontmatter, from Orbit's install and never from the user's repo.

**The body goes after Orbit's prompt and before the user's own instructions,** so the user has the last word.

**The user's `skills` list doesn't affect it.**

**Load a skill this way only when the role needs it in most sessions.** One that's needed now and then stays on demand, as `saving-knowledge` does. The rest of 0044 stands.

## Alternatives rejected

- **Serve it through `knowledge_read`, as 0044 does.** It costs a tool call, and the orchestrator can skip it and plan without it.
- **Pass it as one of the agent's skills.** Each agent loads skills differently, and the user's `skills` list could leave it out.
- **Put the text in `prompts/orchestrator.md`.** The prompt would mix how Orbit works with how to design, and the skill couldn't be edited or read alone.

## Consequences

- Easier: every agent gets the same skill, with no tool call and no setup.
- Easier: the skill is in the instructions' fingerprint, so a kept session gets the existing notice that points to `/new` when it changes.
- Harder: every orchestrator session pays for the skill's tokens, including one that plans nothing.
- Must stay true: no other file has its own path to a built-in skill, or its own code to strip the frontmatter.
