---
date: 2026-12-08
topics: ["agents"]
paths: ["README.md", "AGENTS.md", "docs/GLOSSARY.md"]
amended_by: [59]
---
# Drop SPEC.md

## Context

SPEC.md described everything Orbit does, and every change in behaviour had to update it. No code read it. Agents did, and prose read by an agent isn't deterministic: it can't make a rule hold. It also repeated what other files already said, and shared edits to it caused merge conflicts.

## Decision

- Delete `docs/SPEC.md`.
- Rules that must hold live in tests and code.
- README.md says what the user does and sees.
- ADRs say why.
- `docs/GLOSSARY.md` holds the terms, and is the only shared doc by default.
- AGENTS.md holds the short model an agent needs to work on Orbit.

## Consequences

- Easier: fewer docs to keep in step, and less for an agent to read.
- Harder: no single page describes all of Orbit. Details such as the config reference are only in the code and git history.
- Older ADRs still name SPEC.md. They're left as written.
