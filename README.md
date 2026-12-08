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
- :vertical_traffic_light: Moves a task on only when checks run by code pass
- :lock: Keeps each worker to the paths it owns
- :unlock: Lets the orchestrator widen those paths when a worker needs another file
- :mag: Reviews each task with several agents side by side
- :speech_balloon: Gives every task its own thread in the Tasks tab
- :raising_hand: Brings you the decisions that need you
- :shield: Holds risky PRs for you with a merge policy
- :hook: Runs your own commands after a merge, and when a task is done or blocked
- :twisted_rightwards_arrows: Branches each task from `origin/main` and hands merge conflicts to its worker
- :bar_chart: Shows tokens, context use and each task's cost by stage
- :framed_picture: Takes pasted images in the chat and thread replies
- :zap: Runs slash commands and `!` shell commands from the chat
- :sunrise: Writes a morning summary: PRs in review order, what's blocked, tokens spent
- :page_facing_up: Keeps all state in plain files you can read
- :desktop_computer: Shows the whole run in one TUI, in your terminal's colours

## Why

Hand a coding agent a long job and it decides for itself when the work is done. You find out how it went when you read the diff.

Ratchet takes that call away from the model. You plan a roadmap with an orchestrator agent and approve each task's spec. Then Ratchet runs each task through a lifecycle you configure. Agents do the work inside each stage. Code decides whether a task moves on.

