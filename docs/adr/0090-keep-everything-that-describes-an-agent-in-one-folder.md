---
date: 2027-01-01
topics: ["agents", "permissions"]
paths: ["src/agents/**"]
amends: [67]
---

# Keep everything that describes an agent in one folder

## Context

What describes an agent was split over two folders. The registry was in `src/acp/`, with the code that runs sessions. Each guard was in `src/guard/`, among the sandbox, the owned paths and the command rules, which apply to every agent. To find out how Orbit runs Claude, a reader had to know to look in both.

## Decision

**Everything that describes an agent is in `src/agents/`.**

- `registry.ts` lists every agent Orbit runs.
- `guard.ts` has the `Guard` type.
- Each agent's guard is a file beside it, such as `claude.ts`. `added.ts` makes the guard of an agent the user adds.

This changes where [0067](0067-describe-every-agents-guard-in-one-shape.md) puts the guards. Its one shape for every guard stands, and shared code still reads only that shape.

**What applies to every agent stays out of it.** Sessions, adapters and plugins are in `src/acp/`. The sandbox is in `src/sandbox/`, and the owned-path and command rules are in `src/guard/`. The path helpers are in `src/paths.ts`, because the config and the MCP code use them too.

**[0019](0019-keep-agents-in-a-supervisor-across-a-reload.md) stands.** The supervisor loads `src/agents/` once, as it did these files in their old folders.

## Alternatives rejected

- **Leave the files where they were.** A reader has to learn the split before they can find anything about an agent.
- **Move the registry into `src/guard/`.** Start commands, adapters and model options aren't guards, and the agents would still be mixed with the sandbox.
- **Leave files at the old paths that re-export the new ones.** Each file would then have two paths, and imports would keep using both.

## Consequences

- Easier: one folder answers what Orbit knows about an agent, and adding an agent's guard and entry touches only that folder.
- Harder: older ADRs name the old paths in their text. Their `paths:` have the new ones, so `adr.py find` still finds them.
- The move needs one full restart. A supervisor that was already running points Antigravity's hook at the old path, so its reviews fail until then.
- Must stay true: a change to any file in `src/agents/` needs a full restart.
- Must stay true: `src/agents/antigravity.ts` runs on every tool call and finds itself by its own path, so it imports nothing from Orbit at run time. `guard.ts` imports only types.
