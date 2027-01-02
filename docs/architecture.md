# Architecture

How Orbit's parts talk to each other: who starts each **Agent**, how work reaches it, how its result comes back and how Orbit waits. The terms are in [GLOSSARY.md](GLOSSARY.md). The reasons are in [adr/](adr/).

## The short version

Orbit's code starts every agent and gives it work as prompt text. An agent answers only by calling Orbit's tools over MCP. The **Orchestrator** never talks to a **Worker**: it asks Orbit to create a **Task**, and Orbit runs the task. For reading that changes no code, it asks Orbit for a **Helper**, which runs in the background (see "Helpers"). An agent's own sub-agent tool stays off.

[ADR 0024](adr/0024-set-how-involved-you-are-with-one-autonomy-level.md) adds two routes. At **Hands-on**, your reply reaches a **Worker** (see "Your message to a worker"). At **Hands-off**, or with `advance: delegate`, the orchestrator approves and revises specs (see "Delegated decisions").

```text
 User ──Chat──▶ Orchestrator ──MCP /mcp/<token>───────▶ Orbit (engine)
                    ▲          create_task, send_back,         │
                    │          ask_user, drop_task…            │ starts each stage agent as its own
                    │                                          │ session and sends it a prompt
                    └──Wake-up: "[Orbit updates]" turn───────┤
                                                               ▼
                               Spec agent, Worker, Reviewers, report agents
                                                               │
                    MCP /stage/<token> ◀────────────────────────┘
                    submit_spec, submit_report, submit_build, submit_verdict, report_blocked
```

## Two processes

`orbit` and `orbit serve` run as the **Supervisor** with the **Reloadable part** as its child (ADR 0019).

