# Orbit

Orbit runs coding agents through a development lifecycle the user defines. Agents do the work inside each stage, and code decides whether a task moves on.

## People and agents

**User**:
The person running Orbit. They set the vision and approve what the config reserves for them. They talk to the **Orchestrator** and to a task's **Spec agent**, and at **Hands-on** to a **Worker**.
_Avoid_: owner (only in the factory metaphor), CEO, operator

**Agent**:
An existing coding agent, such as Claude Code, Codex or OpenCode, that Orbit drives over ACP. Every **Orchestrator**, **Helper**, **Worker** and **Reviewer** is an agent session.
_Avoid_: model, bot, LLM

**Orchestrator**:
The long-running **Agent** session the **User** plans with. It conducts: it turns the plan into **Tasks**, gives each a **Brief**, hands every **Stage** to that stage's agent and decides each next **Move**. It never does a stage's work itself.
_Avoid_: floor manager (only in the factory metaphor), chief of staff, coordinator, manager

**Orchestrator conversation**:
One **Orchestrator** session with its **Chat**, the turn it's on, and what's waiting for it: queued turns and news. `/new` starts another, and `/resume` goes back to an earlier one. The **Chat** is only what the **User** sees of it. In the code it's the `Conversation` module, in `src/orchestrator/`.
_Avoid_: chat (for the whole of it), orchestrator state

**Worker**:
An **Agent** session that builds one **Task**, editing only its **Owned paths**. The **User** never talks to a worker, except at **Hands-on**.
_Avoid_: builder, implementer, sub-agent

**Helper**:
An **Agent** session the **Orchestrator** starts for longer reading that changes no code, such as an audit or research. It works in the background, reads the **User**'s checkout and hands in findings. It isn't a **Task** and can't start another helper (ADR 0045).
_Avoid_: sub-agent, background task, researcher

**Spec agent**:
The **Agent** session that writes a **Task**'s **Spec** from its **Brief**, with the **User**, in the task's **Thread**.
_Avoid_: spec writer, planner

**Reviewer**:
An **Agent** session that judges one **Task** in the **Review** stage, giving a verdict, findings and a **Risk**. Reviewers run side by side.
_Avoid_: checker, judge

**Reviewer seat**:
One **Reviewer**'s place in one **Task**'s **Review** stage. It keeps its name whoever judges for it: the reviewer's own **Agent**, your **Model pick**, or the stage's `fallback`.
_Avoid_: slot, reviewer session

**Worker seat**:
One **Worker**'s place in one **Task**'s `build` stage. It decides whether the worker runs your **Model pick**, the stage's `escalate` or the stage's own **Agent**, and whether it keeps its open session. It has no fallback.
_Avoid_: slot, worker session

**Added agent**:
An ACP **Agent** the **User** adds in their personal config, under `addedAgents`. Orbit has no lock for it, so only the **Sandbox** holds it and it can only be a **Reviewer** (ADR 0072).
_Avoid_: custom agent, third-party agent, unknown agent

**Agent entry**:
One ACP **Agent** described as plain data: its command, folders, sites, login and limits. A shipped agent and one the **User** writes have the same shape, `agentEntry` in `src/agents/contract.ts` (ADR 0095). Nothing uses it yet: each agent still runs from its **Guard** and the registry.
_Avoid_: agent definition, agent spec, manifest

**Adapter**:
The bridge that lets an **Agent** without native ACP speak it, such as `claude-agent-acp`.

**Guard**:
What keeps one **Agent** in bounds: how it starts locked down, how that's proven, and which roles it covers. Each agent has one, in `src/agents/`, and all have the same shape (ADR 0067). An **Added agent**'s is made from its config entry. It isn't the **Sandbox**, which goes around it.
_Avoid_: guard kind, sandbox, permissions

