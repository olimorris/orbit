---
date: 2026-12-09
topics: ["tui"]
paths: ["src/tui/rail-choice.ts", "src/tui/rail.tsx", "src/tui/app.tsx", "src/tui/model.ts"]
amends: [8, 10]
amended_by: [22]
---
# Replace the Factory and Dashboard with the rail

## Context

The chat had a panel with two views of the same tasks: the Factory, which drew each stage as a station with tasks as chips, and the Dashboard, a table. The Tasks tab had a third list. Each answered a different part of "what is going on". None put the tasks that need you first in every place, and a user had to switch views with `v` to find one. The panel was 40 columns, and the chips cut IDs and said nothing about what a task wanted.

## Decision

- One list, the **rail**, replaces the Factory, the Dashboard and the Tasks tab's list. It is the same beside the chat and beside a thread.
- Groups: Needs you, Running, Queued, Done. The groups come from the model's `taskGroups()`.
- Each row is the mark, the ID, the title and a five-cell **track**, one cell per stage.
- A task that needs you gets a second dim line saying what it wants, and a queued task one saying what it waits on. The second lines show only at 36 columns.
- The rail is 36 columns from 120 columns wide, 28 from 90, and gone below. Under 90 the chat is full width and `j`/`k` move between threads. The strip that replaces the rail there comes later.
- Needs you is never capped. Running shows 6 and Queued 2, then `+ N more`. Done is folded to its count.
- The `view` state, `toggleView` and the `v` key go. `v` is free for a later use.

## Consequences

- Easier: one place shows every task, what needs you is loudest, and the rail takes the least space by default.
- Easier: the Tasks tab and the chat share one component and one set of tests.
- Harder: the lifecycle as a picture is gone. The track shows one task's stage, not how many tasks sit in each.
- Harder: a long Needs you group pushes the groups below it out of sight until the list scrolls.
- ADR 0009 and older ADRs that name the Factory or the Dashboard are left as written.