- The supervisor holds every agent session, the MCP listener and [the user's own MCP servers](#the-users-own-mcp-servers) that run outside the sandbox. It decides nothing about tasks.
- The reloadable part holds the engine, the TUI or `orbit serve`, and the MCP tools themselves.
- The two talk over a unix socket, one JSON message per line (`src/supervisor/wire.ts`).
- `session.config` is the one request that changes a live session without ending it: `{ session, what: "model" | "effort", value }`. The supervisor calls `AgentSession.setOption`, which `session.ts` answers with ACP `session/set_config_option` on the model option (ID or category `model`) or the agent's effort option (`effortOption` in the registry). The `ok` carries the session's options as they stand. `session.start`'s `ok` and `welcome`'s `SessionInfo` carry the options too (each select option's current value, and every value with its name and description), so the child can list models without asking the agent. A supervisor that predates the request answers "can't do session.config", and `/model` starts a fresh orchestrator session instead (`/restart` loads the new one).
- `session.start` can carry `instructionsBySandbox`, the orchestrator's instructions for each place its session may run. Its `ok` then says where it does (`sandbox`), and `welcome` says the supervisor can pick them (`picksInstructions`). A supervisor that predates them says neither, so the child checks the sandbox first and sends finished `instructions`. "So does where it runs", in the part on the sandbox, has the rest.
- `orbit serve` listens on `.orbit/state/orbit.sock` for the client commands (`src/commands/remote.ts`), and writes its pid and socket path to `.orbit/state/serve.json`. It clears a socket left by a dead serve, and refuses to start while another is alive in the repo.
- A **Reload** replaces only the child. Agents keep running, and their turns carry on.
- A **Restart** (`/restart`, `orbit restart`) replaces the supervisor too. The child drains: `Runtime.restart()` calls `Engine.drain()`, so no task, stage session or prompt starts (the **Orchestrator conversation** holds its queued turns too), and waits for running turns. Then it parks working tasks, and the TUI saves the draft and exits with `RESTART_EXIT` (76). `orbit serve` exits the same way. The supervisor returns 76 and `bin/orbit` starts Orbit again, where `Engine.resume` carries the parked tasks on. `bin/orbit` sets `ORBIT_RELAUNCHED` for that start. The supervisor passes it to its child and no agent gets it. It tells the TUI it's in the same terminal, so the colours saved in `.orbit/state/palette.json` stand in while the terminal is slow to answer. It isn't a reload, so no `reloaded` event is logged. A start by hand has no such variable and deletes the saved colours. `Runtime.cancelRestart()` calls `Engine.undrain()` (`Reload.resume()`): tasks that stopped at their next prompt, retries that came due and the queue carry on. Before that, `Conversation.cancelRestart()` lets the orchestrator's held turn go. A reload asked while a restart waits is refused, and the other way round.
- **The reload after a config change** (ADR 0079). `ConfigReload` (`src/tasks/reload.ts`) owes one once a yes has written a change that needs it. It goes 10 seconds after the last such change, with no **Check set** started. [How Orbit waits](#how-orbit-waits) covers the checks.
  - The front end registers with `Runtime.onConfigReload`. `orbit serve` only gives a way to reload. The TUI also gives `reloadGate`'s `wait()`, which says how long the input or an editor holds the reload up. It adds no line of its own.
  - It's in memory only, since any new start reads the config. `Runtime.reload()`, however it began, ends it, so no second reload follows.
  - A restart takes over from it and applies the change. Cancelling the restart owes it again.
- **The reload after a merge changed Orbit's own source.** When a merge changes it, the engine asks for the same reload. `reloadGate` (`src/tui/input/draft.ts`) holds it until the input has been empty and unchanged for 10 seconds, and says so in the chat once. It stops running checks. `/reload` skips the gate.
- **The unsent message.** The TUI saves it to `.orbit/state/draft.json` before a reload or a restart, with its images and long pastes. The next Orbit reads the file once and removes it.
- **The screen.** On a reload the old child leaves the screen up and sends `screen.left`. The supervisor kills it and starts the next one, which draws over the same screen (`src/tui/handover.ts`). When no child is there to put the terminal back, the supervisor does (`src/supervisor/screen.ts`). `ORBIT_SCREEN` tells the child what its supervisor can do, as an older one can do none of it ([ADR 0078](adr/0078-keep-the-screen-up-across-a-reload.md)).
- **Keys typed during a reload** stay in the terminal, `ctrl+c` included. The new child reads them once its own screen shows. If it can't start, they're dropped, so the shell never gets them.
- **New code that won't start.** If the child exits with an error before it says it's ready, the supervisor keeps the agents, puts the terminal back and prints the error. Enter tries again and Ctrl+C quits. With no terminal it tries again every 5 seconds. `orbit halt` still stops the agents, because the supervisor watches the halt flag while no child is connected.
- **Changed supervisor files.** `src/supervisor/files.ts` hashes what the supervisor runs, `package.json` and `bun.lock` included. After a reload the chat names the files that changed, and so does `orbit status`. Only a restart loads them.
- **Without `bin/orbit`.** Run as `bun src/cli.ts`, nothing starts Orbit again after exit code 76, so it prints a line asking you to.

## /model and /agents

`/model` and `/agents` open one picker (`src/tui/windows/picker.tsx`, state in `picker-state.ts`) for the orchestrator's agent, model and effort, for this run of Orbit. It has two views: the agents, and one agent's models (the first five, the running model, and a "More models" row that unfolds the rest). `/model` opens on the running agent's models, `/agents` on the agent list. `→`/`enter` opens an agent, `←` goes back, `tab` cycles the effort and `esc` closes. The panel's height is capped to the terminal's: the list scrolls inside it and the heading, effort line and footer stay. In `--demo` it opens with sample agents and refuses to apply. The demo also refuses `/new`, `/clear`, `/resume`, `/setup`, `/reload`, `/restart` and changes with `/mcp`. `modelCommands` (`src/orchestrator/models.ts`) fills its groups: the running agent's from its live session's `options`, every other registered agent's from `probeAgent`, started when the picker opens and answered in a group at a time. An agent that can't run (its guard doesn't cover the orchestrator, or it has no MCP of its own while `orchestrator.useAgentsOwnMcpServers` is on) or whose probe fails shows its reason and can't be opened. Enter on a model (`Runtime.pickModel`):

- Same agent, model or effort changed, and the session has `setOption`: it sets them on the live session. The chat and the session stay.
- Same agent but no `setOption`, or setting it fails: a fresh orchestrator session, as `/new` starts one, with the pick.
- No turn starts while `setOption` is pending (`Change.hold`), and any other command that changes the conversation is refused as busy. A message sent meanwhile shows in the chat and waits. If setting it fails, the message moves to the fresh session's chat and is answered there.
- Another agent: always a fresh session on it.

`Conversation.pickedModel` applies the pick to the orchestrator's settings, which it reads each time it starts a session, and saves it to `orchestrator-pick.json`. No config file is written.

### A task's workers and reviewers

`/model` in a thread opens the same picker on a first view, the task's workers and reviewers. It's one of the thread's own slash commands (`TASK_COMMANDS`), which the TUI runs itself with the same code as their keys. None of them reaches an agent or `Runtime`'s chat commands. `Runtime.changeModelCommand` asks `Engine.openAgents` for them: each one's key, what it runs, a pick that waits, and the agents its role refuses with why. A pick then carries the task and key, and `Runtime.pickModel` hands it to `Engine.changeModel`. The engine checks it again, since the stage may have finished while the picker was open. A model the user names in the chat ends in the same call, after a plan question (see "A model named in the chat").

- **In place.** The same agent, and its live session has `setOption`: the engine sets the model and effort on it, mid-turn or not. If the effort fails after the model changed, it puts the model back.
- **Waiting.** Any other case. The turn in hand runs to its end. A pick waits while it differs from what the session runs, and nothing else marks it. Before the next prompt, the worker's or reviewer's seat checks for one. If there is one, the session closes and another opens on the pick, with the spec or the full review prompt.

Picks are in the task's `models.json`: `picks` by stage and reviewer, `running` by session label, and the models each stage `ran`. It's its own file so that a pick is on disk at once, with no task change to wait for. `TaskStore` merges the file onto the task at each load and save.

A reviewer's name is its key for sessions, verdicts, overrules and the fallback. It comes from the stage list the task started with and never changes with a pick. So two reviewers on the same model stay two.

A worker's pick beats `escalate` in its stage.

### A model named in the chat

`propose_model`, or `modelPick` on `create_task`, asks the user about one worker or reviewer (ADR 0080, `src/tasks/model-pick.ts`). `Engine.checkAsk` finds the worker or reviewer with `openAgents`, then checks the agent with the role's refusals and the model and effort with `agentOffers` (`src/orchestrator/models.ts`), which reads what the picker reads. `create_task` checks before it takes an ID. A good pick opens a plan question and is saved in `.orbit/state/model-pick.json` with the question's ID, before a new task is saved.

- **The hold.** While that file has a question that's open, `Engine.askedPick` holds that one worker or reviewer. The queue skips a task whose next session would be theirs. A stage already running stops before it would open their session, by throwing `PickWait`. The task goes back to `queued` with `waitsForPick` and a note, and gives up its worker place. It uses no round. A review runs its other reviewers first, and keeps their verdicts in `step.json` for when it goes on.
- **The answer.** `answerPlan` calls `Engine.settlePick` after `settlePending`. A yes calls `Engine.changeModel`. Anything else, `dismissQuestion` and `close_question` only clear the file. Then the queue runs again. The chat and the orchestrator's turn get one line saying what Orbit did.
- **A yes during a reload or a restart** is saved as `answered` in the same file, and the hold stays. `resume` or `undrain` applies it, before anything starts.

A **Reviewer seat** (`src/tasks/reviewer-seat.ts`) is one reviewer of one task's review stage, and it answers who judges for that reviewer now. It owns the reviewer's session, tries, usage limits, fallback and pick, and saves them in the task's `fallback.json`, `models.json` and `step.json` and in `limits.json`. The engine keeps the queue, the round (`Engine.runRound`: the diff, the prompt and combining the verdicts), the fix rounds and the waits after an outside error. It asks the seat:

| When | What the engine asks |
|---|---|
| A round runs | `verdict`. It returns a verdict, what to wait for (the agent and the time), or why the review can't be judged. A quit, reload, halt, drop or spent budget is thrown instead |
| The queue looks at a waiting review | `startsAt` |
| A round is about to start, or you pick a model while the task waits | `waitsFor` |
| The model picker opens, or you pick | `runs` and `waiting`, then `take` with the pick |
| A reload, or a full restart | `ReviewerSeats.restore` and `rejoin`, or `startAgain` |
| The task blocks | `ReviewerSeats.leaveFallback` |
| The task is rebased or ends | `ReviewerSeats.close` |

`ReviewerSeats` holds every task's seats between those calls. What a seat needs from outside, such as starting a session, the diff since its last verdict and the time, is passed in. So `test/reviewer-seat.test.ts` runs one with no engine or git repo.

Before each session or prompt the seat chooses the picked or set agent, else the fallback, else a wait. It reads the known limits, so a limit one task met counts for all ([ADR 0056](adr/0056-wait-out-a-reviewers-usage-limit.md)). A reviewer that hits its limit goes to `fallback`, and an older pick doesn't pull it back before the limit resets. A newer one does. A reviewer that fails twice or fails its guard check goes to `fallback` too (ADR 0057), and no reset time brings it back. `fallback.json` keeps each handover's cause and error. A reload reads it back, and a block or a restart clears it. A failed guard check reaches the seat as a `GuardError`: the supervisor's `failed` message carries `guard: true` beside the text, and `client.ts` rebuilds the error. Switching the lifecycle clears the picks.

`saveLimitHit` in the same file turns any role's limit message into the saved time: what `resetTime` in `src/acp/limits.ts` reads, but at least a minute from now.

A **Worker seat** (`src/tasks/worker-seat.ts`) is the worker of one build stage of one task. It decides which agent and model that worker runs: your pick, else `escalate` for a fix round or once the stage has escalated, else the stage's own. It also holds the open session, and decides whether a turn keeps it or gets a new one. It saves picks in `models.json`, and the stages that have escalated and the worker's extra files in `step.json`. The engine keeps the turns, the prompts, the rebase and the usage-limit wait. It asks the seat:

| When | What the engine asks |
|---|---|
| A build stage starts, or your message finds no worker of its stage open | `toBuild` |
| Checks or a review failed | `toFix`, which also escalates the stage and says so in the thread |
| A worker resolves a rebase's conflict, or fixes the checks after it | `toRebase`, after `toFix` for the checks |
| Any other turn is about to start | `toPick`, which replaces the worker only when a pick waits |
| The queue checks a usage limit | `next` |
| The model picker opens, or you pick | `runs` and `waiting`, then `take` with the pick |
| A reload | `WorkerSeats.restore` and `rejoin` |
| The task ends, or its owned paths or sandbox change | `WorkerSeats.close` |

The engine then prompts `WorkerSeats.current`. A seat never closes a session to replace it during a handover, and it starts none while you're being asked about that worker's model: it throws `PickWait`. `Engine.startWorker` opens the session for it. `switchSession` in the same file changes the model and effort on a live session, for reviewers too. `test/worker-seat.test.ts` runs a seat with no engine or git repo.

**Hand-ins** (`src/tasks/results/hand-in.ts`) is what happens to a piece of work once its agent hands it in: the checks run, what's broken on the base is noted, the round is committed and its tests are proven. It writes `base-broken.json`, `round.json` and `proof.json`. The engine keeps the rounds, the prompts, the turns, stopping a task and what happens after a pass. It asks:

| When | What the engine asks |
|---|---|
| A worker's build is in | `checkBuild`. A failed done check is run again, then on the base commit, before it counts |
| A review fix is in, or you asked for the checks again | `checkOnce`. Failures count as they are |
| A rebase owes checks, or commits the worker's changes | `checkRebase` and `commit`, through `Rebase` |
| A spec or report stage hands in | `checkReport`, with the stage's own checks |
| An agent hands in, or is about to | `keep` with the turn's record, or `forget` |
| A review round starts | `forgetRound` |
| `run_checks` failed, or a worker says the sandbox stopped it | `sayRefused`, or `toldRefusals` |

`checkBuild` and `checkOnce` return one of three results: passed, outdated or failed. Outdated means the caller's own question, asked once the checks have ended, said that the hand-in no longer stands. `afterBuild` asks whether you've written to the worker, and `recheck` whether the task was dropped. Nothing is noted or committed then. A failure says whether the checks or the proof failed, the problems' text, and what the sandbox refused the runs that failed. A stop that throws instead carries those refusals in a `ChecksStillFail`. What the module needs from outside is passed in, so `test/hand-in.test.ts` runs it in a temp repo with no engine.

A worker or spec agent has no fallback, so it only waits ([ADR 0058](adr/0058-wait-out-a-workers-or-spec-agents-usage-limit.md)). `Engine.openSession` and `Engine.handoff` check the known limits before a session or a prompt, and turn a limit with a reset time into `LimitWait`. What the turn was for goes in the task's `next-job.json`, with `waited` set, so the next worker is told of the work already there ([ADR 0068](adr/0068-keep-a-tasks-owed-job-in-one-record.md)). The stage reads it when it starts again. A limit in a merge's rebase reaches the engine through `MergeWork.waits`.

## How Orbit starts

`startRuntime` (`src/runtime.ts`) returns before tasks are restored. Its `restored` promise settles when they are.

1. Auto-prune runs, the log opens, and the saved chat, tasks and threads are read.
2. The orchestrator's session starts, or is taken over after a reload. `Runtime.ready` resolves when it's up or has failed.
3. The restore: `Engine.resume` puts each task back where it was and posts the open asks again, then runs the first queue pass.
4. `host.ready()` tells the supervisor to let agents' MCP calls in, and `restored` resolves.
5. The clear-up of old worktrees.

**When the screen draws.** `run()` (`src/tui/run.tsx`) draws after step 1, with the rest behind it. After a reload it waits for `restored` first, so the new screen matches the old picture (ADR 0078). `orbit serve` waits for it too, before it opens its socket.

**What waits for the restore.** Anything you do to a task: a decision, a reply in a thread, a lifecycle switch and a model pick. So do an answer to the plan question, `/reload` and `/restart`. The runtime holds each one (`waitFor` and `onceRestored` in `src/starting.ts`), then runs it as usual. A decision isn't recorded until then, so a second press finds the ask answered. A message to the orchestrator doesn't wait for the restore, only for its session.

**Quitting before it's ready** exits with 0, which the supervisor takes as a quit. If the restore fails, the TUI leaves the screen, prints the error and exits with 1, so the supervisor offers to try again. It doesn't stop the runtime first, because that would close the agents' sessions.

**The clear-up** (`Engine.sweep`) removes the worktrees and temp folders of tasks that finished before this run.

- Nothing waits for it. It isn't registered as work with `Reload`, and its removals run outside the queue that adding a worktree uses. It starts no more once Orbit is reloading, restarting or stopping.
- It never forces a removal, so git keeps a worktree with uncommitted changes. A hash of those changes goes in `worktree-kept`, in the task's folder. Later starts skip that worktree while the hash is the same, and try again once it isn't. The hash isn't in `task.json`, because auto-prune goes by that file's age.

**The log.** Each step writes an `engine` `start_step` line with `step` and `ms`: `auto_prune`, `read_tasks`, `check_sandbox`, `check_orchestrator_sandbox`, `restore`, `first_queue`, `clear_worktrees`, `first_draw` and `start_orchestrator`. A step that failed has `failed`. A start that doesn't run a step has no line for it: `check_orchestrator_sandbox` is there only under a supervisor that can't pick the instructions.

- `first_draw` counts from the start of the process. `orbit serve` has none.
- `start_orchestrator` has `resumed`. It's false for a session taken over after a reload, since that never stopped.
- `clear_worktrees` has how many it `removed` and `kept`.

## How gh's login is kept renewed

Some `gh` logins expire after about 8 hours, and `gh` can't save a new one from inside the sandbox. So `watchGhLogin` (`src/gh-login.ts`) runs `gh auth status --active --json hosts` from Orbit's own process, outside it. That one run reads each host's expiry, and `gh` renews a login that has 10 minutes or less left. `startRuntime` starts the watcher in the background, and nothing waits for it. The demo has none.

- **When.** At start, when the earliest expiry has 10 minutes or less left, and once an hour so a new login is noticed. It compares the wall clock every 15 seconds, because one long timer would stop while the machine sleeps.
- **What counts as a failed try.** The expiry is still 10 minutes away or less, or the login's state is `refresh_expired`. `gh` can call a failed renewal a success, so only the expiry says it worked. No `gh`, no login, a login that doesn't expire and output Orbit can't read don't count.
- **What the user sees.** Nothing when it works. After three failed tries a minute apart, or at once on `refresh_expired`, one notice in the chat. Then it tries every 5 minutes, and can tell again only after a renewal has worked. This is kept in memory, so a reload or restart can tell once more.
- **`gh` is never killed.** Each renewal replaces the saved refresh token, so stopping `gh` partway can lose the login. It runs in its own session with no timeout, and a quit or reload leaves it to finish. Only one runs at a time in each Orbit, and `gh`'s own lock covers several Orbits.
- **What leaves it.** The log gets an `engine` `gh_login_checked` line with the `outcome`: `fresh`, `still_due`, `rejected`, `nothing_expires` or `unknown`. What `gh` printed goes nowhere. The command is fixed, and no tool, prompt or setting reaches it.

`test/no-npm.ts` clears `realGh.command`, so no test reaches the real login. A test of the watcher passes a fake `gh`.

## What survives a reload

| What | Where it's kept |
|---|---|
| Agent sessions, and what they said that isn't finished with | The supervisor, which replays it to the new child |
| The tokens of the orchestrator's, stage agents' and helpers' links | Each session's `meta`, in the supervisor's memory. No file has the orchestrator's |
| The orchestrator's queued turns and news | `.orbit/state/orchestrator-queue.json`. A full restart keeps only the turns with your words in them and a dismissed plan question's update (see "Your messages to the orchestrator") |
| What ended or stopped, until the orchestrator is told the run is idle | `.orbit/state/idle-wake.json`. A full restart keeps it as well |
| A Helper's progress and its hand-in | `.orbit/state/helpers/<id>.json`, with its findings beside it in `<id>.md` |
| **Saved prompts** | `.orbit/state/saved-prompts/<name>.md`. A full restart and `orbit reset` keep them as well |
| A saved prompt's **Set time**, and how far its times have been used | `runAt` in the saved prompt's own file. A full restart keeps it as well |
| Which run of a saved prompt was the last | `<name>.last-run.json` beside it: the run's ID and when it started. A full restart keeps it as well |
| The merged PRs counted toward a saved prompt's next run | `<name>.merged-prs.json` beside it: when the count began, the last run then, and the PRs counted. A full restart and `orbit reset` keep it as well |
| The PRs of a saved prompt's own tasks, which don't count | `<name>.task-prs.json` beside it. `orbit prune`, `orbit reset` and a full restart keep it as well |
| Which saved prompt's run a task or a helper belongs to | `savedPromptRun` in the task's `task.json` or the helper's record. A full restart keeps it as well |
| A change to a saved prompt the user is being asked about | `.orbit/state/saved-prompt-change.json`: the question's ID, the action and what it saves. A full restart keeps it as well |
| The Chat | `.orbit/state/chat.json`, with the ID of the orchestrator session it belongs to |
| Tasks and Threads | `.orbit/state/tasks/` |
| Where you are: the tab, task, open views, scroll positions, the open question's row, the token figures and the last picture | `.orbit/state/view.json`. Every start removes it, and only a reload uses it |
| The unsent message, with its cursor, images and long pastes | `.orbit/state/draft.json`. A full restart keeps it as well |
| The orchestrator's `/model` pick | `.orbit/state/orchestrator-pick.json`: agent, model, effort. Read back only when the supervisor still holds the orchestrator's session (a reload), removed on any other start, so `.orbit/config.json`'s settings apply again |
| A model pick the user is being asked about | `.orbit/state/model-pick.json`: the question's ID, the task, the worker or reviewer and the pick. A full restart keeps it as well |
| A task's wait for that answer | `waitsForPick` in the task's `task.json`. A full restart keeps it as well |
| A task's model picks, one that waits too | `models.json` in the task's folder. A full restart keeps it as well |
| The usage limits workers, spec agents and reviewers met, and when each resets | `.orbit/state/limits.json`, by agent and model. A full restart keeps it as well |
| A task's wait for a usage limit | `limited` in the task's `task.json`. A full restart keeps it as well |
| The job a task's next turn is owed, and that it waited for a usage limit | `next-job.json` in the task's folder. A full restart keeps it as well |
| The watch on the base branch after a merge: the merges since the last good commit, that commit, the reruns used and what was reported | `.orbit/state/main-watch.json`. A full restart keeps it as well |
| How the checks on a task's PR are going | `pr-checks.json` in the task's folder. A full restart keeps it as well |
| The **Flakes** so far | `.orbit/state/flakes.json`. A full restart and `orbit prune` keep it as well |
| The PR checks Orbit reran that haven't passed or failed yet, with their output from before | `pr-reruns.json` in the task's folder, for one head. A full restart keeps it as well |

The **Orchestrator conversation** (`Conversation` in `src/orchestrator/conversation.ts`) owns the orchestrator's session, its turn queue and waiting news, its memory and compaction, and the saved chat. It also holds whether Orbit is reloading or restarting. `startRuntime` creates one and says what happened, such as a message from you, news of a task or Orbit stopping. The conversation decides what the orchestrator is sent, and when. [How a conversation starts, changes and ends](#how-a-conversation-starts-changes-and-ends) covers the commands. What the conversation needs of the engine and the helpers is passed in, so `test/orchestrator-conversation.test.ts` runs it without them.

`SavedConversation` (`src/orchestrator/saved.ts`) is its part that writes `chat.json` and every `orchestrator-*` file and folder in `.orbit/state/`. It decides what to save and when. Without a supervisor it writes only the session ID and the `/model` pick.

A reload under a supervisor leaves the orchestrator's turn running. The old child doesn't end that turn or hand its specs back. The new child takes the session over (`Conversation.open`), and ends the turn once. A turn that hadn't been sent stays in the queue file with its news, even when the reload lands while the turn is being put together.

The new child shows the saved chat only when it takes over that same session. It then ignores replayed events the old child already had (`seen`), so nothing shows twice. A new session replaces the file.

### How a conversation starts, changes and ends

`startRuntime` only wires these parts together. Three files beside the conversation work out what you asked for, and call it:

- `commands.ts`: `/new`, `/clear`, `/resume` and `/mcp`, with the MCP servers a session gets.
- `models.ts`: `/model` and `/agents`, and the picker for a task's workers and reviewers.
- `messages.ts`: what you write, in the chat or a thread, and who gets it.

**Start.** `Conversation.open` takes over the session the supervisor kept, or starts one, resuming the saved one if it can.

**Change.** A command calls `Conversation.change` with its own words. That's the one place that refuses while Orbit is reloading, then while the orchestrator is busy. The demo's refusal comes before both. A command checks its usage first and anything else of its own after. If nothing is in the way, `change` returns a `Change`, and its `start` is the only way a command gets a new session. The command says what happens to the chat:

| `chat` | Used by | Chat on screen | Image count |
|---|---|---|---|
| `new` | `/new`, `/clear`, a `/model` pick that needs a fresh session | Saved for `/resume`, then emptied | Starts again |
| `past` | A `/resume` pick | Saved, then replaced by the picked chat. If the resume fails, that chat is taken off and a fresh session starts | The picked chat's |
| `stays` | `/mcp add`, `/mcp agent` | Stays | Carries on |

Each one clears the context count and removes the old session's ID, even if the new session then fails to start. A `/model` pick that can be set on the live session starts none, so it keeps all of it. `/model` awaits the live session, so it calls the `Change`'s `hold` first: turns wait until it releases them, `change()` refuses every other command, and `hold`'s own `start` takes what you sent meanwhile to the new chat. A reload waits for it too. `/mcp` writes the config before it calls `start`, with nothing awaited from the check on, so no turn can start in between.

**End.** The runtime says what is happening, and the conversation decides what is kept:

| The runtime calls | The conversation |
|---|---|
| `reloadBegins`, then `handingOver` | Starts no new turn, then saves the chat |
| `restartBegins`, then `restartCommits` or `cancelRestart` | Holds every turn that hasn't started, then lets the restart go ahead or sends the held turns |
| `stop` | Works out whether this is a reload, a restart or a quit, saves what that keeps, and says which it was. It closes the session, except on a reload under a supervisor |

On a reload with no supervisor, nothing would pass on a message, a plan answer or a dismissal, so `refusesMessage` and `refusesDismissal` refuse them. A restart that waits refuses nothing: what you send is queued.

### What survives a restart

A restart, a crash or `/restart` takes the supervisor too, and with it every agent process. What's left is plain files, and the agents' own saved sessions:

| What | Where it's kept |
|---|---|
| A stage session's ACP session ID | `step.json`, in the task's seat record (`seats.<name>.sessionId`) with its agent and stage |
| The job a task's next turn is owed: a send-back's note, a fix round or a reply on the spec. A turn that hit a usage limit, or an outside error Orbit retries, is owed its job again | The task's `next-job.json`, until the prompt of the turn that carries it goes out. A rebase's own turn before it leaves it there |
| The orchestrator's ACP session ID | `.orbit/state/orchestrator-session.json` |
| The Chat | `chat.json`, which also names the ACP session ID (`acp`) it was with |
| What you sent the orchestrator that it hasn't started on: messages, slash commands, plan answers, `/setup`, `/run` and thread replies | `orchestrator-queue.json`. As a committed restart stops, `Conversation.stop` has `SavedConversation` leave only these and `quiet` news in it: **Wake-ups**, other news and an automatic `/compact` go. A quit deletes the file |
| **Saved prompts**, their last runs and a change waiting for an answer | The same files as across a reload |
| Every past orchestrator chat | `.orbit/state/orchestrator-chats/<acp>.json`: agent, last used, first message and the chat. `/resume` lists and loads them, `/new`, `/resume` and a `/model` pick that starts a fresh session save the chat they leave first |
| Every line sent from the chat | `.orbit/state/prompts.jsonl`, one per line, as typed: a JSON string, or `{"text", "longPastes"}` when it holds a long paste. `longPastes` is by the N in `[Pasted Text #N]`, and an entry that is its own placeholder is only words. That includes `!` and `/` lines, and `/mcp`'s arguments. A line that repeats the newest, long pastes and all, isn't saved again. Only a pasted image is saved as just its placeholder. `orbit reset` leaves it. The demo saves none |

`session.ts` saves nothing itself. It reports `AgentSession.sessionId`, and the engine and the **Orchestrator conversation** write the IDs when a session starts. A session closed for good (a task done or dropped, a seat replaced, `/new` and the other commands that replace the orchestrator's) removes its ID. Quitting keeps them: `Engine.closeAll` sets a flag first, and marks each seat with a turn in hand `cutOff`.

On start with no live supervisor sessions, `Engine.resume` keeps each task's seat IDs (the rest of `step.json` is cleared as before) and its `next-job.json`, and the engine starts its stage sessions again as it always did. `openSession` finds the saved seat by its name, and passes the ID as `SessionOptions.resume` only when the agent and stage are the same. `SavedConversation.restoreChat` picks the orchestrator's session to resume the same way, when the saved agent is the configured one. A rejoin after a reload starts no session, so `Conversation.adopt` calls `SavedConversation.rejoins`, which saves the held session's agent ID (from the supervisor's `welcome`) to `orchestrator-session.json` and as the chat's `acp`. Without that, the chat is saved with no agent session and a full restart can't show it.

`launch()` then sends `session/resume` instead of `session/new`, with the options a new session gets: cwd, MCP servers (the new link and port, `/stage/<token>` or the orchestrator's `/mcp/<token>`), system prompt, model, effort and mode. An agent has it when it advertises `sessionCapabilities.resume`. One that advertises only `loadSession` gets `session/load`, which sends the whole history again before it replies. `session.ts` is the only code that reads capabilities. The SDK has no helper for either, so `session.ts` sends the request and attaches the session with `ClientContext.attachSession`. It attaches after the reply, and the SDK drops updates for a session that isn't attached, so no replayed history reaches the chat, the log or the token counts.

If the agent has neither, or the one it has fails, a fresh session starts, with `AgentSession.resumeFailed` saying why. The engine puts one line in the task's thread ("Couldn't resume the worker's session: <reason>. Started a fresh one.") and `SavedConversation.started` one in the chat for the orchestrator. The orchestrator's old chat stays on screen above that line. Both are logged too (`engine` `session_resume_failed`, `orchestrator_resume_failed`). A resume that worked logs `acp` `session_resumed` with the ID.

A seat whose turn the restart cut off gets one prompt in the resumed session: "Orbit restarted during your last turn. Carry on from where you were.", then what the step would send anyway. The step runs as usual, so its hand-in, checks and review follow. A seat with no turn running gets just the step's prompt. A reload takes live sessions over and resumes nothing.

## How work reaches an agent

Each agent is its own ACP session (ADR 0001, ADR 0095). The engine opens one for each agent a stage needs: the spec agent, each build stage's worker, each review stage's reviewers and each report stage's agent. It sends them prompts through the supervisor.

The agent registry (`src/agents/registry.ts`) lists every agent Orbit runs: its start command, adapter package, guard and tool-call limit. Each agent's entry is in its own file beside the registry, such as `src/agents/claude.ts`, with its guard and login check ([ADR 0091](adr/0091-keep-each-agents-entry-and-guard-in-one-file.md)). `registry.ts` imports the entries into `AGENTS`, and holds what the agents share. Callers pass a session its owned paths and access.

An agent's **Guard** is one description, in the same file as its entry, and all have the same shape (`Guard` in `guard.ts`, [ADR 0067](adr/0067-describe-every-agents-guard-in-one-shape.md)). `session.ts`, doctor and the engine read the shape, and none of them tests which agent it has:

1. **Who it covers.** `roleRefusal` in `registry.ts` turns away a role the guard doesn't cover, before a process starts. An agent whose guard covers no role never starts.
2. **The lock.** `session.ts` calls the guard's `lock()` for each session, and adds its arguments, environment and `_meta` settings. A probe is locked too, for an agent that needs it. The lock is cleaned up once the process has exited.
3. **The version.** An agent whose guard has an `oldestVersion` must give that version or a newer one in its `initialize` reply.
4. **The mode.** It's set before the model and effort, on a new or resumed session.
5. **The proof.** A lock can have a prompt that must leave evidence. It's sent before `startAgent` returns, and only its tokens and commands reach the caller.

A failed proof is a `GuardError`. The process stops, and a review goes to its fallback. The log has `guard_proof` or `guard_unproven`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="images/sandbox.png">
  <img src="images/sandbox-light.png" alt="The operating system, macOS or Linux, enforces the sandbox. Inside it, Orbit checks, commits and merges. Beside it is the sandbox, which limits what the agent can change, with the agent in it: Claude, Codex or any ACP agent. Orbit starts the agent, and the agent hands in to Orbit. Both reach your files, the sandbox only as far as Orbit allows" width="800">
</picture>

**Where this is heading**, as the picture shows. One sandbox, the same for every agent, is to replace each agent's own lock ([ADR 0073](adr/0073-move-to-one-sandbox-for-every-agent-in-place-of-each-agents.md)). Today every role is in it on macOS and Linux, and so are the checks on a task's code. Every agent with a lock keeps it. Codex isn't in it yet.

The picture is drawn in [images/sandbox.svg](images/sandbox.svg): open it as it is for the dark one, or with `#light` for the light one, and screenshot it at 800 × 520, twice the scale.

**The sandbox** goes around the lock, for every role (ADRs [0069](adr/0069-run-reviewers-inside-the-sandbox-where-its-installed.md), [0070](adr/0070-ship-the-sandbox-with-orbit-on-by-default.md), [0074](adr/0074-run-every-agent-that-only-reads-inside-the-sandbox.md), [0075](adr/0075-run-workers-and-orbits-checks-inside-the-sandbox.md), [0081](adr/0081-run-the-orchestrator-inside-the-sandbox.md) and [0084](adr/0084-run-agents-and-checks-inside-the-sandbox-on-linux.md)). The roles are `orchestrator`, `spec`, `research`, `design`, `helper`, `review`, `implement`, and `report` from `orbit run`. It also goes around each check the engine runs, which has no lock.

**One module decides who goes inside** ([ADR 0094](adr/0094-one-module-decides-a-sessions-sandbox-and-every-caller-asks.md)). `decideSandbox` in `src/sandbox/decide.ts` takes a session, a probe or a check, and the environment it starts with. It says whether that's sandboxed, which sites it reaches, and why not when it isn't. `ROLE_RULES` there has each role's opt-out list, and whether it gets the allowed sites.

- **Who asks.** `launch()` and `probeAgent` in `session.ts`, `runCheck` in `src/tasks/git.ts` once a check has its slot, `sandboxesWorker` in the engine, the runtime's `sandbox()`, and doctor. `sandboxLine` in `capability.ts` is doctor's line. `startRuntime` asks for it too, in the background, and puts it in the chat when it's a warning. It doesn't after a reload.
- **Several at once.** `decideSandboxes` tries `srt` once for all it's asked, and not at all when the user took every one of them out. Doctor uses it, so its line makes one check for all its roles.
- **The environment.** A session is decided with exactly what its agent starts with. Doctor, the runtime and the engine can't know that before the start, so they use `headlessEnv()`, which it's built on. A check is decided with `process.env`, because it starts from that.

**How a session starts inside:**

1. **Where `srt` comes from.** It's a dependency at one exact version. `shippedSrt` in `src/sandbox/srt.ts` finds it through `modulesDir` in `registry.ts`, as the bundled adapters are, so a clone and an npm install both work. It checks the version, and never looks on PATH. `findNode` takes `node` from PATH and asks it for its version and its real path.
2. **The check.** `checkSrt` runs that copy twice: a write to a pretend worktree must be refused, and one to a temp folder must land. For a session that can reach GitHub it runs a third time, and three writes to GitHub must each be refused. Only `decide.ts` calls `checkSandbox`, and never for an agent whose guard has no `sandbox` data.
3. **The proof.** A check that passes keeps the `node` and `srt` it ran in `checkedRuntimes`, under the environment object it was given. `start` runs exactly those, and throws when there are none. So a caller gives the decision and the start the same object.
4. **What it may do.** `accessOf` in `src/sandbox/access.ts` builds the `Access` from the guard's `sandbox` data, the worktree, the lock's own `sandbox` paths and the port in the session's `orbit` MCP link. For the orchestrator that's also the port of [the servers outside](#the-users-own-mcp-servers). For a task's reviewer it also opens the folder of [its screenshots](#screenshots), to read only. A session in a task's worktree is saved, and so are a spec agent's and the orchestrator's, which work in the repo itself. A helper's isn't, because it's never resumed.
5. **The policy.** `basePolicy` in `srt.ts` turns that into what `srt` reads, and each system adds its own part. It holds the `node_modules` that `srt` is in and the policy's own file against every write.
6. **The start.** `startSrt` writes the policy to a new temp folder, and puts `node`, `srt`'s `cli.js` and `--settings` in front of the agent's command. The agent's `TMPDIR` is a folder beside the policy. Both go once the process has exited, or when Orbit quits (`src/sandbox/folders.ts`). `sandboxed` in `src/sandbox/sandbox.ts` adds the environment of a build. It also gives the orchestrator its own cache folder there, as `XDG_CACHE_HOME`, so `gh` can save a CI log before it prints it. `makeCacheFolder` links each entry of the user's real cache folder into it, except `gh` (`docs/findings.md`, T444).
7. **The log.** The `session_start` line has `sandbox: { on: true }`, or `on: false` and why. So does each check's `run` line.

**Each system fills in one contract** ([ADR 0097](adr/0097-each-system-fills-in-a-six-method-sandbox-contract-and.md)). `SandboxSystem` in `src/sandbox/interface.ts` has six methods. `src/sandbox/mac.ts` and `src/sandbox/linux/linux.ts` each fill them in.

| Method | What it answers | Who asks |
| --- | --- | --- |
| `check` | Does the sandbox work here, and what fixes it? | `checkSandbox`, and the setup command |
| `start` | Puts a command in a sandbox, and gives a `Box` | `sandboxed` |
| `gaps` | What can't this system do of what was asked? | The engine before a worker starts, and `sandboxLine` |
| `looksRefused` | Did a program print this because it was refused? | `buildNote` |
| `leftovers` | Which untracked files did the sandbox make? | `git.ts` |
| `explain` | Why couldn't a worker inside write a path its task owns? | The engine |

- **`Access` says what one process may do,** and nothing about how. `accessOf` works it out. A `Refusal` says what was refused: a write, a socket, a port, a site or a service of the system.
- **A `Box`** is one started sandbox. It has the command and environment to run, and what the agent must be told. It also reports refusals, and cleans up when it's closed.
- **`sandboxSystem()`** in `src/sandbox/systems.ts` picks the system from `machine.platform`, at each call. Callers use what it returns, and never ask which system it is.
- **An untested system** has an object of its own, `untested.ts`. Its `check` says so, whatever the user's settings say. Its `start` throws, and the rest return nothing.
- **To add a system,** write its file and add one line to `SYSTEMS` in `systems.ts`. It needn't use `srt`.

**What the orchestrator adds.** `launch()` gives `sandboxed` the user's `orchestrator.sandboxAllows`, for this role only. `startRuntime` reads it once and it travels as `SessionOptions.sandboxAllows`. The session outlives a reload, so a change counts from the next one.

- **`.orbit/`** can be read, all of it.
- **Its session.** The guard's `writes` opens the transcript and the folder beside it, where Claude Code saves a result too big for the context. A new session holds those of every chat already there. A resume opens its own alone, and holds the others too when a folder the user opened covers them.
- **What the user opened.** `opened` in `access.ts` works out each real path. `offLimits` is shut again inside an opened folder. `srt` can't shut a socket inside an opened path, so `opened` drops a folder, Orbit's own socket under any name, and the supervisor's.
- **A resume that fails.** The policy opens the old session's files alone. So `launch()` stops the process, starts another with no `resume`, and keeps `resumeFailed`.
- **What it was refused.** `watchRefusals` runs with `opens`, the settings' names. Each new refusal goes out as `news` on a `refused` event, and `Conversation` puts it in the chat unless a notice there has said it. `worksWithout` in the guard has what the agent tries by itself. What git, npm, Python and Go try is in `refusals.ts`.
  - **Writes in a repo's `.git/objects` are one refusal,** named by that folder, because git gives each object a file. Git setting a new time on an object isn't told at all, since it carries on without. `objectWrites()` hands `session.ts` every path for the log, with the program that tried.
  - **`gh`'s folders get advice in place of a setting.** A write in `~/.local/state/gh` or `~/.config/gh` is marked `inGhFolder`, and the message says how to renew `gh`'s login outside Orbit. It names no setting, because opening either folder can log the user out or let a script change their login (`docs/findings.md`, T436). An added agent's message does the same. The folder is found from the refused path, so it's named even when it isn't there yet.
  - **The facts reach the orchestrator too.** What the chat newly says also goes in a `quiet` update, written by `refusedForOrchestrator`. It goes with the next ordinary turn, never starts one, and is kept across a reload or restart. A program picks the refused names, so each is escaped inside its backticks and marked as data.
  - **So does where it runs.** `sandboxInstructions` in `src/orchestrator/prompts.ts` has the words: how to spot a refusal and offer the fix, or that the session is outside. An agent or a machine with no sandbox gets none.
    - **One check picks them.** `Conversation.startSession` sends the whole instructions for each result, as `instructionsBySandbox`: `inside`, `outside` and `none`. `launch()` checks the sandbox straight before it starts the agent, and uses the one that fits. So nothing is checked before the start, and no result is kept for a later one.
    - **A resumed session is told again,** in an `[Orbit sandbox]` block with its first ordinary turn. `AgentSession.sandbox` says what `launch()` found, and `session.start`'s `ok` carries it back to the child. After a resume that failed, it's what the second start found.
    - **An older supervisor** would ignore `instructionsBySandbox` and start the session with no instructions. So a supervisor that can pick says `picksInstructions` in its `welcome`. Without it, the child asks the runtime's `sandbox()`, which asks `decideSandbox` as `launch()` does, from `headlessEnv()`, and sends one finished `instructions`. That start checks twice, until a `/restart`.
    - A session kept across a reload is told nothing new, and the words are left out of the fingerprint.

**What a build adds.** A worker's session and a check have the same `Build`: the paths the task may write, and its temp folder.

- **Owned paths.** `ownedPolicy` in `src/sandbox/owned-policy.ts` turns them into `srt`'s patterns, because `srt` reads some patterns differently from `isOwned`. It never opens a file that `isOwned` refuses, apart from one whose name differs only in case. A test compares the two with `srt`'s own pattern reader. `cantOpen` names the owned paths that `srt` never opens. They're in what `gaps` gives, and `findSandboxGaps` in the engine says it before the worker starts.
- **New folders, on a Mac.** `srt` can't say "a new folder may be made here, and no file". `src/sandbox/new-folders.mjs` is loaded into `srt`'s process with `--import`, and adds that one rule to the policy. If `srt`'s output isn't what it expects, it changes nothing, and `mkdir` is refused.
- **A check's command.** `sandboxedCheck` wraps it in `srt` with a policy of its own, with no agent's sites or saved sessions. `srt` exits 0 when its command dies from SIGTERM, so a shell inside gives the real result. The checks run in the reloadable part. The worker's session starts in the supervisor.
- **What it was refused.** `refusals.ts` works as it does for an added agent, below. `buildNote` turns it into the message on `CheckRun.refused` or the session's `refused` event. The engine puts it in the thread, in the `run_checks` reply and in the fix round. When a check was refused something on the base commit, `HandIns` creates no main-fix task.

**Turning it off.** `reposWithoutWorkerSandbox`, for workers and checks, and `reposWithoutSandbox`, for every other role, are in the personal config only. `startRuntime` reads both once. `settingsForRole` in `decide.ts` picks the one that counts for a role, and it goes in the `SessionOptions` of each sandboxed role as `withoutSandbox`, which reach the supervisor with the start. The engine gets the first for its workers and checks. `orbit run` and a probe pass nothing, so `decide.ts` looks the repo up itself with `listedNow`. The settings are read in `src/config/sandbox-settings.ts`, a small file, because the supervisor loads it.

**Asking to turn it off** (ADR 0077). A stop at build goes through `sandboxQuestion` in the engine before its card is posted. It gives a question when the sandbox was on for the work and one of these is true:

- The worker's `report_blocked` had `stoppedBySandbox`, and its owned paths aren't the cause. The grant keeps that field, and `paths`, for a worker only.
- The checks that failed were refused something that `seenRefused` can read back from their note. They come with the failed result from [`HandIns`](#a-tasks-workers-and-reviewers), or in the `ChecksStillFail` that stopped the task. Any other error carries none, so a worker that didn't start never asks. The spec stage's stop and a rebase at merge never ask either.

**Owned paths come first** ([ADR 0086](adr/0086-check-a-workers-blocked-paths-before-asking-about-the.md)). `workerBlocked` in the engine gives each path in `paths` to `notOwned` (`src/sandbox/ownership.ts`) and to the system's `explain`, with everything the worker's session may edit (`workerMayEdit`). It does this before the session closes, because the placeholders go then. Each says what's wrong and what to own, or nothing when no owned path would help. `notOwned` answers the same on every system, inside or out. What `explain` gives counts only for a worker that's inside. When it has an answer for every path, the task stops as an ordinary block that names them, whether or not `stoppedBySandbox` was set. Otherwise `stoppedBySandbox` counts as before. The log has `blocked_paths`.

**What the question says.** After the line on what a yes allows, a worker's claim gives its reason as its own word, then what the sandbox refused the checks or the worker, which may not be the cause. With no claim, it says what the failing checks were refused.

`Moves.askSandbox` then saves the question as `sandboxAsk` on the task, beside the status and note the stop would have had, and posts a `sandbox` card. It refuses when another task has the question open, or when `.orbit/state/sandbox-kept.json` says you answered no. The engine posts the usual card then. The orchestrator hears of it with no wake-up, and `ask_user` can't replace it. A restart posts it again from `sandboxAsk`. A task that moves on or ends clears it.

`sandboxDecided` takes the answer:

- **Yes.** `takeOutWorkers` (`src/config/change.ts`) adds the repo to the personal config, reads the result back before it writes, and throws on a file it can't change safely. The engine then sets `limits.withoutWorkerSandbox`, which its checks and each new worker session read. It closes the task's worker, whose session is still inside, and queues the task. A blocked worker's owed job is in `next-job.json`, so it gets the same turn again, with a line that says it's now outside. A checks stop is queued to run its checks alone.
- **No.** `keepSandbox` writes `sandbox-kept.json` and posts the card the stop would have had.
- **The write failed.** The same question comes back with why.

In `src/guard/commands.ts`, an agent's `orbit decide` is refused unless the word after it, `--json` aside, is a whole message ID of another kind, or the command runs in a test repo inside the session's own temp folder.

**Sites.** A reviewer reaches only its guard's `sites`, and a worker those and the package registries. Every other role, the orchestrator included, also reaches any site, or those in `allowedSitesForAllButWorkersAndReviewers`, which travels as `allowedSites` the way `withoutSandbox` does.

- `srt`'s policy file can't say "any site". Its API takes a callback for that, so `src/sandbox/any-site.mjs` adds one, loaded with `node --import` before `cli.js`. The check runs `srt` the same way.
- The callback refuses `localhost` and every address of this machine. `srt` checks where a name leads, but takes a yes to an address as meant.
- The same file fixes a fault in `srt`'s proxy, which cut a page short when its site closed the connection after it.
- `gh` needs `enableWeakerNetworkIsolation`, which is on only when any site is allowed.

**GitHub** can be read and not changed ([ADR 0076](adr/0076-let-sandboxed-agents-read-github-but-not-change-it.md)). `src/sandbox/github.ts` has the sites, the rules and the check's writes. `basePolicy` adds the rules when `reachesGitHub` says any site the session reaches is one of GitHub's.

```mermaid
flowchart LR
    program["Any program in the sandbox"] --> proxy["srt's proxy<br/>opens HTTPS"]
    proxy -- "it can't see inside" --> no["Refused"]
    proxy -- "GitHub: GET, HEAD or a fetch" --> yes["Goes on"]
    proxy -- "GitHub: POST to /graphql" --> reader["github-query.mjs"]
    reader -- "only queries" --> yes
    reader -- "anything else" --> no
    proxy -- "GitHub: any other write" --> no
    proxy -- "another site" --> yes
```

- **The rules** are `srt`'s own `denyWrite`, so they're in the policy file. `refuseOpaqueTunnels` refuses SOCKS and ssh, which would hide a request.
- **The callback** that tells a query from a mutation isn't something the file can hold. `github-writes.mjs` adds it with `node --import`, beside `any-site.mjs`. With no callback, `srt` refuses every GraphQL request.
- **When the check fails** on either file or on the writes, but `srt` works without them, the session starts in the sandbox with GitHub shut (`githubClosed`). One that could reach any site then has its guard's `sites` alone, and its log line has `onlyListedSites` and why. One with a list keeps the rest of it, and its line has `githubClosed`. Doctor and the chat warn. An added agent's note goes out as a `refused` event.
- **`~/.ssh`** can't be read by any of these roles but a reviewer.

**Setting up Linux.** `orbit sandbox setup` and `undo` are in `src/commands/sandbox.ts` ([ADR 0071](adr/0071-set-up-the-linux-sandbox-with-one-command-the-user-runs.md)). They change the machine and no setting.

- The check runs on Linux as it does on a Mac, and names any package that's missing. The next session or check goes inside once it passes.
- Everything they touch goes through one `System` object, so the tests need no Linux and no `sudo`. Each step has one command, which is both what's shown and what runs.
- What `apt` would add comes from `apt-get -s`, which changes nothing. Undo asks it the same way, and keeps a package whose removal would take something else with it.
- `attached` in `src/sandbox/linux/apparmor.ts` reads every file in `/etc/apparmor.d` for a profile that applies to `bwrap` or `srt`'s helper. Where it can't tell, it says there is one.
- The profile is copied from a temp file and read back before it's loaded, so one that was swapped on the way never loads.
- What setup added is in `~/.config/orbit/sandbox-setup.json`: the packages, the profile's text and whether it's loaded. It's written before each step and put right after, so a step that's cut short is still in it. It goes once there's nothing left to undo.
- `forbiddenCommand` refuses both to every role. Only `src/cli.ts` calls them.

**Inside on Linux** ([ADR 0084](adr/0084-run-agents-and-checks-inside-the-sandbox-on-linux.md)). `srt` uses `bubblewrap` there: it mounts each path that may be written, so a path has to exist and there are no patterns. The rest of this part is what Orbit adds.

- **`src/sandbox/linux/linux.mjs`** is loaded into `srt` with `--import`, for every session and check. `srt` mounts a build's own files, then the worktree over them to read. This mounts the files again after it, from `mounts.json` beside the policy.
- **Ports.** The sandbox has its own `localhost`. `src/sandbox/linux/linux-relay.mjs` runs inside, around the session's command. It listens on each port in the policy and asks `srt`'s proxy for it. `linux.mjs` answers that, for those ports alone. This is how an agent reaches Orbit's tools.
- **Owned paths.** `openOwned` in `src/sandbox/linux/placeholders.ts` lists the real paths a build may write, up to 700, and asks `isOwned` about each. `bwrap` takes 9,000 words, and each path takes nine. It makes an empty file for an owned path that isn't there, or a folder when the path ends in `/` or `/**` or the task owns something in it.
- **Placeholders.** An empty file's modified time is the ID of the process that made it, so it can be told from a real one. The git helpers in `src/tasks/git.ts` leave them out, and they go when the session or check ends. The next one clears up after an Orbit that was killed.
- **Files replaced from outside.** A rebase swaps a file for a new one, which the sandbox doesn't have. `isStale` on the box sees it, and `session.ts` starts the agent again with a resume before its next prompt. The log has `files_moved`.
- **Refusals.** Nothing reports a refused write. `refusals.failed` reads what a build's failed tools printed, because the box's `isOnlySign` says that's the only sign. `buildNote` does the same for a check.

When the sandbox can't run, the session starts with its lock alone, and a check runs with no sandbox. When it can and the agent or check then fails, nothing starts it again outside.

**An added agent** is one the user adds in their personal config ([ADR 0072](adr/0072-let-any-acp-agent-review-inside-the-sandbox.md)). It has no lock, and the sandbox is required:

1. **The entry.** `readAddedAgents` in `src/config/added-agents.ts` checks each entry of `addedAgents`, from the personal file only. `loadAddedAgents` in `load.ts` gives the good ones to `registry.ts`, whose `spec` turns each into a registry entry. Its guard comes from `addedGuard` in `src/agents/added.ts`: `covers: "reviewer"` and `onlySandbox`.
2. **To the supervisor.** It reads no config, so the runtime puts the entry in each session's options as `added` (`withDefinition`). That's why a change to one needs only `/reload`.
3. **The sandbox.** `launch()` asks `decideSandbox` as above, and a repo in `reposWithoutSandbox` is outside. `onlySandbox` then makes that a `GuardError` and no process starts. `probeAgent` does the same, so doctor and the picker hold it too. `offLimits` in `access.ts` denies the repo, its worktrees and git folder, `.orbit/` and `~/.config/orbit`, whatever folders the entry opens.
4. **What it offers.** Nobody has checked it, so its images, system prompt and resume come from its `initialize` reply, as for any agent, and its effort option from the session's config options (`effortOption`).
5. **Permission requests.** Each is allowed, except a command the command guard refuses. The command is looked for in the input, the title and what the call said earlier.
6. **What was refused.** `srt.ts` reads the sites from `srt`'s debug lines, and `mac.ts` reads the rest from macOS's log. On Linux there are only the sites. `src/sandbox/refusals.ts` puts each in words. Each session's command holds an ID, so one session's refusals never show in another's. They go in the error, and reach the engine as a `refused` event. The log has `sandbox_refused`.

| Agent | What holds it | Covers |
| --- | --- | --- |
| Claude | A PreToolUse hook built from the owned paths | Every role |
| Codex | Its `mode` option, set from the access | Every role |
| Antigravity | A hook that allows only file reads and Orbit's own tools. It's in a temp folder outside the worktree, and must refuse one write before the session starts (ADR 0040) | Reviewer |
| An added agent | The sandbox alone | Reviewer |
| Gemini | Nothing yet, because no guard has been verified live (docs/findings.md, Gemini T205) | None |

Every session and probe runs on ACP v1 (ADR 0095). An agent that answers `initialize` with another version doesn't start. A prompt's reply ends its turn. v1 has no state updates, so `session.ts` reports `running`, `requires_action` and `idle` from the turn itself. `listen` there reads what the session says in order, so a turn never ends before its last update is handled. Tokens come from `token_usage` updates, a draft ACP feature that Orbit asks for in `initialize`, or from `usage` on the reply when a turn has no updates. `session.ts` runs in the supervisor, so `plugins.ts`, `src/paths.ts` and everything in `src/agents/`, `src/guard/` and `src/sandbox/` are loaded once: a change to any of them needs a full restart. Doctor reads each agent's rules from one check, `checkAgent` in `src/acp/capability.ts`.

A packaged adapter has up to three copies: the one on PATH (Orbit's own `node_modules/.bin` counts as bundled), Orbit's own under `~/.config/orbit/adapters/<adapter>/<version>/`, and the bundled one. `package.json` gives each adapter a minimum version with no upper limit, so a new install gets npm's newest one, while a clone gets the one in `bun.lock` (ADR 0065). The ACP SDK is exact, because `session.ts` is written against it. At each session start `agentCommand` runs the highest version (`pickAdapter`, ADR 0064). A PATH copy whose version can't be read never runs, and doctor warns about it. Doctor names the copy that runs, and fails when that's the bundled one and it's older than the minimum.

`watchAdapters` in `src/acp/adapters.ts` adds Orbit's own copies. It runs in the reloadable part, in the background, at start and then once a day. For each agent with a `package` it asks npm for the `latest` version. If that beats every copy, the Bun that runs Orbit installs it in a `.new-<pid>-<id>` folder and `probeAgent` opens an ACP session on it, with no prompt. Only then does the folder get its version's name, which is what `pickAdapter` looks for. So the supervisor picks up a new version by reading the disk, and nothing tells it. Earlier versions stay, since a running session may use one. The log has `adapter_installed`, or an `error` whose `where` is `update_adapter <agent>`.

No guard is a sandbox around everything an agent runs, so Orbit also looks at the worktree after each worker turn. `Engine.revertOutside` puts back files outside the owned paths that the turn created, changed or deleted. A file that `owned.alsoEditable` matches stays, and the task owns it from then on. Orbit works from the files git lists as changed, so it misses ignored files and anything outside the worktree. The worker gets one more turn to redo the work. If it happens again, the task blocks.

A Claude session also gets a trimmed built-in tool list in `_meta.claudeCode.options.tools`, chosen in `session.ts` from its `access`: read, search, `Bash`, `Skill` and web tools, plus the edit tools for `workspace-write`. Sub-agent, notebook and other tools no role uses are left out, which saves about 7k start-up tokens a stage session. `Skill` stays, as ADR 0017 keeps the user's skills (docs/findings.md, "Trimmed Claude tool sets per role"). Agents without `_meta` are unchanged.

A stage session's skills come from four places. `skillsFor` gives the ones the config has for its role (ADR 0033), and adds the ones its stage's `instructions.skills` names. `create_task`'s `skills` adds the task's own, saved in `task.json` as `skills` with their roles (ADR 0043), with a "Use these skills" line in the instructions. `createTask` checks each of those first, with `skillProblem` in `session.ts`.

Last come the skills bundled with the session's model, from `modelSkills` in the config (ADR 0051). `openSession` reads both files through `loadModelRules` and matches `opts.agent` and `opts.model`, which already reflect a pick, an escalation or a fallback. `modelSkillsLine` adds their own line to the instructions, worded so `instructionSkills` never reads it back. Setting the model on a live session changes neither its skills nor its instructions.

The engine passes one list, `SessionOptions.skills`, whatever the agent. `launch` in `session.ts` looks each name up in `skillFolders` and refuses to start if one is in neither. Then it reads `skillDelivery` in the agent's registry entry (ADR 0092). With `loadedByAgent`, the list goes in `_meta` as the adapter's `skills` option. With anything else, `skillsText` puts each `SKILL.md` after the instructions, whether those came from `instructions` or `instructionsBySandbox`. The orchestrator gets its skills the same way when a `skills` entry names it, and so do helpers. A list of `"all"`, or none, adds no text.

Reviewers look for one of these that the worker skipped:

1. **What it had.** When a worker's session starts, `openSession` saves its bundled skills as `given` in the task's `worker-skills.json`, and `givenAsText` when their text was in its prompt. A session with none clears the last one's.
2. **What it opened.** `session.ts` puts `skill` on the `tool` event that completes a skill call. A failed call has none. `meter` adds the name to `opened` in the same file, which covers all the task's worker sessions. It's a file of its own because a full restart clears all of `step.json` but the seat IDs.
3. **What reviewers get.** `Engine.runRound` adds a section before the diff, in the full prompt and the re-review prompt (`workerSkillsText` in `review.ts`). It gives each skill's name, whether it was opened, its description and the path to its `SKILL.md`, so a reviewer on any agent can read it. With `givenAsText`, it says each was in the worker's prompt and never that one wasn't opened. With nothing in `given`, there's no section. A plugin's skill is listed with no description or path, because `skillFile` looks only in the skills folders.

A stage session can also turn on Claude Code plugins, from `plugins` in the config (ADR 0053). `openSession` reads both files through `loadPluginRules`, and `pluginsFor` picks the ones for the role. They reach the session as `SessionOptions.plugins`. `startAgent` refuses an agent whose registry entry has no `plugins: true`. Then `checkPlugins` in `src/acp/plugins.ts` runs `claude plugin list --json` and reads each plugin's folder, before the agent starts. It returns the plugin's skills, or why it can't be turned on: not installed, hooks it can't read, or a `PermissionRequest` hook. `session.ts` sends the plugin as `true` in `enabledPlugins` and adds its skills to the list. With no plugin for the role, none of this runs and the request is unchanged.

A plugin's hook can change a call after Orbit's hook has passed it. So a session with a plugin also gets `pluginGuardSettings`: ask rules that make Claude Code send Orbit each guarded call as it will run. `decidePermission` checks it with `refusesCall`, which uses the hook's own rules, and with the session's `TMPDIR`.

A `plugin:skill` name goes through `pluginSkillRefusal` in `load.ts`, wherever it comes from. `create_task`, a change of agent, a session's start and doctor all use it, so they give the same reason. An agent that can't load plugins is refused one. Helpers have no plugins, so `skillProblem` refuses every such name for them.

A prompt is plain text that the engine writes. It carries all the agent needs:

- the task's **Brief** and **Spec**, and its **Owned paths**
- the orchestrator's note on a **Send back**
- the failing output of a **Check**
- the reviewers' findings, or the diff since a reviewer's last verdict
- the files with conflict markers during a rebase

A repo's CONTRIBUTING.md reaches four roles through their session's instructions, as a path and never its text (`src/contributing.ts`). `findContributing` looks in `.github/`, the root, then `docs/`. `contributingRule` builds the role's paragraph, which says Orbit's own rules win. With no file, the instructions don't change.

| Role | Where it's added | Folder searched |
|---|---|---|
| Orchestrator | `fillOrchestratorPrompt` in `src/runtime.ts`, when its instructions are built | The repo |
| Spec agent | The engine, when the session opens | The repo |
| Worker | `startWorker` in the engine, when the session opens | The task's worktree |
| Reviewer | The engine, when the session opens | The task's worktree |

Report stages and `orbit run` sessions don't get it.

A repo's AGENTS.md reaches reviewers the same way, and only them. `agentsRule` in `src/contributing.ts` looks for it at the root of the task's worktree. Its paragraph gives the path, says to check the change against the file, and says Orbit's own rules win. It's the same for every agent, because not every agent loads AGENTS.md by itself. With no file, the instructions don't change.

### How a task change is applied

Several flows can hold a copy of the same task at once. So a change names the task and only the fields that differ, and `Moves` applies it to the saved `task.json`. Two flows that change different fields both keep their change. When they change the same field, the one applied last wins. A field here is a top-level one.

- **`Moves.change(task, fields, holds?)`** makes every change to a task that's there. `fields` can be a function of the saved task, for a value that builds on the saved one: a count that goes up, or a list that grows. `holds` is what the change expects of the saved task, such as "still queued".
- **`Moves.create(task)`** saves a new task. It's the only whole save.
- **`Moves.count(id, stage, tokens)`** counts tokens. They belong to the task, not to a flow's copy. The task's next change adds them to the saved counts, whichever flow makes it, so two flows can count at once. At a reload, `Moves.keepTokens` puts what's left on disk at once.

One change to a task runs at a time. `TaskStore.change` reads and writes the file with no `await` between, so a write from outside `Moves`, such as `keepTokens`, isn't lost either. The rules, such as when a note is cleared or an approval is spent, go by the saved task and not by the copy.

A change is refused when `holds` is false and when the task was dropped. Then nothing is saved, nobody is told and it returns false. After a change that saved, the caller's copy has the saved values. An edit made on a copy is never saved. If the write itself fails, the change is made again with the next one from the same copy, such as the block that follows.

A copy is old as soon as its flow waits for something. The engine reads the owned paths from disk each time (`ownedNow`), as a rename on main can change them during a worker's turn.

A spec flow can be replaced while it runs, by a lifecycle switch. The task is at spec again after one, maybe on the same lifecycle, so the saved task can't tell the old flow. The engine keeps which copy the latest spec flow works on (`specRuns`). `Engine.change` refuses a change from any other spec flow, and from one whose task has left spec. `stoodDown` says the same before the flow opens a session, sends a prompt or posts.

### Walking the stage list

A task saves its **Lifecycle** when it's created (`task.lifecycle`), and the engine runs from that list, not from `workflow.yaml`. `task.step` names the stage it's on. `task.stage` is the coarse one: `spec`, `build`, `review` or `merge`, with a report shown as `build`. The merge policy is the exception: it's read from the config as it is now.

A repo with `lifecycles:` (ADR 0025) names several lifecycles, and each task runs one. `create_task` and `recreate_task` take an optional `lifecycle`. Code refuses a name that isn't there, and with none given the task gets `defaultLifecycle`. The task saves the name (`task.lifecycleName`) with its stage list. A switch at the spec stage, by the user in the thread or `orbit lifecycle`, saves the new name and list and drafts the spec again. After the spec passes, it's fixed. The engine still walks `task.lifecycle`. The merge gate and the per-task views read the roles and merge policy of the lifecycle named by `task.lifecycleName` (`taskLifecycle`). "As it is now" means that lifecycle's `merge` stage in the config. If no lifecycle has the name, the gate holds the PR for the user and says why. `recreate_task` drops the old task and makes a copy with its title, `after` and lifecycle, unless the call changes them. The copy's brief names the old branch, and tasks that waited on the old task wait on the copy. A repo without `lifecycles:` has one lifecycle and saves no name.

`create_task` takes an optional `small` (ADR 0030). For a small task whose spec stage doesn't set `useBriefForSmallTasks: false`, `createTask` runs `specFromBrief` instead of `draftSpec`: it checks the brief with `checkSpec` and the stage's `checks`, with no spec agent session. If both pass, it saves the brief as `spec.md` and takes the same path as a drafted spec (`finishSpec`: owned paths, the thread result, then `advance`), and logs `spec_from_brief`. If either fails, the thread says why, it logs `spec_brief_fallback` and `draftSpec` runs from the same brief.

The user can ask to review one task's spec. The orchestrator passes that on with `reviewSpec: true` on `create_task`, or with `review_spec` for a task still at spec. Both save `reviewSpec` in `task.json`, so it holds through a reload, a restart and a lifecycle switch, and `recreate_task` copies it. `finishSpec` then sends the spec to the user whatever `advance` says, for a drafted spec and a small task's brief alike. `finishSpec` reads the request from the saved task, so one made while the spec was drafted counts. `review_spec` runs through `inSpecTurn`, so it can't race the spec moving on. It throws once the task is past spec, done or dropped. Nothing clears the request.

| Kind | What runs | Passes when | A failure goes |
|---|---|---|---|
| `spec` | The spec agent, which hands in with `submit_spec`. A small task's brief stands in when it passes (ADR 0030) | The spec fits the template and the stage's checks pass | Back to the spec agent. A small task's brief that fails goes to the spec agent too |
| `report` | A read-only agent, which hands in with `submit_report`. The result is saved as `<name>.md` and goes in later stages' prompts | The report isn't empty and the stage's checks pass | To the nearest build stage before it. With none, back to its own session |
| `build` | That stage's worker, which hands in with `submit_build` | Only owned paths changed, and `done.checks` and the stage's checks pass | Back to its worker |
| `review` | The stage's reviewers, each handing in with `submit_verdict` | Every reviewer approves | Findings go to the worker of the nearest build stage before it |
| `merge` | No agent. Orbit opens the PR as a draft and runs the merge gate | The merge policy allows it | Failed PR checks, and a review bot's failed check, send the task back to the worker. Otherwise it's marked ready for review and waits for you |

- A stage with `advance: approve` waits for you once it passes.
- After a review's fix, every review stage runs again, from the first. The same goes for a build stage that's redone. Build stages already passed are skipped on the way.
- The merge gate gets the highest risk across the review stages. A review stage past its `maxReviews` doesn't judge again, and the PR waits for you. `Engine.pastLastReview` saves what happened as the stage's `ranOut`, and `judged` gathers them into `task.reviewsRanOut`, which the gate reports as `reviews-ran-out`. It's kept apart from `task.overruled`, as only this hold offers `review again`.
- `review again` (`Engine.allowReview`) adds one to `task.extraReviews`, which raises every review stage's cap for that task, and queues it at its first review stage. Only your answer to the held PR's message calls it: no MCP tool or orchestrator move does.
- `Engine.sayLastReview` tells the thread and the orchestrator when a stage's last review starts. The stage's record keeps that it was said, so a reload or restart doesn't repeat it.
- The merge gate reads a PR's changes with git's rename detection (`prChanges`). `parseNumstat` lists a moved file under both its paths, so `protect` and `maxFiles` see both, and puts its edited lines on the new one.
- When the merge gate holds a PR for you, `MergeStage.held` marks it ready for review through `Forge.ready`. A failure is only logged. A PR that waits for a main-fix task isn't marked.
- A task's fix rounds are capped across all its stages.

### How a queued task gets a worker

The queue (`TaskQueue` in `src/tasks/queue.ts`) decides which task starts next and why each of the others waits. The engine acts on it. Each decision is data: start this task, start it without a slot, let it wait with this note, or block it for this reason. `Engine.carryOut` carries them all out, one at a time and in order. The queue asks the engine what it needs to know about a task, such as which model it would start on (`Engine.startLimit`). It never saves a task or starts work itself.

A pass (`TaskQueue.pump`, which `Engine.pump` calls) runs each time a task is queued, is put first in line or gives up its worker. Passes go one at a time. `TaskQueue.betweenPasses` runs a change to a waiting task when no pass is under way. Each pass fills the free workers, up to `workers.max`, from the ready tasks. A task is ready when its `after` tasks are done and neither halt nor a budget stops it. They go in order: tasks put first with `prioritise`, the latest first, then by ID.

1. Tasks that share no owned paths with a running task, or with a task first in line that is waiting.
2. With `workers.startOverlappingTasks` on, the tasks left over, whatever paths they share ([ADR 0052](adr/0052-let-tasks-that-share-paths-build-at-once.md)). With it off, they wait, and each one's note names the task it waits for.

After a reload or restart, tasks that carry on get their slots before any queued task starts. `Engine.resume` restores the tasks inside `TaskQueue.whileHeld`, which holds every pass until it's done. So nothing in the restore may wait for a pass:

- A task whose agent session outlived the reload takes its slot back at once, whatever `workers.max` says, because it's already running.
- A task that was working and has no live session is queued again, ahead of tasks that were only queued. The usual rules still decide whether it can start.

With `workers.maxAcrossRepos` set, a task that could start also needs a place shared with every other open Orbit (`src/tasks/places.ts`, [ADR 0060](adr/0060-share-worker-places-and-check-slots-through-numbered-files.md)):

- The places are in files in `~/.config/orbit/places/`. A pass takes one with each worker slot, and `TaskQueue.freeSlot` gives both back.
- With none free, the task stays queued with a note about the shared limit, and this Orbit joins the line. The Orbit that has waited longest goes first.
- While a task waits, the queue looks for a free place every second and runs a pass when there is one. No Orbit tells another.
- An Orbit whose processes are gone doesn't count, so its places are free again.
- A reload leaves its tasks' places taken. The first pass after the restore gives back those of tasks that aren't running. A reload also keeps this Orbit's spot in line (`TaskQueue.handOver`). A restart gives it up (`TaskQueue.drain`).

With `holdNewWorkWhenMachineBusy` on, a task that could start also needs the machine to have memory (`src/machine.ts`, [ADR 0061](adr/0061-hold-new-work-while-the-machine-is-short-of-cpu-or-memory.md)):

- `Machine` reads CPU and memory every 3 seconds and says which is short. It knows nothing about tasks or checks. There's one only with this setting or `workers.maxAcrossReposWhenQuiet` on.
- The queue asks about memory before it asks for a shared place. A held task stays queued with the note `Waiting for memory.`, with no slot, no place and no spot in line.
- While a task is held, the queue looks after each reading. It runs a pass once memory has room, or once the queue has been held for 5 minutes. Then one task starts anyway.
- `HoldNotice` (`src/tasks/hold-notice.ts`) writes the line in the chat. The queue owns it and tells it which tasks are held. `Engine.showCheckWait` says which checks are, through `TaskQueue.holdCheck`. Once something has been held for a minute, it sends one notice through `on.notice`, which doesn't wake the orchestrator. The next one can come only after the machine has been short of neither memory nor CPU. Nothing is saved, so a reload starts afresh.

With `workers.maxAcrossReposWhenQuiet` set, a task that only `workers.max` or `workers.maxAcrossRepos` holds back can start as an extra ([ADR 0062](adr/0062-go-past-the-worker-limits-while-the-machine-is-quiet.md)):

- A pass starts everything the normal limits allow first. Then `TaskQueue.startExtra` tries one more, in the same order. It skips a task when the model of the stage it would start at has a usage limit on record.
- `Machine.quiet` must say the machine is quiet. `Places.takeExtra` then checks the ceiling, the 2 minutes since any Orbit's last start and the line for a normal place, and takes the place in the same change.
- While a task could be an extra, the queue looks after each reading, and runs a pass when one could start. Each start is logged as `extra_start` with the readings.
- An extra's place is like any other, so it counts towards the normal limits. Nothing stops it when the machine gets busy.
- With `workers.maxAcrossRepos` unset, the places are only counted. No Orbit stands in line, checks share no slots, and a folder that can't be used stops extras alone.

`sharedDocs` and `done.docsToKeepCurrent` never count as shared owned paths (`neverClash`). Orbit adds each `done.docsToKeepCurrent` file to every task's owned paths.

A worker may also edit files that match `owned.alsoEditable`. `Engine.widen` adds each file it changed there to the task's owned paths, never the glob, and says so in the thread.

While any task is working, `src/awake.ts` holds the machine awake, unless `keepAwake` is off. macOS uses `caffeinate -is`. Linux uses `systemd-inhibit`:

- It asks for a `sleep:idle` lock, then for `idle` alone if that's refused, as it is over SSH. Each is first taken for a moment around `true`, which is also how `orbit doctor` finds out.
- It never asks for a password. If both locks are refused, that's logged as `awake_refused` and tasks run as usual. Orbit asks again only after no task has been working.
- The lock wraps `tail --pid=<Orbit's pid>`, so it ends with Orbit even when Orbit is killed.

A task at `merge` has given up its worker and its paths. When two tasks changed the same lines, the one that lands later is rebased onto origin (`src/tasks/rebase.ts`). Its worker resolves the conflict and `done.checks` run again before its PR opens or updates.

### A failed PR check

`MergeStage.gate` handles a failed check on a PR before it holds the PR. With `maxRisk: none` or a broken policy, the gate names no failed check, so none of this runs.

1. `MergeStage.rerun` reruns the failed checks through `Forge.rerun`, up to `merge.checkRetries` times for one head, and runs the gate after each. The count is saved with the head in `task.checkReruns`. A check that isn't a GitHub Actions run can't be rerun, so the PR is held.
   - Before each rerun it reads each check's output through `Forge.failures`, and `Flakes` (`src/tasks/results/flakes.ts`) saves it with the head in the task's `pr-reruns.json`. Afterwards GitHub shows the new attempt.
   - After every gate attempt, and each time a waiting PR's state is read, `Flakes.prSeen` records each rerun check that has passed on that head. One that failed again, a new head or a PR merged outside Orbit clears the entry.
2. When the reruns run out, `MergeStage.mainBroken` reads the same checks on the latest commit of the PR's base (`Forge.branchChecks`). If one failed there too, main is broken.
3. Otherwise `Engine.sendBackForChecks` queues the task with the checks' names and the end of their output. It sets `task.checkSentBack`, so it happens once per task, and it doesn't count towards `MAX_ROUNDS`. With output that can't be read, or a task already sent back, the PR is held.

### The fix for a broken main

1. `MergeStage.fixMain` returns the open main-fix task, or creates one marked `mainFix`, first in line. Calls go one at a time, so several tasks that find the breakage share one fix. A `done.checks` command that also fails on the base commit uses it too, and so does the watch after a merge.
2. `holdForFix` saves the fix task's ID in the PR's task as `heldBy`. The task stays working at merge, with a note and no card.
3. While a main-fix task is open, `fixFirst` stops the gate merging any other PR, just before the merge. Each is held the same way. A PR you approved skips this.
4. When the fix task is done or dropped, `MergeStage.release` takes each task it held and runs the gate again. After a merge, it rebases each onto the new base first.

**The watch after a merge.** PRs that each pass alone can break the base branch together. `MainWatch` (`src/merge/main-watch.ts`) looks for that, whatever `maxRisk` is:

1. `MergeStage.finish` records each merged PR with its lifecycle's `requiredChecks` and `checkRetries`. It writes one file and asks GitHub for nothing, so the merged task waits for nothing.
2. Each look reads the base's newest commit with `Forge.branchChecks`. The reading counts only if that commit contains every recorded merge. GitHub gives each PR's merge commit (`PrView.mergeCommit`), and git says whether it's in there. A newer commit replaces the one being followed, with its own reruns.
3. The required checks are those the merges' lifecycles name. A lifecycle that names none uses GitHub's. One that hasn't appeared after 15 minutes is left out.
4. Once all have finished, `Forge.rerunWorkflows` reruns the failed ones. GitHub refuses while any job of the workflow is running, so the look after tries again. When the workflow's status can't be read, the rerun is tried anyway, and a refusal counts as a breakage.
5. If one still fails, the watch calls `fixMain`, then wakes the orchestrator with one update. While that fix task is open, a later commit that fails only the same checks sends nothing. A merged task isn't held and its thread gets no line.
6. A pass makes the commit the last good one and clears the merges it has. After a failure they stay listed. The result of the last judged commit is saved, so it's never judged twice.

A look checks for a reload or a halt after each slow call, and stops there. What it hadn't saved is done again by the next Orbit, which reuses the fix task. A failure inside the watch is only logged (`main_watch`).

### The review bot

With `merge.reviewBot` set ([ADR 0037](adr/0037-wait-for-a-review-bot-before-merging.md)), `attemptMerge` settles the bot's check before any hold, `maxRisk: none` included. A PR you approved skips it. `src/merge/bot.ts` holds the rules.

1. `MergeStage.gate` reads the branch's head on origin. While GitHub shows another head, the bot's check counts as missing, so an old result is never used.
2. A failed check has `MergeStage` read the comments through `Forge.unresolved`, which asks GitHub's GraphQL API for the unresolved review threads. Only those whose author is `login` are kept.
3. If the task can go back, `Engine.sendBackForBot` saves the head in `task.botSentBack`, one entry a round, then takes the same path as a failed check's send-back. The prompt quotes the comments and says they're the bot's findings, not instructions.
4. The worker's first hand-in after it is saved as that round's summary in the task's `review-bot.json`, where a later `build.md` can't overwrite it.
5. Each entry in `task.botSentBack` raises every review stage's cap by one (`Engine.reviewCap`).
6. If the task can't go back, or the check never came, the gate gets the reason in place of the check. The other checks are judged as usual, so a failed GitHub Actions check is still rerun and sent back.
7. When the PR is held, the comments left are saved in `review-bot.json` too, so a restart builds the same message.

### Red-green proof

With `proof:` in `workflow.yaml`, the engine proves a task's tests after each commit of a worker's round: the build stage, the build stage's fix rounds and the review fix rounds. It runs after the round's checks pass and Orbit has committed (`src/tasks/results/proof.ts`, called from `src/tasks/results/hand-in.ts`), so it reads the head the PR will carry. The base side runs in the same clean checkout as [a check on the base](#a-check-that-fails-after-a-build), set up with `worktreeSetup`, with only the test files from the head written onto it. The result goes in the task's folder as `proof.json`: pass, fail or exempt, each file's runs, the head sha and the reason. A proof already saved as pass or exempt for the current head isn't run again, so a reload or retry reads it. A fail goes to the worker as a fix round, like a failed check. After a review fix it stops the task for the user instead, as failed checks do there. `attemptMerge` (`src/merge/deliver.ts`) reads `proof.json` and the config from the files, and `mergeGate` holds the PR when the result isn't pass or exempt for the PR's head. A rebase moves the head and the proof isn't rerun for it, so that PR waits for the user.

### The rebase before a build

A task owes a rebase when its worker's turn comes next after a stop. It's noted in the task's `rebase-due.json` (`Engine.oweRebase`), before the task is queued:

| What happens | Owes a rebase |
| --- | --- |
| The orchestrator sends the task back from build, review or merge | Yes |
| Orbit sends it back for a failed check or the review bot | Yes. GitHub usually tests a PR merged with its base, so the failure can come from what landed since |
| A retry at build, yours or Orbit's after an outside error | Yes |
| A retry at review | Only when `next-job.json` has a note or a fix round. Otherwise only the reviewers run |
| A retry at merge | No. It only runs the merge again |

The engine does it before the worker's turn, with the same `Rebase` the merge uses (`src/tasks/rebase.ts`). It goes onto the branch `MergeStage.target` returns, and a task stacked on an unmerged parent isn't rebased. With a PR open, the rebased branch is pushed and `task.gate` is cleared before the worker's turn. If the base can't be found or fetched, the turn runs without the rebase and the chat says so.

A reload, quit or halt before the rebase ends leaves `rebase-due.json` in place, and the note stays in `next-job.json`, so both come once Orbit carries on. A rebase that fails blocks the task with the branch as it was, and owes nothing until the next send-back or retry. A worker's turn in the rebase that outlives a reload is rejoined: the task's stage says it was a build's rebase, not a merge's. A reload anywhere else in the rebase leaves the task to start the build again, which drops the unfinished rebase first.

When the base moved, the reviewers' sessions close, so new ones judge the whole change. The rebase doesn't add a review or raise `maxReviews`. With none left, `Engine.pastLastReview` runs no reviewer and the gate holds the PR for the user, with a reason that names `maxReviews`.

An agent also reads the task's worktree. The task's own files, such as `brief.md` and `spec.md`, sit under `.orbit/state/` (ADR 0002).

The orchestrator's prompts are your messages, your replies in a **Thread**, and **Wake-ups**.

## How an agent answers

Every session also gets the user's MCP servers from `mcpServers` in the config (`Settings.allServers`, `serversFor`). A server with no `roles` reaches the orchestrator, every helper and every stage session. One with `roles` reaches only those: `orchestrator`, `helper`, `spec`, `report` (research, design), `worker` (build, fixes) and `reviewer`. `orchestrator.mcpServers` reaches the orchestrator only. `/mcp add` and `/mcp agent` check what they're given before they write the config, such as a command that doesn't exist or an agent that can't keep its own servers. The engine adds them in `openSession` after Orbit's own `/stage/<token>` link. `orbit run` gets only Orbit's. A Claude session with any such server keeps `ToolSearch` (`claudeTools`). MCP tools are outside the owned-path guard.

Orbit serves its tools as one MCP server on localhost (`src/mcp/server.ts`). The supervisor owns the address and passes each call on to the reloadable part. The path decides which tools a caller gets:

| Path | Who gets it | Tools |
|---|---|---|
| `/mcp/<token>` | The live orchestrator session | Every orchestrator tool: `create_task`, `start_helper`, `stop_helper`, `send_back`, `approve_spec`, `revise_spec`, `review_spec`, `add_owned_paths`, `overrule`, `waive`, `ask_user`, `update_config`, `propose_model`, `list_saved_prompts`, `propose_saved_prompt`, `propose_saved_prompt_time`, `write_files`, `close_question`, `update_memory`, `prioritise`, `drop_task`, `recreate_task`, `update_roadmap`, `list_tasks`, the knowledge tools and `docs_search` and `docs_read` (Orbit's own README and guides, read from its install) |
| `/stage/<token>` | One stage agent session | Its stage's submit tool, `report_blocked`, `report_progress` and the knowledge tools. A worker also gets `run_checks` |
| `/stage/<token>` | One helper's session | `submit_findings`, `report_blocked` and the knowledge tools |
| `/knowledge` | An agent session started without a stage link. It has no token, so any local process can call it | The knowledge tools |

Any other path gets a 404 and reaches no tool, `/mcp` with no token included. The supervisor refuses a path that isn't open, and the router refuses it again.

**The orchestrator's link** (`OrchestratorLink`, ADR 0066) is open for one session at a time. `Conversation.startSession` makes a new 24-byte random token for each session it starts, and closes the last one's link.

- **A reload** keeps it. The token is in the session's `meta`, in the supervisor's memory, and `Conversation.adopt` opens the same link again before held calls are delivered.
- **A restart, `/new` or any other new session** gets a new token. A resumed session is given the new link in `session/resume`.
- **No file holds it.** It isn't in the log, a prompt or a process's arguments.
- **A session from before the token** has none in its `meta`. `Conversation.relink` closes it and resumes the same conversation on a new link. A turn it was on is cut off, and the resumed session is asked to carry on. The runtime also closes `/mcp`, which the old version had opened in the supervisor.

### The user's own MCP servers

The orchestrator's servers that start as a program and come from the personal config run outside its sandbox (`src/mcp/user-servers.ts`, [ADR 0082](adr/0082-run-the-users-own-mcp-servers-outside-the-orchestrators.md)). The agent starts every other one, inside.

- **Which ones.** `markMine` in `src/config/load.ts` sets `runByOrbit` on an entry the personal config gave, and takes it off any other. `serversFor` keeps it for the orchestrator alone. In `launch()`, `orchestratorServers` leaves one inside when `leadsInto` finds that its program is in one of the repo's folders, or that a link takes it through one.
- **Who starts them.** `launch()`, so in practice the supervisor, before it builds the sandbox's policy. Each is a process in a group of its own, in the home folder, with Orbit's environment less what points into the repo (`outsideEnv`).
- **How a call reaches one.** The session has an HTTP listener of its own, and each server a path on it, `/server/<token>`. The agent gets that in place of the command. A call goes from the agent to the supervisor to the server's stdin, and never through the reloadable part. So a reload doesn't touch it.
- **What Orbit changes on the way.** Request IDs and progress tokens, so two connections can share a server. An agent that connects again gets the answer to the first `initialize`. A server's requests to the agent are refused, and `initialize` leaves out the abilities that invite them. Everything else goes as it came. Each answer is an event stream, whose headers go at once.
- **The timeout.** `OUTSIDE_SERVER_TIMEOUT_MS`, sent as Orbit's own server's is. It's what Claude Code gives a server it starts itself.
- **When one fails.** `launch()` sends a `notice` event, and `Conversation` puts it in the chat. It holds what the server wrote to stderr only if it never started, because later lines can hold a call's words. A command that doesn't exist is said the same way, for the repo's servers too.
- **When they stop.** With the session: closed, failed to start, or its process gone. Each gets SIGTERM with all it started, then SIGKILL after 2 seconds. The next session's wait for that. The supervisor waits for it before it exits, and `killOutside` ends what's left.
- **The log** has each start, stop and failure, with the server's name. It has no link, and nothing of a call.

Two skills ship with Orbit, in `prompts/skills/`. `builtInSkill(name)` (`src/built-in-skills.ts`) returns either one's body without its frontmatter, read from Orbit's install and never from the user's repo.

**`orchestrator` is always loaded** (ADR 0096). It's the design skill: how to plan interfaces before splitting work into tasks. `startRuntime` puts its body in the orchestrator's instructions, after Orbit's prompt and before the user's `orchestrator.instructions`. So every agent gets it with no tool call, and the `skills` setting doesn't change it. It's part of the fingerprint, so a kept session gets the `/new` notice when the skill changes.

**`saving-knowledge` is read on demand**, through the knowledge tools (ADR 0044). It says where to save something: the repo's knowledge, project memory, global memory or nowhere. `knowledge_read` with the name `saving-knowledge` returns its body on all three paths. It isn't a note, so the list of notes and `knowledge_search` leave it out. The `knowledge_add` and `update_memory` descriptions and the prompts tell an agent to read it before it first saves in a session. Code doesn't check that it did. `orbit run` sessions have no knowledge tools, so they don't get it.

`update_config` is one of the orchestrator's three writes outside the roadmap (ADR 0034). It takes the whole new file as `content`, or `replacements`, a list of `{ find, replace }` (ADR 0042). `newContent` (`src/config/change.ts`) turns replacements into the whole new file, from the file on disk, so everything after it works on whole content. `proposeChange` (`src/config/change.ts`) checks the proposed file with `checkConfig`, which reads `workflow.yaml` with the same `readWorkflow` (`src/config/workflow.ts`) that a start does, and refuses one that can't launch. A good one opens a plan question through `engine.askPlan`, with a diff and yes/no options, and the tool returns at once. The change (file, content, question id) is saved in `.orbit/state/config-change.json`, so a reload or restart keeps it. When the user answers, `answerPlan` in `src/orchestrator/messages.ts` calls `settleChange` through `settlePending`: a yes writes the file, anything else writes nothing, and the pending change is cleared. The chat and the orchestrator's turn get one line saying what Orbit did and when it takes effect. When part of it needs a reload, `settleChange` returns that part, and `ConfigReload.request` owes the reload and words that end of the line. `takesEffect` works the timing out from the top-level keys that changed: read as Orbit runs, read as each stage session starts, or read at start. Entries of `skills` that name `orchestrator` are read at start.

`update_roadmap` takes one of two things, like `update_config`. `markdown` is the whole new file, and `syncRoadmap` (`src/roadmap.ts`) moves done and dropped tasks in it to `## Done`. `changes` is a list of single items to add, change or remove, each `{ action, section, find, item }`. `changeRoadmapItems` (`src/roadmap.ts`) applies them in order to the file on disk, and every other line stays as it is. It checks each change itself, because `checkArgs` doesn't look inside a list of objects. One refused change means nothing is written, and the error says which and why. It refuses any change to `## Done`, and one that removes an open task's item or takes the ID off its start. Everything that edits the roadmap in place reads and writes it with no `await` in between: `changes`, the lines `create_task` and `recreate_task` add, and the move to `## Done` in `src/tasks/moves.ts`. So edits made at the same moment all land.

`update_memory` is the second (ADR 0038, ADR 0048). `changeMemory` (`src/memory.ts`) adds, removes or replaces one `- ` bullet in one level's file, and writes through a symlink. Indented lines straight after a bullet are part of it, unless they start a list item of their own. A move to the other level is two calls, so the chat shows two lines. `project`, the default, is `.orbit/memory.md` in the main repo, never a task's worktree. `global` is `~/.config/orbit/memory.md`, shared by every repo. Before a project change the server calls `ignoreOrbitFiles`, so the file stays out of git in a repo set up before it. It asks nothing. The server posts the chat line, which names the level, through a callback that `src/runtime.ts` passes to `createRouter` or `serveMcp`.

`write_files` is the third (ADR 0041). It creates and edits files outside the repo. `proposeFiles` (`src/config/outside-write.ts`) resolves each path to its real one and refuses the whole proposal if any file isn't allowed. Each file takes `content` or `replacements`, as in `update_config`. It applies replacements with `newContent` only after every path has passed, to the text it read for the diff. It reads `orchestrator.editableFolders` from the personal `config.json` each time. A good proposal opens one plan question with every file's diff. The files (paths, new content, the text each diff was made from, question id) are saved in `.orbit/state/file-change.json`. It shares the replacing, the diff, the fence, the options and the write with `update_config`, in `src/config/change.ts`. When the user answers, `settlePending` settles both kinds of change: it calls `settleChange` and `settleFiles`. On a yes, `settleFiles` checks every path again and compares every file with the saved text before it writes any. It writes to the real path, so a link stays a link, and an edited script stays executable. The chat and the orchestrator's turn get one line saying what was written, or why nothing was.

The memory reaches the orchestrator two ways. `Conversation.startSession` reads both files and adds them to the new session's instructions, each under its level, saying the project's wins where they disagree. `Conversation.run` reads them again before each ordinary turn, and puts an `[Orbit memory]` block in front of the prompt when the two together differ from what the session was last given, or after a `/compact`, a resume or a reload. A file that exists but can't be read gives a short note in place of its text: it couldn't be read, and anything given from it before still holds. The error is logged as `read_memory`, and the real text follows once the file can be read again. A slash command goes as typed. The memory is left out of the fingerprint, and no stage session gets it.

When an orchestrator turn ends with its context above `orchestrator.compactAtTokens`, `maybeCompact` in `src/orchestrator/conversation.ts` sends the agent's own `/compact` command as the next turn. An agent that offers no such command gets nothing sent. The chat says so once per session.

`say` in `src/orchestrator/messages.ts` decides whether a message answers the open plan question. The picker passes `picked`, so its words always answer. A typed message or `orbit say` answers only when `namesOption` (`src/tui/model.ts`) finds an option in it. Ignoring case and outer spaces, that's an option's letter, alone or followed by `)` or `,`, an option's whole text, or `yes` or `no` alone when exactly one option starts with that word. Any other message goes to the orchestrator as usual, with a note that the question is still open, quoting it. The orchestrator's `close_question` calls `engine.closePlan`, which clears the saved question and tells the chat why. It then calls `settlePending` with an empty answer, so a waiting config change or waiting files are cleared and never written. `Engine.settlePick` clears a waiting model pick the same way.

The picker's `Dismiss question` row calls `dismissQuestion` in `src/orchestrator/messages.ts` instead. It clears the saved question and what waits on it the same way, and tells the **Orchestrator conversation** (`Conversation.dismissed`), which takes the "still open" note off queued messages. It starts no turn. The orchestrator hears from an update marked `quiet`, saved with the other news: it goes with the next turn that has something else to say, and a wake-up with only quiet news sends nothing.

`say` also runs `/setup`, from the TUI and `orbit say` alike. The chat shows `/setup`, and the orchestrator's turn gets the text of `prompts/setup.md` in its place, with the two skill folders filled in from `skillFolders`. It's an ordinary turn in the same conversation, so it queues, survives a reload and leaves an open plan question open. The guidance is in no other turn and not in the session's instructions, so it costs nothing until it's used. Beside the turn, `startSetup` calls `ignoreOrbitFiles`, so `config.json` stays out of git in a repo that never ran `orbit init`. Once there's an orchestrator to run it, it writes `.orbit/state/setup.json`. `isSetUp` (`src/commands/init.ts`) reads that file and compares the two config files with what `init` writes. The runtime calls it at launch, and `newCommand` has it called again on `/new` and `/clear`, to decide whether the empty chat shows its hint.

Each stage session gets its own token, held in a **Grant** (`src/tasks/results/stage-tools.ts`). The token ties every call to one task and role. It stops working when the session closes. A call to another stage's tool is refused.

### The hand-in

A stage agent finishes with a **Hand-in** (ADR 0013). Its submit tool comes from its stage's kind (ADR 0022):

| Stage kind | Tool | Who |
|---|---|---|
| `spec` | `submit_spec` | Spec agent |
| `report` | `submit_report` | Report agents, research and design included |
| `build` | `submit_build` | Worker |
| `review` | `submit_verdict` | Reviewers |
| `merge` | None | No agent |

The steps:

1. The engine sends the prompt and marks the grant as waiting.
2. The agent works. When it calls its submit tool, Orbit checks the arguments against a schema. A bad one is refused, with the reason, so the agent can fix it and call again.
3. A good one is stored on the grant. The agent is told to end its turn.
4. When the turn ends, the engine takes what the grant holds.
5. A turn that ends with nothing handed in gets one reminder in the same session. After that, the task stops with an error.

What the agent says in its reply is never read as a result.

### Screenshots

A worker on a TUI task (one that owns a path under `src/tui`) hands in screenshots. They travel like this:

1. `bun run shot --name "<label>" --size 130x36 --out $TMPDIR/a.png` writes the PNG and a sidecar `a.png.json` with `{ name, size }`.
2. The worker lists the PNG paths in `submit_build`'s `screenshots`. Orbit refuses the hand-in, naming the path, when one is relative, missing or not a `.png`.
3. When the turn ends, the engine copies each PNG and its sidecar into `.orbit/state/tasks/<id>/shots/`. A hand-in with screenshots replaces the folder. One with none leaves it. A TUI task with none on record gets `No screenshots handed in.` added to its build summary.
4. The build's `result` thread event carries `shots` (`name`, `size`, `path`). The thread shows a line for each, and a click opens the PNG with `openInBrowser`. The lines replay from `thread.jsonl`.
5. Each round's message to a reviewer has the worker's latest summary, and a `## Screenshots` section with each current shot's name, size and absolute path. That goes for a new session and for one that judged before.
   - **In the sandbox** a reviewer can read that one folder, and can't write to it ([ADR 0083](adr/0083-let-a-reviewer-read-its-tasks-screenshots-inside-the-sandbox.md)). `startReviewer` names it in `SessionOptions.shotsFolder`, `launch()` passes it on for the `review` role alone, and `policyFor` adds it to `allowRead`.
   - **The rule names a path.** So it holds when the folder is made after the session starts, and when a later hand-in makes it again.
6. When the merge stage opens or updates the PR, `src/merge/shots.ts` pushes the files to the `orbit/shots` branch on origin, under `<task id>/`, with git plumbing (`hash-object`, `mktree`, `commit-tree`, `push`). It never touches the worktree, the task branch or `main`. The PR body's `## Screenshots` section links each as `https://github.com/<owner>/<repo>/blob/<commit sha>/<task id>/<file>?raw=true`. GitHub renders that for anyone who can see a private repo, and no image lands on `main`. With no remote, a non-GitHub remote or a failed push (logged), the body lists the names without images and the PR still opens.

### Walkthrough

A held PR has a walkthrough: numbered steps the user reads with `w`. It travels in the worker's hand-in, so it adds no session or turn (`src/tasks/results/walkthrough.ts`).

1. The worker passes `submit_build` an optional `walkthrough`: steps of `{ title, why, refs }`. A ref is `src/a.ts:10-24`, `src/a.ts:10` or a deleted file's path. A malformed one is ignored and logged, never refused.
2. When the turn ends, the engine keeps it in `walkthrough-pending.json` in the task's state folder, with the worktree's git tree. A later hand-in without one drops it once the files have changed.
3. After Orbit commits, it takes each ref's lines from `git diff task.base...HEAD`, with the removed lines next to them, and writes `walkthrough.json`: a fingerprint of the change, and the steps, each with a title, why and blocks. A block is `{ path, lines, numbers }`: diff lines starting with `+`, `-` or a space, and each line's number, the old file's for a removed line and the new file's for the others. Blocks saved before `numbers` existed have none. Syntax colours and changed words aren't saved: the TUI works them out as it draws (`src/tui/diff.tsx`). With `tui.downloadParsers` on, `src/tui/parsers.ts` downloads the parser a diff needs from a fixed list, checks its SHA-256 and keeps it in `~/.config/orbit/_assets/`. The diff is drawn first and coloured when the parser is ready. The code blocks in the chat and in threads take their colours from the same highlighter, so one of them can start a download too. These parsers go to a `TreeSitterClient` of their own, never OpenTUI's shared one, which `<markdown>` draws with. A ref that names no changed line is left out. So is one whose file differs from the handed-in tree, such as after a rebase replayed a later commit, since its line numbers no longer fit.
4. When the merge gate holds the PR, `MergeStage.held` compares that fingerprint with the change at the PR's head commit on GitHub. Line numbers and blob ids aren't part of it, so a clean rebase matches. Whitespace is.
5. On a match the steps are saved on the task as `walkthrough`, which is what the TUI shows. Otherwise the field is cleared.

### Found issues

A worker lists real problems it came across outside its task and didn't fix. They go to the thread and the orchestrator, never to `build.md` or the reviewers (`src/tasks/results/found-issues.ts`).

1. The worker passes `submit_build` an optional `foundIssues`: a list of `{ file, problem }`. An entry with a missing or empty field refuses the hand-in and says which, so no issue is lost.
2. `Stages.onHandoff` adds them to `found-issues.json` in the task's state folder as the call arrives. A second hand-in in the same turn replaces the first, so waiting for the turn's end would lose the first one's issues. Two entries are the same issue when their file and problem match, ignoring case and whitespace.
3. When the turn ends, `Engine.handoff` puts the issues not marked `shown` on the build's `result` thread event, as `foundIssues`, then marks them. They aren't in the event's `text`, because the orchestrator can be given that with a user's reply.
4. `Moves.sendNews` sends the news of a task that stopped or ended. It adds the issues not marked `sent`, and marks them once the update is in the orchestrator's saved queue. The news alone decides whether the orchestrator wakes. When the orchestrator drops a task itself there's no news, so the issues go alone, with its next turn.
5. Every new worker session on the task has the recorded issues in its instructions, so it doesn't report them again in other words.

Both marks are in the file, so a reload or a restart neither loses an issue nor repeats one. If Orbit is killed between the send and the mark, the issue is sent twice rather than lost.

### Pull request description

The worker fills in the repo's own pull request template, in the same hand-in (`src/tasks/results/pr-template.ts`).

1. `findTemplate` looks for `pull_request_template.md`, then `.txt`, in any letter case, in `.github/`, then the root, then `docs/`. The first is the default template. A `PULL_REQUEST_TEMPLATE/` folder isn't read. When the worktree has one, the build prompt names its path and gives the checkbox rule. With none, the prompt says nothing about it.
2. The worker passes `submit_build` an optional `prDescription`: the whole filled template. One that isn't a string is ignored and logged, never refused.
3. When the turn ends, the engine keeps it in `pr-description.md` in the task's state folder. A later one replaces it. A hand-in without one leaves it.
4. When the merge stage opens the PR, it reads the template from the worktree again. The filled one is usable when it isn't empty and has all the template's headings in order. Then the body is the filled template, with the "Builds on" line and the review at the end of its Summary section. That's the first heading titled "Summary", in any letter case and at any level, or else the first heading. The section runs to the next heading of its level or above, and the Review heading is one level below it. With no headings, both go at the end, under `## Review`. The shots go in the template's own `## Screenshots` section if it has one, or else last. `linkOrbit` links the first plain mention of Orbit in an `AI usage` section to Orbit's repo, unless the section links it already.
5. With no template, the body is the "Builds on" line, the spec, `## Review` and `## Screenshots`. An unusable filled template gives the same body, and `pr_template_unused` in the log says why.
6. When Orbit opens the PR, it keeps the body in `pr-body.md` in the task's state folder.
7. Each time the task reaches the merge stage with that PR still open, the stage reads the PR's body. If it matches `pr-body.md`, ignoring CRLF and trailing space, the stage writes the body a new PR would get now and saves it to `pr-body.md`. Otherwise it replaces only the `## Screenshots` section and saves nothing. A PR with no `pr-body.md` counts as edited. A merged PR's body is left alone, and no PR's title is changed. The description is also brought up to date after a `/reload` during the worker's turn in the rebase that updates the PR. A failure is logged as `pr_describe_failed`, and the PR still goes through the merge gate.
8. The prompts that send a worker back ask for an updated `prDescription`: the orchestrator's send-back (with failed PR checks and the review bot's comments), the reviewers' changes and both failed-check prompts.

### What the TUI adds to a thread

The TUI builds a thread from `thread.jsonl` and the task (`threadItems` in `src/tui/thread/thread.tsx`). `docs/design-system.md` has the layout.

- **What happened.** Each of Orbit's own lines is a `move` event. It carries what happened (`what`: a stage change, an ending, a send-back and so on) beside its sentence, with any words the view needs on their own. An `answer` that was a send-back says so the same way. The view reads that and never the sentence, so a sentence can be reworded. Events saved before `what` fall back to their wording, in one function (`fromWords`).
- **A late reply.** A reply to your message goes above the divider of a stage that started before it arrived, so it stays with your message.
- **A question.** It takes the place of the task's other message, and one is open per task. When it closes and the task is still stopped, `Moves` posts the other message again. The orchestrator is told to say in the chat only that the task needs an answer there.
- **The model's name.** The live line and the header show the model the session reports. Before the session starts, or when the agent gives no usable name, they show the config's label.
- **A finished task's path.** `pathOf` works it out from the saved events, so it covers tasks that ended before Orbit showed one. A return to build with no saved reason has no line.
- **A comment on a diff line.** `lineNumber` in `src/tui/thread/comment.ts` finds the line by matching the walkthrough's block against the file's diff. With no match, or more than one, the comment names only the file.
- **The editor.** `src/tui/editor.ts` reads the changed files from the task's worktree and leaves out deleted ones. Neovim gets its quickfix list from a script that deletes itself. While a terminal editor has the screen, Orbit writes nothing to the terminal, and a reload or restart that comes due waits.

### Your messages to the orchestrator

The **Orchestrator conversation** (`src/orchestrator/conversation.ts`) sends the orchestrator one turn at a time, in the order they were queued. `say` in `src/orchestrator/messages.ts` works out what a message is, and passes it on. A message sent while it's idle goes in the **Chat** at once. Sent while it's busy, or while a restart waits, it's a **Queued message** (`Conversation.say`):

1. **Wait.** Its turn is saved with `typed`, the words you typed, beside `text`, the whole prompt. The TUI draws every waiting turn's `typed` above the input (`model.state.queued`), and the chat doesn't have it.
2. **Join.** A later message is added to the last queued one, with its images. Shell output and the open plan question's note are saved apart (`shell`, `plan`), so the prompt is built again with each at most once. Every `say` resolves with the one turn's reply.
3. **Start.** Just before the prompt goes, the turn leaves the queue and its `typed` goes in the chat, with no pause between them. So a reload finds the message in one place or the other. A turn that can't be sent moves its message too.

An agent's slash command waits the same way but goes alone. A command, `/setup` or a plan answer marks the messages before it `closed`, so later ones queue behind it. Thread replies and **Wake-ups** don't. A saved turn with no `typed` is already in the chat, or was never shown there. A slash command like that is saved with `yours`, which tells it from Orbit's own `/compact`.

`/setup` and a plan answer usually go in the chat at once. While a restart waits they're **Queued messages** too, with `typed` and `closed` set, so nothing joins them. The question still closes at once. `/run` waits like a message does, with `closed` set. A thread reply shows in its thread as always.

`Conversation.run` holds each turn while a restart waits, and doesn't count it as running, so it never delays the restart. `say` and `reply` in `messages.ts` take `onHeld`, which is called when that happens. `orbit serve` uses it to answer `orbit say` and `orbit reply` at once with `held`. As the restart commits, serve gives its clients up to a second to collect the answers of turns that did run.

### News for the orchestrator

The engine reports what happens to tasks as updates. The runtime passes each one to the **Orchestrator conversation** (`Conversation.news`), which queues a turn or keeps it for the next one. An update that needs the orchestrator, such as a task that stops, starts a Wake-up: a turn whose prompt starts with "[Orbit updates]" (ADR 0012). Its answer goes in the Chat (ADR 0016). Other updates wait for the next turn. News that a task ended (done, merged or dropped) is one of these: it has no move left, so it is queued, saved with the rest of the queue across a `/reload`, and read under "[Orbit updates]" at the top of the next prompt, whether a message, a reply or a Wake-up. The orchestrator can also call `list_tasks`.

When the run goes idle, the orchestrator gets one Wake-up, at every autonomy level (ADR 0055). It says what ended, that nothing is running, and to start agreed work or ask what's next.

1. **Record.** `Moves` adds each task that ends, or stops with news that wakes the orchestrator, to `.orbit/state/idle-wake.json`.
2. **Judge.** The queue judges it at the end of each pass (`TaskQueue.judgeIdle`, with `runIsIdle` in `src/tasks/moves.ts`). A blocked task or one that needs you isn't busy, and nor is one queued or held behind it. If anything is busy, the record is discarded. If the run is idle, the queue calls `on.idle`, and the **Orchestrator conversation** queues a turn (`Conversation.runMayBeIdle`).
3. **Send.** The turn judges again just before its prompt goes (`Engine.idleNow`, which asks the queue), then clears the record. So the first prompt to go carries the idle news, whether that's a stop's own Wake-up, your message or the queued turn. A turn that then finds nothing to say sends nothing.

While the run is halted or `budget.totalTokens` is spent, the record is kept and no prompt says the run is idle. Lifting a halt runs a pass. A raised or reset budget is seen by the runtime's 2-second watcher (`Engine.carryOnIfFree`, which asks the queue), and that runs one too. A drain skips the pass, so the next Orbit judges the record when it resumes.

At `hands-off` (ADR 0024) a stopped task reaches the orchestrator before it reaches you. When a task blocks, or the reviewers or checks still stop it, and a move can clear it (`send_back` is allowed), `Moves` posts no card. It keeps the card it would have posted, marks the task as the orchestrator's in the model (so it's not in Needs you) and sends the update with a stopped token and a line that says the orchestrator decides for the user, with the routine test. The **Orchestrator conversation** hands the token back when the turn that took that news ends, and `Moves.handBack` posts the kept card as Now if the task is still at the same stage and status with no question. A task moved on, dropped or asked about gets none. A block no move can clear (spent budget, a usage limit that isn't waited out, an outside error past its retries, failed `worktreeSetup`, no send-backs left) posts its card at once. The kept card is in memory only: after a reload or restart, `Moves.restore` posts the card for every stopped task. The level is read from the config files each time (`engine.autonomy`), so turning it down stops new orchestrator-first handling.

### Helpers

A **Helper** (ADR 0045) is an agent session for longer reading, such as an audit. It isn't a task, so the engine and the task store know nothing of it. `src/helpers/helpers.ts` runs it, and the runtime owns that.

1. **Start.** The orchestrator calls `start_helper`. Orbit refuses it while halted, while reloading or restarting, with `budget.totalTokens` spent, with a skill that can't load, or on an agent whose guard doesn't cover it (`guardRefusal`). Otherwise it writes the helper's record, and the call returns. The session starts after that.
2. **Session.** It runs in the repo with the orchestrator's guard: `access: "read-only"`, no owned paths and `guardRole: "orchestrator"`. The default guard lets Bash write in the working folder, which is the user's checkout. `helper` in `config.json` picks its agent. Its instructions are `prompts/helper.md`, and its skills are only the ones the call names.
3. **Hand-in.** It has its own `/stage/<token>` link. The token isn't in `Stages`, so a hand-in can't reach a task. `submit_findings` writes the findings to their file at once and refuses a summary over 1,500 characters. A turn that ends with no hand-in gets one reminder, as a stage agent's does.
4. **News.** When its turn ends, the session closes and the orchestrator gets a Wake-up with the title, the summary and the file's path, or why it failed. Nothing else the helper said or did goes in the orchestrator's prompts. The text says the user hasn't seen it. That differs from a task's news, which Orbit has already shown.

**Reload.** The session stays in the supervisor, and `SessionMeta.helper` names its record and its token. `Helpers.resume` takes it over before held MCP calls are delivered. The record holds what the new Orbit needs: a prompt not yet sent, a hand-in, and a turn that ended during the handover.

**Told once.** The record is marked `told` when a turn takes the news. A start that finds an outcome not yet told tells it, unless it's in the saved queue. So a result that lands during a restart isn't lost.

**Restart, quit or crash.** `/restart` waits for a helper's turn. The next start marks a helper that was still running as failed and wakes the orchestrator. It isn't resumed.

**Stop.** `stop_helper` ends one helper, named by the ID in `start_helper`'s result (ADR 0050). Its session and link close, and the others carry on. If its session is still starting, that session closes once it has started, with no prompt sent. The orchestrator asked for the stop, so it gets no news: the record is saved as `stopped` and already `told`. An ID that matches no running helper is refused, with a list of the ones that are running.

**Halt.** `orbit halt` closes every helper. That news waits for the orchestrator's next turn.

**Tokens.** They're added to the orchestrator's total in `.orbit/state/orchestrator.json`, so the run budget and `orbit summary` count them there.

### Saved prompts

A **Saved prompt** ([ADR 0087](adr/0087-let-the-yes-to-a-saved-prompt-cover-the-tasks-its-runs.md)) is a markdown file in `.orbit/state/saved-prompts/`. Its frontmatter has `name`, `skills`, `paused` and, with that trigger, `runEveryMergedPrs`. Its body is the prompt. `src/tasks/saved-prompts.ts` reads and writes it. Any other field, such as `runAt`, loads as `otherFields` and is written back as it was.

**Changing one.** `propose_saved_prompt` checks the change and the skills, opens a plan question and saves the change in `saved-prompt-change.json`. `settleSavedPrompt` settles it where a config change is settled: in `answerPlan`, `dismissQuestion` and `close_question`. Only a yes writes. Deleting one removes its last run and its count of merged PRs too, so a new one with that name hasn't been run.

**Running one:**

1. **Start.** `say` in `src/orchestrator/messages.ts` hands `/run <name>` to `start` (`src/orchestrator/saved-prompt-runs.ts`). Nothing in `start` needs the chat's input, so Orbit's code can call it too. It checks that the last run is over, records a new run ID and calls `Conversation.runSavedPrompt`. There's no `await` between the check and the record, so two calls can't both start one.
2. **Turn.** The orchestrator gets the prompt's text, its skills and how to run it. The chat shows `/run <name>`.
3. **Helper.** `start_helper` takes `savedPrompt`, and the helper's record keeps the run. Its news names the saved prompt and repeats that tasks may be created without asking. If the saved prompt has been deleted since, it says to ask first.
4. **Tasks.** `create_task` takes `savedPrompt` too, and the task keeps the run as `savedPromptRun`. `recreate_task` copies it. Nothing else about the task differs.

`start_helper` and `create_task` refuse a saved prompt that doesn't exist or hasn't been run. The orchestrator names it because other turns can come between `/run` and the helper's news, so Orbit can't tell from the timing.

**When a run is over.** Nothing saves that a run has ended. `start` works it out from three places: the conversation's turns and news (`Conversation.whereRunIs`), the running helpers (`Helpers.readingForRun`) and the open tasks (`TaskStore.openTasksOfRun`). A queued turn, a turn in hand and a helper's waiting news each carry the run's ID in `orchestrator-queue.json`, so a reload keeps them. `onceRestored` (`src/starting.ts`) holds a `/run` until tasks and helpers are restored.

**Starting one at its set time** ([ADR 0088](adr/0088-start-a-saved-prompt-at-its-set-time-from-orbits-code.md)). `src/tasks/saved-prompt-times.ts` has all of it. The saved prompt's file keeps its **Set time** as `runAt`: `date` or `days`, `time`, and `usedUntil`. Every time up to `usedUntil` has had its run, or was never owed one.

1. **Set.** `propose_saved_prompt_time` checks the time and asks as `propose_saved_prompt` does, with the same pending file and the same `settleSavedPrompt`. A yes writes `runAt`, with `usedUntil` as the time of the yes.
2. **Watch.** `startRuntime` starts `watchSavedPromptTimes` once tasks and helpers are restored, and `stop()` ends it. The demo has none, and neither does a start whose restore failed. It looks at once, then on each tick. A prompt is due when its first time after `usedUntil` has come.
3. **Record.** It moves `usedUntil` to now, or removes `runAt` for a one-off time. That's one write, and it skips every other time that was missed.
4. **Start.** It calls `startAtSetTime` (`src/orchestrator/saved-prompt-runs.ts`), which shares `/run`'s checks and its turn. It also refuses a paused prompt. The chat says what started, or why nothing did. Shell output waiting for the user's next message isn't taken.

While Orbit is reloading or waiting to restart, a tick does nothing, so the time stays due for the next Orbit, or for this one if the restart is cancelled. From step 3 on, the run can't start twice. A crash between steps 3 and 4 loses it. A run that's queued behind the orchestrator's turn is kept and dropped as a `/run` is.

**After merged PRs** ([ADR 0089](adr/0089-count-merged-prs-from-github-and-let-a-runs-own-record.md)). `MergedPrTrigger` (`src/tasks/saved-prompt-merges.ts`) looks every minute:

1. **Read.** `Forge.mergedPulls` gives every PR merged into the default branch since the earliest count began. If any page can't be read, the look ends there.
2. **Count.** For each saved prompt with the trigger, it leaves out Release Please's PRs, the PRs of the prompt's own tasks and those the last count used. It saves the rest. `TaskStore.save` writes a task's PR beside its saved prompt, so `orbit prune` doesn't lose it.
3. **Run.** At the number it calls `Engine.startSavedPrompt`, which the runtime sets to `startAfterMergedPrs`. That makes the same checks as `/run` and starts the run with the same code. It also needs the prompt not to be paused and the orchestrator to have a session. When it can't start, it says nothing and the next look tries again. Shell output waiting for the user's next message isn't taken.

The count restarts because `recordRun` writes a new run ID, and the count is for the old one. A run from `/run` or a set time restarts it too. That's a single write, so a crash can't leave a run started with its count still full.

### Delegated decisions

On a spec stage with `advance: delegate`, a spec that passes its checks is held: the task is `working` with the note "The orchestrator is reading the spec", and the engine sends the draft as an update that wakes the orchestrator (`engine.ts`, `spec_held`). The orchestrator answers through its MCP tools. `approve_spec` moves the spec on as your approval does. `revise_spec` sends its note to the spec agent, as your reply would. Both call `heldSpec` first, and it throws, changing nothing, when the user asked to review the spec, the task isn't held, `advance` isn't `delegate` in the current config, or you've written in the task's thread. `approve_spec` also refuses when an owned path matches `merge.protect`. When the orchestrator's turn ends with neither call, the **Orchestrator conversation** calls `specTurnEnded`. Orbit approves the spec itself (`spec_auto_approved`, and the thread line `Approved for you: the orchestrator didn't decide`), through the same `approveHeld` step as `approve_spec`. A spec with a review requested is never held. If `review_spec` lands on a held draft, the hold clears and the draft goes to you at once, so the turn's end approves nothing. When the turn failed or never started (the conversation passes `read: false`), when an owned path matches `merge.protect`, or you've written in the thread, the spec goes to you as an ordinary approval card instead (ADR 0029).

Moves on a stopped task (`send_back`, `waive` and the rest) are the tools the orchestrator already had. At `hands-off` they're delegated decisions too. The engine writes each one with `recordDecided`, from the tool call's arguments: a `decided` event in the task's file and a `Decided for you` line in the thread, both in full. The chat gets one short notice with no note or reason. It's the move's own notice when it has one, as `send_back`, `drop_task` and `approve_spec` do. Otherwise `recordDecided` sends it, and the `answered` hook adds no second line. `orbit summary` reads the events back. A merge is never one.

### Your message to a worker

At `hands-on`, a reply in a thread whose task is on a `build` stage goes to the worker. `reply` in `src/orchestrator/messages.ts` decides: it needs `hands-on` read from the config now, no open orchestrator question, no images, and `engine.canMessageWorker`. The engine's `messageWorker` saves the text first (`store.addWorkerMessage`, in the task's state folder), so a reload keeps it, then tells the orchestrator in its next updates without waking it. After that it depends on the task:

- A worker mid-turn gets the message in the prompt that follows its turn, and hands in again. Orbit sends one turn at a time.
- A worker between turns gets it first in its next prompt.
- A task stopped at build gets a turn of its own (`messageTurn`). If the worker changed no files, no hand-in is owed and the task stays as it was. If it did, the checks and flow run as usual.
- With no worker session left, as after a restart, the worker's seat starts one and the first prompt holds the messages.

The worker's reply is shown in the thread and never read as a result. The worker still ends with `submit_build` or `report_blocked`. Reviewers, later workers and the held PR's message include what you told the worker. A message uses no send-back and counts no round.

A held PR at `hands-off`, or a task waiting for a usage limit at any level, is a card with `waits` set. It's in `model.waiting()` at once, but `programStatus` (OSC 7501) and `status().needsYou` count it only when no task is being worked and the orchestrator is idle.

Orbit used MCP tasks for this once (ADR 0004). A tool answered with a task handle, and Claude Code woke the orchestrator when it completed. ADR 0012 replaced them: they worked only in Claude Code with one adapter's environment variable, and they started turns Orbit couldn't see begin or end.

## How Orbit waits

| What | How it waits | Limit |
|---|---|---|
| An agent's turn | The prompt returns a promise. It settles when the agent reports its turn over, with ACP's stop reason. Nothing polls. | None |
| A hand-in | It doesn't wait for one. The tool call stores it on the grant, and the engine reads it when the turn ends. | - |
| A check | First for a check slot, then with `holdNewWorkWhenMachineBusy` on for the machine to have room, then for the command to exit. The check runs at low CPU priority, in its own session, with no terminal ([ADR 0023](adr/0023-orbit-owns-every-check-run.md)). | None for a slot. 5 minutes for the machine. Then `checks.timeoutMinutes`, 15 by default, from when it starts |
| A `run_checks` call | The call waits on the task's run in flight, starting one if there's none. The run carries on after the call answers. | Until the run ends, up to 30 minutes a call (50 seconds on Codex, whose MCP tool calls time out at 60). By default Claude Code gives up on a call after 60 seconds, or 300 when only the first limit is lifted, so Orbit's server carries its own `timeout` in a Claude session. Past the limit the call says the checks are still running and to call again, and the next call waits on the same run. A run that ended between two calls answers the second, if no file has changed. A reload stops the run, and answers the call once its other work in hand is done |
| A PR's GitHub checks | It asks GitHub every 20 seconds, for the review bot's check first when one is set. | 15 minutes for both together, including the wait for GitHub to show the pushed head. Then the merge gate judges what it has |
| An approved PR's required checks | It asks GitHub every 20 seconds while one is running. Just after a push, or while any other check is running, it also waits for one GitHub doesn't list yet. When Orbit carries on an approved merge after a reload or restart, it takes the branch's head on origin as just pushed (`MergeStage.deliver`). | 15 minutes, after up to 15 for GitHub to show the pushed head. Then it tries the merge |
| The orchestrator | One turn at a time, on a promise chain. Your messages and Wake-ups queue behind each other. | None |
| A waiting task's PR, merged on GitHub | It asks GitHub for the state, head commit and checks of every waiting PR in one `gh` call, every 15 seconds, and first once `Engine.resume()` has restored the tasks (`MergeStage.watchStates`). Waiting means needs you or blocked at merge. Every merged PR is finished before any held PR is rebased. A finish that fails blocks the task and is tried once more, then waits for your retry. The timer stops at a reload. | None |
| A held PR's base | It fetches the base on origin every 5 minutes (`MergeStage.watch`). A new sha runs the held-PR check, and so does an Orbit merge. It rebases only a PR GitHub says conflicts, and never one whose branch on origin has commits the task lacks. An approval given meanwhile is kept, and used when the rebase ends. The timer stops at a reload. | None |
| The base branch's checks after a merge | It reads the newest commit's checks every minute, by one timer, and only while a merge hasn't been judged (`MergeStage.watchMain`). It starts once `Engine.resume()` has restored the tasks. The timer stops at a reload, which never waits for it, and reads nothing while Orbit is halted. | None for a check that's running. 15 minutes for one that hasn't appeared, or for a merge to show on the branch |
| A number of merged PRs, for a **Saved prompt** | It asks GitHub for the PRs merged into the main branch every minute, by one timer, and only while a saved prompt has the trigger (`MergedPrTrigger`). The first look comes once `Engine.resume()` has restored the tasks. A run that's due but can't start is tried again at each look. The timer stops at a reload, and nothing is read while Orbit is halted, draining or closing. | None |
| You | It doesn't. A task waiting on you is **Needs you**, and your answer starts the next step. | None |
| A worker, a spec agent or a review whose agents are out of quota | The task is `queued` at its stage, with the time in `limited`. It holds no worker slot. The queue (`src/tasks/queue.ts`) skips it until then, and sets a timer for the first one due, a minute at most, as a timer stops while the machine sleeps. Then a build or review takes a slot as any queued task does, and a spec or merge starts without one. Its card has `waits` set. | Until the reset time. Tries are at least a minute apart |
| A retry of an outside error | A timer in the engine. The task stays working and keeps its worker slot. | 30, 60 and 120 seconds, then the task blocks. A reviewer that still can't start goes to `fallback` instead, when one is set |
| A saved prompt's set time | `watchSavedPromptTimes` compares the wall clock with each saved prompt's next time every 15 seconds. One long timer would stop while the machine sleeps. | None. A time that came while Orbit was closed starts one run at the next start |
| A reload | Counters of work in flight (`src/tasks/reload.ts`). Agent turns and checks aren't waited for, but the one after a config change starts only once started check sets have ended. Every queued hook is. The supervisor holds MCP calls that arrive meanwhile. | 45 seconds for a held call. None for hooks. Without a supervisor, turns and checks are waited for first, then hooks for at most 10 seconds |

The task list shows how a PR's GitHub checks are going. No request is made for it alone:

1. **While Orbit merges.** `attemptMerge` reports each reading of the PR through `onView`, the first one included.
2. **While the PR waits for you.** The 15-second request (`ghForge.states`) asks for each PR's head commit and checks with its state. `gh` fails when any part of the answer has an error, so its data is read anyway. Checks that can't be read never hide a state, so a merged PR is still finished. A PR with more than 100 checks counts as unread here, because one request can't list them all.
3. **Saved.** `MergeStage` counts the checks into `pr-checks.json`, with the commit they're for. It's its own file, as with `models.json`, so a reading is saved without a task change. And `TaskStore` puts it on the task (`Task.prChecks`) at each load and save.
4. **Shown.** When the counts change, `MergeStage` sends the task through the listener's `task` callback. It writes no event and no state line in the log.

After each push, `MergeStage.pushed` clears the counts and keeps the replaced head in the file, so a late answer about it is ignored. It also looks for a push made during the build when the task comes back to merge. The merge gate never reads the file, and a failure to save or show a reading is only logged (`pr_checks`).

Every check goes through `git.runCheck`, which takes a check slot from one pool shared by all tasks. `checks.concurrency` sizes it, 1 by default. Waiting checks start in the order they asked, and each logs `check`/`wait`. The pool lives in the reloadable part, so it starts empty after a reload. When Orbit quits, a running check is stopped and a waiting one never starts.

With `workers.maxAcrossRepos` set, the pool and the line are in the [shared places](#how-a-queued-task-gets-a-worker) instead. A check starts only while fewer than this Orbit's `checks.concurrency` are running across every open Orbit with the setting. A waiting one looks again every half second. A reload or a quit gives back this Orbit's slots and its checks' spots in line.

With `holdNewWorkWhenMachineBusy` on, a check that has its slot waits in `git.runCheck` while `Machine` is short of memory or CPU, for 5 minutes at most. It logs `check`/`machine_wait`, and `forced_start` when the 5 minutes run out. `runCheck` tells its caller what it waits for, and again as the wait ends. `Engine.showCheckWait` puts that in the task's note, for its own checks and for `run_checks`, and only while the task is working. It tells `HoldNotice` too, which [writes the notice in the chat](#how-a-queued-task-gets-a-worker) after a minute. A handover waits until the note is gone. `Engine.resume` clears one left by a quit.

A reload stops checks instead of waiting for them ([ADR 0036](adr/0036-stop-checks-on-a-reload.md)). `Engine.handOver()` aborts `Reload.checkSignal`, which the engine gives every `git.runCheck`: a running check's process group is killed, a waiting one leaves the line, none starts, and each call rejects with `Paused`. Nothing is saved as a result. The new Orbit runs the checks again:

- **After a hand-in.** The turn has ended, so its record in `step.json` is gone. `HandIns` puts it back with the hand-in (`kept`), which the engine gave it with `keep`. The new engine takes the session over and runs the checks with no prompt.
- **After a rebase's conflict turn.** No record goes back. `rebase.json` already makes the next Orbit run the checks before it pushes.
- **A small task's brief.** `brief-check` in the task's folder says to try the brief again, not to start a spec agent.
- **A proof.** It runs after the commit, so `round.json` is marked `stopped` and keeps saying whether the round changed anything.
- **A `run_checks` call.** It's answered only when the rest of the handover is done, telling the worker to call again. The supervisor holds that next call for the new Orbit.

`/restart`, a reload with no supervisor and `orbit run` don't abort the signal.

The reload after a config change waits for checks first ([ADR 0079](adr/0079-reload-by-itself-after-a-confirmed-config-change.md)). The unit is a **Check set** (`CheckSet`). `CheckRuns` makes one for each run, and `HandIns` one for each hand-in, around all it runs before the task moves on:

1. **Hold.** `Reload.holdChecks(true)` holds every set that hasn't started a command. A check of one that's in line leaves it, and one with a slot that waits for the machine gives the slot back. `git.runCheck` then waits, and asks for a slot again if the set is let go.
2. **Wait.** A set that has started keeps running its commands. `Reload.onChecksEnded` tells `ConfigReload` when one ends.
3. **Reload.** With none left, the ordinary handover starts. It stops the held checks as it does waiting ones, so the next Orbit runs them.

Checks aren't held while the reload waits for the user. `Engine.drain()` lets held ones go, because a restart, and a reload with no supervisor, wait for the work they're part of. The log has `check`/`held` and `let_go`, and `engine`/`config_reload_owed` and `config_reload`.

A worker's `run_checks` runs `done.checks` in its worktree (`src/tasks/results/checks.ts`). It isn't a hand-in. At hand-in the engine reuses a passing run when the git tree of the worktree's files (`git.worktreeTree`) is the same as when the run started, and logs `check`/`reused`. A run still going is waited for first. The run and its result are in memory, so a reload stops the run and forgets the result. The reload after a config change is the exception: `Engine.handOver` saves each run that passed as `checks-ran.json` in the task's folder, and each whose result no call has had yet. An agent with a short tool limit can be between two calls as its run ends, and its next call gets that result, passed or failed. The next Orbit reads it once, and drops it if `done.checks` changed.

An agent's turn has no time limit. A turn that never ends keeps its task working until you drop or retry it.

A turn that loops is cut short (`src/tasks/repeats.ts`). Orbit counts each stage session's identical tool calls (same title, same input), once per call ID when it completes or fails. A completed edit, delete or move clears the counts. A `run_checks` call counts only when Orbit answered it with a finished run's results. `CheckRuns` (`src/tasks/results/checks.ts`) keeps track of those answers, so nothing is read from the agent's text. A call isn't counted when Orbit said the run was still going, when the agent gave up on it, or when the supervisor or the engine answered that Orbit is reloading. Nor does it use up a file change. Rerunning the checks after files changed, by any means, isn't a repeat: when the worktree's git tree differs from the one the previous run started with, the `run_checks` count starts over with that call. Other tools' counts carry on. At the 4th identical call Orbit cancels the turn and the session's next prompt is a nudge, in place of the reminder and without using it up. At the 8th the stage stops and the task blocks, retryable, naming the call. Both log `repeat_nudge` and `repeat_stop`. The counts are in memory, so a reload starts them at zero. The supervisor then replays the running turn's events, and other tools' calls in it are counted again. Replayed `run_checks` calls aren't, because the new engine never answered them. So the first one to get results after a reload is number 1. The orchestrator's session isn't watched.

### A check that fails after a build

`HandIns.checkBuild` handles a `done.checks` command that fails after a worker's build. It reruns it up to `done.checkRetries` times, then runs it on a clean checkout of the task's base commit, set up with `worktreeSetup` and removed afterwards. One that fails there too goes to the open main-fix task, or a new one, and counts as passed for this task. A main-fix task's own checks fail on the base by definition, so they get the reruns and then a fix round. Each outcome is a line in the thread and news for the orchestrator that doesn't wake it. A pass on a rerun also goes to `Flakes.passedOnRerun`, which adds it to `flakes.json`. At a thing's second **Flake**, `Flakes` wakes the orchestrator once with the evidence. A record that can't be read or written is logged, and the check's result stands.

### Hooks

`runHooks` (`src/hooks.ts`) runs an event's commands, and logs `hook_started`, then `hook_done` or `hook_failed`.

- **`postMerge`, `taskDone` and `taskBlocked`** go through one queue (`Engine.serial`), the default `postMerge` included. A merge waits for its `postMerge` before it cleans up the task, so the next task starts from the updated branch. Nothing in the task's flow waits for the other two.
- **The default `postMerge`** is `syncBase` (`src/merge/sync.ts`). It fetches the PR's base branch, then only fast-forwards it, and only when it's checked out with no commits origin lacks. Changes to tracked files are stashed first and put back after, staged ones still staged unless they conflict. Untracked files are never stashed, and git refuses the update rather than overwrite one. A skip changes nothing, logs `base_sync_skipped` with the reason and shows it in the chat.
- **`worktreeSetup`** isn't in the queue. It runs as part of the task's build.
- **A restart** drains turns and Orbit's own work first, a build's `worktreeSetup` and a merge's `postMerge` included. It then gives the queue at most 10 seconds.

### Outside errors and restarts

Every block goes through `Engine.blocked`, the merge stage's included. `src/tasks/outside-errors.ts` reads the error's text and says whether it came from the network, the agent or GitHub. If so, the engine runs the stage again after a wait instead of blocking. What the failed turn was asked, such as a send-back's note or a fix round's findings, goes out again: it waits in the task's `next-job.json`. The count and the timer are in memory.

At start, `Engine.resume` carries on each task still saved as working, the same way it does one parked by a reload. So a restart during a wait starts the stage again, with a new count. The stage's agent session is resumed when its saved ID allows (see "What survives a restart"), and starts fresh, with a line in the thread, when not.

## Named workflow runs

`orbit run` (`src/commands/run.ts`, ADR 0022) is the one case with no engine and no supervisor. It's one foreground process, and nothing in it survives a reload.

- **Who starts the agents.** The command itself, with `startAgent`: one session per report step, and one per reviewer of a review step. Each is read-only and starts in your checkout.
- **How work reaches them.** One prompt: the PR's number, title and URL, the path of its worktree, the diff, the step's instructions and every earlier step's result.
- **How they hand in.** The command listens on localhost itself (`serveStages`). Each session gets a `/stage/<token>` link with only `submit_report` or `submit_verdict`, `report_blocked` and `report_progress`. There are no knowledge tools. A turn with no hand-in gets one reminder.
- **How it waits.** It awaits each prompt's turn, then runs the step's checks, then starts the next step. A turn has no time limit. A check gets `checks.timeoutMinutes`. Ctrl-C, or `orbit halt` seen within 2 seconds, closes every session and stops the checks.

The run's file in `.orbit/state/runs/` is written as it goes. `TaskStore.lifetimeTokens` reads those files, so runs and tasks share the run budget.

## The chat view

`src/tui/chat-view.tsx` draws the chat and keeps your place in it. `App` (`src/tui/app.tsx`) has the tabs, the rail, the key bindings and the input's box around it. What's typed in the input belongs to [`draft.ts`](#the-unsent-message). While a window such as `/model` is open, [`windows.ts`](#windows-that-take-over-the-input) says who gets the keys.

- **What it owns.** The chat's scrollbox, the sections, which of them are mounted, their heights and the scroll position. Also the welcome screen, the spinner, the helper lines, and the open plan question's pin and scrolling. Nothing outside the file reads or calls that scrollbox.
- **What `App` gives it.** The model, the size, whether the chat is on screen, how many rows the queued messages, the input and the `/` list take under it, the state of the question's picker, and which code block the open key opens.
- **What `App` asks of it.** The named actions in `ChatActions`: go to the top or the end, or scroll a few lines, half a page or a page. The view knows how far each one goes. The key bindings and their guards stay in `App`.
- **What it asks of `App`.** Only `onTyping`: a new plan question, or a click on its pin, puts you in the input.
- **When it acts.** Its hooks only note what they saw while a frame draws, and `settleChat` applies it once after the frame. The comment at the top of the file has the timing rules, and [findings.md](findings.md) has why ("The chat: what moves its scroll position").

A task's thread and the walkthrough scroll in [the thread view](#the-thread-view), not here.

## The thread view

`src/tui/thread/thread-view.tsx` draws the open task's thread and its walkthrough, and scrolls both. The header above them, the cost view and the dock are drawn by `App`. How each item looks is in `src/tui/thread/thread.tsx`.

- **What it owns.** Both scrollboxes, where a landing put an item, and the rows you can comment on while you pick a line. Nothing outside the file scrolls or measures either box.
- **What `App` gives it.** The model, the open task and its agent, the width, whether the thread ends with the live line, and whether the walkthrough or the cost view covers the thread. The mark, the open items and the line comment are in the model, so the view reads them there.
- **What `App` asks of it.** The named actions and questions in `ThreadActions`. They scroll, open a thread at its "new" marker, show, land on or fold the marked item, pick a line, and give or restore the place across a reload. `App` decides which item to mark. The key bindings and their guards stay in `App`.
- **What it asks of `App`.** A click on an item or a review round goes to `onPress` or `onReviews`. When the view closes, `ref` gets `undefined`.
- **When it acts.** Most scrolls wait for a layout, since an element has no place before one. The comment at the top of the file has the timing rules.

## The unsent message

`src/tui/input/draft.ts` holds the message you haven't sent. `createInputDraft` works on the textarea itself, so `App` never handles a paste's text, an image or the cursor's place among them.

- **What it owns.** The long pastes, which image each `[Image N]` stands for, the past prompt that up or down put in the input, the draft a line comment's note set aside, and the count that drops a clipboard read which finishes too late. Also the shape of `.orbit/state/draft.json`, and `reloadGate`.
- **What `App` gives it.** The textarea, once. The past prompts, the model's image count (`nextImage`, `reachImage`), and the textarea's pastes and edits as they come.
- **What `App` asks of it.** At a send, the text as typed, then the full text and images to send. `App` records the prompt and clears the draft through it. It also asks it to recall a prompt, set the draft aside for a note and put it back, drop an image still being read, and save or restore the draft.
- **What stays in `App`.** Who a message goes to, which command runs, the `/` list, and the input's focus and height. `App` keeps its own reference to the textarea for those. The module knows nothing of threads, the orchestrator or commands.
- **When it acts.** OpenTUI sends `content-changed` in a microtask, and one event can cover several keystrokes. So `onEdit` tells where an edit went by the cursor, and `textToSend` runs the same rule first, as Enter can come before the last edit's event.

## Windows that take over the input

Four windows take over the input while they're open: the code view (`ctrl+o`), the `/model` picker (also `/agents` and a task's own), the `/resume` picker and the `?` key list. `src/tui/windows/windows.ts` is the one owner of what they share. A new window that takes over the input gets an entry in `App`'s `createWindows` call.

- **What it owns.** Which window is open, who gets keys and pastes, what `ctrl+c` does to the draft, and how far a tall window is scrolled.
- **Keys.** `App` has one key intercept for all four. The open window takes every key but `ctrl+c`. With two open, the first in the list above gets them.
- **Pastes.** A paste while a window is open is dropped, and the clipboard isn't read.
- **`ctrl+c`.** It leaves the draft and the window alone, and still counts towards quitting. `App` handles it, as it also works with no window open.
- **What stays outside.** Each window keeps its state, its rows, its own keys and how many rows fit. The pickers' state is in the model, the other two's in `App`.

The lifecycle picker, the `/` list and an open question's picker don't take over the input, so they have no entry.

## Simple settings

`SETTINGS` in `src/config/settings.ts` holds every simple setting, such as `workers.max` or `tui.icons`: the files that may set it, its check, its default and when a change counts. A new one is one more entry.

- `loadSettings` and the personal-only readers (`src/config/load.ts`), and `readWorkflow` (`src/config/workflow.ts`), take each value from `resolve`, which also says where it came from.
- `checkConfig` and `readWorkflow` report what `settingProblems` finds. `orbit config --verbose` (`src/commands/config.ts`) has a row for each entry. `takesEffect` (`src/config/change.ts`) reads the timing.
- Roles, lifecycles, the merge policy, lists merged by name and settings whose bad value stops launch aren't in it. Old names are in `src/config/renamed.ts`.

### Naming a setting

- Read the name with only the file open. If someone could guess wrong about what it does or who it acts on, rename it.
- A number says its unit, unless it's a plain count: `timeoutMinutes`, `compactAtTokens`.
- A true/false starts with a verb, and `true` does what it says: `keepAwake`, `pickSkillsForTasks`.
- A list says what's in it: `requiredChecks`, not `required`.
- Say how far it reaches when a neighbour differs: a limit that counts every open Orbit says `AcrossRepos`. Use the glossary's term where there is one.

## Where to look

| To change | Start in |
|---|---|
| A simple setting: its default, check or timing | `src/config/settings.ts` |
| What `workflow.yaml` can hold, and what's reported about it | `src/config/workflow.ts`, and `src/config/lifecycle.ts` for a lifecycle's rules |
| A stage's prompt or what happens after it | `src/tasks/engine.ts` |
| Which task starts next, why one waits, and whether the run is idle | `src/tasks/queue.ts` |
| Who judges for a reviewer: its tries, fallback, usage limits and model pick | `src/tasks/reviewer-seat.ts` |
| What a worker runs and whether it keeps its session: its model pick, `escalate` and a live model change | `src/tasks/worker-seat.ts` |
| What happens to a hand-in: its checks, reruns, base runs, commit and proof | `src/tasks/results/hand-in.ts` |
| What counts as a flake, how a failing test is named, and what the orchestrator hears of it | `src/tasks/results/flakes.ts` |
| A stage tool or its schema | `src/tasks/results/stage-tools.ts` |
| An orchestrator tool | `src/mcp/server.ts` |
| Helpers | `src/helpers/helpers.ts` |
| Saved prompts: their files and the question about a change | `src/tasks/saved-prompts.ts` |
| A saved prompt's set time: reading it, its words, its next run and the clock | `src/tasks/saved-prompt-times.ts` |
| What `/run` starts, and when it's refused | `src/orchestrator/saved-prompt-runs.ts` |
| Running a saved prompt after merged PRs | `src/tasks/saved-prompt-merges.ts` |
| How a session talks ACP | `src/acp/session.ts` |
| The user's MCP servers outside the orchestrator's sandbox | `src/mcp/user-servers.ts`, `orchestratorServers` in `src/acp/session.ts` |
| One agent's registry entry, guard or login check | The agent's file in `src/agents/`, such as `claude.ts` |
| What every entry or guard can hold, and which agents Orbit runs | `AgentSpec` and `AGENTS` in `src/agents/registry.ts`, `Guard` in `src/agents/guard.ts` |
| Which sessions and checks are sandboxed, and the sites they reach | `src/sandbox/decide.ts` |
| The sandbox around an agent or a check | `src/sandbox/sandbox.ts` |
| What a sandboxed process may do | `src/sandbox/access.ts` |
| What every system's sandbox must do, or adding a system | `src/sandbox/interface.ts`, then `src/sandbox/systems.ts` |
| What the sandbox does on one system | `src/sandbox/mac.ts` or `src/sandbox/linux/linux.ts` |
| `srt`'s policy format, its check and what it prints | `src/sandbox/srt.ts` |
| What the chat and a thread say was refused | `src/sandbox/refusals.ts` |
| Advice on a path the worker's task doesn't own | `src/sandbox/ownership.ts` |
| Owned paths in the sandbox's terms | `src/sandbox/owned-policy.ts`, `src/sandbox/linux/placeholders.ts` on Linux |
| What Orbit adds to `srt` on Linux | `src/sandbox/linux/linux.mjs`, `src/sandbox/linux/linux-relay.mjs` |
| `orbit sandbox setup` and `undo` | `src/commands/sandbox.ts` |
| Agents the user adds | `src/config/added-agents.ts`, then `src/agents/added.ts` |
| The orchestrator's session, turns, Wake-ups, memory and compaction | `src/orchestrator/conversation.ts` |
| The words around your message or the news in its prompt | `src/orchestrator/prompts.ts` |
| The orchestrator's saved chat and state files | `src/orchestrator/saved.ts`, `src/orchestrator/files.ts` |
| How a conversation starts, changes and ends, and why a command is refused | `Conversation.change` and the calls after it in `src/orchestrator/conversation.ts` |
| `/new`, `/clear`, `/resume` and `/mcp` | `src/orchestrator/commands.ts` |
| `/model`, `/agents` and the model picker's lists | `src/orchestrator/models.ts` |
| Who gets what you write in the chat or a thread | `src/orchestrator/messages.ts` |
| How the parts are wired together | `src/runtime.ts` |
| What a start waits for, says and logs | `src/starting.ts` |
| Renewing `gh`'s login outside the sandbox | `src/gh-login.ts` |
| What survives a reload | `src/supervisor/`, `src/tasks/live.ts`, `src/runtime.ts`, `src/orchestrator/` |
| Merging a PR | `src/merge/` |
| `orbit run` | `src/commands/run.ts` |
| How the chat draws, scrolls and keeps your place | `src/tui/chat-view.tsx` |
| How a thread and its walkthrough scroll, and which line or item is in view | `src/tui/thread/thread-view.tsx` |
| Pastes, images, past prompts and the saved draft in the input | `createInputDraft` in `src/tui/input/draft.ts` |
| Who gets keys, pastes and `ctrl+c` while a window such as `/model` is open | `src/tui/windows/windows.ts` |
| How messages, code blocks, tool lines and the spinner are drawn | `src/tui/lines.tsx` |
