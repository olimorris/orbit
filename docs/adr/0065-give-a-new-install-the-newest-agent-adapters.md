---
date: 2026-12-29
topics: ["agents"]
paths: ["package.json", "src/acp/capability.ts", "src/agents/registry.ts", "src/acp/session.ts"]
amends: [64]
---

# Give a new install the newest agent adapters

## Context

A new model often needs a new adapter. Under [0064](0064-run-the-newest-adapter-and-install-new-versions-in-the.md) Orbit finds the newest one by itself, but in the background, after launch. `package.json` pinned both adapters exactly, so a new install's first launch ran whatever Orbit's last release pinned, and could miss the latest models.

The ACP SDK had a caret range. Orbit uses its unstable parts, which change in minor versions: 2.16 removed the token counts Orbit read for budgets, with no error.

## Decision

**Each adapter has a minimum version and no upper limit**, such as `>=0.120.1`. A fresh `npm install -g` or `bun add -g` resolves it to npm's newest version, with no Orbit release. The published package has no `bun.lock`, so nothing holds it back. A clone still gets the versions in `bun.lock`.

**The minimum is the version Orbit was last built and checked with.** Raise it, and `bun.lock` with it, when Orbit needs something newer.

**The ACP SDK is exact.** `src/acp/session.ts` is compiled and tested against one version. A user gains nothing from a newer one until Orbit's code changes with it.

**Doctor checks the minimum.** A bundled adapter at the minimum or newer passes. An older one fails, or warns when no role uses the agent. A PATH copy or Orbit's own copy that runs and is older warns.

## ADRs this changes

- 0064's "passes when it's the pin or newer", and the exact pin it kept from [0035](0035-prefer-the-adapter-on-path.md) as the last resort. The bundled copy is still the last resort. Which copy runs, the background update and its ACP test stand.

## Alternatives rejected

- **A caret range.** On a 0.x version it doesn't cross minor versions, and on any version it doesn't cross majors. Both adapters release that way.
- **The `latest` tag as the range.** It has no minimum, so doctor would have nothing to check an old install against.
- **An exact pin, with an Orbit release for each adapter.** Every new model would wait on a release.
- **A range for the SDK too.** A new install would run Orbit's code on an SDK it was never compiled against.

## Consequences

- Easier: someone who installs Orbit today sees the latest models at first launch.
- A new install can start on an adapter version Orbit hasn't tested. The ACP test in 0064 covers only the versions Orbit downloads, not the bundled copy, so a broken release reaches new installs with no check before it.
- Two installs of the same Orbit version can have different adapters. `orbit doctor --all` says which version runs.
- A newer adapter can speak a newer ACP than the exact SDK. When the SDK moves, check that token counts still arrive.
- The supervisor loads the SDK and the registry, so a change to these versions needs a full `/restart`.
