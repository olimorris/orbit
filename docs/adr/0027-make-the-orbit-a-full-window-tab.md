---
date: 2026-12-13
topics: ["tui"]
paths: ["src/tui/orbit.tsx", "src/tui/app.tsx", "src/tui/model.ts"]
amends: [8, 26]
---
# Make the orbit a full-window tab

## Status

Supersedes the part of [ADR 0026](0026-bring-the-lifecycle-back-as-the-orbit.md) that says the orbit is one key away and opens over the main pane with the rail staying. The rest of 0026 stands.

## Context

ADR 0026 opened the orbit over the main pane, with the header, the rail and the input around it. The rail took the width the rings needed, and the model name under the `◉` repeated what the header already says. The orbit is a place you go to, not a pop-up, so it should be a tab.

## Decision

- **Orbit** is the third tab: Chat, Tasks, Orbit. `tab` cycles through them in that order. `l` still jumps to it, from the Chat rail, Tasks and the narrow list. A click on the tab opens it.
- It takes the whole window below the header. There is no rail and no strip. The input stays at the bottom.
- The input on the Orbit tab talks to the orchestrator, as on Chat. It never replies to the selected task. The reply shows in Chat.
- The centre is `◉` alone. The bottom is a card for the selected task: its ID and title, then `stage · step · time`, then what it needs from you if it's `◆` or `■`, in the ask's colour. The counts line sits under the card.
- The keys on the tab start on the orbit: `j`/`k` move, `enter` opens the thread, `i` types, `l` goes back to the tab you came from and `esc` goes to Chat. `esc` in the input goes back to the orbit keys.

## Consequences

- Easier: the rings get the full width, and a task's card has room to say what it needs.
- Easier: Chat's input and the orbit's are the same, so there's one way to talk to the orchestrator.
- Harder: you can't send to a task from the orbit. Open its thread first.
- Harder: `tab` from Tasks now goes to Orbit, not Chat. `esc` on Tasks still goes to Chat.
