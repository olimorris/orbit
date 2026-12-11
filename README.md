<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo/ratchet-logo.svg">
    <img src="docs/logo/ratchet-logo-light.svg" alt="Ratchet" width="560">
  </picture>
</h1>

<p align="center">Plan with an orchestrator. Ratchet builds, reviews and opens the PRs.</p>

## Features

- :robot: Runs Claude Code or Codex in any role
- :building_construction: Drives every task through plan, spec, build, review and merge
- :jigsaw: Lets you define your own stages, with checks and approvals
- :vertical_traffic_light: Moves a task on only when checks run by code pass
- :lock: Keeps each worker to the paths it owns
- :unlock: Lets the orchestrator widen those paths when a worker needs another file
- :mag: Reviews each task with several agents side by side
- :microscope: Runs your own read-only workflow on any PR with `ratchet run`
- :speech_balloon: Gives every task its own thread in the Tasks tab
- :raising_hand: Brings you the decisions that need you
- :shield: Holds risky PRs for you with a merge policy
- :hook: Runs your own commands in each new worktree, after a merge, and when a task is done or blocked
- :twisted_rightwards_arrows: Branches each task from `origin`'s default branch and hands merge conflicts to its worker
- :bar_chart: Shows tokens, context use and each task's cost by stage
- :framed_picture: Takes pasted images in the chat and thread replies
- :zap: Runs slash commands and `!` shell commands from the chat
- :sunrise: Writes a morning summary: PRs in review order, what's blocked, tokens spent
- :page_facing_up: Keeps all state in plain files you can read
- :coffee: Keeps your Mac awake while tasks work
- :keyboard: Runs headless, so a script or an agent can drive it
- :desktop_computer: Shows the whole run in one TUI, in your terminal's colours

## Why

Hand a coding agent a long job and it decides for itself when the work is done. You find out how it went when you read the diff.

Ratchet takes that call away from the model. You plan a roadmap with an orchestrator agent and approve each task's spec. Then Ratchet runs each task through a lifecycle you configure. Agents do the work inside each stage. Code decides whether a task moves on. No setting changes that: agents hand in through a tool, workers edit only the paths they own and only Ratchet's code merges.

