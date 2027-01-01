---
date: 2026-12-28
topics: ["checks", "config"]
paths: ["src/machine.ts", "src/tasks/engine.ts", "src/tasks/queue.ts", "src/tasks/git.ts", "src/tasks/results/checks.ts", "src/runtime.ts"]
amends: [23]
---

# Hold new work while the machine is short of CPU or memory

## Context

`workers.max`, `workers.maxAcrossRepos` and `checks.concurrency` are fixed numbers. They can't tell a quiet machine from one that's already swamped by a build, a browser or another agent. Work that starts then makes everything slower, and a check can run out of time.

Orbit can read the machine before it starts something. The readings must be cheap, work on macOS and Linux, and never stop work if they're wrong.

## Decision

`holdWhenBusy`, in the personal `config.json` only, is off by default. With it on, Orbit reads the machine every 3 seconds and holds new work while it's short:

- **Low memory** holds queued tasks and checks.
- **High CPU** holds only checks. A worker mostly waits on its model, so a task that starts adds little CPU. A check is what uses it.

Work that's already running is never paused, stopped or slowed. The fixed limits stay as the ceiling. Off, Orbit reads nothing and starts no timer.

### Readings

They're in `src/machine.ts`, which knows nothing about tasks or checks.

| | macOS | Linux |
| --- | --- | --- |
| CPU | Busy share between two `os.cpus()` snapshots | The same |
| Memory | `sysctl -n kern.memorystatus_vm_pressure_level`: 1 is normal, 2 warn, 4 critical | `some avg10` in `/proc/pressure/memory`. Without it, `MemAvailable` over `MemTotal` in `/proc/meminfo` |

### Values

They're constants in `src/machine.ts`. They're a starting point and haven't been tuned.

| | Holds | Has room again |
| --- | --- | --- |
| CPU, averaged over 15 seconds | 90% busy or more | 70% or less |
| macOS memory | Level 2 or more for 15 seconds | Level 1 for 30 seconds |
| Linux memory pressure | 10 or more for 15 seconds | 2 or less for 30 seconds |
| Linux memory available | Under 10% for 15 seconds | Over 20% for 30 seconds |

The gap between the two columns stops work from starting and being held in turn. Just after a start or a reload, Orbit judges by the readings it has. With none yet, there's room.

A reading that fails, or takes over 2 seconds, counts as room and is logged once. CPU and memory are judged apart, so one still counts when the other can't be read.

### Holding

- **A task** stays queued, and is asked about memory before it asks for a shared place ([0060](0060-share-worker-places-and-check-slots-through-numbered-files.md)). So it holds no worker slot, no place and no spot in line.
- **A check** waits with its slot, so checks stay in order. `checks.minutes` starts after the wait.
- **The note** on the task says `Waiting for memory.` or `Waiting for CPU.`, and the rail shows it. A task that's waiting on the user keeps its own note.

### The forced start

After 5 minutes of holding, one thing starts anyway. A machine that's always busy, or a reading that's wrong, then slows Orbit down but never stops it.

- One queued task starts, and the next waits up to 5 minutes from then.
- Each check waits 5 minutes at most.
- Each one is logged as `forced_start`.

## ADRs this changes

- [0023](0023-orbit-owns-every-check-run.md): with the setting on, a check that has its slot can still wait, and its timer starts after that wait. The rest stands.

## Alternatives rejected

- **`os.freemem()`.** On a Mac with 16 GB it said 0.1 GB was free while the kernel said 77% was available. macOS fills spare memory with caches.
- **Load average.** It lags by minutes, so it would hold work long after a spike ended.
- **Hold tasks for CPU too.** Checks alone can keep the CPU busy, so the workers would sit idle for no gain.
- **Pause work that's running.** An agent stopped mid-turn can time out, and a paused check keeps its memory.
- **A setting for each value.** Nobody can pick them well yet. They can be added once the defaults have been used.

## Consequences

- Easier: Orbit gives way to whatever else the machine is doing.
- Harder: checks add to the CPU reading themselves. After a check that used every core, the next one can wait a few seconds for the average to fall.
- Harder: a machine that's always over 90% busy adds up to 5 minutes to each check.
- Each open Orbit judges the machine for itself. They don't agree on who starts first when room returns, so several can start work at once.
- A task that was working with no live session is queued again after a restart. It counts as new work, so low memory can hold it.
- Not covered: spec agents, helpers, a merge's worker, `orbit run`, and what an agent runs in its own shell. The shared limit doesn't cover them either.
- Not read: a memory limit set on a Linux container. The readings are the whole machine's.
- The macOS level has only been seen at 1. Nobody has confirmed yet that it reaches 2 when a Mac slows down.
