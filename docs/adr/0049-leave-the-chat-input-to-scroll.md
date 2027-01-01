---
date: 2026-12-23
topics: ["tui"]
paths: ["src/tui/app.tsx", "src/tui/model.ts", "src/tui/chat-view.tsx", "src/tui/input/draft.ts"]
amends: [8]
---
# Leave the chat input to scroll

## Status

Supersedes one part of [ADR 0008](0008-drop-modes-from-the-tui.md): "On the chat, keys always type into the input".

## Context

The chat couldn't be scrolled with `j` and `k`, because every letter typed. A long chat meant reaching for the mouse or for `ctrl+u` and `PgUp`, and some of those did nothing with a draft in the input. The Orbit tab already lets you leave its input with `esc`.

## Decision

On Chat, `esc` leaves the input and keeps the draft. `j` and `k` then scroll the chat, and `i`, `enter` or a click on the input goes back to typing. The input is what shows it: a faint rule, no cursor and a dim draft. There's no mode indicator and no new key hint.

Chat starts in the input, is back in it each time you come to the tab, and a new plan question puts you there. The rest of ADR 0008 stands. Decisions you can't undo still never share keys with typing: an open plan question's picker takes no keys while the input is left.

## Consequences

- Easier: reading back through the chat from the keyboard, with a draft in hand.
- Harder: letters don't type after an `esc`, so a stray one can leave you typing into nothing until you see the input is left.
- `esc` now also closes the `/` list first.
