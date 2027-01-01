---
date: 2026-12-28
topics: ["agents"]
paths: ["src/acp/adapters.ts", "src/agents/registry.ts", "src/acp/capability.ts", "src/runtime.ts", "package.json"]
amends: [35]
amended_by: [65]
---

# Run the newest adapter, and install new versions in the background

## Context

A new model often needs a new adapter. Under [0035](0035-prefer-the-adapter-on-path.md) the user got one by upgrading the copy on PATH by hand, or by waiting for Orbit to move its pin. The copy on PATH also ran when it was older than the bundled one.

Orbit's users have Bun, but may not have `npm`. Orbit mustn't change what they installed themselves, and launch can't wait on a network.

## Decision

**The highest version runs.** `pickAdapter` in `src/acp/agents.ts` compares the first copy on PATH, Orbit's own newest copy and the bundled copy, as versions. On a tie it takes them in that order. It looks at the disk at each session start, so a new version needs no `/reload`.

**Orbit keeps its own copy up to date.** `src/acp/adapters.ts` looks up npm's `latest` tag when Orbit starts, then once a day while it's open. It covers every agent with a `package`, whichever ones the config uses. A version newer than all three copies goes in `~/.config/orbit/adapters/<adapter>/<version>/`. The Bun that runs Orbit installs it, with install scripts off.

**A version is used only once it works.** Orbit installs it in a `.new-<pid>-<id>` folder, starts it there and opens an ACP session with no prompt. Only then is the folder renamed to its version, and only a folder named for a version is ever picked. A failed step goes in the log, removes the folder and is tried again at the next check.

**A PATH copy whose version can't be read never runs.** It can't be compared. Doctor warns about it.

**Doctor** names the copy that runs and its version, and passes when it's the pin or newer. When the bundled copy runs, its missing and wrong-version checks from 0035 still apply.

**The check and the install stay in the reloadable part.** The supervisor only picks a copy ([0019](0019-keep-agents-in-a-supervisor-across-a-reload.md)).

## ADRs this changes

- 0035's PATH-first order, and its warning that a copy other than the pin is untested, no longer hold. The pin itself stands, as the last resort.

## Alternatives rejected

- **Upgrade the copy on PATH.** It belongs to the user, and mise, npm and Homebrew each do it differently.
- **Ask before an update.** The user has nothing to judge it by, and the ACP test finds what would stop it working.
- **Release Orbit for each adapter version.** Every new model would wait on a release.
- **A marker file for a tested version.** The rename does the same in one step, and lets two Orbits install the same version at once.

## Consequences

- Easier: a new model shows up a day after its adapter at most, with nothing to do.
- An adapter version Orbit was never tested against can run. The ACP test catches one that won't start or answer. It doesn't catch a changed usage report or a broken tool call.
- There's no setting to turn it off, and no way to hold an adapter at an older version.
- Each version of the Claude adapter takes about 400 MB, and nothing deletes old ones, since a running session may still use one.
- A session start waits for a PATH shim to print its version, about a quarter of a second for Claude's. One that hangs is stopped after 10 seconds and counts as unreadable.
- An adapter that can't open a session, such as when its agent isn't logged in, fails its test. It's installed and tested again at each check until it passes.
