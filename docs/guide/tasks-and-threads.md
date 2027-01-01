# Tasks and threads

Every task has a thread. Open one to see where the task is, answer what it asks and tell it what to change.

`tab` takes you to the Tasks tab. It groups your tasks under Needs you, Running, Queued and Done. Running [helpers](chat.md#helpers) are in the list too, under Helpers. Done tasks start folded. `ctrl+g` or a click on the Done heading shows them, even while you're typing. The task that finished last is at the top.

## Reading a thread

The top of a thread has the task's ID and title, then its stages. Once there's a PR, its number follows the ID, such as `T259 (#441)`. Click it to open the PR.

Below that, each stage is a section, such as `── build · round 2 ───── 22:09 ──`. A section holds the specs, build summaries and reviews handed in there, and what you and the agents said. Lines that are new since you last looked have a yellow bar beside them.

If a worker found problems outside its task, they're listed under its build summary as `Found outside this task, not fixed`, each with its file. A later summary lists only new ones. [Issues found along the way](autonomy.md#issues-found-along-the-way) says what happens to them.

- **While a task is being worked**, its thread ends with the agent, the round and the time on this stage: `▸ claude (opus-5.6) · round 1 · 2m51s`.
- **Threads open quiet.** `f` switches to full, which adds tool calls and progress lines. It also brings back the earlier rounds, which quiet hides while a message waits on you. [`tui.threads`](configuration.md#settings) sets which one you start with.
- **To scroll**, use `ctrl+d` and `ctrl+u`, page up and page down, or `home` and `end`.

A finished task's thread ends with its outcome and the path it took:

```
✓ Merged by Orbit: the merge gate passed.  12:40
spec → build → review ✗ → build → review ✓ → merge
↗ src/merge/forge.ts:186: stateChecks ignores the failed flag whenever …
```

Under the path is why the task went back to build, a line for each time. Click a line that starts with `↗` to open the review that sent it back.

### Opening a long item

Briefs, specs, build summaries and reviews show their first three lines, then `▸ 12 more lines`. Click one to open or close it.

From the keyboard, press `space`. A `›` marks the newest item, and these keys then work on the items:

| Key | What it does |
| --- | --- |
| `↑`/`↓` or `j`/`k` | Move to another item |
| `space` | Open or close the marked item |
| `esc` | Clear the mark. What you opened stays open |

To go straight to one, type `/spec` for the latest spec or `/review` for the newest reviews. A spec waiting for your approval is already open.

An open spec shows what changed since the version before. An open review has its summary, then each finding beside its file and line.

## Waiting messages

When a task needs you, its message is in the dock, just above the keys, with its evidence. A held PR shows its size, checks and reviews. A failed check shows the command and its first errors. A spec shows what changed since the last version. If the text is cut short, `x` shows the rest.

Why a PR is held isn't in the dock. The reasons are in the thread, under the merge stage. [Merging](merging.md) explains them.

Answer with a key:

| Waiting message | `a` | `r` | `e` |
| --- | --- | --- | --- |
| A spec to approve | approve | reject, which drops the task | |
| A stage with `advance: approve` | approve | reject, which drops the task | |
| A blocked task | retry | drop | |
| The sandbox stopped a task: [turn it off for this repo's workers?](agents.md#turn-it-off-for-a-repo) | yes, and the task carries on | no, and the task shows its usual message | |
| A task [out of quota](agents.md) | retry now, before the reset | drop | |
| Reviewers still want changes | open the PR anyway. It then waits for you to merge it | stop, which drops the task | |
| Checks still fail | open the PR anyway. It then waits for you to merge it | stop, which drops the task | run checks again |
| A held PR | merge | leave it: the PR stays open and the task is done | |
| A PR held because [its reviews ran out](merging.md#when-the-reviews-run-out) | merge | leave it: the PR stays open and the task is done | review again |
| Edits [left in a git stash](merging.md#your-local-branch-after-a-merge) | dismiss | | |

- **Dropping a task** that has a PR closes it and deletes its branch on GitHub.
- **Running the checks again** is for a failure that wasn't the work's fault, such as a flaky test. It starts no worker and uses no fix round.
- **Reviewing again** allows one more review of that task. The reviewers start at once, with no worker turn first.
- **Fix rounds.** A task gets 2, across failed checks and review findings. The orchestrator can also send it back twice. Your retry of a blocked task starts both counts again, and its reviews.

### Replying in words

Press `i` or `enter`, type and press `enter`. Your reply goes to:

- the spec agent, while the task is at spec
- the task's worker, on a build stage at `hands-on` (see [Messaging a worker](#messaging-a-worker))
- the orchestrator, the rest of the time

A reply doesn't answer the message. It stays open, and its keys still work, until you press one or a newer message replaces it. It moves from the dock to its place in the thread.

### Answering a question

The orchestrator can ask you a question about a stopped task. Its options are rows in the dock: `a) text`, `b) text`, then `c) Write your own…`. The one it recommends is highlighted.

| Key | What it does |
| --- | --- |
| `↑`/`↓` or `j`/`k` | Move between the rows |
| `enter` | Send the highlighted option |
| An option's letter | Send that option at once |
| `i`, or the letter of `Write your own…` | Go to that row, to type your own answer |

- `i`, `j`, `k`, `q` and `x` never send an option. Pick those rows with the arrows and `enter`.
- On `Write your own…`, every letter types. `enter` sends your words, and `esc` leaves the row and clears them.
- The question replaces the task's other message, such as a block. That one comes back once you've answered.

A question about the plan has no task, so you answer it in [the chat](chat.md).

## Messaging a worker

At `hands-on` [autonomy](autonomy.md), your reply on a build stage goes straight to the task's worker. If the orchestrator has a question open on the task, the reply answers that instead. A reply with an image goes to the orchestrator too.

- A worker in the middle of a turn gets the message when that turn ends.
- A task stopped at build gets a turn for it. If the worker changes no files, the task stays as it was. If it does, the checks run.
- Reviewers see what you told the worker, and so does the message for a held PR.
- A message can't change the task's owned paths or acceptance criteria. Ask the orchestrator for that.

Owned paths don't stop everything. A worker's shell commands can still write elsewhere. [How it works](how-it-works.md#what-agents-can-do-on-your-machine) says what Orbit checks and what it puts back.

## Task commands

Press `/` in a thread to list what you can do to its task. Type to filter, `↑`/`↓` to move, `tab` to complete and `enter` to run.

| Command | What it does | Key | Listed when |
| --- | --- | --- | --- |
| `/model` | [Change the model](#changing-the-model-for-a-task) of a worker or reviewer | | The task isn't done, dropped or at merge |
| `/spec` | Go to the latest spec, open | | The task has a spec |
| `/walkthrough` | Open the PR's [walkthrough](#walkthrough-of-a-waiting-pr) | `w` | The PR is held for you and has one |
| `/review` | Go to the newest round's reviews, open | | The thread has a review |
| `/cost` | Show tokens and models by stage | `c` | Always |
| `/lifecycle` | Switch the task's [lifecycle](lifecycles.md#several-lifecycles). Its spec is drafted again | `s` | The task is at spec, in a repo with another lifecycle |
| `/checks` | Run the checks again | `e` | The checks still fail, and the open message offers it |

Commands take no arguments, so `/model is too slow` is sent as a reply. You can't approve or reject from the list, only with `a` and `r`. If you have an unsent reply, clear it with `ctrl+c` to see the list.

## Changing the model for a task

Say a worker is stuck on a model that's too small for the job. Open its task, type `/model` and press `enter`.

1. Pick the worker or a reviewer. Only those with work left are listed.
2. Pick a model. `tab` changes the effort, and `←` goes back to the other agents.
3. Press `enter` to apply it, or `esc` to change nothing.

You can do this while the worker is mid-turn. If its session can switch, it does so at once. If not, or if you picked another agent, the current turn finishes first and the next one starts a new session on your pick. The thread says which happened. The branch, spec and verdicts stay either way.

- The pick is for this task only, and no config file changes. It survives a reload and a restart.
- Switching the task's lifecycle clears it.
- A worker you picked isn't replaced by [`escalate`](lifecycles.md#stages) in its stage. A reviewer you picked still goes to the [`fallback`](agents.md#review-fallback) when it can't give a verdict.
- If the task is waiting for a usage limit, a model with no known limit starts it at once.
- An agent that can't take the role says why and can't be opened.

### Ask in the chat

You can also name the model in the chat, for a new task or an open one: "add a --json flag, and run it with Sonnet", or "review T12 with Opus".

The orchestrator passes that on, and Orbit asks you a [plan question](chat.md#plan-questions). It names the task, the worker or reviewer, what it would run now and the model you named. Yes makes the change for that task only. Any other answer leaves the model as it was. The chat says what Orbit did.

- Only your answer changes a model, at every autonomy level. The orchestrator is told to propose one only when you name it.
- While the question is open, that worker or reviewer starts no new session. One that's already running carries on, and so do the task's other stages and reviewers.
- A task that only waits for your answer takes no worker place, so other tasks can start. Its status says what it waits for.
- The question and the wait survive a reload and a restart.
- Orbit refuses a pick before it asks you if the agent can't take the role, doesn't offer the model or effort, or the worker or reviewer has no work left. The orchestrator tells you why. For a new task, no task is created.
- If the work finishes before you answer, a yes changes nothing, and the chat says why.
- One question is about one worker or reviewer. For a second, the orchestrator asks again once you've answered.

## Walkthrough of a waiting PR

Before you merge a held PR, press `w` to read the change as a few numbered steps. Each says what changed and why, with its key lines as diffs. `w` or `esc` goes back.

The worker writes the steps, and the diff lines come from git. If a later commit changes the PR and brings no new walkthrough, `w` goes away. A commit someone pushes to GitHub while the PR waits isn't noticed until Orbit next runs the PR through the merge gate.

[More syntax colours](tui.md#more-syntax-colours) lists the languages that are coloured.

## Commenting on a line

To say something about one line of an open spec or a walkthrough:

1. Press `n`. The first line in view is highlighted.
2. Move with `↑`/`↓` or `j`/`k`, and press `enter`.
3. Type your note and press `enter`. `esc` goes back a step.

Your note is sent with the line it's about:

```
On Spec v2, Acceptance criteria:
> 2. The picked line, in full.

Your note.
```

It's an ordinary reply, so it goes [where a reply goes](#replying-in-words). A comment on a spec after the task has moved on doesn't reopen the spec. A spec's checks and removed lines can't be picked.

## Opening the files in your editor

Press `E` in a thread to open every file the task changed, committed or not. In a walkthrough, it opens only the file you're on, at that line. [Your editor](tui.md#your-editor) says how to pick the editor.

- **A terminal editor**, such as Vim, takes over the screen until you quit it. Agents keep working, but Orbit sends no notifications until you're back.
- **An editor with its own window**, such as VS Code or Zed, opens beside Orbit.
- **Neovim** opens read-only. From a thread, `:cnext` steps through each change.

This is for reading. Orbit doesn't pick up edits you make there. They're the same files the task's agents work on, so an edit you save can get in their way.

## Branches and rebases

A task starts from the default branch on `origin`, so you don't need to pull. One that builds on an unmerged task starts from that task's branch.

Orbit rebases a task for you, and its worker resolves any conflicts:

- **When a held PR conflicts with its base.** Orbit checks as soon as it sees another task's PR merge. It notices any other change to the base, such as a PR of your own, within about 5 minutes. The PR then goes through the merge gate again.
- **When a task is sent back to its worker**, from build, review or merge, so the worker sees what has landed since. This includes Orbit's own send-backs for [a failed check](merging.md#when-a-check-fails) or the [review bot](merging.md#review-bot). An open PR's branch is updated before the worker starts.
- **When you retry a task and its worker goes next.** A retry at build always rebases. One at review does only if the worker still has a note or fixes to work on. A retry that only runs the reviewers or the merge again doesn't.

A task built on another's unmerged branch isn't rebased when it's sent back or retried. If Orbit can't find or fetch the base branch, the worker carries on without the rebase, and the chat says so.

After a send-back's rebase, reviewers judge the whole change again. If the task has used up its [reviews](merging.md#merge-policy), none runs and the PR waits for you.

If you approve a PR while it's being rebased, it merges once the rebase ends. If the rebase fails, nothing merges and the task blocks, with the reason. You can also [merge a waiting PR on GitHub](merging.md#merging-on-github).

## Order, notes and waivers

**Order.** Queued tasks start in ID order, as workers come free. Tasks that share owned paths with a running one go after those that don't. If two change the same lines, the later one is rebased and its worker resolves the conflict, which costs tokens. With [`workers.startOverlappingTasks`](configuration.md#settings) off, a task waits until its paths are free. Ask the orchestrator to put a task first and it goes ahead of the others, but it still waits for a free worker and the tasks it builds on. After a reload or restart, tasks that were already under way start before the rest.

**Notes.** Agents save what they learn about the repo in `.orbit/state/knowledge/`, and later tasks read it. How you like to work goes in the orchestrator's [memory](chat.md#memory) instead.

**Waivers.** The orchestrator can waive one of a spec's acceptance criteria, with a reason. The thread says so, and reviewers stop asking for that work. A held PR lists it under **Waivers**.
