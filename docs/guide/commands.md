# Commands

Run these from your repo's root. `orbit help` prints the same list.

| Command | What it does |
| --- | --- |
| `orbit` | Open the TUI |
| `orbit --demo [state] [heavy]` | Open the TUI with sample tasks. None of them run. See [The demo](#the-demo) |
| `orbit init` | Write a starting `workflow.yaml` and `config.json`. See [Init](#init) |
| `orbit doctor [--all]` | Check your setup, and say how to fix what's wrong. See [Doctor](#doctor) |
| `orbit config [--verbose]` | Draw the lifecycle and say what it means. See [Config](#config) |
| `orbit halt` | Stop the run and turn merging off. Tasks it stops wait in Queued. `--lift` (or `--off`) undoes it, and they carry on |
| `orbit summary` | Print the morning summary: PRs in review order, what's blocked and the tokens spent |
| `orbit run <name> <PR number or URL>` | Run a [named workflow](named-workflows.md) on one PR |
| `orbit budget reset` | Count the run budget from now. See [Budget reset](#budget-reset) |
| `orbit reset [--yes]` | Remove every task, worktree and task branch. See [Reset](#reset) |
| `orbit prune [--days N] [--yes]` | Remove old done and dropped tasks. See [Prune](#prune) |
| `orbit sandbox setup` | Get a Linux machine ready for Orbit's sandbox. On a Mac, check that it works. See [Sandbox](#sandbox) |
| `orbit sandbox undo` | Remove what setup added |
| `orbit help` (or `--help`, `-h`) | Print the commands |
| `orbit --version` (or `-v`) | Print Orbit's version. In a clone, it adds the commit it runs from, such as `orbit 0.0.0 (225955c)` |

To run Orbit with no TUI, use `orbit serve`. Drive it with `say`, `status`, `thread`, `chat`, `decide`, `reply`, `lifecycle`, `wait`, `stop`, `reload` and `restart`. [Headless](headless.md) covers them all, with their flags and exit codes.

## The demo

`orbit --demo` on its own shows a normal run. The tasks are samples, but it does start the orchestrator's agent, without Orbit's tools. Add one state to see another:

| State | What you see |
| --- | --- |
| `halted` | The header after `orbit halt` |
| `spent` | The header once the run budget is spent |
| `reloading` | The header during a reload |
| `outdated` | The header when Orbit needs a full restart |
| `lifecycles` | A repo with [several lifecycles](lifecycles.md#several-lifecycles) |

`heavy` is the worst case: 32 tasks, long titles and full threads. It works alone or with a state, such as `orbit --demo halted heavy`.

## Init

`orbit init` writes `.orbit/workflow.yaml` and `.orbit/config.json`. If you have a `~/.config/orbit/workflow.yaml`, it copies that. Otherwise it uses a built-in template.

- `--lifecycle` writes the stages as a [`lifecycle:`](lifecycles.md#your-own-lifecycle) list, so you can add or reorder them.
- `--lifecycles` writes two [named lifecycles](lifecycles.md#several-lifecycles), `feature` and `bugfix`.
- `--force` overwrites both files. Without it, init refuses when either exists.

Both lifecycle flags use the built-in template, never your personal file.

## Doctor

`orbit doctor` checks git, the remote, `gh`, your config files, and the login, adapter and roles of each agent your config uses. It says nothing about an agent your config doesn't use. It prints only the warnings and failures, most with a fix. When everything passes, you get one line: `✓ 14 checks passed`.

- `--all` lists every check, passed ones too.
- A failure exits 1. A warning doesn't, and Orbit still runs.

[Agents and logins](agents.md#agents-and-logins) explains the login and adapter lines.

## Config

`orbit config` shows the settings Orbit will use, once your config files, autonomy level and the defaults are merged. It draws each lifecycle as a row of boxes, one per stage. Each box says who runs the stage, what passes it and who moves it on. A few lines below say who approves specs and when a PR merges.

- `--verbose` adds every setting and where it came from.
- It changes nothing and starts no agent.
- If the config doesn't load, it prints the error and exits 1.

## Budget reset

`orbit budget reset` starts the [run budget](configuration.md#budgets) again from 0, with no question. It keeps the token history and each task's own budget. It works while Orbit runs: tasks that were waiting on the budget start within a few seconds.

## Reset

`orbit reset` gives the repo a clean start. It lists what it will remove, then asks you to type `yes`. `--yes` skips the question.

- **Removes** every task and its thread, the task worktrees, the local task branches (`orbit/t<n>-...`), the log, the orchestrator's token total and the run budget's count. Uncommitted work in those worktrees goes too.
- **Keeps** knowledge notes, the roadmap, the config and everything on the remote.
- **Refuses** while Orbit runs in the repo. With no terminal and no `--yes`, it removes nothing and exits 1.

## Prune

`orbit prune` removes done and dropped tasks that haven't changed for 30 days, or for your [`pruneTasksAfterDays`](configuration.md#settings). It lists them, then asks you to type `yes`. `--yes` skips the question, and `--days N` sets the age for this run.

- **Removes** each old task, with its worktree and local branch.
- **Keeps** a task that an unfinished one lists in `after`, and one with a warning you haven't dismissed. It never touches PRs, the remote, the roadmap, knowledge notes or the log.
- **Refuses** in the same cases as `orbit reset`.

Orbit also prunes each time it starts, without asking. Set `pruneTasksAfterDays` to `0` in your personal `config.json` to stop that. `orbit prune` by hand then uses 30 days. Task IDs aren't reused after a prune.

## Sandbox

`orbit sandbox setup` gets a Linux machine ready for the [sandbox](agents.md#sandbox). Once its check passes, agents and checks run inside from their next start. The orchestrator needs a `/restart`. Setup has run on a real Ubuntu 24.04.5 machine, and the sandbox check passed. Claude has been tested in the sandbox there, in the orchestrator, spec, worker and reviewer roles, and so has a check.

It shows every command it will run and the full text of any profile it will add, then asks you to type `yes`.

- **Installs** whichever of `bubblewrap`, `socat` and `ripgrep` are missing, with `apt`.
- **Adds** an AppArmor profile for `bwrap`, when Ubuntu blocks it and it has no profile. Any program could then create unprivileged user namespaces through `bwrap`. Ubuntu restricts them because they've been used in kernel attacks.
- **Checks** that the sandbox works, and says so or says why not. It exits 0 only when it works.

If everything is already in place, it only runs the check. On a Mac it only ever runs the check. On a Linux without `apt` it names what's missing and changes nothing.

`orbit sandbox undo` shows its commands too, and removes what setup added after you type `yes`. These stay:

- a package you already had
- a package that something else now needs
- the profile, if you've edited it
- an update `apt` made to a package you already had. Setup names these before it asks

Both need a terminal, and no flag skips the question. Orbit refuses them to every agent, so run them yourself. That refusal reads the command line, so a script could get past it. [If setup fails](troubleshooting.md#orbit-sandbox-setup-fails) says what each message means.

## Environment variables

All of these are optional. Set them in the shell you start Orbit from.

| Variable | What setting it does |
| --- | --- |
| `EDITOR` | Opens a task's files with this command when [`editor`](tui.md#your-editor) isn't set |
| `NO_COLOR` | Turns colour off in `orbit doctor`, `orbit config` and `orbit summary`, and bold off in `orbit sandbox setup` and `undo` |
| `CLAUDE_CODE_OAUTH_TOKEN` | Logs Claude in with a token from `claude setup-token` |
| `CLAUDE_CONFIG_DIR` | Looks for Claude's skills and plugins in this folder, not `~/.claude` |
| `CLAUDE_CODE_PLUGIN_CACHE_DIR` | Looks for Claude's plugins in this folder. It wins over `CLAUDE_CONFIG_DIR` |
| `CLAUDE_CODE_EXECUTABLE` | Runs this `claude` for Claude's sessions, and to list your plugins |
| `CODEX_API_KEY`, `OPENAI_API_KEY` | Either one counts as a Codex login |
| `CODEX_HOME` | Looks for Codex's saved login in this folder, not `~/.codex` |
| `XDG_CACHE_HOME` | Keeps Orbit's copy of the `bun` program in this folder, not `~/.cache`. For an npm install only |

Orbit sets the `ORBIT_*` variables your hooks get. [Hooks](checks-and-hooks.md#hooks) lists them.
