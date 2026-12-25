---
date: 2026-12-04
topics: ["tui"]
paths: ["src/tui/app.tsx", "src/tui/keys.ts", "src/tui/model.ts"]
amended_by: [10, 21, 27, 49]
---
# Drop modes from the TUI

## Status

"On the chat, keys always type into the input" is superseded by [ADR 0049](0049-leave-the-chat-input-to-scroll.md).

## Context

The TUI first had vim-style normal and insert modes, with `tab` cycling through the chat, the Inbox and the task panel. The user spends almost all their time typing to the orchestrator, so leaving and re-entering a mode was friction, and the mode indicator took space. Tab cycling felt jerky, and the task panel isn't visited often enough to deserve a stop.

What modes protected against was a decision made by a stray keystroke while typing.

## Decision

The TUI has no modes. On the chat, keys always type into the input. `tab` switches only between the chat and the Inbox. The Inbox opens reading, where `a` approves, `r` rejects, and `i` or `enter` starts a reply. You get into the task panel by clicking, and the arrows move between tasks. Decisions you can't undo never share keys with typing.

## Consequences

- Easier: you can always type to the orchestrator without thinking about state.
- Harder: every new view where keys act must keep the input unfocused. A view that mixes typing and single-key actions breaks this decision.
- Harder: `?` can only show the key list when the input is empty, or where keys don't type.
- Keys aren't customisable yet. When they are, they'll go in the personal config, not the team's.
