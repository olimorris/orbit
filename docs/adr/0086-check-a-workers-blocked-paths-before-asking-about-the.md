---
date: 2027-01-01
topics: ["agents", "permissions"]
paths: ["src/tasks/engine.ts", "src/tasks/results/stage-tools.ts", "src/sandbox/linux/placeholders.ts", "src/acp/session.ts", "prompts/worker.md"]
amends: [77]
---

# Check a worker's blocked paths before asking about the sandbox

## Status

Changes two parts of [0077](0077-ask-to-turn-off-the-sandbox-when-it-stops-a-worker.md): when a worker's `stoppedBySandbox` leads to the question, and the order the question says things in. The rest stands: who can answer, what a yes and a no do, and asking once per repo.

## Context

On Linux the sandbox mounts each owned path, so some owned paths don't let a worker do its job. A new folder owned by its bare name becomes an empty file. A file owned by its full name can't be replaced. Workers were told to report these with `stoppedBySandbox`, and Orbit didn't check. It asked the user to turn off a real protection when one more owned path would have fixed the task.

The question also opened with what the sandbox had refused. On Linux that's only ever a site, because nothing there reports a refused write. So a task stopped by a folder seemed to be stopped by `api.github.com`.

An empty file where a path should be proves nothing alone. Every new file a worker hasn't written yet has one.

## Decision

**A worker names the paths it couldn't make, write or replace, and Orbit's code checks them before it asks.** `report_blocked` has a field for them, `paths`. Orbit never looks for a path in the reason's text.

- **Code works out what's wrong,** from everything the worker's session may edit and what's in the worktree, while the session is still open.
- **When owned paths explain every path named, the task stops as an ordinary block.** The message names each path, what's wrong and what to own. It says nothing about turning the sandbox off. `stoppedBySandbox` makes no difference then.
- **Otherwise `stoppedBySandbox` counts as it did.** That's so when no path is named, when nothing is wrong with one, or when no owned path could fix one: it's outside the repo, the sandbox never opens it, or it's a file at the top of the repo that has to be replaced.

**The question gives the worker's reason before what was refused.** The reason is still the worker's word. What the sandbox refused is still fact, but the question says it may not be why the worker stopped.

## Alternatives rejected

- **Look for empty files in the worktree, with no field.** Each new file not written yet would count as a cause.
- **Read the path from the reason's text.** 0077 rules that out, and a worker names paths in passing.
- **Trust `stoppedBySandbox` and mention the path in the question.** The user would still be asked to give up a protection for something an owned path fixes.
- **Add the owned path and carry on.** What a task owns is the orchestrator's decision, and it's recorded with a reason.
- **Block when only some of the paths can be fixed.** The task would stop again at the rest.

## Consequences

- Easier: the orchestrator can fix these with `add_owned_paths` and `send_back`, and the sandbox stays on.
- Harder: a worker that names no path still gets the question, so its instructions have to say when to name one.
- Harder: `ownedPathFix` has to agree with what `openOwned` opens. A change to one has to be checked against the other.
- Must stay true: the check runs before the worker's session closes.
