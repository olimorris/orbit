# Orbit

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo/orbit-logo.svg">
    <img src="docs/logo/orbit-logo-light.svg" alt="Orbit" width="560">
  </picture>
</p>

Hand a coding agent a long job and it decides for itself when it's done. You find out how it went when you read the diff. Orbit is for developers who want code to check an agent's work before it moves on.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/chat.png">
    <img src="docs/images/chat-light.png" alt="Orbit's Chat tab. The orchestrator has split a request into tasks, and a task panel lists what needs you, what's running, and what's queued" width="900">
  </picture>
</p>

## :sparkles: Features

- :robot: Mixes agents across roles - build with Claude, design with Codex, review with Antigravity
- :factory: Drives every task from spec to merge
- :vertical_traffic_light: Moves a task on only when checks run by code pass
- :lock: Keeps each worker to the paths it owns
- :mag: Reviews each task with agents side by side
- :raising_hand: Brings you the decisions that need you
- :jigsaw: Fits each project: lifecycle, reviewers, agents, Model Context Protocol (MCP) servers, skills, and merge rules
- :page_facing_up: Keeps all state in plain files you can read

## :package: Installation

Orbit isn't on npm yet. You need:

- [Bun](https://bun.sh) and git
- The [GitHub CLI](https://cli.github.com/), signed in with `gh auth login`
- Claude Code or Codex, signed in. Orbit never signs you in, so [each agent uses its own account](docs/guide/getting-started.md#agents-and-logins)

```sh
git clone https://github.com/olimorris/orbit.git
cd orbit
bun install
ln -s "$PWD/bin/orbit" ~/.local/bin/orbit
```

Each repo you use Orbit in needs a remote named `origin` that's on GitHub. Without it, Orbit refuses to start tasks. Check your setup from inside the repo:

```sh
orbit doctor
```

Doctor prints one line when all is well. Otherwise it prints only the warnings and failures, each with its fix.

## :rocket: Usage

In the repo you want to work on:

```sh
orbit init      # write .orbit/workflow.yaml and .orbit/config.json
orbit           # open the terminal UI
```

1. Type `/setup` to [plan this repo's config](docs/guide/getting-started.md#plan-the-config) with the orchestrator. It reads the repo, asks what it can't work out, and suggests a config with its reasons. Orbit writes each file only when you pick yes.
2. Plan with the orchestrator. It splits the plan into tasks.
3. Press `tab` for the Tasks tab. Approve each spec with `a`, or reply to change it.
4. Walk away. Orbit builds and reviews each approved task, then opens a PR.
5. Answer what's under **Needs you**. When a PR waits for you, press `w` in its thread to walk through the change, then `a` to merge it.
6. Run `orbit summary` in the morning. It lists the PRs in review order, what's blocked, and the tokens spent.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/tasks.png">
    <img src="docs/images/tasks-light.png" alt="A task's thread in the Tasks tab. Two reviewers have passed the change, and it waits for you to approve or reject it" width="900">
  </picture>
</p>

The empty chat points to `/setup` until the repo is set up: you've run it, or the repo has a config file that isn't just what `orbit init` writes.

Press `?` for the keys on any screen. To look around first, with demo tasks and nothing running, use `orbit --demo`.

### Ask in the chat

The orchestrator does more than plan. Ask it to:

- **Look into something.** Say "review the architecture" and a read-only [helper](docs/guide/tui.md#helpers) does the reading while you keep chatting.
- **Change your config.** Say "add another reviewer" and the chat shows a diff. Orbit writes the file [only when you pick yes](docs/guide/configuration.md).
- **Write files outside the repo.** Say "put #112 in the demos folder" and you get the same yes or no. It can write only in [folders you list](docs/guide/configuration.md#files-outside-the-repo) first.
- **Remember a preference.** Say "keep PR titles short" and it follows that from then on. Add "in every repo" to use it everywhere. Preferences live in a [plain file](docs/guide/configuration.md#memory) you can edit.
- **Use a skill for one task.** Say "use the pdf skill for this" and [that task's worker gets it](docs/guide/tasks-and-threads.md#a-tasks-skills). A plugin's skill works once you've [turned the plugin on](docs/guide/configuration.md#plugins).
- **Explain Orbit.** It can read this README and the guides, so ask it how to configure something.

### Commands

| Command | What it does |
| --- | --- |
| `orbit` | Opens the terminal UI (TUI) |
| `orbit init` | Writes a starting `workflow.yaml` and `config.json` |
| `orbit doctor` | Checks git, `gh`, your agents, and the config |
| `orbit config` | Draws your lifecycle and says what it means |
| `orbit summary` | Prints the morning summary |
| `orbit run <name> <PR>` | Runs a [named workflow](docs/guide/named-workflows.md), such as a review, on one PR |
| `orbit serve` | Runs Orbit with no screen, for [scripts and agents](docs/guide/headless.md) |
| `orbit halt` | Stops the run and turns merging off. `--lift` undoes it |
| `orbit prune` | Removes old done and dropped tasks, after you confirm |

`orbit help` lists every command, and the [commands guide](docs/guide/commands.md) has the details.

## :gear: Configuration

Every project works its own way. A solo library and a team service need different stages, reviewers, and merge rules, so each repo sets its own:

| File | What it holds |
| --- | --- |
| `.orbit/workflow.yaml` | The lifecycle: stages, reviewers, checks, and the merge policy. Commit it, so your team shares one setup |
| `.orbit/config.json` | Your own settings for this repo, such as agents and budgets. Orbit keeps it out of git |
| `~/.config/orbit/config.json` | Your personal settings for every repo. They win over the repo's |

Every setting is optional. These are the ones to start with:

| Setting | File | Default | What it does |
| --- | --- | --- | --- |
| `autonomy` | `config.json` | `"balanced"` | How often the orchestrator comes to you |
| `defaultAgent` | `config.json` | `"claude"` | The agent for every role that names none: `"claude"` or `"codex"` |
| `workers.max` | `config.json` | `3` | How many tasks run at once |
| `workers.sharePaths` | `config.json` | `true` | Whether an idle worker takes a task that shares files with a running one |
| `budget.task`, `budget.run` | `config.json` | No limit | Tokens one task, or the whole run, may spend. `orbit init` writes 2,000,000 and 20,000,000 |
| `mcpServers` | `config.json` | None | MCP servers for every role, or the roles each names |
| `skills` | `config.json` | None | Which of your skills each stage agent starts with. The orchestrator keeps them all |
| `plugins` | `config.json` | None | Which of your Claude Code [plugins](docs/guide/configuration.md#plugins) each stage agent loads, hooks included |
| `done.checks` | `workflow.yaml` | None | Commands that must pass before review |
| `stages.spec.advance` | `workflow.yaml` | `approve` | Who approves specs: `approve` is you, `delegate` lets the orchestrator, and `auto` is nobody |
| `stages.review.reviewers` | `workflow.yaml` | Two on the default agent | The agent, model, and effort of each reviewer |
| `stages.review.maxReviews` | `workflow.yaml` | `3` | The most reviews a task gets |
| `stages.merge.maxRisk` | `workflow.yaml` | `none` | The riskiest PR Orbit merges by itself: `none`, `low`, `medium`, or `high` |

The [configuration guide](docs/guide/configuration.md) has every key, and [two example projects](docs/guide/configuration.md#two-projects-side-by-side) to copy from. Run `orbit config --verbose` to see each value Orbit will use and where it came from.

### Choose your autonomy

Autonomy is a sliding scale. One setting, `autonomy`, says how involved you are:

| Level | What it does for you |
| --- | --- |
| `hands-on` | You approve each spec, report, and build. The orchestrator asks you about issues found along the way. You can message a worker while it builds |
| `balanced` | You approve each spec and merge every PR. Issues found along the way go to the roadmap |
| `hands-off` | The orchestrator approves routine specs and answers routine task questions, and records what it decided. Low-risk PRs that pass the merge policy merge by themselves. Found issues become tasks |

The level only fills the switches you left unset. The [autonomy guide](docs/guide/configuration.md#autonomy) has each switch, and [what interrupts you](docs/guide/configuration.md#what-interrupts-you) at each level.

### Your own rules

- **Lifecycle:** add research, design, or stages of your own in [`workflow.yaml`](docs/guide/configuration.md#your-own-lifecycle). Name [several lifecycles](docs/guide/configuration.md#several-lifecycles) in one repo, such as `bugfix` and `feature`, and each task runs one.
- **Contributor rules:** Orbit tells its agents to read your [`CONTRIBUTING.md`](docs/guide/configuration.md#rules-for-contributors), and its reviewers to check that each change follows your [`AGENTS.md`](docs/guide/configuration.md#rules-for-coding-agents).
- **Red-green proof:** a worker's tests can pass without testing anything. Turn on [`proof`](docs/guide/configuration.md#red-green-proof) and code checks that each new or changed test fails without the change and passes with it.
- **Review bot:** name the bot that reviews your PRs on GitHub, and [Orbit waits for its check](docs/guide/merging.md#review-bot) too. It's untested with a live bot so far.

## :mag: How it works

Orbit recruits agents over the [Agent Client Protocol](https://agentclientprotocol.com). One agent writes the code. Another reviews it. Code decides whether it merges.

That's a factory, and you're its owner:

- **You** bring the vision. You plan with the orchestrator and answer what's under **Needs you**.
- **The orchestrator** is your floor manager. It splits the plan into tasks, gets them going, and reports back.
- **A spec agent** writes each task's spec: its acceptance criteria and the paths it owns. By default, you approve it. A small task can skip the spec agent.
- **A worker** builds it in its own git worktree. It can only edit its owned paths.
- **Reviewers** judge the change side by side. What they find goes back to a worker.
- **Code** runs your checks. A stage passes only when they do.
- **The merge gate** is code too. It merges a PR only when it meets your [merge policy](docs/guide/merging.md). Otherwise the PR waits for you. By default, you merge every PR.

Each task runs through a lifecycle, `spec -> build -> review -> merge` by default. It has its own [thread](docs/guide/tasks-and-threads.md), which holds each version of its spec, every review, and your messages. Long specs and reviews show their first three lines, and `space` or a click [opens one in place](docs/guide/tasks-and-threads.md#opening-a-long-item).

The Orbit tab shows the whole run, with a ring for each stage and each task on the ring it's reached:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/orbit.png">
    <img src="docs/images/orbit-light.png" alt="The Orbit tab. Rings for spec, research, design, build, review, and merge, with tasks placed on them and the selected task's status below" width="900">
  </picture>
</p>

### Guarantees

No lifecycle can turn off the guarantees:

- Agents hand in through a tool. Orbit never reads a result out of what they say.
- Only Orbit's code commits, pushes, and merges.
- Nothing merges by itself without a reviewer's verdict, unless a project sets [`merge.withoutReview`](docs/guide/merging.md#merge-policy) for a lifecycle with no review stage.

The guard covers an agent's built-in tools. It doesn't cover MCP servers you add, so [give those only to the roles that need them](docs/guide/configuration.md#settings).

### Agents

Claude Code and Codex can run any role. Antigravity (`agy`) can run as a reviewer only. Gemini CLI can't run a role yet, because nobody has checked a guard for it live. See [adding an agent](docs/guide/adding-an-agent.md).

When a worker, spec agent, or reviewer hits its usage limit, its task [waits for the reset](docs/guide/tui.md#restarts-and-outside-errors) and carries on by itself. That needs a reset time in the limit message. You can also name a [fallback reviewer](docs/guide/configuration.md#workflowyaml). It takes over from a reviewer that can't give a verdict.

### Cost

Orbit adds little to each session: about 2k tokens to a stage agent's and 8k to the orchestrator's. Your lifecycle sets how many sessions a task runs, and that's what costs. Plain Claude Code told to follow the same steps cost about the same: $0.51 on a medium task, where Orbit cost $0.53. [What Orbit costs](docs/guide/tui.md#what-orbit-costs) has the figures.

## :books: Guides

- [First run](docs/guide/getting-started.md)
- [Tasks and threads](docs/guide/tasks-and-threads.md)
- [Merging](docs/guide/merging.md) and the merge policy
- [The TUI](docs/guide/tui.md): keys, chat, reload, and tokens
- [Configuration](docs/guide/configuration.md): settings, `workflow.yaml`, hooks, and your own lifecycle
- [Named workflows](docs/guide/named-workflows.md) and `orbit run`
- [Headless](docs/guide/headless.md) and `orbit serve`
- [Commands](docs/guide/commands.md)
- [Adding an agent](docs/guide/adding-an-agent.md)

The guides are also a site. `bun run docs:dev` runs it locally and `bun run docs:build` builds it to `docs/.vitepress/dist`.
