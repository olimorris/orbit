---
date: 2027-01-01
topics: ["agents"]
paths: ["src/agents/**"]
amends: [67]
---

# Keep each agent's entry and guard in one file

## Context

Each agent was described in two files. Its guard and login check were in a file of its own, and its command, protocol and limits were in a list in `registry.ts`. Adding or reading about one agent meant opening both.

`src/agents/antigravity.ts` also runs as a hook on every tool call, so what it loads at run time has to stay small.

## Decision

**Each agent has one file in `src/agents/`, with its registry entry, guard and login check.** The entry is exported under the agent's config name, such as `claude`.

**`registry.ts` holds only what agents share.** That's the `AgentSpec` type, the `AGENTS` list and the code that reads it. Each agent takes an import and one line in `AGENTS`.

**An agent's file imports only types from `registry.ts`,** because `registry.ts` imports it.

This changes [0067](0067-describe-every-agents-guard-in-one-shape.md), where the registry entry points to a guard in a separate file. The entry still has a `guard` field, and shared code still reads the guard through it.

Agents the user adds have no file. Their entry and guard are still made from the config.

## Alternatives rejected

- **Keep the entries in `registry.ts`.** One agent stays split over two files, and the shared file grows with each agent.
- **Find the agent files by reading the folder.** `AgentKind` would lose its literal names, and the order of `AGENTS` would depend on file names.
- **Put Antigravity's hook script in a file of its own.** Its entry is plain data and needs only a type, which is gone at run time, so the hook loads nothing more.

## Consequences

- Easier: adding an agent takes one new file, an import and one line in `AGENTS`.
- Harder: `AGENTS` no longer shows every agent's values side by side.
- Must stay true: no agent's file imports a value from `registry.ts`, or the two import each other at run time.
- Must stay true: `antigravity.ts` imports nothing from Orbit at run time. A test in `test/guard.test.ts` checks it.
- Must stay true: a change to an entry needs a full restart, as a change to a guard does.
