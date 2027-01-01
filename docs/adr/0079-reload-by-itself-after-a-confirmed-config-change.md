---
date: 2026-12-30
topics: ["config", "checks", "orchestrator", "supervisor"]
paths: ["src/tasks/reload.ts", "src/tasks/git.ts", "src/tasks/results/checks.ts", "src/tasks/engine.ts", "src/tasks/results/hand-in.ts", "src/config/change.ts", "src/orchestrator/messages.ts", "src/runtime.ts", "src/tui/input/draft.ts"]
amends: [34, 36]
---

# Reload by itself after a confirmed config change

## Status

Changes part of [0034](0034-let-the-orchestrator-change-config-after-you-confirm.md): the line no longer sends the user to `/reload`. Changes part of [0036](0036-stop-checks-on-a-reload.md): this one reload waits for checks. A `/reload` the user types, and the reload after a merge changes Orbit's own source, still stop them.

## Context

The user said yes to a config change, then had to type `/reload` for it to count. The yes already said they want it.

A reload stops running checks, and the next Orbit runs them again. That's fine when the user asks for it now. One they didn't time could throw away most of a long test run.

## Decision

**After a yes to an `update_config` change that needs a reload, Orbit reloads by itself.** A hand edit, a `write_files` change and a change that needs no reload start none.

- **It waits 10 seconds after the last such yes.** Changes made close together, or while it still waits, share one reload.
- **It waits for check sets, not single commands.** A set is one `run_checks` call's commands, or all the checks one hand-in gets, with their reruns, base runs and proof. Stopping between two commands would run the first again.
- **A set that has started a command runs to its end. One that hasn't is held.** It takes no slot, so it can't block a started one, and a steady stream of checks can't put the reload off. The next Orbit runs it.
- **A `run_checks` that passed is handed on.** The reload starts as the set ends, so without this the worker's hand-in would run the same checks again. The next Orbit reuses it while no file has changed and the config still names the same checks.
- **So is one whose result no call has had, passed or failed.** An agent with a short tool limit calls again for the same run, and the run can end between two calls. Its next call gets the result. A failed one never stands for the checks at a hand-in.
- **It waits for the user too**, as the other automatic reload does: an empty input, unchanged for 10 seconds, and no open editor. No check is held for that, so an unsent message never stops checks.
- **It doesn't wait for agent turns** under a supervisor.
- **The chat gets one line**, with the tasks whose checks it waits for. The orchestrator's turn gets the same one.
- **`/reload` goes at once** and stops checks. **`/restart` takes over**, lets held checks go and applies the change. Cancelling it owes the reload again.

What's owed is kept in memory. Any new start reads the config from disk.

## Alternatives rejected

- **Reload at once.** It would stop running checks on a yes that said nothing about them.
- **Wait for one command, not the set.** A set of a build and a test run would build twice.
- **Wait for checks without holding new ones.** With one slot and several tasks, there may never be a gap.
- **Watch the config files.** A half-finished hand edit would reload Orbit.
- **Read every setting live.** Each one is a change of its own, and many are read once for good reason.

## Consequences

- Easier: a yes is the last thing the user does.
- Harder: with a slow check running, the change counts only once that set ends. `checks.timeoutMinutes` limits each command, so it does end.
- Harder: with `workers.maxAcrossRepos` set, a started set's next command waits its turn behind other Orbits' checks. This Orbit can't hold those, so the reload waits for them too.
- Unchanged: any other reload forgets the result of a `run_checks`, so the hand-in after it runs the checks again.
- Other open Orbits don't reload after a change to the personal file.
- With no supervisor, held checks are let go once the reload starts, because it then waits for the turns and tasks they're part of.
