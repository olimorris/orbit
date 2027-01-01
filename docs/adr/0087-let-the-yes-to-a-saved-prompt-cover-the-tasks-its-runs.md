---
date: 2027-01-01
topics: ["orchestrator", "permissions"]
paths: ["src/tasks/saved-prompts.ts", "src/orchestrator/saved-prompt-runs.ts", "src/orchestrator/messages.ts", "src/mcp/server.ts", "src/helpers/helpers.ts", "prompts/orchestrator.md"]
---

# Let the yes to a saved prompt cover the tasks its runs create

## Context

The user repeats some prompts, such as "run `worthwhile-tests` over the test suite and fix what's weak". They want to save one and start it with a word. Later, Orbit will start one by itself, at a set time or after a number of merged PRs.

What to build is the user's call, so the orchestrator asks before it creates a task nobody agreed. With a saved prompt that question would come on every run. Once a run starts by itself, nobody may be there to answer it.

## Decision

**The user's yes to a saved prompt covers the tasks its runs create.** The orchestrator creates them without asking first. This holds only for a saved prompt's run. For everything else, what to build stays the user's call.

**The yes is to the exact text.** The orchestrator proposes, and Orbit shows the name, the full prompt and the skills in a plan question. Only a yes writes, at every autonomy level. This follows `update_config` ([0034](0034-let-the-orchestrator-change-config-after-you-confirm.md)) and model picks ([0080](0080-change-a-tasks-model-in-the-chat-only-on-the-users-yes.md)). Changing, pausing, unpausing and deleting one ask too. Deleting one ends what its yes covers.

**The yes covers creating a task and nothing after it.** Each task gets the same spec approval, review and merge handling as any other. No autonomy or merge code knows about saved prompts.

**Each task says which run created it.** The orchestrator names the saved prompt on `start_helper` and `create_task`. Orbit checks that it exists and has been run, and saves the run on the task.

**A saved prompt has one run at a time.** It can't start again while its last run has a turn, a helper or an open task.

## Alternatives rejected

- **Ask before each run's tasks.** It asks again about work the user has asked for, and a run that starts by itself would stop there.
- **Skip spec approval for a run's tasks as well.** The user agreed to the prompt, not to each change it leads to. Autonomy already sets who approves a spec.
- **Work out a task's run from timing.** Other turns can come between `/run` and the helper's result, so a task the user asked for meanwhile would count as the run's.
- **Save that a run has ended.** A crash could leave it marked as going for good. Orbit looks at the turns, helpers and tasks instead.
- **Keep saved prompts in config.** They would then be shared through git, and a teammate's commit would stand in for the user's yes.

## Consequences

- Easier: one line starts work the user has already agreed to, and a trigger can start it later.
- Harder: a vague saved prompt can create more tasks than the user expected. The question says that runs create tasks without asking.
- An open task holds up the next run until it's done or dropped.

**Still open:**

- **Code can't check that a task is what the prompt asked for.** The orchestrator could name a saved prompt on an unrelated task. The spec approval and the merge gate still apply to it.
- **A saved prompt's file can be edited by hand.** Orbit runs what the file says, with no new question.