**Sandbox**:
The operating system's hold on the whole process of an **Agent**, or of a check that Orbit runs for a **Task**, through Anthropic's `srt` (ADRs 0069, 0070, 0074, 0075, 0081 and 0084). It covers every role. The **User** can open more in it for the **Orchestrator**'s tools. For an agent it's on top of its **Guard**. It ships with Orbit, and works on macOS and on Linux. An agent with a lock of its own can go without it, and an **Added agent** never does. The **Guard** says what its **Agent** needs inside it.
_Avoid_: guard, container. Codex's sandbox mode is Codex's **Guard**

## Autonomy

Set by ADR 0024.

**Autonomy**:
How involved the **User** is, as one setting on a sliding scale: **Hands-on**, **Balanced** or **Hands-off**. It fills every switch the **User** left unset, such as each stage's approval and the **Merge policy**.
_Avoid_: mode, autonomy mode, permission level

**Level**:
One point on the **Autonomy** scale.
_Avoid_: mode, preset, profile

**Hands-on**:
The **Level** where the **User** approves specs, reports and builds, merges every PR and can talk to a **Worker** in its task's **Thread**.
_Avoid_: manual, supervised

**Balanced**:
The default **Level**. The **User** approves each **Spec** and merges every PR.
_Avoid_: normal, default mode

**Hands-off**:
The **Level** where the **Orchestrator** makes **Delegated decisions** and the **Merge policy** merges low-risk PRs. A held PR still waits for the **User**.
_Avoid_: autopilot, auto mode, full auto

