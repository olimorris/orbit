---
date: 2026-12-28
topics: ["checks", "supervisor", "config"]
paths: ["src/tasks/places.ts", "src/tasks/engine.ts", "src/tasks/queue.ts", "src/tasks/git.ts", "src/runtime.ts"]
amends: [2, 23]
amended_by: [62]
---

# Share worker places and check slots through numbered files

## Context

Each Orbit counts only its own workers and checks. A user with several open, one for each repo, gets the sum of them all, and the machine is overloaded.

The Orbits need one count between them. Any of them can be killed at any moment, and a reload replaces the process that does the counting ([0019](0019-keep-agents-in-a-supervisor-across-a-reload.md)). There's no database and no background service to ask.

## Decision

`workers.maxAcrossRepos`, in the personal `config.json` only, caps the tasks worked on at once across every open Orbit. With it set, check slots are shared too. Unset, Orbit neither reads nor writes any shared state.

### Where it lives

In `~/.config/orbit/places/`, as one small JSON file. It has an entry for each open Orbit: its repo, its processes, the tasks and checks that hold a place, and its spots in line.

Each change is a new file, numbered one above the last. The highest number is the state. An Orbit writes the whole file under a temp name, then hard links it to the next number. The link fails if that number is taken, so the Orbit reads the new state and decides again. It then reads the state back to check its change is there, because an Orbit that slept may have used a number the others had already cleared away. The last 10 files are kept.

So there's no lock. An Orbit killed part way through a write leaves only a temp file, which nobody reads and a later write removes.

### Claiming a place and giving it back

- A task takes a place as it takes its worker slot, and gives it back with the slot. The Orbit's own `workers.max` is checked first.
- A check takes a slot while fewer than its own Orbit's `checks.concurrency` are running anywhere.
- With no room, the Orbit joins a line. Tickets give the order, not clocks. An Orbit has one spot for workers, and goes to the back once it's served. Each check has its own spot.
- A place goes to a spot only if every spot ahead could still take one after it. So an Orbit with a lower limit isn't passed for ever by those with a higher one.
- An Orbit with nothing to start leaves the line.
- Nobody is told when a place frees up. A waiting queue looks every second, and a waiting check every half second.
- A task that's already running takes a place whatever the limit: one whose session outlived a reload, or a stopped one whose worker changed files after the user's message.

### Spotting a dead Orbit

Each entry names two processes, by pid and start time, so a reused pid isn't mistaken for the Orbit. Start times come from `/proc` on Linux, with the boot ID, and from `ps` on macOS.

- The **owner** is the supervisor, or the Orbit itself without one. Once it's gone, the whole entry goes.
- The **runner** is the reloadable part. While only it is gone, tasks keep their places, but its checks and its spots in line don't count.

If a start time can't be read, the process counts as alive while its pid is in use.

### What a reload keeps

The tasks' places and the Orbit's spot in line for a worker. Check slots and spots in the check line go back, as a reload stops every check ([0036](0036-stop-checks-on-a-reload.md)). Once the new engine has restored its tasks and filled its workers, it gives back the place of every task that isn't running.

A quit and a `/restart` give everything back. So does a reload after the setting is taken out, as the new Orbit wouldn't look at the shared state.

## ADRs this changes

- [0002](0002-keep-all-state-in-plain-files.md): this state is outside `.orbit/`. It's still plain files.
- [0023](0023-orbit-owns-every-check-run.md): with the setting on, the pool of check slots is shared by every open Orbit, not only by one Orbit's tasks. The rest stands.

## Alternatives rejected

- **A lock file.** An Orbit killed while it holds the lock leaves it behind. Two others that both clear it away can then both think they have it.
- **`flock` through `bun:ffi`.** The system releases it when a process dies, but Bun calls its FFI experimental, and the library's name differs between systems.
- **SQLite.** It's built into Bun, but 0002 rules out a database.
- **A shared background process.** Something has to start it, restart it and update it.
- **Holding the places in the supervisor.** It keeps no task logic (0019), and there's one for each repo anyway.

## Consequences

- Easier: load stays bounded however many repos are open, and a crash needs no tidying up.
- Harder: a freed place can sit idle for about a second before another repo takes it.
- Harder: an Orbit that's open but hung keeps its places and its spot in line until it's killed.
- Each Orbit reads the setting at start. One that hasn't reloaded since it was set isn't counted.
- If the folder can't be written, no task or check starts, and the chat says why.
- The home folder must support hard links, as every usual macOS and Linux filesystem does.
- Not covered: spec agents, helpers, a merge's worker, `orbit run`, and what an agent runs in its own shell.