Every agent is driven over the [Agent Client Protocol](https://agentclientprotocol.com), so you can build with Claude and review with Codex in the same run.

## Install

Ratchet isn't on npm yet. You need [Bun](https://bun.sh), git and the GitHub CLI (`gh`).

```sh
git clone https://github.com/olimorris/ratchet.git
cd ratchet
bun install
ln -s "$PWD/bin/ratchet" ~/.local/bin/ratchet
```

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

1. Plan a roadmap with the orchestrator. It writes `ROADMAP.md` and splits each feature into tasks.
2. Press `tab` to open the Tasks tab.
3. Review each task's spec in its thread. Reply to change it. Press `a` to approve it.
4. Walk away. Ratchet builds and reviews each approved task, then opens a PR.
5. Answer what's under "Needs you".
6. Read the morning summary with `ratchet summary`.

By default, you merge every PR. To look around with sample tasks and nothing running, use `ratchet --demo`.

### Tasks and threads

The Tasks tab lists your tasks: Needs you, Running, Queued and Done. Each task has a thread. It holds the spec, every message that needs you, your answers and each stage move.

- Answer a message with `a` or `r`.
- Or write a reply. The message stays open until you answer it or a newer one replaces it.
- In the spec stage, your reply goes to the spec agent. After that, it goes to the orchestrator.

A task starts from `origin/main`, so you don't need to pull. A task that builds on another starts from that task's branch. If a merge conflicts, the task's worker resolves it.

A worker can only edit the paths its task owns. When it needs another file, the task blocks. The orchestrator can add the path and send the task back.

### Merging

Every PR opens as a draft. The `merge:` policy in `workflow.yaml` decides which ones Ratchet merges by itself. A PR waits for you when it breaks a rule, such as:

- its risk is above `maxRisk`
- it touches a protected path
- it's too big
- a required check doesn't pass
- a reviewer was overruled
- it changes anything under `src/acp/`

The task's thread says why. Press `a` to merge it, or `r` to leave it open.

### Hooks

Run your own commands from `workflow.yaml`:

```yaml
hooks:
  postMerge: ./scripts/deploy.sh
  taskBlocked: notify-send "$RATCHET_TASK blocked" "$RATCHET_NOTE"
```

The events are `postMerge`, `taskDone` and `taskBlocked`. By default, Ratchet updates your local base branch after it merges. Setting `postMerge` replaces that.

Each command runs with `sh -c` in the repo root. Commands run one at a time. On a merge, `postMerge` runs before `taskDone`. A failing hook shows a red line in the chat, but never fails or blocks a task.

Each command gets these variables, each when it applies:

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

### Keys

| Key | What it does |
| --- | --- |
| `tab` | Switch between the chat and the Tasks tab |
| `?` | Show every key, when the input is empty or keys don't type |
| `a` | Approve, in Tasks |
| `r` | Reject, in Tasks |
| `i` / `enter` | Start a reply in Tasks |
| `esc` | Stop a reply, or close what's open |
| `j/k` | Move between tasks |
| `d` | Show or fold done and dropped tasks, which start folded |
| `ctrl+d` / `ctrl+u` | Scroll the thread half a page |
| `ctrl+t` | Show or hide tool calls, which fold to one line. Works anywhere, the input too |
| `c` | Show the open task's cost by stage |
| `v` | Switch the task panel between Factory and Dashboard |
| `!` | Run a shell command from the chat |
| `/` | List slash commands in the chat |

On the chat, keys type into the input. Click the task panel to use keys there.

Scroll up in the chat or a thread and it stays put. Scroll back to the bottom and it follows new output again.

### In the chat

Type `/` for Ratchet's commands, followed by the orchestrator's own, such as Claude Code's commands and skills:

| Command | What it does |
| --- | --- |
| `/reload` | Start Ratchet again on the code on disk. Working tasks carry on |
| `/halt` | Stop the run and turn merging off. Run it again to lift the halt |
| `/summary` | Show the morning summary |
| `/keys` | Show every key |
| `/quit` | Quit Ratchet |

Picking one of the orchestrator's sends `/name args` to it as your message. Ratchet's commands win a name clash.

Start a line with `!` to run it as a shell command in the repo root. The orchestrator sees the output with your next message.

Paste an image into the chat or a thread reply and it shows as `[Image N]`. Clipboard images need macOS. A pasted path to an image file works too. The agent you're writing to must accept images.

### Tokens

The line above the input shows the orchestrator's tokens and how full its context is. A thread's header shows the task's tokens. Press `c` to see the cost by stage.

### Commands

| Command | What it does |
| --- | --- |
| `ratchet` | Open the TUI |
| `ratchet init` | Write a starting `workflow.yaml` and `config.json` |
| `ratchet doctor` | Check your agents, logins, `gh` and config |
| `ratchet halt` | Stop the run and turn merging off. `--lift` undoes it |
| `ratchet reset` | Remove task worktrees, local task branches and task state, after you confirm |
| `ratchet summary` | Print the morning summary |
| `ratchet reload` | Start `ratchet serve` again on the code on disk |

### Headless

Run Ratchet with no TUI, so a script or an agent can drive it. Every command prints plain text, or JSON with `--json`.

| Command | What it does |
| --- | --- |
| `ratchet serve` | Run Ratchet with no screen |
| `ratchet say "<text>"` | Chat with the orchestrator and print its reply |
| `ratchet status` | List every task and every message waiting on you |
| `ratchet thread <task>` | Print a task's thread. `--since <iso>` narrows it |
| `ratchet chat` | Print the chat. `--since <iso>` narrows it |
| `ratchet decide <message-id> <choice>` | Answer a message, such as `approve` or `reject` |
| `ratchet reply <task> "<text>"` | Reply in a task's thread |
| `ratchet wait` | Wait until something needs you or the run settles. Exits 0, or 2 on timeout (`--timeout <seconds>`, default 600) |
| `ratchet stop` | Stop `ratchet serve` |

### Config

| File | Holds |
| --- | --- |
| `.ratchet/workflow.yaml` | The lifecycle: stages, reviewers, instructions, checks, approvals and the merge policy |
| `.ratchet/config.json` | The orchestrator's agent, model and effort, token budgets and the most workers |
| `~/.config/ratchet/config.json` | Your personal overrides |

Commit the two `.ratchet/` files, so your team shares one setup.

A short `workflow.yaml`:

```yaml
done:
  checks:
    - bun run test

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
  merge:
    maxRisk: low       # the default, none, means you merge every PR
    protect: [".github/workflows/**"]
    maxLines: 400
```

And a `config.json`:

```json
{
  "orchestrator": { "agent": "claude", "model": "opus", "effort": "medium" },
  "budget": { "task": 2000000, "run": 20000000 },
  "workers": { "max": 3 }
}
```
