# The orbit: build brief

A handoff for building the orbit (ADR 0026, design system "Orbit"). The design system's section is the spec. This file holds the reasoning, the geometry and the open questions.

The concept frame is "8 Orbit dashboard - concept" on the v3 page of the Ratchet TUI canvas. It was drawn before ADR 0021 and shows the idea, not the rules. Where it differs from this file, this file wins:

- The frame puts the orbit in a Dashboard tab. The Dashboard is gone. The orbit is a full-window view.
- The frame puts `⠋` on working tasks. The spinner is never on a task. A working task is `▸`.
- The frame draws five fixed rings with plan in the middle. Plan isn't a stage. The rings follow the stages of the repo's lifecycle: one ring per stage, empty rings dimmer.
- The frame uses hex colours. Use the 16 ANSI colours.

## Geometry

Draw the rings with braille (U+2800 to U+28FF). Each cell is a 2 × 4 grid of dots, which gives smooth circles at terminal resolution. The frame shows it works in JetBrains Mono.

1. Work in "dot space": `x = col * 2 + dx`, `y = row * 4 + dy`.
2. A terminal cell is about twice as tall as it's wide, so a dot is about `CELL_ASPECT / 2` times as tall as it's wide. Scale x by that when you plot, or circles come out as ellipses. Start at `CELL_ASPECT = 2.0` and make it one constant. It can't be read from the terminal.
3. Find the centre of the area. Give the centre `r0` for the orchestrator: about 2.5 rows. Queued tasks aren't drawn on the rings: they're listed on the right (see the design system's Orbit section). Put the outer ring so that it leaves about 8 columns on the right for tasks leaving.
4. Space the N rings evenly between `r0` and the outer radius. A ring needs at least 1.5 rows of space between it and the next one, or the labels collide. Check this before drawing, and show the too-small notice if it fails.
5. Plot each ring by stepping the angle in steps small enough to touch every dot once. A 0.4° step is fine for an 80-column ring. Mark the dot nearest each point. Don't test distance against a threshold, which gives rings of uneven thickness.
6. Draw labels last. Clear one cell on each side of a label so the ring doesn't touch the text.

Reference: `docs/research/orbit-reference.py` drew the frame and does steps 1 to 6. Its look is out of date, but the geometry holds.

## Angle from time on the step

`angle = 30° + 300° * (1 - exp(-t / τ))`, clockwise from 12 o'clock, with `t = now - stepAt`.

- 30° keeps a task that just arrived off the ring's label at 12 o'clock.
- It approaches 330° and never laps, so a stuck task never comes back round looking fresh.
- τ = 10 minutes to start with. It's an open question: see below.
- With no `stepAt`, use 30°.

Two labels on one ring that would overlap: move the later one clockwise until it fits. Keep their order.

## Motion

- Redraw on the shared timer, but move tasks only once a second. The angle changes slowly, so a faster redraw only costs CPU.
- A working task has a tail of about 30° behind it, brighter near the task and dim further back. A task that's waiting on you or blocked has no tail. That still shows even when nothing is moving.
- A task leaving drifts out along a short spiral for a few seconds after it merges, then folds into `✓ N left`.

## Where it goes in the code

- The view: a new `src/tui/orbit.tsx`, shown in the main pane's place the way the cost view and review view are.
- Pure geometry (rings, dot plotting, label placement, the angle): `src/tui/orbit.ts`, with no OpenTUI, so it can be unit-tested.
- Task groups: read `taskGroups()` from the model, as the rail does. Don't sort tasks a second time.
- Kinds: `kindOf()` in `src/tui/stages.ts`.
- The key: `l`, if it's still free when you start. Check `docs/guide/tui.md` and the key handlers in `app.tsx`.

## Open questions for Oli

- τ for the angle. One value for every kind, or one per kind (spec is quick, build is slow)?
- Should done tasks stay as dots past the outer ring for the session, or fold straight to the count?
- Below the minimum size: a notice, or fall back to fewer rings by merging report into build?

## Done when

- Everything in the design system's "Verifying a UI change" passes, with the orbit added to `test/layout.test.tsx` and both demos.
- Screenshots at 130x36 and 170x45, sample and heavy demos, and one with `--light`.
- Unit tests for `orbit.ts`: a ring of radius r plots a closed loop; rings never touch; the angle is 30° at t = 0 and under 330° at any t; labels on one ring never overlap.
- README.md, `docs/guide/tui.md` and `docs/GLOSSARY.md` (orbit) are updated. ADR 0026 is marked Accepted.
