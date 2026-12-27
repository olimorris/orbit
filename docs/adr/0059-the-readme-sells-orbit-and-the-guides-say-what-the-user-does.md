---
date: 2026-12-27
topics: ["config"]
paths: ["README.md", "AGENTS.md", "docs/guide/**", "docs/development.md"]
amends: [20]
---

# The README sells Orbit and the guides say what the user does

## Context

[0020](0020-drop-spec-md.md) made README.md the place that says what the user does and sees. Every change in behaviour then added to it, and it grew to 213 lines. Most of that was in the guides too. A developer who has never heard of Orbit had to read a manual to find out what it's for.

## Decision

- `docs/guide/` says what the user does and sees. A change in behaviour updates the guide that covers it, in the same piece of work.
- README.md says what problem Orbit solves, shows it working, gets the reader started and links to the guides. It changes only when something it says does.
- `docs/development.md` covers running Orbit from source, its tests and the docs site.
- A fact a user needs goes in a guide, never only in `docs/development.md`. The orchestrator's `docs_search` and `docs_read` read only README.md and the guides.

The rest of 0020 stands.

## Alternatives rejected

- **Keep both in full.** Each fact then has two homes, and they drift apart.
- **Keep the manual in the README and drop the guides.** The README is the first page a new reader sees, and the docs site is built from the guides.

## Consequences

- Easier: most changes leave the README alone, so tasks clash over it less.
- Harder: whoever changes behaviour has to find the right guide.
- An agent sent to the README has to follow its links for anything past the basics, so those links must work.
