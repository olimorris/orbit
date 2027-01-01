---
date: 2026-12-29
topics: ["agents", "permissions"]
paths: ["src/agents/**", "src/guard/**", "src/agents/registry.ts", "src/acp/session.ts", "src/acp/capability.ts", "docs/adding-an-agent.md"]
supersedes: [28]
amends: [14, 40]
amended_by: [69, 72, 73, 90, 91]
---

# Describe every agent's guard in one shape

## Status

Changes two decisions and replaces a third:

- [0014](0014-run-every-stage-on-any-agent.md): which mechanism holds an agent is now in its guard description, not in a kind. What each role may do stands.
- [0040](0040-let-antigravity-only-review.md): the guard kind it added is gone. How Antigravity's hook works, its proof and its limit to reviewing stand.
- [0028](superseded/0028-seal-every-run-in-the-sandbox-runtime.md): the user declined the sandbox for every run, so each agent keeps its own guard. Since then [0069](0069-run-reviewers-inside-the-sandbox-where-its-installed.md) puts reviewers in it as well, on macOS, where it's installed.

Partly changed by [0072](0072-let-any-acp-agent-review-inside-the-sandbox.md): an agent the user adds has a guard with no lock and no proof, because only the sandbox holds it. Its guard is made from their config.

[0073](0073-move-to-one-sandbox-for-every-agent-in-place-of-each-agents.md) sets an end state where one sandbox replaces every agent's lock. Until it's built, the guards stand.

[0090](0090-keep-everything-that-describes-an-agent-in-one-folder.md) moves the guards and the registry to `src/agents/`. The one shape stands.

[0091](0091-keep-each-agents-entry-and-guard-in-one-file.md) puts each agent's registry entry in the same file as its guard. The one shape stands.

## Context

Each agent is held in bounds its own way. The registry named the way as a kind, and `session.ts`, `agents.ts`, `capability.ts` and `engine.ts` each branched on it. OpenCode and Copilot would each have added a kind, and a branch in most of those files.

One operating system sandbox around every agent would have needed no per-agent guard. It needs a system setting changed on Ubuntu, which the user won't do, and Orbit supports Linux as well as macOS.

## Decision

**Each agent has one guard description, and all have the same shape.** The type is `Guard` in `src/guard/guard.ts`. Each description is a file beside it, and the agent's registry entry points to it.

**Shared code reads the shape.** It never tests which agent it has, or how that agent is held.

Every description has:

- `covers`: `all` roles, only a `reviewer`, or `none`. An agent that covers only a reviewer is always read-only.
- `keptBy`: what doctor says keeps it in bounds.
- `login`: doctor's login check.

It adds only what its agent needs:

- `lock()`: what one process starts with. That's arguments, environment, `_meta` settings, a mode, a proof and a clean-up. It's called for each session and each probe.
- `setsModeToAccess`: the agent's `mode` option is set to the session's access.
- `oldestVersion`: the oldest version the guard holds on.
- `callsOrbit()`: spots a call to Orbit's own tools when its title doesn't say so.
- `limits`: what the guard lets a reviewer do, for the message that refuses another role.

**A failed proof is a `GuardError`.** That covers a refused `lock().mode`, a version that's too old or missing, and a proof prompt with no evidence. The process stops, the agent gets no work, and a review goes to its fallback at once ([0057](0057-hand-a-review-to-the-fallback-when-the-reviewer-cant-give-a.md)). A mode set by `setsModeToAccess` isn't a proof, so its failure is a plain error and the review gets its second try.

## Alternatives rejected

- **Add a kind for each agent.** Every new agent edits four shared files, and each branch is a place to forget one.
- **A class for each agent, with the start and the proof inside.** Each would repeat the timeout, the second try, the usage limit and the clean-up. Those stay in `session.ts`, once.
- **One mode field for Codex and OpenCode.** Their failures mean different things, so one field would need a flag to say which.
- **An operating system sandbox for every agent.** See Context, and 0028 for the evidence.

## Consequences

- Easier: adding an agent takes a guard description, a registry entry and a live test.
- Easier: everything that holds one agent is in one file.
- Harder: each agent's guard still trusts that agent's own code, so each needs its own live evidence.
- Harder: the supervisor loads every file in `src/guard/`, so a change to any of them needs a full restart.
- `lock().env`, `lock().mode` and `oldestVersion` have no user until OpenCode and Copilot arrive. Tests with a made-up guard cover them.
- Must stay true: `src/guard/antigravity.ts` runs on every tool call, so it imports little at run time.
