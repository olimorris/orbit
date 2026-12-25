---
date: 2026-12-04
topics: ["tui"]
paths: ["src/tui/**"]
amended_by: [22]
---
# Use the terminal's own 16-colour palette

## Context

Orbit runs in the user's own terminal, light or dark, with their theme. A fixed truecolor palette looks the same everywhere, but clashes with or disappears on some themes, and light themes would need a second palette.

## Decision

Orbit draws on the terminal's background and text colour, and maps each stage to one of the 16 ANSI colours: plan 5, spec 4, build 6, review 13, merge 2, needs you 3, blocked 1, dim 8. A theme file will let you override the mapping.

## Consequences

- Easier: the TUI matches every user's theme without a setting.
- Harder: we can't promise exact colours or contrast. The selected Factory chip uses a background band, since inverse text was invisible on some themes.
- Harder: OpenTUI text defaults to white, so text must read the terminal's foreground with `renderer.getPalette()` instead of leaving it unset.
- Follow-on: the theme file, which isn't built yet.
