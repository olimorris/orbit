---
date: 2026-12-24
topics: ["memory", "skills"]
paths: ["prompts/skills/**", "src/mcp/server.ts", "src/knowledge.ts", "src/memory.ts"]
amends: [38]
amended_by: [95]
---
# Ship a skill that says where to save something

## Status

Amends [ADR 0038](0038-let-the-orchestrator-remember-preferences.md), which put "save only what the user said themselves" in the orchestrator's prompt and the tool's description. The rule stands, and it now lives in the skill. The levels of [ADR 0048](0048-remember-preferences-per-project-too.md) stand too.

## Context

An agent can save to the repo's knowledge, project memory or global memory. The rules for choosing were spread over two tool descriptions and four prompts. Each held a different part, and every session paid for the text whether it saved anything or not.

A skill fits: a short pointer, and a body read only when it's needed. But the agents' own skill loading doesn't work here:

- Stage agents start with no user skills ([ADR 0033](0033-give-each-role-only-the-skills-it-is-chosen.md)).
- A skills list stops a Codex session starting.
- Antigravity's hook allows only named Orbit tools.

## Decision

Orbit ships `prompts/skills/saving-knowledge/SKILL.md` and serves it through `knowledge_read`.

- `knowledge_read` with the name `saving-knowledge` returns the skill's body, without its frontmatter. It's read from Orbit's install, never from the user's repo.
- Every agent that can save already has `knowledge_read`, and every guard already allows it. So there's no new tool and no permission change.
- A note's name starts with its kind, so none can clash with the skill's. The list of notes and the search leave the skill out.
- The skill holds the rules for choosing a place. The `knowledge_add` and `update_memory` descriptions and the prompts point to it. They keep only what isn't about choosing, such as how to move a preference.
- An agent reads it before it first saves in a session.

## Consequences

- One file to change when a rule changes, and it's the same on every agent.
- A session that saves something spends one more tool call and the body's tokens. One that saves nothing pays only for the pointers.
- An agent can skip the pointer and save anyway. Code doesn't refuse it, as with the memory rules before. The chat line still shows each memory change.
- `orbit run` sessions have no knowledge tools, so they don't get the skill.
- This serves one skill by name. It isn't a general way to ship skills.
