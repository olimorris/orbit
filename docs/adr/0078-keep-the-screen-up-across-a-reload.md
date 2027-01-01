---
date: 2026-12-30
topics: ["supervisor", "tui"]
paths: ["src/supervisor/screen.ts", "src/supervisor/main.ts", "src/tui/handover.ts", "src/tui/run.tsx", "src/cli.ts", "src/tui/input/draft.ts", "src/tui/thread/thread-view.tsx"]
amends: [19]
---

# Keep the screen up across a reload

## Status

Changes part of [0019](0019-keep-agents-in-a-supervisor-across-a-reload.md). There, `ctrl+c` while the reloadable part is down quits Orbit. Now it goes to the new one. Everything else in 0019 stands.

## Context

A reload kept the agents but not the screen. The old Orbit left the alternate screen as it closed, so the shell showed. The new one entered it again, which cleared it, and drew nothing until its state had loaded. Then its first frames moved: default colours, the Chat tab, the end of the chat.

The old process has to be gone before the new one connects, so neither can cover the gap. The supervisor is the only part that's there throughout. It can also be older than the child it starts, because a reload doesn't replace it.

## Decision

**The old Orbit stops with its screen still up, and the new one draws over it.**

- The old one stops reading keys, saves where you are and its last picture, stops its work and sends `screen.left`. The supervisor then kills it outright. A process that exits by itself has Bun turn the terminal's echo back on.
- The new one takes over the alternate screen without entering it again. It holds the old picture over its own frames until those stop getting nearer to it, for 2 seconds at most. Then it reads the keys that waited in the terminal.

**The supervisor puts the terminal back whenever no Orbit is there to do it.** That's a failed start, a signal during the swap, a killed child and exit code 76. It prints a failed start's error after that, in a normal terminal. It knows nothing of what was on screen.

**The two agree through the environment.** `ORBIT_SCREEN=keeps` says the supervisor can look after a screen. `kept` says one is up, and `ORBIT_TTY` then holds the terminal's settings from before Orbit. Without them, the reload goes as it did before, and still comes back to the same place. The protocol number stays the same.

**Where you are is saved in `.orbit/state/view.json`.** Every start reads it once and removes it, and only a reload uses it. It holds no message ID, because an open ask is posted again with a new one.

## Alternatives rejected

- **The supervisor draws the last picture.** It would need OpenTUI, which only a full restart could then change.
- **Start the new Orbit before the old one has gone.** Two clients at once is what 0019 rules out, and two processes would read the same keys.
- **Leave the alternate screen and draw faster.** The shell still shows for as long as a start takes.
- **Show the new frames as they come.** The colours, layout and scroll position settle over several frames, so you'd see them move.

## Consequences

- Easier: a reload looks like a pause of a second or two. Keys typed in it arrive in order.
- Harder: `ctrl+c` during the swap no longer quits. The new Orbit gets it and asks first, as usual. If new code hangs as it starts, close the terminal or stop the `orbit` process.
- Harder: the old Orbit gets no exit handlers. Anything that must happen as it ends goes before `screen.left`, in `handOver` (`src/tui/run.tsx`).
- After an update, the first reload still shows the swap, until `/restart` loads the new supervisor.
- `src/supervisor/screen.ts` imports only Node's file calls. What it writes undoes the modes OpenTUI turns on, so check it when OpenTUI is upgraded.
