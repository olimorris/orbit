---
date: 2026-12-28
topics: ["checks", "config"]
paths: ["src/machine.ts", "src/tasks/places.ts", "src/tasks/engine.ts", "src/tasks/queue.ts", "src/runtime.ts"]
amends: [60]
---

# Go past the worker limits while the machine is quiet

## Context

`workers.max` and `workers.maxAcrossRepos` are set for a machine with other things to do. Overnight, or while the user only reads, tasks wait in the queue with the machine near idle.

[0061](0061-hold-new-work-while-the-machine-is-short-of-cpu-or-memory.md) reads the machine to hold work back. The same readings can say when there's room for more. The risk is several Orbits seeing the same room and all taking it.

## Decision

`workers.maxWhenQuiet`, in the personal `config.json` only, is a ceiling on tasks across every open Orbit. While the machine is quiet, a task that only `workers.max` or `workers.maxAcrossRepos` holds back may start as an **extra**. It's unset by default. Then Orbit takes no reading for it, and uses the shared places as before.

- A task that fits the normal limits starts as it always did. The ceiling never holds one back.
- The ceiling counts every open Orbit even with `workers.maxAcrossRepos` unset, because they all share one machine.
- Every other rule stands: `after`, owned paths, order, budgets and halt.
- A task whose model has a usage limit on record isn't started as an extra, even if the user retried it. The next one in order is tried. The model is the one for the stage it would start at, such as research, and not a later stage's.

Once started, an extra is a task like any other. It counts towards the normal limits and isn't stopped, paused or slowed when the machine gets busy. Nothing new starts until the count is back under those limits, or the machine is quiet again.

### Quiet

`Machine.quiet()` in `src/machine.ts` says so when every reading for 60 seconds showed clear room in both CPU and memory. The setting is independent of `holdWhenBusy`, and both use one `Machine`.

| | Held work may start (0061) | Quiet |
| --- | --- | --- |
| CPU, averaged over 15 seconds | 70% or less, once | 50% or less |
| macOS memory | Level 1 for 30 seconds | Level 1, and 40% or more available |
| Linux memory pressure | 2 or less for 30 seconds | 2 or less, and 40% or more available |
| Linux memory available | Over 20% for 30 seconds | 40% or more |
| For how long | As above | 60 seconds, every reading |

Why these:

- **50% CPU.** A check can use every core, so half of them free leaves room for one more task without crowding what's there.
- **40% memory.** The pressure level and Linux's pressure stay normal until memory has nearly run out, so they can't show clear room. 40% of 16 GB is 6.4 GB, which holds an agent and its tests. It's twice the mark in 0061.
- **60 seconds.** Agents work in bursts. The gap between two of them is often shorter than that.

They're starting values and haven't been tuned.

The percentage available comes with the memory reading 0061 already takes: `kern.memorystatus_level` in the same `sysctl` call, and `/proc/meminfo` beside the pressure file. If only the percentage can't be read, 0061 works as before and the machine is never quiet. Any other failed reading ends quiet too, and so does a gap of over 15 seconds between readings, as after a sleep. `orbit doctor` warns when the setting is on and a reading isn't available.

### One at a time

After any task starts in any open Orbit, no extra starts anywhere for 2 minutes (`START_GAP_MS`). A new task's load takes a while to show, and until then the readings are wrong for everyone. A normal start counts for the same reason. So does a stopped task that goes back to work after the user's message.

Each Orbit's entry in the shared places holds the time of its last start, `lastStart`. It's by the system clock, as processes share no other. A reload keeps it.

### The claim

`Places.takeExtra` checks these and takes the place in one numbered change to the file ([0060](0060-share-worker-places-and-check-slots-through-numbered-files.md)), so two Orbits can't both take the same room:

1. Fewer than the ceiling hold a place, across every open Orbit.
2. The last start was over 2 minutes ago.
3. No other Orbit is in line for a normal place it would use up.

An extra never stands in line. Its Orbit's own spot stays where it was, and goes when none of its tasks could use a normal place.

While a task could be an extra, the queue looks after each reading, and starts the queue once the machine is quiet and the first three hold. The forced start in 0061 is for held work only, so it never starts an extra.

### With only this setting

- Places are counted, and nothing stands in line for a worker.
- Checks don't share slots. `checks.concurrency` means what it did, for each Orbit.
- A folder that can't be read or written stops extras. Normal tasks start anyway.

## ADRs this changes

- 0060 says Orbit neither reads nor writes shared state with `workers.maxAcrossRepos` unset. It now does with `workers.maxWhenQuiet` set as well. The rest stands.

## Alternatives rejected

- **A ceiling for each repo.** Two Orbits would each see the same room and both fill it.
- **Raise `workers.max` with the readings.** One number would then mean two things, and a note couldn't say why a task waits.
- **Stop extras when the machine gets busy.** It throws away paid work, and an agent stopped mid-turn can time out.
- **More checks at once too.** A check is what fills the CPU, so a quiet machine would soon stop being one.
- **Start several at once.** All of them would go by readings that show none of them.

## Consequences

- Easier: a quiet machine gets through the queue faster, with the normal limits left as they were.
- Harder: more workers use up a model's limits faster.
- An extra can start while another Orbit waits for a normal place, if none is free. The count then has further to fall before that Orbit's turn. On a quiet machine, that Orbit can start an extra too.
- Normal tasks can take the count past the ceiling. No extra starts until it's below it again.
- Each Orbit reads the setting at start. One that hasn't reloaded isn't counted, unless it shares places already, and its starts don't begin the 2 minutes.
- A place that couldn't be saved is missed by the others until the next try, a second later.
- Not covered: spec agents, helpers, a merge's worker and `orbit run`. Their load still shows in the readings.