Every agent is driven over the [Agent Client Protocol](https://agentclientprotocol.com), so you can build with Claude and review with Codex in the same run.

## Install

Ratchet isn't on npm yet. You need [Bun](https://bun.sh), git and the GitHub CLI (`gh`).

```sh
git clone https://github.com/olimorris/ratchet.git
cd ratchet
bun install
ln -s "$PWD/bin/ratchet" ~/.local/bin/ratchet
```

Each repo needs a remote named `origin` that's on GitHub. `ratchet doctor` checks it. Without it, Ratchet refuses to start tasks.

Then check your setup from inside a repo:

```sh
ratchet doctor
```

Ratchet never signs you in. It uses the login each agent already has: `claude setup-token` or an API key for Claude Code, and Codex's own login.

## Usage

### First run

In the repo you want to work on:

```sh
ratchet init      # write .ratchet/workflow.yaml and .ratchet/config.json
ratchet           # open the TUI
```

1. Plan a roadmap with the orchestrator. It writes the roadmap to `docs/ROADMAP.md`, or the `roadmap` path in `config.json`, and splits each feature into tasks. Ratchet adds each new task's line to it, and marks each task done or dropped there, with its PR.
2. Press `tab` to open the Tasks tab.
3. Review each task's spec in its thread. Reply to change it. Press `a` to approve it.
4. Walk away. Ratchet builds and reviews each approved task, then opens a PR.
5. Answer what's under "Needs you".
6. Read the morning summary with `ratchet summary`.

`ratchet init` writes:

- `.ratchet/workflow.yaml`. `done.checks` holds the `test`, `typecheck` and `lint` scripts it finds in `package.json`. You approve each spec. The worker is Claude Sonnet, and two reviewers run, Claude Opus and Claude Sonnet. The merge policy is commented out, so you merge every PR.
- `.ratchet/config.json`. The orchestrator is Claude Opus, 3 workers run at once and the token budgets are 2,000,000 per task and 20,000,000 per run.

By default, you merge every PR. To look around with sample tasks and nothing running, use `ratchet --demo`. `ratchet --demo heavy` shows the worst case: 32 tasks, long titles and full threads. `ratchet --demo halted` (or `spent`, `reloading`, `outdated`) opens with the header in that state.

### Tasks and threads

The Tasks tab lists your tasks: Needs you, Running, Queued and Done. Each task has a thread. It shows each version of the spec with what changed since the one before, even when specs advance on their own, and holds every message that needs you, your answers and each stage move. Each stage is a section under its own heading, and each review leads with its verdict. Lines that are new since you last looked carry a yellow bar in the margin.

- The message waiting on you is pinned above the keys, in a **dock** with its evidence: a held PR's size, checks, reviewers, risk and the merge policy's reason, a block's failing command, first errors, rounds and owned paths, or a spec's size and what changed since the last version. The thread scrolls above it. A task being worked has a **live line** there instead: stage, step, round, time on the step and the file being edited.
- Answer a message by pressing its key. The keys it offers show under it, each with what it does.
- A task whose checks still fail, after its fix rounds or after review fixes, also offers `e`, run checks again. Use it when the failure wasn't the work's fault, such as a flaky test. Ratchet runs the checks in the task's worktree with no worker turn and no round counted. If they pass, it commits and the task goes to review. If they fail, the message comes back with the new output.
- Or write a reply. The message stays open until you answer it or a newer one replaces it.
- In the spec stage, your reply goes to the spec agent. After that, it goes to the orchestrator.
- The orchestrator can ask you a question in a stopped task's thread, with lettered options. Press an option's letter to answer with it. While the question is open, those letters don't do their usual jobs, such as `c` or `d`. It has no approve or reject. To answer in words, like `b, but keep the old flag`, press `i`. The letters `i`, `j`, `k` and `q` never answer, so type those. The chat shows only a one-line pointer to the thread, like "T3 needs an answer in its thread". A task holds one open question at a time. When you answer, the message it replaced shows again.
- The orchestrator can also ask about the plan, with no task. This plan question shows in the chat under `◆ Plan question`, with its lettered options and the orchestrator's recommendation. It isn't in the Tasks tab. While it's open, the input says `answer the plan question` and your next message answers it: a letter like `b`, or words like `b, but keep the old flag`. Send the letter with `enter`. Slash commands and `!` lines run as usual and don't answer it. It stays open until you answer, through `/reload` and restarts. One is open at a time. Headless, `ratchet chat` prints it and `ratchet say` answers it.

| Waiting message | `a` | `r` | `e` |
| --- | --- | --- | --- |
| A spec to approve | approve | reject, which drops the task | |
| A stage with `advance: approve` | approve | reject, which drops the task | |
| A blocked task | retry | drop | |
| Reviewers still want changes | open PR anyway | stop | |
| Checks still fail | open PR anyway | stop | run checks again |
| A held PR | merge | leave it | |

A retry starts the task's rounds, reviews and send-backs again. A stage gets 2 fix rounds to pass. The orchestrator can send a task back twice.

The spec agent runs in your checkout. The spec step fails if files change there or HEAD moves during its turn, even when the change is yours. Ratchet leaves your files as they are. Its own update of your base branch after a merge doesn't count, even if Ratchet reloads during the turn.

A task starts from the default branch on `origin`, so you don't need to pull. A task that builds on another starts from that task's branch, until that work is merged. Then it starts from the default branch too. If a merge conflicts, the task's worker resolves it. When a merge makes another task's held PR conflict, Ratchet rebases that PR at once, its worker resolves the conflicts, and the PR goes through the merge gate again. The same happens when the base moves some other way, such as a PR you merge on GitHub: Ratchet checks every 5 minutes. A PR whose branch on origin has commits the task lacks is left as it is, and so is one GitHub hasn't yet said conflicts.

When a task stopped at build is sent back or you retry it, Ratchet first rebases its branch onto the base on origin, so the worker sees what has landed since. The worker resolves any conflicts, then carries on. If the rebase fails, the task blocks and says why. A task built on one unmerged task's branch isn't rebased.

A worker can only edit the paths its task owns. When it needs another file, the task blocks. The orchestrator can add the path and send the task back. It can also widen the paths of a task waiting on you. Your message stays open. Reviewers are told about each added path and the reason for it. When a file is renamed on main, open tasks' owned paths follow the rename, and the task's thread says so.

Ask the orchestrator to run a queued task first. It still waits for the tasks it builds on, a free worker and its paths.

Agents share notes about the repo, such as findings and decisions, in `.ratchet/state/knowledge/`. A `research` stage's report is saved there too.

The orchestrator can also waive one of a spec's acceptance criteria, with a reason. It's recorded in the task's spec and thread. Reviewers then don't ask for that work, and if the PR is held for you, the message lists it under **Waivers**.

### Merging

Every PR opens as a draft, unless GitHub doesn't allow drafts on the repo. The merge policy, `stages.merge` in `workflow.yaml`, decides which ones Ratchet merges by itself. See [Merge policy](#merge-policy). A PR waits for you when it breaks a rule, such as:

- its risk is above `maxRisk`
- it touches a protected path
- it's too big
- a required check doesn't pass
- a reviewer was overruled
- no reviewer gave a verdict on it
- it used up its reviews (`stages.review.maxReviews`)

The message in the task's thread always has the same six sections. Ratchet's code writes them from its own records, and an empty one says so. Press `a` to merge it, or `r` to leave it open.

```
Held because
- claude overruled: tabs are not in the spec
- check ci failed

Not re-reviewed
- claude: Tabs break the layout

Commits since review
- 3f9c2ab fix: wrap tabs

Checks
- ci: fail
- lint: pass

Waivers
- 2. Handle emoji
  Reason: Nobody types them

What to try
- Read the PR and anything under Not re-reviewed before you merge it.
- Rerun ci on GitHub, or reply to have the task sent back.
```

**Not re-reviewed** lists the findings of reviewers who wanted changes, when the PR got past them: an overrule, the review cap or you opening it. **Commits since review** lists each commit on the PR that no reviewer saw. It leaves out the base branch's commits, and rebased copies that didn't change. With no review on record, it says `None on record.` The orchestrator is told only that the PR is held, and gives a one-line recommendation.

When a required check fails, Ratchet reruns it on GitHub, up to `stages.merge.checkRetries` times (default 1), and runs the gate again. If it still fails, Ratchet sends the task back to its worker with the failing check's name and output. It doesn't count against the orchestrator's send-back limit, and happens once per task: a check that fails after that holds the PR for you. A check that isn't a GitHub Actions run can't be rerun, so it holds the PR at once. Each rerun and send-back shows in the task's thread. `checkRetries: 0` skips the rerun and sends the task back straight away.

If the check still fails, Ratchet looks at the same check on the latest commit of the PR's base branch on GitHub. If it failed there too, main is broken, not your task. Ratchet creates one fix task, first in line, and doesn't send the task back. Until the fix task merges, Ratchet merges no other PR. Each waits on its own, with a note naming the fix task and no question for you. Once the fix task merges (or is dropped), each waiting PR is rebased onto the new main and goes through the gate again. If the check passes on main, or can't be read there, the task is sent back as above.

The orchestrator can also send a task back at merge. The worker gets its note, and the task goes through review again, unless it has used up its reviews. Then Ratchet updates the open PR.

### Hooks

Run your own commands from `workflow.yaml`:

```yaml
hooks:
  worktreeSetup: bun install && cp ../../../../.env .env
  postMerge: ./scripts/deploy.sh
  taskBlocked: notify-send "$RATCHET_TASK blocked" "$RATCHET_NOTE"
```

Each event takes one command or a list. Any other shape counts as unset.

| Event | Runs |
| --- | --- |
| `worktreeSetup` | In each new task worktree, before the first build step |
| `postMerge` | After Ratchet merges a task's PR, whether the merge policy passed it or you approved it. Not when you merge it yourself |
| `taskDone` | Each time a task is done: merged, its PR left open for you, or no remote |
| `taskBlocked` | Each time Ratchet announces a block. Not when it restores an unchanged one |

`worktreeSetup` gets a fresh worktree ready, since it has no `.env`, installed packages or submodules. Its commands run in the worktree, and get only `RATCHET_EVENT`, `RATCHET_TASK`, `RATCHET_TITLE` and `RATCHET_BRANCH`. If one fails, the rest don't run and the task blocks with the command, exit code and last 10 lines of output, before any agent starts. A retry runs them again. Once they've passed, a retry that reuses the worktree skips them.

What they or your checks write outside a task's owned paths stays in the worktree. Ratchet never commits it, and only puts it back if a worker's turn changes it. Gitignore what you can: otherwise the finished task's worktree is kept.

On a merge, `postMerge` runs first, then `taskDone`.

By default, `postMerge` brings your local copy of the PR's base branch up to origin. It only fast-forwards, and only when that branch is checked out and it has no commits origin lacks. Changes to tracked files are stashed first and put back after, staged ones still staged. Untracked files are never stashed. If putting them back conflicts, the branch is still updated, the changes stay in the stash, and the chat names it and says how to get them back. Ratchet says in the chat when it updates the branch, and reloads if its own source changed. Setting `postMerge` to anything, `[]` included, replaces that. The other events have no default.

Each command runs with `sh -c` in the repo root (`worktreeSetup`: in the worktree), with no input. It gets Ratchet's environment plus these, each when it applies:

| Variable | Holds |
| --- | --- |
| `RATCHET_EVENT` | The event |
| `RATCHET_TASK` | The task ID, like `T38` |
| `RATCHET_TITLE` | The task's title |
| `RATCHET_BRANCH` | The task's branch |
| `RATCHET_PR` | The PR's URL |
| `RATCHET_BASE` | The PR's base branch, on `postMerge` only |
| `RATCHET_SHA` | The merged head sha, on `postMerge` only |
| `RATCHET_NOTE` | The task's note, such as why it blocked |

Hooks run one at a time. Ratchet waits for `postMerge` before it cleans up the task, and so does a reload. It doesn't wait for `taskDone` or `taskBlocked`, but a reload waits for every queued hook. Quitting doesn't wait, so queued hooks don't run. There's no timeout: a hook that hangs holds the ones behind it, and a reload. Quit to get out.

Apart from `worktreeSetup`, a hook never fails or blocks a task. When a command exits non-zero or can't start, the chat shows a red line with the event, command, exit code and last 10 lines of output, and the rest still run. `.ratchet/state/log.jsonl` records `hook_started`, then `hook_done` or `hook_failed`.

### Keys

| Key | What it does |
| --- | --- |
| `tab` | Switch between the chat and the Tasks tab |
| `?` | Show every key, when the input is empty or keys don't type. Any key closes the list |
| `a` | Approve, in Tasks. The message says what it approves, such as retry or merge |
| `r` | Reject, in Tasks, such as drop or leave it |
| `e` | Run checks again, in Tasks, on a message that offers it |
| `a`, `b`, `c`… | Answer the orchestrator's question with that option, in Tasks |
| `i` / `enter` | Start a reply in Tasks |
| `esc` | Stop a reply, close the cost view, or go back |
| `j/k` or `up` / `down` | Move between tasks, in Tasks and the rail |
| `enter` / `space` | Open a task from the rail or the narrow task list |
| `d` | Show or fold done and dropped tasks, which start folded |
| `ctrl+d` / `ctrl+u` | Scroll the thread half a page |
| `v` | Switch threads between quiet and full. Quiet hides tool calls and the worker's progress lines |
| `c` | Show the open task's cost by stage |
| `q` | Quit, from the Tasks tab or the rail |
| `ctrl+t` | Show or hide tool calls, which fold to one line. Works anywhere, the input too |
| `ctrl+c` | Clear the input, pasted images and text too. When it's empty, press twice to quit |
| `ctrl+v` | Paste an image from the clipboard into the input |
| `enter` | Send, in an input |
| `shift+enter`, `alt+enter` or `ctrl+j` | Start a new line in an input |
| `!` | Run a shell command from the chat |
| `/` | List slash commands in the chat |
| `up` / `down` | Move through the `/` list |
| `tab` / `enter` | Complete or run the highlighted command, while the `/` list shows |
| `up` / `down` | Go through past prompts in the chat, from the input's first and last line |

On the chat, keys type into the input. Click the rail to use keys there: `j`/`k` move down the list, `enter` opens a task, `d` shows Done, `esc` goes back to typing. Clicking a task in the rail opens its thread. Drag over text to select it, and it's copied when you let go. Click a task's PR number (`#147`) in the rail to open the PR in your browser.

`up` on the input's first line brings back the prompt you sent before, and again goes further back. `down` on its last line comes forward, and past the newest it puts back what you were typing. A recalled `/` command doesn't open the list until you edit it. Every line you send from the chat is kept as typed in `.ratchet/state/prompts.jsonl`, `!` and `/` commands too, with `/mcp`'s arguments. A pasted image or long text is kept only as its placeholder. `ratchet reset` leaves the file alone.

### Header and narrow terminals

The header's right end shows what's running and queued (`⠋ 3 running · ◌ 2 queued`), the run's tokens against the run budget (`1.2M / 5M tokens`, or the tokens alone with no budget) and `? keys`. A state that stops work takes the run state's place: `■ halted`, `■ budget spent`, `⠋ reloading` or `◆ supervisor out of date`. When the line is short, it drops the tokens first, then the queued count, then the words beside the counts. The tabs, with the count of tasks that need you (`Tasks ◆ 2`), and `? keys` always show.

Ratchet also tells your terminal whether it's working, idle or waiting on you, for terminals that show a program's status (OSC 7501).

Under 90 columns there's no rail. A one-line strip under the header lists every task as its mark and ID, grouped by `│`: Needs you, Running, Queued, Done. What doesn't fit is cut from the right and ends in `+N`. The Tasks tab opens on the task list at full width: `j`/`k` move, `enter` opens the task's thread full width, and `esc` goes back to the list. `esc` on the list goes back to the chat.

Under 60 columns or 16 rows the screen only says "Make the terminal at least 60 × 16". Ratchet keeps running, and the view comes back as it was when the terminal grows.

Scroll up in the chat or a thread and it stays put. Scroll back to the bottom and it follows new output again.

### In the chat

The chat is in sections by turn: `YOU`, `ORCHESTRATOR` and `RATCHET`, each with its time. Your `!` commands sit under `YOU`. Ratchet's notices and the record of each answer you gave sit under `RATCHET`.

Type `/` for Ratchet's commands, followed by the orchestrator's own, such as Claude Code's commands and skills:

| Command | What it does |
| --- | --- |
| `/reload` | Start Ratchet again on the code on disk, in seconds. Agents keep working. See [Reload](#reload) |
| `/new` | Start a fresh orchestrator conversation. Refused while the orchestrator is busy, Ratchet is reloading or in the demo |
| `/halt` | Stop the run and turn merging off. Run it again to lift the halt |
| `/summary` | Show the morning summary |
| `/mcp` | List the MCP servers you've added to the orchestrator, and say whether the agent's own are on or off |
| `/mcp add <name> <url or command>` | Add an MCP server. The orchestrator starts a fresh conversation |
| `/mcp agent on` or `off` | Let the orchestrator use the agent's own MCP servers too. Off by default. The orchestrator starts a fresh conversation |
| `/keys` | Show every key |
| `/quit` | Quit Ratchet |

`/mcp add` takes an `http://` or `https://` URL, or else a stdio command with its arguments. Quotes keep an argument with spaces together. It saves the server to `orchestrator.mcpServers` in `~/.config/ratchet/config.json`, replacing one of the same name. It writes nothing when the line is incomplete, the name is `ratchet`, a URL has extra arguments, the command doesn't exist, a config file doesn't parse, the orchestrator is busy, Ratchet is reloading or this is the demo. To remove or edit a server, edit the file.

The agent's own MCP servers are the ones you set up in the agent itself: for Claude Code, those in `~/.claude.json`, the repo's `.mcp.json` and your claude.ai connectors. Ratchet leaves them out by default, because they cost tokens in every session. `/mcp agent on` gives all of them to the orchestrator, never a chosen few. Workers, spec agents and reviewers never get them, and Claude's plugins stay off either way. Codex keeps its own MCP servers whatever the setting says. Ratchet's read-only guard covers files and commands, not MCP tools: a Claude orchestrator can call any tool on these servers, including ones that send or change things. The command saves `orchestrator.agentMcpServers` to `~/.config/ratchet/config.json`. It writes nothing when the line isn't `on` or `off`, a config file doesn't parse, the orchestrator is busy, Ratchet is reloading or this is the demo. A value that's already set changes nothing.

Picking one of the orchestrator's sends `/name args` to it as your message. Ratchet's commands win a name clash.

Start a line with `!` to run it as a shell command in the repo root. The orchestrator sees the output with your next message.

Paste an image into the chat or a thread reply and it shows as `[Image N]`. Clipboard images need macOS. A pasted path to an image file works too. The agent you're writing to must accept images. Paste more than 10 lines of text and the input shows `[Pasted Text #N]`. The agent gets the whole text when you send.

### Reload

`ratchet` and `ratchet serve` start a small supervisor. It holds the agents, and runs the rest of Ratchet as its child.

`/reload` and `ratchet reload` replace only that child, so a reload takes seconds. It doesn't wait for agent turns. Agents keep running with their context, and the new Ratchet picks up their turns. It does wait for Ratchet's own work in hand: git commands, checks, opening a PR and hooks. `ratchet serve`'s commands fail for the moment it's down.

The chat stays across a reload. A full restart, such as quitting and starting Ratchet again, starts with an empty chat.

The orchestrator's session keeps the prompt and Ratchet tools it started with. When a reload changes either, the chat says so and points to `/new`, which starts a fresh conversation. Ratchet never starts one for this by itself.

If the new code fails to start, say on a syntax error, your agents stay alive and the error is printed. Press Enter to try again, or Ctrl+C to quit, which stops the agents too. `ratchet serve` with no terminal tries again every 5 seconds. `ratchet halt` stops the agents even then.

A change to the supervisor's own code takes effect only after you quit and start Ratchet again. After a reload, the chat says in red which supervisor files changed, and `ratchet status` names them too. When the new code can't talk to the old supervisor at all, Ratchet says why and starts again in full. Run as `bun src/cli.ts`, it asks you to start it yourself.

### Restarts and outside errors

Quit Ratchet, or lose it to a crash, and the next start carries on every task that was running, from the stage it was at. A spec is drafted again, a build or review is queued again, with a new worker in the same worktree, and a merge runs again. The task's thread says it carried on.

A network, agent or GitHub error doesn't block a task at once. Ratchet runs the stage again after 30 seconds, then 60, then 120. The task's thread gets a line each time, such as `GitHub error, trying again in 30s (1 of 3): <message>`. These retries use no send-back, fix round or review. If the last one fails, the task blocks and says how often Ratchet tried. A halt or a drop stops the retries. A task's own failures, such as failed checks, a merge conflict, a spent budget or a usage limit, aren't retried.

### Behind origin

Old running code can look like a new bug, so Ratchet checks at start and every 5 minutes, in the background, against origin's default branch. When the running Ratchet is behind, it says so with the commit count: `Running Ratchet is 3 commits behind origin/main. /reload to run the new code.` When your local default branch is behind `origin/<default>`, it says `Local main is 2 commits behind origin/main. Pull it.` The chat gets a notice when a check first finds it behind, not on every check. `ratchet status` always shows the latest result, and `ratchet status --json` has `ratchetBehind` and `mainBehind` with `count` and `branch`. When both are up to date, or a check can't run (no origin, can't be reached, Ratchet not a git checkout), nothing is shown. Ratchet only reports: it never pulls or reloads for you.

### Tokens

The line above the input shows the orchestrator's tokens and how full its context is. Each of its replies shows what that reply cost in its heading. A thread's header shows the task's tokens. Press `c` to see the cost by stage.

Set `budget.task` and `budget.run` in `config.json`. There's no limit by default. Input, cache writes and output count. Cache reads don't. A task that hits its budget stops and comes to you in its thread. When the run hits its budget, no new work starts. The run budget includes the orchestrator's tokens and every [`ratchet run`](#named-workflows)'s. When a budget is set and an agent reports no token usage, its tokens aren't counted, so budgets can't stop it. Ratchet says so once per agent per run.

The run budget counts from the last `ratchet budget reset`. The baseline is kept in `.ratchet/state/budget.json`. Token history and task budgets stay as they were.

### Commands

| Command | What it does |
| --- | --- |
| `ratchet` | Open the TUI |
| `ratchet --demo [heavy] [halted\|spent\|reloading\|outdated]` | Open the TUI with sample tasks. Nothing runs. See [First run](#first-run) |
| `ratchet init` | Write a starting `workflow.yaml` and `config.json`. `--lifecycle` writes the stages as a [`lifecycle:`](#your-own-lifecycle) list. `--force` overwrites |
| `ratchet doctor` | Check git, the remote, `gh`, your agents, adapter versions, logins and config. Says which agent each role runs and which agents take pasted images. Exits 1 on a problem |
| `ratchet halt` | Stop the run and turn merging off. Tasks it stops wait in Queued. `--lift` (or `--off`) undoes it, and they carry on |
| `ratchet reset` | Remove task worktrees, local task branches and task state, after you confirm. `--yes` skips the question. See below |
| `ratchet budget reset` | Count the run budget from now. See below |
| `ratchet summary` | Print the morning summary |
| `ratchet run <name> <PR number or URL>` | Run a named workflow on one PR. See [Named workflows](#named-workflows) |
| `ratchet serve` and the commands that drive it | See [Headless](#headless) |
| `ratchet help` (or `--help`, `-h`) | Print the commands |

There's also `ratchet hook pre-tool-use --owned <paths> --role <role>`. Ratchet's guard for Claude runs it. You never do.

`ratchet reset` gives the repo a clean start. It lists what it removes, then asks you to type `yes`. `--yes` skips the question. With no terminal and no `--yes`, it removes nothing. It removes task worktrees, local `ratchet/t*` branches, task state, the orchestrator's token total, the logs and the budget baseline. It keeps knowledge notes, the roadmap, the config and everything on the remote. It refuses while Ratchet runs in the repo.

`ratchet budget reset` asks nothing. It prints the counted total before and after. It works while Ratchet runs: a running Ratchet picks up the new baseline within 2 seconds and starts the tasks that were waiting on the budget.

### Named workflows

A **named workflow** is a short list of read-only steps you run on demand, such as a review of someone else's PR. Write it under `workflows:` in `.ratchet/workflow.yaml`:

```yaml
workflows:
  pr:
    on: pr
    steps:
      - name: context
        kind: report
        instructions:
          skills: [code-map]
      - name: security
        kind: review
        reviewers:
          - { agent: codex }
        instructions:
          skills: [security-review]
        checks: [bun test]
```

| Key | Values |
| --- | --- |
| `on` | `pr`, required |
| `post` | `comment`, or unset (the default) |
| `steps` | A list with at least one step |
| A step's `kind` | `report` or `review` |
| A step's `name` | Defaults to its kind. Unique in the workflow |
| A report step | `agent`, `model`, `effort`, `instructions`, `checks` |
| A review step | `reviewers`, `instructions`, `checks`. With no `reviewers`, two run on the default agent |

A workflow that breaks a rule stops Ratchet launching, and `ratchet doctor` says why.

Then run it with a PR number or URL:

```
$ ratchet run pr 123
Fetching PR #123 (abc1234)...
Running context (report)...
Running security (review)...
context  report done
security review changes (medium risk)

...each step's result and findings...

Saved to .ratchet/state/runs/<id>.json
```

It runs in the foreground, with no TUI or `ratchet serve`. The result goes to stdout and the status lines to stderr, so `ratchet run pr 123 > out.txt` keeps only the result.

- **What it runs on.** A PR in this repo, read with `gh`. Ratchet fetches its head into a throwaway worktree outside your checkout, and removes it when the run ends. Your branch and files stay as they are.
- **Steps.** They run one at a time, in order. Each is its own session and gets the PR, its diff and the earlier results. A review step's reviewers run side by side. A `changes` verdict doesn't stop the later steps.
- **Read-only, in your checkout.** Agents run in your checkout, so the PR can't change the config or skills that review it. If a file or HEAD in your checkout changes while a step runs, even by you, the run stops.
- **Checks.** A step's `checks` run in the PR's worktree after the step hands in. A failing one stops the run. The worktree is fresh, with nothing installed, and `worktreeSetup` doesn't run in it, so a check installs what it needs.
- **Forks.** Checks run the PR's code. For a PR from a fork, Ratchet refuses a workflow with any checks before an agent starts.
- **Saved file.** Each run writes its own JSON file in `.ratchet/state/runs/`: the PR, each step's result, checks and tokens, and the exit code. A run that stops early saves the steps that ran.
- **Budget and halt.** A run spends from `budget.run`. It won't start when the budget is spent or Ratchet is halted, and stops when either happens part way.

By default the result is only printed and saved. Add `post: comment` to also have it posted on the PR:

```yaml
workflows:
  pr:
    on: pr
    post: comment
    steps: [...]
```

- **What it posts.** One new comment per run, holding the result as printed. Ratchet posts it after saving the result. An earlier comment isn't edited.
- **Never a verdict.** `ratchet run` never approves, requests changes or merges, whatever the reviewers say. Agents can't post: Ratchet's own code does it with `gh`.
- **Failed runs.** A run that fails at a step still posts what it has. Nothing is posted when it stops before the first step, is interrupted or is halted.
- **If it can't post.** It says why and exits 1. The result stays in `.ratchet/state/runs/`.

A review step's `fallback` and `maxReviews` aren't used by a run.

| Exit code | When |
| --- | --- |
| 0 | Every step finished, every check passed and every reviewer approved |
| 3 | Every step finished, and a reviewer wants changes |
| 1 | The run couldn't finish or didn't start, or its comment couldn't be posted |

### Headless

Run Ratchet with no TUI, so a script or an agent can drive it. Start `ratchet serve`, then use the other commands from the same repo. Each returns plain text. Every command but `serve` takes `--json` for JSON.

| Command | What it does |
| --- | --- |
| `ratchet serve` | Run Ratchet with no screen |
| `ratchet say "<text>"` | Chat with the orchestrator, wait for its turn to end and print its reply |
| `ratchet status` | List every task and every message waiting on you, with its choices |
| `ratchet thread <task> [--since <iso>]` | Print a task's thread |
| `ratchet chat [--since <iso>]` | Print the chat |
| `ratchet decide <message-id> <choice>` | Answer a message, like pressing its key |
| `ratchet reply <task> "<text>"` | Reply in a task's thread |
| `ratchet wait [--timeout <seconds>]` | Wait until something needs you or the run settles |
| `ratchet stop` | Stop `ratchet serve` |
| `ratchet reload` | Start `ratchet serve` again on the code on disk. Agents keep working |

- `serve` listens on `.ratchet/state/ratchet.sock` and writes `.ratchet/state/serve.json`. It clears a stale socket and refuses to start while another serve in the repo is alive. It prints one line, then stays quiet: read `.ratchet/state/log.jsonl`. `stop`, SIGINT or SIGTERM stop it cleanly.
- A `decide` choice is the key's label (approve, reject, retry, drop, open PR anyway, stop, run checks again, merge, leave it), or `a`, `r` or `e`. `approve` and `reject` stand for `a` and `r` on any message. `run checks again` and `e` work only on a message that offers them.
- `reply` goes to the spec agent in the spec stage. Otherwise it goes to the orchestrator, and its answer is printed. The message stays waiting, so answer it with `decide`. A question from the orchestrator is the exception: your reply answers it, and `decide` refuses it.
- `wait` returns when a message needs you, or when every task is done, dropped or blocked with nothing running and the orchestrator idle. A message you've replied to doesn't count as needing you, but the run isn't settled until you answer it. It prints why, then the same as `status`.
- `say`, `reply` and `wait` take `--timeout <seconds>`, 600 by default.

Exit codes:

| Code | When |
| --- | --- |
| 0 | The command worked. For `wait`, something needs you or the run settled |
| 1 | The command failed |
| 2 | `say`, `reply` or `wait` timed out |

With no serve running, every command in this table but `serve` exits 1 with `No ratchet serve running in this repo. Start one with: ratchet serve`.

### Config

| File | Holds |
| --- | --- |
| `.ratchet/workflow.yaml` | The lifecycle: stages, reviewers, instructions, checks, approvals and the merge policy. And your [named workflows](#named-workflows) |
| `.ratchet/config.json` | [Settings](#settings), such as agents, budgets and the most workers |
| `~/.config/ratchet/config.json` | Your personal settings, which win over the team's |
| `.ratchet/spec.md` | The template every spec follows. Optional. Else `~/.config/ratchet/spec.md`, else a built-in one |

Commit the three `.ratchet/` files, so your team shares one setup. Ratchet reads `workflow.yaml` and `config.json` when it starts or reloads. It reads budgets again as it runs.

#### Settings

These go in either `config.json`. Your personal file wins.

| Setting | Values | Default |
| --- | --- | --- |
| `defaultAgent` | `"claude"` or `"codex"` | `"claude"` |
| `orchestrator.agent` | `"claude"` or `"codex"` | `defaultAgent` |
| `orchestrator.model` | A model the agent offers | The agent's own |
| `orchestrator.effort` | An effort the agent offers, such as `"low"`, `"medium"` or `"high"` | The agent's own |
| `orchestrator.instructions` | [Instructions](#instructions) | None |
| `orchestrator.mcpServers` | A list of MCP servers | None |
| `orchestrator.agentMcpServers` | `true` or `false` | `false` |
| `orchestrator.foundIssues` | `"ask"`, `"roadmap"` or `"task"` | `"roadmap"` |
| `orchestrator.reviewNits` | `"ignore"`, `"roadmap"` or `"task"` | `"roadmap"` |
| `workers.max` | How many tasks are worked on at once | `3` |
| `budget.task` | Tokens | No limit |
| `budget.run` | Tokens | No limit |
| `roadmap` | A path from the repo root | `"docs/ROADMAP.md"` |
| `adr` | A folder from the repo root | Unset |
| `checks.minutes` | A number above 0 | `15` |
| `checks.concurrency` | A whole number above 0 | `1` |
| `keepAwake` | `true` or `false` | `true` |
| `tui.threads` | `"full"` or `"quiet"`. Personal file only | `"quiet"` |

A personal file that changes `orchestrator.agent` and names no model drops the team's model.

`tui.threads` in your personal `config.json` sets how threads open: `"full"` shows tool calls and progress lines, anything else (the default) is quiet. `v` switches while you work. The team file is never read for it.

`defaultAgent`, `"claude"` or `"codex"`, picks the agent for every role that names none, in both `workflow.yaml` and `config.json`. Your personal file wins. Unset, it's `claude`. A role with no `model` runs its agent's own default model. Two reviewers on the same agent and model are told apart by number, such as `claude` and `claude#2`.

Claude and Codex are the only agents. If any role or `defaultAgent` names another, Ratchet won't launch, and says which file, role and name.

Set up the lifecycle with `stages:`, or write [your own](#your-own-lifecycle) with `lifecycle:`. A task keeps the stages it started with, and each stage's agent, model, instructions, checks and approval, reviewers, their `fallback` and `maxReviews` included, so a change to them reaches only new tasks. Recreate a task to give it the new ones. The merge policy is read as it is now.

`owned.autoWiden` in `workflow.yaml` lists paths or globs, empty by default, such as `[test/**, README.md]`. A worker may edit a file that matches one even when it's outside the task's owned paths. Ratchet lets the edit through, adds that exact file (never the glob) to the task's owned paths and says so in the task's thread. That saves a block, a widening and a new worker turn. Reviewers still check that no test was weakened. `shared` is different: it lets many tasks own a file at once.

Ratchet skips a badly shaped entry and carries on: a `postMerge`, `taskDone` or `taskBlocked` hook that isn't a command or a list of them, a `maxReviews` that isn't a whole number above 0, a `done.checkRetries` that isn't a whole number of 0 or more, a `shared`, `done.docs` or `owned.autoWiden` that isn't a list of paths, a bad MCP server, or an `orchestrator.agentMcpServers` that isn't `true` or `false` (it's off). `ratchet doctor` warns about each, and the chat says so at launch. A bad `worktreeSetup` is skipped without a warning.

The orchestrator can recreate a task that needs a fresh start (`recreate_task`). The copy starts from main, its worker can read the old branch with git, and tasks waiting on the old task wait on the copy. The copy keeps the old title and `after` unless the orchestrator gives new ones.

`orchestrator.mcpServers` in either `config.json` lists extra MCP servers for the orchestrator: `{ "name", "url", "headers"? }` over HTTP, or `{ "name", "command", "args"?, "env"? }` over stdio. The two lists merge by name, and your personal file wins. An entry with no name, with neither `url` nor `command`, or named `ratchet` is skipped. URLs and args can hold secrets, so keep those in your personal file. A Codex orchestrator is read-only: when Codex asks permission for one of these tools, Ratchet denies it unless it's a read.

`orchestrator.agentMcpServers`, `true` or `false`, in either `config.json` sets whether the orchestrator also keeps the agent's own MCP servers. Unset, it's `false`. Your personal file wins. `/mcp agent on|off` sets it from the chat, and `ratchet doctor` says which it is.

#### `workflow.yaml`

| Key | Values | Default |
| --- | --- | --- |
| `commits` | `conventional` or `plain` | `conventional` |
| `done.checks` | Commands | None |
| `done.checkRetries` | A whole number, 0 or more | `1` |
| `done.criteria` | Sentences the reviewers judge | None |
| `done.docs` | Paths | None |
| `shared` | Docs any number of tasks may own at once | `[GLOSSARY.md]` |
| `owned.autoWiden` | Paths or globs | None |
| `hooks.worktreeSetup`, `hooks.postMerge`, `hooks.taskDone`, `hooks.taskBlocked` | A command or a list. See [Hooks](#hooks) | Unset. `postMerge` has a built-in default |
| `stages` | The default lifecycle's stages, below | |
| `lifecycle` | [Your own lifecycle](#your-own-lifecycle), instead of `stages` | Unset |
| `workflows` | [Named workflows](#named-workflows) | None |

The keys under `stages`. Every `agent` defaults to `defaultAgent`, and every `model` and `effort` to the agent's own.

| Key | Values | Default |
| --- | --- | --- |
| `stages.spec.advance` | `approve`: you approve each spec. `auto`: it goes straight on | `approve` |
| `stages.spec` | `agent`, `model`, `effort`, `instructions`, `checks` | No instructions or checks |
| `stages.build.research`, `stages.build.design` | `agent`, `model`, `effort`, `instructions`, `checks`. Each is a read-only step before the build | Unset, so skipped |
| `stages.build.implement` | `agent`, `model`, `effort`, `instructions` | |
| `stages.build.implement.escalate` | `agent`, `model`, `effort`. Runs the fix rounds once checks or a review fail | Unset, so the same worker carries on |
| `stages.review.reviewers` | A list of `agent`, `model`, `effort` | Two on the default agent |
| `stages.review.fallback` | `agent`, `model`, `effort` | Unset |
| `stages.review.maxReviews` | A whole number above 0 | `3` |
| `stages.merge` | The [merge policy](#merge-policy) | You merge every PR |

`checks` are commands that must exit 0 for the stage to pass.

#### Instructions

`instructions` is text, or a block:

```yaml
instructions:
  skills: [security-review]
  rules:
    always: [Follow AGENTS.md]
    never: [Weaken a test to make it pass]
  prompt: Check every new input.
```

#### Merge policy

These sit under `stages.merge`.

| Key | A PR waits for you when | Default |
| --- | --- | --- |
| `stages.merge.maxRisk` | Its risk is above this: `none`, `low`, `medium` or `high`. `none` holds every PR | `none` |
| `stages.merge.protect` | It touches one of these paths or globs | None |
| `stages.merge.maxLines` | It changes more lines than this | No limit |
| `stages.merge.maxFiles` | It changes more files than this | No limit |
| `stages.merge.perRun` | Ratchet has already merged this many since it started or reloaded. Your own approvals don't count | `3` |
| `stages.merge.cooldown` | Ratchet's last merge was fewer than this many minutes ago | `0` |
| `stages.merge.required` | One of these checks hasn't passed | GitHub's required checks for the base branch |
| `stages.merge.withoutChecks` | `true` or `false`. `true` lets a repo with no required checks and no CI merge | `false` |
| `stages.merge.checkRetries` | Not a hold: how often a failed required check is rerun | `1` |

A bad value turns merging off until you fix it, and the held PR's message says why.

A short `workflow.yaml`:

```yaml
commits: conventional   # or plain

done:
  checks:               # must pass before review
    - bun run test
  checkRetries: 1       # reruns of a failed check before Ratchet tries it on the base. The default is 1
  criteria:             # reviewers judge every task against these, on top of its spec
    - New behaviour has a test.
  docs: [README.md]     # every task keeps these in step. The default is none

stages:
  spec:
    advance: approve   # you approve each spec
  build:
    implement:
      agent: claude
      model: sonnet
  review:
    reviewers:
      - agent: claude
        model: opus
      - agent: codex
    fallback:          # takes over from a reviewer that hits its usage limit. Unset by default
      agent: codex
  merge:
    maxRisk: low       # the default, none, means you merge every PR
    protect: [".github/workflows/**"]
    maxLines: 400
    checkRetries: 1    # reruns of a failed check before it goes back to the worker. The default is 1
```

`stages.review.fallback` names one agent, with an optional `model` and `effort`, the same as a reviewer. It's unset by default, and then a reviewer that hits its usage limit or quota blocks the task. With it set, Ratchet opens a new read-only session on the fallback, sends it the full review, and counts its verdict as that reviewer's. The task's thread says so, such as `Review by claude/opus: usage limit, handed to codex`. Later reviews of that task stay on the fallback until Ratchet restarts. If the fallback hits a limit too, the task blocks, and a retry starts with the reviewer again. Only reviewers have a fallback.

When a `done.checks` command fails after a worker's build, Ratchet first finds out whether the task broke it. It reruns the command up to `done.checkRetries` times (default 1). If it still fails, Ratchet runs it on a clean checkout of the commit the task started from, set up with your `worktreeSetup` commands, and removes the checkout afterwards. There are three outcomes:

- **It passes on a rerun.** It counts as passed. There's no fix round.
- **It fails on the base commit too.** The task didn't break it. Ratchet creates one fix task, first in line, or uses the one already open. The worker gets no fix round and the task goes on to review. Its PR waits for the fix task before Ratchet merges it.
- **It fails only on the task's branch.** The worker gets a fix round with the output. This is also what happens when Ratchet can't run it on the base, or can't create the fix task.

Each time, the orchestrator and the task's thread hear the command, its failing lines and the outcome. A fix task's own checks fail on the base to begin with, so Ratchet reruns them and then gives it a fix round. `checkRetries: 0` skips the reruns and goes straight to the base commit. Checks after a review or a rebase aren't handled this way.

`done.docs` lists docs every task must keep in step. Ratchet adds each to every task's owned paths, so any worker may edit it. They count as shared docs, so two tasks never wait on each other for one. The reviewers check each changes in the same PR as any change it describes. It's empty by default.

`commits` sets the format of Ratchet's commit messages and PR titles. `conventional`, the default, turns the task title "Add truncate(s, n)" into `feat: add truncate(s, n)`. A first word with another capital in it, like README or OpenTUI, keeps its case. `plain` uses the title as written. Any other value counts as `conventional`.

#### Your own lifecycle

`lifecycle:` in `workflow.yaml` is a list of stages, and the list order is the run order. Use it to add a stage, such as a threat model or a security review of its own. `ratchet init --lifecycle` writes a starting one. Without it, you get `spec`, `research` and `design` when set, `build`, `review` and `merge`, as set up under `stages:`.

Each stage has a kind, which fixes what it may do and how its agent hands in:

| Kind | What it does | Access | Hands in with |
| --- | --- | --- | --- |
| `spec` | Writes the task's acceptance criteria and owned paths | read-only | `submit_spec` |
| `report` | Writes notes for later stages, such as research or a design | read-only | `submit_report` |
| `build` | Changes code in the task's worktree. Ratchet commits | owned paths | `submit_build` |
| `review` | Reviewers judge the change side by side | read-only | `submit_verdict` |
| `merge` | Opens the PR and runs the merge gate. No agent | none | nothing |

```yaml
done:
  checks: [bun run test, bun run typecheck]

lifecycle:
  - kind: spec
    advance: approve              # you approve each spec

  - name: threat-model
    kind: report
    model: opus
    instructions:
      prompt: List what this change could expose.

  - kind: build
    model: sonnet
    escalate: { model: opus }     # runs the fix rounds once checks or a review fail
    checks: [bun run lint]        # on top of done.checks

  - name: security
    kind: review
    maxReviews: 2
    reviewers:
      - agent: codex
    instructions:
      skills: [security-review]

  - kind: review
    reviewers:
      - { agent: claude, model: opus }
    fallback: { agent: codex }

  - kind: merge
    maxRisk: low
    protect: [".github/**", ".ratchet/**"]
    required: [ci]
```

The keys:

| Stage | Takes |
| --- | --- |
| Every stage | `kind`, and `name`. The name defaults to the kind. It's unique, at most 20 lowercase letters, digits and dashes, starts with a letter and isn't `plan` |
| Every stage but `merge` | `agent`, `model`, `effort`, `instructions` (`skills`, `rules`, `prompt`), `checks` and `advance` |
| `spec` | Nothing more. `advance` defaults to `approve`, and to `auto` on every other kind |
| `report` | Nothing more. It can't be named `brief`, `spec` or `build`, which Ratchet uses for its own files |
| `build` | `escalate` |
| `review` | `reviewers`, `fallback` and `maxReviews` (3 by default). `agent`, `model` and `effort` go on each reviewer |
| `merge` | `maxRisk`, `protect`, `maxLines`, `maxFiles`, `perRun`, `cooldown`, `required`, `checkRetries` and `withoutChecks` |

`checks` are commands that must exit 0 for the stage to pass. `advance` is `auto` or `approve`, for the move out of the stage. With `approve`, the stage's result waits for you. Rejecting it drops the task. A review stage with no `reviewers` gets two on the default agent. `done`, `shared`, `owned`, `hooks`, `commits` and `workflows` stay at the top level.

The order rules:

1. Exactly one `spec` stage, first.
2. At least one `build` stage.
3. Exactly one `merge` stage, last.
4. `review` stages are optional. If there's one, no `build` stage comes after the last.
5. `report` stages go anywhere between `spec` and `merge`.
6. At most 8 stages.

A lifecycle that breaks a rule stops Ratchet launching, and `ratchet doctor` says which stage and rule. So does a file with `lifecycle:` and also `stages:` or a top-level `merge:`. Where this README names a `stages:` key, such as `stages.review.fallback`, write it on the stage instead.

How it runs:

- Each report reaches the stages after it.
- Failed checks or review findings send the task back to the nearest `build` stage before them. After a review's fix, every `review` stage runs again, from the first.
- Every review stage must pass, and the task's risk is the highest any reviewer gave.
- With no `review` stage, there's no verdict, so you merge every PR.
- A task keeps the stage list it started with, so a change reaches only new tasks. The merge policy is read as it is now.

And a `config.json`:

```json
{
  "orchestrator": { "agent": "claude", "model": "opus", "effort": "medium", "foundIssues": "roadmap", "reviewNits": "roadmap" },
  "budget": { "task": 2000000, "run": 20000000 },
  "workers": { "max": 3 },
  "roadmap": "docs/ROADMAP.md",
  "adr": "docs/adr/",
  "checks": { "minutes": 15, "concurrency": 1 },
  "keepAwake": true
}
```

`checks.concurrency` is how many checks run at once, across all tasks. It's a positive whole number, and the default is 1. A check with no free slot waits its turn, so several workers don't swamp your machine. Checks also run at a lower CPU priority (`nice`), so agents and the TUI stay responsive. This covers the checks Ratchet runs, not commands an agent runs in its own shell. A change takes effect after a restart or `/reload`. Your personal file wins.

Workers run the checks with Ratchet's `run_checks` tool, so those runs use the same slots, priority and time limit. A call answers within 45 seconds. If the checks haven't finished, the worker calls again and waits on the same run. When the worker's last run passed and no file has changed since, Ratchet doesn't run the checks in `done.checks` again at hand-in. Checks a build stage adds of its own still run.

`checks.minutes` is how long each check gets, counted from when it starts, not while it waits for a slot. The default is 15. A check still running then is stopped, with everything it started, and counts as failed: the task goes back to the worker with the check's output and "Timed out after 15 minutes". Each check runs apart from Ratchet's terminal, and Ratchet stops any check still running when it quits or reloads. Your personal file wins.

`keepAwake`, `true` or `false`, keeps your machine from sleeping while any task is working, so an overnight run isn't cut off mid-check. It's on by default. It only works on macOS, where Ratchet runs `caffeinate -is` and stops it once no task is working. On battery it stops idle sleep only. Elsewhere it does nothing, and `ratchet doctor` says so. Your personal file wins.

`roadmap` is where the orchestrator writes the roadmap, relative to the repo root. The default is `docs/ROADMAP.md`. Ratchet adds each new task's line to it, under the section the orchestrator names or `## Tasks`. A recreated task takes the old task's line. Ratchet moves a done or dropped task to its `## Done` section with the PR, and never commits the file. Your personal file wins.

`adr` is the folder your repo keeps its ADRs in, relative to the repo root. It's unset by default. With it set, the spec agent, the design step and the reviewers read the ADRs that bear on a task before they go against one. A task that goes against an ADR, or makes a decision that needs one, gets a new ADR in its spec and design, and the worker writes it. Reviewers ask for changes when a change goes against an ADR and adds no new one. Your personal file wins.

`orchestrator.foundIssues` sets what the orchestrator does when an agent reports an issue outside its task. The default is `roadmap`. Any other value counts as `roadmap`. Your personal file wins.

- `ask`: it asks you in a plan question, in the chat, whether to add the issue to the roadmap or make it a task. It does neither until you answer.
- `roadmap`: it adds the issue to the roadmap with `update_roadmap` and tells you in a line. It creates no task.
- `task`: it creates a fix task with `create_task` and tells you in a line.

`orchestrator.reviewNits` sets what the orchestrator does with a reviewer's findings that don't block the merge, like nits on a passed review or leftovers on a held PR. The default is `roadmap`. Any other value counts as `roadmap`. Your personal file wins.

- `ignore`: it leaves them alone. They don't go to the roadmap, a task or a send-back.
- `roadmap`: it adds them to the roadmap with `update_roadmap` and tells you in a line. It creates no task and doesn't send the work back for them.
- `task`: it creates a follow-up task with `create_task` and tells you in a line. It doesn't add them to a send-back.

#### Ratchet's own setup

This is the full setup Ratchet uses on its own repo. Copy both files into your project's `.ratchet/`.

`.ratchet/workflow.yaml`:

```yaml
# Ratchet's lifecycle for Ratchet's own repo.
# Stages run in order: plan -> spec -> build -> review -> merge.

# Docs any number of tasks may own at once.
shared:
  - docs/GLOSSARY.md

# Files a worker may edit outside its owned paths. The task then owns the exact files it changed.
owned:
  autoWiden: [test/**, README.md]

done:
  # Must pass in the task's worktree before review.
  checks:
    - bun run test
    - bun run typecheck
  # Every task may edit these, and the reviewers check they stay in step.
  docs: [README.md]
  # The reviewers judge every task against these, on top of its spec.
  criteria:
    - Docs, prompts and UI text are short and plain, with a plain dash, never an em dash.
    - New behaviour has a test, and nothing is checked against a live agent without saying so.

stages:
  spec:
    # Auto approve every spec
    advance: auto
  build:
    implement:
      agent: claude
      model: sonnet
      instructions:
        rules:
          always: [Follow AGENTS.md]
          never: [Weaken or delete a test to make it pass]
  review:
    # Up to three reviews. The worker fixes what Opus asks for and Opus reviews again.
    # If the third review wants changes, the worker fixes them and the PR waits for you.
    maxReviews: 3
    # One reviewer, on Opus.
    reviewers:
      - agent: claude
        model: opus

# Ratchet merges low-risk PRs itself once CI's check passes.
# Changes to how Ratchet guards, merges or prompts its agents always wait for you.
merge:
  maxRisk: low
  maxLines: 400
  perRun: 3
  required: [check]
  protect:
    - ".github/**"
    - ".ratchet/**"
    - "package.json"
    - "bun.lock"
    - "AGENTS.md"
    - "prompts/**"
    - "src/guard/**"
    - "src/merge/**"
    - "src/acp/**"
    - "docs/adr/**"
```

`.ratchet/config.json`:

```json
{
  "orchestrator": {
    "agent": "claude",
    "model": "opus",
    "foundIssues": "task"
  },
  "budget": {
    "task": 1000000000,
    "run": 1000000000000
  },
  "workers": {
    "max": 2
  }
}
```

For another repo, change the `done.checks` commands, the `merge.protect` paths and the `merge.required` check name (`check` is this repo's CI job).

A top-level `merge:` block, as above, is also read. `stages.merge` wins when both are set.