**Delegated decision**:
A decision the **Orchestrator** makes through a tool where Orbit would otherwise have waited for the **User**, such as approving a **Spec**. It shows as `Decided for you`. A merge is never one. `advance: delegate` lets the orchestrator approve a spec.
_Avoid_: auto-approval (that's `advance: auto`, where nobody decides)

**Worker message**:
A reply the **User** sends to a **Worker** in its **Thread** at **Hands-on**. Orbit's code saves it and sends it as a prompt in the worker's session. The **Orchestrator** reads it in its next updates.
_Avoid_: direct message, nudge

**Routine**:
A **Spec** or **Task question** the **Orchestrator** may decide for the **User**: inside what was asked and possible to undo before merge.
_Avoid_: trivial, safe

**Plan question**:
The **Orchestrator**'s question to the **User** about the plan, with no **Task**. It's a line or two with the recommendation, then lettered options, and the background is in the reply above it. One is open at a time. It stays last in the **Chat** until it's answered, dismissed or closed, then stays where it is.
_Avoid_: **Task question** (that's about a stopped task)

**Config change**:
A change to one of the three config files that the **Orchestrator** proposes with `update_config`. It's a plan question with a diff, and Orbit's code writes the file only when the **User** picks yes. One that needs a **Reload** gets it by itself.

**Outside write**:
Files outside the repo that the **Orchestrator** proposes with `write_files`. It's one plan question with a diff per file, and Orbit's code writes them all only when the **User** picks yes. It has no **Task**, branch or PR. Each file must be inside an **Editable folder**.
_Avoid_: external edit

**Editable folder**:
A folder outside the repo the **User** lists in `orchestrator.editableFolders` in `~/.config/orbit/config.json`. An **Outside write** can only go in one.
_Avoid_: write folder, allowed path, owned path (that's a **Task**'s)

**Memory**:
The lasting preferences about how they work that the **User** told the **Orchestrator**. It has two levels: project, in `.orbit/memory.md` of one repo and kept out of git, and global, in `~/.config/orbit/memory.md` for every repo. The project level wins where they disagree. The orchestrator changes them with `update_memory`, and only orchestrators read them. A knowledge note is different: it holds facts about one repo, and every agent reads it.
_Avoid_: preferences file, knowledge

**Task question**:
Anything that stops a **Task** past its spec and needs a decision, such as a block or reviewers who still want changes. A plan question isn't one.

**Interrupt**:
Putting something in front of the **User** now: it joins **Needs you** and signals them. What doesn't interrupt waits until the **User** looks.
_Avoid_: notify, alert

## Work

**Prune**:
Removing old done and dropped **Tasks**, with their worktree and local branch, if any is left: a merged task's branch goes at merge. `orbit prune` does it by hand, and Orbit does it on start by `pruneTasksAfterDays`. It never touches PRs or the remote. A task another unfinished task builds on is kept.
_Avoid_: clean up, archive, gc

**Roadmap**:
The features the **User** plans with the **Orchestrator**, split into **Tasks** with dependencies. It lives in `docs/ROADMAP.md` by default. The `roadmap` setting moves it. Orbit adds each new **Task**'s line to it.
_Avoid_: backlog, plan (the plan is a stage)

**Task**:
One unit of work that moves through the **Lifecycle**, with its own **Spec**, branch and **Owned paths**.
_Avoid_: job, ticket, issue, MCP task

**Wake-up**:
A turn Orbit starts on the **Orchestrator** when a **Task** is blocked or needs a decision from the **User**, or when the run goes **Idle**, with the news in "[Orbit updates]". A task that ends while others run causes none. Its answer goes in the **Chat**.
_Avoid_: notification, MCP task

**Idle**:
The run is idle when a **Task** has ended or stopped, nothing is working and nothing queued can start. A task that's blocked or waiting on the **User** isn't work, and nor is one queued behind it. The **Orchestrator** gets one **Wake-up** for it.
_Avoid_: finished, stalled

**Brief**:
The short description of a **Task** the **Orchestrator** hands the **Spec agent**.
_Avoid_: prompt, ticket

**Spec**:
A **Task**'s acceptance criteria and **Owned paths**, approved before **Build** by the **User**, or by the **Orchestrator** as a **Delegated decision**. A stage with `advance: auto` needs no approval.
_Avoid_: brief, requirements

**Small task**:
A **Task** the **Orchestrator** marks `small` in `create_task`: a small change whose **Brief** can already be the **Spec**. The orchestrator writes the brief in the **Spec template**'s shape. If it passes the template check and the **Spec** stage's `checks`, Orbit saves it as `spec.md` and runs no **Spec agent**. If not, the spec agent drafts the spec from it. `useBriefForSmallTasks: false` on the spec stage turns it off.

**Spec template**:
The shape every **Spec** follows. A project's template wins over the **User**'s personal one.

**Waiver**:
An acceptance criterion the **Orchestrator** lets a **Task** skip, with a reason, recorded in its **Spec**.
_Avoid_: skip, exemption

**Owned paths**:
The files a **Task**'s **Worker** may edit. Orbit blocks any edit outside them before it happens.
_Avoid_: scope, allowed files

**Shared docs**:
Files any number of **Tasks** may own at once without waiting on each other, `GLOSSARY.md` by default. A repo can change the list with `sharedDocs:` in `workflow.yaml`. The docs in `done.docsToKeepCurrent` are shared too: every **Task** owns them. A rebase conflict in one goes to the **Worker** to resolve.
_Avoid_: common files

**Also editable**:
Paths or globs in `owned.alsoEditable` that a **Worker** may edit outside its **Owned paths**. Orbit lets the edit through and adds the changed files, by exact path, to the **Task**'s owned paths.
_Avoid_: auto-widen

**First in line**:
A queued **Task** the **Orchestrator** chose with `prioritise`. It starts before other ready tasks, within the dependency and **Owned paths** rules.
_Avoid_: urgent, high priority

**Round**:
One more turn for a **Worker** to fix failed checks or review findings. A **Task**'s rounds are capped for its whole life, send-backs included.
_Avoid_: iteration, retry (a retry is the **User**'s)

**Check set**:
The checks a reload after a **Config change** never splits: one `run_checks` call's commands, or all the checks one hand-in gets, with their reruns, base runs and proof. One that has started a command runs to its end. One that hasn't is **held**, and the next Orbit runs it.
_Avoid_: batch, suite

**Red-green proof**:
Code's check that a **Task**'s new and changed tests test the change (`proof:` in `workflow.yaml`). Each test file must fail for a real reason on the task's base commit with only the test files applied, and pass on the branch, 3 runs each. Mixed runs, or a failure that is a syntax error, no collected test or a timeout, fail it. A commit type listed in `proof.exemptCommitTypes` skips it. The result is saved as `proof.json`, and the **Merge gate** holds a PR it doesn't cover.
_Avoid_: test proof, mutation check

**Review cap**:
The most times the **Reviewers** judge a **Task** (`review.maxReviews`). Past it, the **Worker** fixes once and the PR waits for the **User**. Each **Bot round** and each **Extra review** raises it by one for that task.
_Avoid_: max rounds

**Extra review**:
One more review of a **Task** that the **User** allows with `review again`, on a PR held because its reviews ran out. Each review stage may judge the task once more. No config changes.
_Avoid_: bonus review, review retry

**Reload**:
Starting the **Reloadable part** again on the code and config on disk. The **User** types `/reload`, or Orbit does it by itself after a confirmed **Config change** or a merge that changed its own source. **Agents** keep running in the **Supervisor**, and working **Tasks** carry on in the new part.
_Avoid_: restart (that loses nothing only by luck), hot reload

**Supervisor**:
The small process you start. It holds every **Agent** session and the MCP listener, runs the **Reloadable part** as its child, and decides nothing about **Tasks**.
_Avoid_: daemon, server, parent

**Reloadable part**:
Everything else of Orbit, such as the engine and the TUI or `orbit serve`. A **Reload** replaces it while the **Supervisor** keeps running.
_Avoid_: client (only in the wire code), child

**Slash command**:
A command typed after `/`. In the chat's input it acts on Orbit, such as `/reload`. In a **Thread** it acts on that **Task**, such as `/spec`. It goes to Orbit, never to the **Orchestrator**. For `/setup` and `/run`, Orbit sends the orchestrator a prompt of its own instead.

**Setup**:
Planning a repo's config with the **Orchestrator**, started by `/setup`. It ends in **Config changes** the **User** says yes to. A repo is **set up** once `/setup` has run in it, or it has a config file that isn't what `orbit init` writes.
_Avoid_: onboarding, wizard, init (that's the command that writes the starting files)

**Saved prompt**:
A prompt the **User** keeps to use again, with its name and skills, started with `/run <name>` or by its **Trigger**. The **Orchestrator** proposes each one, and only the user's yes saves, changes, pauses or deletes it. That yes also covers the **Tasks** its runs create. Say "a saved prompt's run" for one use of it: from its start until the orchestrator, its **Helper** and its tasks have finished. A saved prompt has one at a time.
_Avoid_: job, routine, run (on its own, that's the **Run**), template

**Set time**:
When Orbit's code starts a **Saved prompt** by itself: once, or at one time of day on one or more days of the week. It's in the machine's local time. The **Orchestrator** proposes it, and only the **User**'s yes sets, changes or removes it. A saved prompt has one at most. A set time is **used** once its run has started or been refused, so it never starts another.
_Avoid_: schedule, cron, timer, alarm

**Trigger**:
What makes Orbit run a **Saved prompt** by itself: a **Set time** or a number of merged PRs. A saved prompt can have both. Only the **User**'s yes sets, changes or removes one. Pausing the saved prompt stops its trigger from starting a run, and `/run` still works.
_Avoid_: schedule, hook (that's a command Orbit runs), automation

**Model pick**:
An **Agent**, model and effort you choose in the picker. It's never written to config. `/model` and `/agents` set the **Orchestrator**'s, for this run of Orbit: it survives `/reload` and `/new`, and a fresh start uses the config again. `/model` in a **Thread** sets one of that **Task**'s workers or reviewers: it's kept with the task, so it survives a restart too. A pick **waits** when the running session can't switch, until that worker or reviewer's next session. When you name a task's model in the chat, the **Orchestrator** proposes the pick and Orbit asks you in a **Plan question**. Only your yes makes it. Until you answer, that worker or reviewer starts no new session.
_Avoid_: model switch, saved model

**Image**:
A picture pasted into the chat's input or a thread reply, shown as `[Image N]` and sent to the **Orchestrator** or **Spec agent** as an ACP `image` block with the message. An **Agent** that doesn't advertise image support is sent nothing.

**Shot**:
A screenshot of the TUI a **Worker** hands in with `submit_build`'s `screenshots`. It's a PNG from `bun run shot`, with a sidecar `.json` holding its name and size. Orbit keeps them in the task's `shots/` folder, lists them in the **Thread** and the PR, and gives their paths to **Reviewers**.

**Walkthrough**:
The numbered steps a **Worker** hands in with `submit_build`'s `walkthrough`, each a title, why and key diff lines. The user reads it with `w` while the task's PR is held for them.
_Avoid_: tour, summary

**Found issue**:
A real problem a **Worker** came across outside its **Task** and didn't fix, handed in with `submit_build`'s `foundIssues` as a file and what goes wrong. The **Thread** lists it under the build summary, and the **Orchestrator** is told of it once, with the task's next news. `orchestrator.foundIssues` sets what it then does.
_Avoid_: finding (that's a **Reviewer**'s), bug report

**Line comment**:
A **Thread** reply about one line of a spec or **Walkthrough**, picked with `n`. Its text says where the line is from and quotes it, then gives your note. It goes where any reply goes.
_Avoid_: annotation, inline review

**Action**:
A job in the TUI with a name and one key, such as `openWalkthrough` (`w`). The **User** can change its key with `tui.keys`. Each works in set places, and two that share a place can't share a key.
_Avoid_: command (that's a **Slash command**), shortcut, binding

**Release**:
Permission for a **Worker** to edit a file outside its **Owned paths**, given once or until merge.

**Access**:
What a session may do to files: `read-only` (the **Orchestrator**, **Spec agent**, **Build steps** before implement and **Reviewers**) or `workspace-write` (a **Worker**, in its worktree). Claude's hook enforces it, Codex's sandbox mode does, and Orbit checks the worktree after each turn.

**Run**:
Everything Orbit does for one **Roadmap**, from the first **Task** to the last, across restarts.
_Avoid_: session, job

**Definition of done**:
The commands that must pass and the written criteria every **Task** must meet, plus each **Spec**'s own criteria.
_Avoid_: exit criteria, DoD

## Lifecycle

**Lifecycle**:
An ordered list of **Stages** a **Task** goes through, defined by the **User** (ADR 0022). A **Written lifecycle** replaces the **Default lifecycle**. A **Task** keeps the list it started with. Planning happens before it, in the **Chat**. A repo has one, or several **Named lifecycles** (ADR 0025).
_Avoid_: pipeline, workflow (that's a **Named workflow**)

**Default lifecycle**:
The **Lifecycle** with none written: spec, research and design when set, build, review, merge. It's built from `stages:` and the merge policy in `workflow.yaml`. It isn't `defaultLifecycle`, the **Named lifecycle** a **Task** gets when none is picked (ADR 0025).

**Written lifecycle**:
The **Lifecycle** a **User** lists under `lifecycle:` in `workflow.yaml`.
_Avoid_: custom lifecycle, custom pipeline

**Named lifecycle**:
One of several **Lifecycles** in a repo, with a name such as `bugfix` and a line saying when to use it. Each **Task** runs one. The **Orchestrator** picks it and the **User** can switch it until the spec passes. It's written under `lifecycles:` in `workflow.yaml` (ADR 0025). The one `defaultLifecycle` names is the repo's default lifecycle among them, and a **Task** with none picked gets it. That isn't the **Default lifecycle** above.
_Avoid_: profile, template, track (that's the rail's), workflow

**Stage**:
One step of a **Lifecycle**, with a name and a **Stage kind**. It passes only on **Checks**.
_Avoid_: phase

**Stage kind**:
What a **Stage** does: `spec`, `report`, `build`, `review` or `merge`. Orbit's code fixes each kind's access, **Hand-in** and built-in **Check**.
_Avoid_: stage type

**Named workflow**:
A list of read-only steps the **User** runs on demand with `orbit run <name>`, such as a PR review. It makes no **Task** and merges nothing. One execution is a workflow run, not a **Run**. `workflow.yaml` holds both these and the **Lifecycle**. A named workflow isn't a **Named lifecycle**, and the two may share a name (ADR 0025).
_Avoid_: lifecycle, pipeline

**Build step**:
One of the three parts of the build in the **Default lifecycle**: research, design, implement. Research and design are `report` **Stages** (ADR 0022).
_Avoid_: sub-stage

**Check**:
A command that must exit 0, or one of Orbit's built-in rules. Only checks can pass or fail a **Stage**. Orbit runs each command at low CPU priority, in a **Check slot**. A **Worker** runs the done checks with `run_checks`, and a passing run is reused at its **Hand-in** if no file has changed since.
_Avoid_: gate, test (a test is one kind of check)

**Flake**:
A **Check** that fails and then passes when Orbit reruns it on the same code. It counts as passed. Orbit records it under each failing test the output names, or under the command or PR check when it names none. The **Orchestrator** hears once, at the second flake of the same thing.
_Avoid_: intermittent failure, flaky pass

**Check slot**:
Room for one **Check** command to run. All **Tasks** share a fixed number, `checks.concurrency`, 1 by default. A check waits for a free one, and its time limit starts once it has one and isn't **Held**. With a **Shared limit**, every open Orbit shares the slots.
_Avoid_: lock, worker (a **Worker** is an agent)

**Shared limit**:
The most **Tasks** worked on at once across every open Orbit on the machine, set by `workers.maxAcrossRepos` in the personal config. Each task being worked on holds one place under it. A task with no place left stays queued, and the repo that has waited longest gets the next one. Spec agents, **Helpers** and a merge's worker need no place (ADR 0060).
_Avoid_: global limit, worker pool

**Extra task**:
A **Task** started past `workers.max` or the **Shared limit** because the machine is quiet, with `workers.maxAcrossReposWhenQuiet` set. That setting is the ceiling: the most tasks worked on across every open Orbit when an extra starts. Quiet means a minute of readings that all show clear room in CPU and memory. Once started, an extra is like any other task and counts towards the normal limits (ADR 0062).
_Avoid_: burst, overflow, bonus task

**Held**:
Waiting because the machine is short of CPU or memory, with `holdNewWorkWhenMachineBusy` on. Low memory holds queued **Tasks** and **Checks**. High CPU holds only checks. After 5 minutes one of them starts anyway, which is a forced start. Running work is never held (ADR 0061). A held PR is different: the merge gate keeps it for the **User**.
_Avoid_: paused, throttled

**Grant**:
What a stage agent session may hand in, and the private MCP link it hands in through. It ties each call to one **Task** and role, and stops working when the session closes.
_Avoid_: token (that's only its link's secret), permission

**Hand-in**:
How a stage agent gives Orbit its result: it calls the tool for its **Stage kind** (`spec`: `submit_spec`, `report`: `submit_report`, `build`: `submit_build`, `review`: `submit_verdict`), and Orbit checks it against a schema. `merge` has no agent and no tool. Research and design are `report`s. Orbit never reads an agent's reply as a result. An agent that can't go on calls `report_blocked`, which makes the **Task** **Blocked**.
_Avoid_: reply, output, submission (use it for one call, hand-in for the practice)

**Dock**:
The open **Message** pinned above the key row in a **Task**'s thread, with its evidence under it: a bar in the ask's colour, the ask and who sent it, then one row per piece of evidence. History scrolls above it and it never scrolls. Once the **User** writes in the thread while the ask is open, there's no dock: the ask and its details are in the thread where it was asked, scrolling with it. A question stays pinned until it's answered. Orbit's code builds it from the task record, never from an agent's words.
_Avoid_: footer, banner, pinned message

**Live line**:
The last line of a **Task**'s thread while it's being worked and nothing waits on the **User**: the agent and model doing the work, the round and time on the step. It scrolls with the thread. The step comes before the round when its name differs from the **Stage**'s.
_Avoid_: status bar, spinner line

**Move**:
A **Task** going from one **Stage** of its **Lifecycle** to the next, or back to a build after failed **Checks** or review findings. Each stage but merge sets whether the move out of it is `auto` or `approve`.
_Avoid_: transition, promotion

**Send back**:
A **Move** that returns a stopped **Task**, at any stage after spec (merge included), to its **Worker** with a note. The **Worker** carries on in its existing implement session when it has one.
_Avoid_: reject (that's the **User**'s answer), retry

**Drop**:
Ending a **Task** without merging it. Orbit closes its open PR and deletes its remote branch. The local branch stays, so the task can be recreated, until **Prune** removes it.
_Avoid_: cancel, abandon

**Blocked**:
A **Task** that can't continue without help, such as one that hit a usage limit or its **Budget**.
_Avoid_: stuck, failed

**Queued**:
A **Task** that can't start yet, with a note saying why.
_Avoid_: pending, waiting (waiting means waiting on the **User**)

**Queued message**:
What the **User** sent in the **Chat** while the **Orchestrator** was busy or a **Restart** was waiting. It shows in grey above the input, and moves to the **Chat** when its turn starts. Messages sent while it's there join it, unless it's a command, `/setup` or a plan answer. It isn't a **Queued** **Task**, which hasn't started, or a **Message**, which needs the **User**.
_Avoid_: held message, pending message, draft (a draft hasn't been sent)

**Risk**:
A **Reviewer**'s rating of how dangerous a **Task**'s change is. A task's risk is the highest any reviewer gave.

**Merge policy**:
The rules that decide whether a **Task**'s PR merges without the **User**.
_Avoid_: merge gate (that's the code that applies the policy)

**Review bot**:
A GitHub bot that reviews PRs, named by its check and login in the **Merge policy** (`reviewBot`). Orbit waits for its check on every PR. It isn't a **Reviewer**, and its pass isn't a verdict.
_Avoid_: reviewer, bot reviewer

**Bot round**:
One time Orbit sends a **Task** back to its **Worker** with the **Review bot**'s unresolved comments. `reviewBot.rounds` caps them for the task's life.
_Avoid_: send back (that's the orchestrator's **Move**), retry

**Halt**:
Stopping the **Run** and turning merging off until the **User** lifts it. A **Task** the halt stopped waits in line, with no question for the **User**, and carries on from where it was once the halt is lifted.

**Budget**:
The most tokens a **Task** or **Run** may spend, counting input and output. A **Run**'s count starts from the last budget reset.
_Avoid_: cost, spend limit

## The TUI

**Chat**:
The **User**'s conversation with the **Orchestrator**, and the record of every decision.
_Avoid_: console, log

**Thread**:
A small chat about one **Task**, and its record: the **Spec**, every **Message**, each **Answer** and the replies it got, and each **Move**. It passes from agent to agent as the task moves.
_Avoid_: history, log, timeline

**Tasks tab**:
The screen that shows the open task's **Thread** beside the **Rail**, which lists every **Task**, those that **Need you** first.
_Avoid_: Inbox, queue, to-do list

**Message**:
An item in a **Thread** that needs the **User**, such as a review, a **Spec** to approve or a request for a **Release**. **Workers**, **Reviewers** and Orbit send them.
_Avoid_: notification, alert

**Answer**:
The **User**'s response to a **Message**: approve, reject or a written reply, which goes to the **Spec agent** during **Spec**, and otherwise to the **Orchestrator**.
_Avoid_: response, decision (a decision is what the message asks for)

**Needs you**:
The status of a **Task** with a **Message** waiting on the **User**, and the colour that marks it.
_Avoid_: waiting on you, attention

**Rail**:
The list of every **Task** beside the **Chat** and beside the open **Thread** in the **Tasks tab**. It has four groups of tasks: Needs you, Running, Queued and Done. While a **Helper** is running, a Helpers group sits under Needs you. It is 36 columns wide. By default it shows from 126 columns, where the chat keeps at least 90 beside it, and is hidden below. `ctrl+r` shows or hides it on Chat and Tasks, from 96 columns. So does the header's `◧`, from 96 to 125 columns. Orbit remembers the choice for small and wide screens apart. A running task's leading mark is the spinner.
_Avoid_: task panel, sidebar, side panel

**Orbit**:
The third tab, after **Chat** and **Tasks**, opened with `tab` or `l`. It draws the whole run as braille rings around the **Orchestrator**, one ring for each **Stage** of the default **Lifecycle**, over the whole window below the header. A stage kind the default lacks gets a ring while a waiting or running task's lifecycle has it. Each **Task** is its mark and ID on a ring of its stage's kind, placed by its time on the step. A card shows the selected task and its lifecycle's name, and the bottom line names every lifecycle in the config. There is no **Rail**, and the input talks to the orchestrator, as in **Chat**.
_Avoid_: dashboard, factory, radar

**Ladder**:
Line 2 of the open **Thread**'s header: all five **Stages** in order, each with its glyph, joined by `──`, and the task's agent at the right end. Stages passed are `✓`, the task's own shows its status mark, and later ones are `·`.
_Avoid_: progress bar, breadcrumb

**Stage section**:
The part of a **Thread** for one **Move**, under its stage divider: a line of `─` across the thread with the stage name in its colour, the round, then the build step or reviewer count, and at the right the time. What happened in that stage is indented under it. A reply to your message stays with the message, above the divider. The chat has sections too, one per turn: `YOU`, `ORCHESTRATOR` and `ORBIT`.
_Avoid_: stage line, stage heading, separator

**Track**:
The five cells on a **Rail** row, one for each **Stage**. Stages passed are `━`, the task's own stage shows its mark, and later stages are `·`.
_Avoid_: progress bar, pipeline

**Rule**:
The line above the input, tinted in the current **Stage**'s colour, that holds the **Orchestrator**'s **Adapter** and model, and tokens.
_Avoid_: status line, divider

## Headless

**Headless run**:
Orbit with no **TUI**: `orbit serve` runs it, and `orbit say`, `status`, `decide`, `wait` and the rest drive it from a shell. It exists so an agent can test Orbit end to end.
_Avoid_: daemon, server mode

**Skills list**:
The top-level `skills` in `config.json`: which of your skills each role gets. Stage agents get none unless it names them (ADR 0033).

**Task's skills**:
The skills the **Orchestrator** gave one **Task** with `create_task`, and the roles that get them: the worker, unless it names others. They add to the **Skills list** (ADR 0043).

**Model's skills**:
The skills bundled with one agent's model, from the top-level `modelSkills` in `config.json`. Every stage session that starts on that model gets them, on top of the **Skills list** and the **Task's skills** (ADR 0051).

**Plugins list**:
The top-level `plugins` in `config.json`: which Claude Code plugins each stage role loads, hooks and skills together. Stage agents get none unless it names them, and the **Orchestrator** and helpers never do (ADR 0053).
