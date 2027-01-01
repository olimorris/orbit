---
date: 2027-01-01
topics: ["orchestrator", "permissions"]
paths: ["src/tasks/saved-prompt-times.ts", "src/tasks/saved-prompts.ts", "src/orchestrator/saved-prompt-runs.ts", "src/runtime.ts", "prompts/orchestrator.md"]
---

# Start a saved prompt at its set time from Orbit's code

## Context

The user wants a saved prompt to run at a time, such as every Monday at 9am, without typing `/run`. Something has to watch the clock, and it has to hold across a reload, a restart, a crash and a machine that sleeps.

[0087](0087-let-the-yes-to-a-saved-prompt-cover-the-tasks-its-runs.md) already lets a run create tasks without asking. So a run that starts twice, or at a time nobody agreed to, costs real work.

## Decision

**Orbit's code watches the clock and starts the run.** The orchestrator turns the user's words into a time and proposes it. It never keeps time itself.

**Only the user's yes sets, changes or removes a time.** The plan question names the prompt and says the time in plain words.

**A set time is once, or one time of day on one or more days of the week.** It's wall-clock time on this machine. A saved prompt has one at most.

**The start is recorded before the run is handed on.** The record is in the saved prompt's own file. A crash in between loses that run, and never starts it twice.

**Missed times add up to one run.** It starts when Orbit is next running. A repeating prompt then carries on from its next future time.

**The run is the one `/run` starts, with its rules.** Where those refuse it, or the prompt is paused, the chat says why and that time is used.

## Alternatives rejected

- **Let the orchestrator keep time.** Agents differ in what they can do in the background, a session can end or be replaced, and a model decides whether it happens.
- **Use cron or launchd.** It would start Orbit with nobody there, needs its own setup on each system, and leaves state outside the repo's plain files.
- **One timer set for the next run.** It stops while the machine sleeps.
- **Record the start after handing the run on.** A crash in between would run it again.
- **Run once for each time missed.** After a week away, the same prompt would run several times over the same code.
- **Take cron expressions.** They allow far more than people ask for, and a wrong one is hard to spot in a question.

## Consequences

- Easier: routine work starts with nobody typing, in the TUI and with `orbit serve`.
- Harder: nothing runs while Orbit is closed, so a run can be late.
- A machine that moves to another time zone keeps the same time of day there.
- Any new way to start a saved prompt by itself must also record its start first.
