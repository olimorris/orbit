---
date: 2026-12-30
topics: ["agents", "permissions", "checks", "config"]
paths: ["src/tasks/engine.ts", "src/tasks/results/hand-in.ts", "src/tasks/moves.ts", "src/tasks/results/stage-tools.ts", "src/config/change.ts", "src/guard/commands.ts", "src/sandbox/refusals.ts", "src/runtime.ts", "prompts/worker.md"]
amends: [75]
amended_by: [86]
---

# Ask to turn off the sandbox when it stops a worker

## Status

Changes part of [0075](0075-run-workers-and-orbits-checks-inside-the-sandbox.md). There, a failure named `reposWithoutWorkerSandbox` and left the user to edit it and run `/reload`. That's still so for a message that isn't this question. Everything else in 0075 stands, and nothing that fails inside is run again outside without the user's yes.

## Context

Some repos can't be built inside the sandbox. Their tests need Docker, a browser or a folder no task owns. The first task there stops, and the user had to find a setting, edit a file outside the repo, reload and retry.

The sandbox holds what a worker and its scripts can do. So whatever makes it easy to turn off must not be something they can use.

## Decision

**When the sandbox stops a task at build, Orbit asks the user whether to turn it off for this repo's workers.** The question takes the place of the message the task would have had. There are two ways to it, and in both the sandbox was on for that work:

- **The worker says so.** `report_blocked` has a field for it, `stoppedBySandbox`. Orbit never works it out from the reason's text.
- **The checks still fail, and Orbit saw the sandbox refuse the failing run something.** A guess from the output, such as `Operation not permitted`, isn't enough. The normal fix rounds come first.

**The question says which it is.** What macOS or `srt` reported is stated as fact. The rest is "The worker says".

**Only the user can answer.**

- It goes straight to them at every autonomy level, `hands-off` included.
- No MCP tool answers it. The orchestrator can still move the task, which closes the question with no answer and changes no setting.
- The command guard refuses an agent's `orbit decide` on it, and any `orbit decide` without another message's whole ID straight after it. An agent may still answer one in a test repo inside its own temp folder, because live tests need that.

**On a yes, Orbit's code adds the repo to `reposWithoutWorkerSandbox` in the personal config.** It adds the one entry and leaves every other character as it was. It goes through a symlink. If the write fails, the user is told why and the question stays.

**It counts at once, for new sessions and checks.** A blocked worker gets another turn in a new session, outside the sandbox. A checks stop runs its checks again. Neither uses a fix round, and the worktree keeps its changes. A worker that's already running keeps its sandbox until its next session.

**It asks once per repo.** While it's open, or after a no, other tasks get their usual message. A no is saved in `.orbit/state/sandbox-kept.json` and doesn't run out. The user can still edit the setting.

## Alternatives rejected

- **Let the orchestrator propose it with `update_config`.** It would be a model's judgement, it isn't there at the moment the task stops, and the change would wait for a reload.
- **Read the reason's text for the word "sandbox".** A worker that mentions it in passing would set off the question.
- **Ask at the first refusal.** Programs are refused things they don't need, and a worker can often fix the cause, such as a wrong path.
- **Turn it off for this one task.** The next task would stop at the same place. The setting is per repo, and so is the reason.
- **Turn it off for reviewers too.** They don't run the build.
- **Remember a no for each task, or for some days.** The user would be asked the same thing again and again.

## Consequences

- Easier: a repo that can't be built inside the sandbox needs one key, and the task carries on.
- Harder: a worker that's wrong, or was misled by something it read, can make Orbit ask. A yes then removes a real protection. That's why the question says what is only the worker's word.
- Harder: after a no, the way back is to edit the setting by hand.

**Still open:**

- **The guard reads the command line.** A script that runs `orbit decide`, or one that talks to Orbit's socket itself, gets past it. Inside the sandbox, a worker's script can't open `.orbit/`, so it can't reach that socket. An agent outside the sandbox has only the guard.
- **Linux.** There's no sandbox for workers there, so nothing asks.
