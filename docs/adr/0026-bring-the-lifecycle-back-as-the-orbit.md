---
date: 2026-12-13
topics: ["tui"]
paths: ["src/tui/orbit-geometry.ts", "src/tui/orbit.tsx"]
amended_by: [27, 54]
---
# Bring the lifecycle back as the orbit

## Status

The "one key away, opens over the main pane, rail stays" part is superseded by [ADR 0027](0027-make-the-orbit-a-full-window-tab.md).

The "one ring for each stage kind" part is superseded by [ADR 0054](0054-give-the-default-lifecycles-stages-a-ring-each-and-add-rings.md).

## Context

ADR 0021 replaced the Factory and the Dashboard with the rail. The rail puts what needs you first and takes the least space. Its cost, written down in 0021, is that the lifecycle as a picture is gone. The track shows one task's stage, not how the whole run is spread across the stages.

A run is easier to read at a glance when you can see where the work piles up and which tasks have sat still for too long. The rail can't show either.

## Decision

- A full-window view, the **orbit**, draws the run as rings around the orchestrator. It's ~~one key away and~~ never on by default.
- ~~There's one ring for each stage kind that any live task's lifecycle uses, in kind order from the centre out: spec, report, build, review, merge. Rings follow kinds, not stage names, so tasks on different lifecycles (ADR 0025) share one picture.~~ Superseded by [ADR 0054](0054-give-the-default-lifecycles-stages-a-ring-each-and-add-rings.md): each of the default lifecycle's stages has a ring, and other kinds get one while a live task needs it.
- A task sits on the ring for its current stage's kind. Its angle is its time on the step (`stepAt`). It starts at 12 o'clock and moves clockwise, so a task that has sat still for a long time is far round its ring.
- Queued tasks wait at the centre with the orchestrator. Done tasks leave past the outer ring, then fold to a count.
- ~~It opens over the main pane. The header, the rail and the input stay, as the design system says the chrome does. `esc` closes it.~~ Superseded by [ADR 0027](0027-make-the-orbit-a-full-window-tab.md): the orbit is a full-window tab.
- It uses the rail's glyphs and the terminal's 16 colours (ADR 0009). It adds no new state.

## Consequences

- Easier: one look shows where tasks pile up and which ones are stuck.
- Easier: it reads the same task model as the rail, so it can't disagree with it.
- Harder: it needs room. Below a minimum size it shows a one-line notice in its place.
- Harder: tasks that entered a stage at about the same time land at the same angle. Labels have to move along the ring so they don't overlap.
- ~~Harder: report stages with different names share one ring. A task's stage name shows only when it's selected.~~ Superseded by ADR 0054: only stages the default lifecycle lacks share a ring.
- ADR 0021 stands. The rail stays the default, and the orbit is something extra.
