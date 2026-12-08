# Style guide

How the TUI lays out text. Ratchet has no scrollbars and no status line, so what sits on screen has to fit.

## One-line elements never wrap

A line that isn't prose stays on one line. That covers the header, the input's rule and its reply label, chips, list rows, footers, the Dashboard's rows, the task list's rows and the thread's header.

Give each one a width budget and a set way to shrink:

1. Truncate with `…`. A title is cut, never the ID or the status beside it.
2. Show `+N` for what doesn't fit. A station's second row and the Factory's done and dropped footers do this.
3. Drop the least important part. The input's rule drops tasks working first, then the adapter and model, then the context part. Tokens stay. The reply label is never cut. The thread header's two lines each get the chat column's width. Line 1 cuts the title, then drops the position, then the agent, then the tokens, before it cuts the stage. Its position and tokens sit at the right end, at least two spaces from the rest. Line 2 is cut with `…`. The rule's status gets the chat column less 4 columns, and less the reply label.

Set `wrapMode="none"` on these lines. A cut that has no `…` is a bug.

Numbers shorten too: `950`, `45k`, `1.2M`.

## Prose wraps

Orchestrator replies and message bodies wrap. A thread's dimmed lines (stage dividers, answered messages, tool calls, the key row) stay one line each, cut with `…`. So does what you type. So does the chat's fold line for a turn's tool calls.

## Things stay put

- Content changes size. The chrome around it doesn't.
- Keys you act on sit just above the input, not under the content.

## The test

`test/layout.test.tsx` renders the chat, Tasks tab, a thread, Factory, Dashboard and key list at 80, 100, 130 and 170 columns. The run is heavy: 26 tasks, long titles, full threads and tokens in the millions. It fails when a one-line element wraps or is cut without `…`.

Add a new view to that test when you build it.
