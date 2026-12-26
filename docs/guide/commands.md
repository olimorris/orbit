# Commands

| Command | What it does |
| --- | --- |
| `orbit` | Open the TUI |
| `orbit --demo [heavy] [halted\|spent\|reloading\|outdated]` | Open the TUI with sample tasks. Nothing runs. See [First run](getting-started.md) |
| `orbit init` | Write a starting `workflow.yaml` and `config.json`. `workflow.yaml` is a copy of `~/.config/orbit/workflow.yaml` when it exists, else the built-in template. `--lifecycle` writes the stages as a [`lifecycle:`](configuration.md#your-own-lifecycle) list. `--lifecycles` writes two [named lifecycles](configuration.md#several-lifecycles), `feature` and `bugfix`. `--force` overwrites |
| `orbit doctor` | Check git, the remote, `gh`, your agents, adapter versions, logins and config. Prints only the warnings and failures, each with its fix. When all pass, one line: `✓ 14 checks passed`. Exits 1 on a failure. `--all` lists every check, passed ones too, grouped. See below |
| `orbit config` | Draw the lifecycle and say what it means. `--verbose` adds every setting and where it came from. Changes nothing. See below |
| `orbit halt` | Stop the run and turn merging off. Tasks it stops wait in Queued. `--lift` (or `--off`) undoes it, and they carry on |
| `orbit reset` | Remove task worktrees, local task branches and task state, after you confirm. `--yes` skips the question. See below |
| `orbit budget reset` | Count the run budget from now. See below |
| `orbit prune` | Remove old done and dropped tasks, after you confirm. `--days N` sets the age and `--yes` skips the question. See below |
| `orbit summary` | Print the morning summary |
| `orbit run <name> <PR number or URL>` | Run a named workflow on one PR. See [Named workflows](named-workflows.md) |
| `orbit serve` and the commands that drive it, such as `orbit restart` | See [Headless](headless.md) |
| `orbit help` (or `--help`, `-h`) | Print the commands |
| `orbit --version` (or `-v`) | Print Orbit's version, and in a clone the short commit it runs from, such as `orbit 0.0.0 (225955c)` |

There's also `orbit hook pre-tool-use --owned <paths> --role <role>`. Orbit's guard for Claude runs it. You never do.

`orbit doctor` is health only. A check that can fail is there: git, the remote, `gh`, logins, adapters, each role's probe, required checks and the config files. It warns when squash merging is off in the GitHub repo, as the base branch then gets no conventional commit per task, and when the repo path is too long for `orbit serve`'s socket. A line that only reports a value is in `orbit config`.

Doctor also says whether each agent takes MCP servers over http and stdio. Without http it fails, because Orbit's own tools reach an agent over http. Without stdio it warns, because only your own stdio MCP servers need it. For each agent, it says which adapter runs and its version. See [Agents and logins](getting-started.md#agents-and-logins).

`orbit config` shows what Orbit will actually use, after the defaults, your autonomy level and both config files are merged. It draws each lifecycle as boxes joined by `→`, one per stage in order. Each box says who runs the stage (`agent/model`, the reviewer count for a review stage, `merge gate` for merge), what passes it (the check count, and `up to N reviews` for a review) and who moves it on (`auto`, `you approve`, `orchestrator decides`, and for merge `you merge` or `auto or you`). An arrow runs from each review back to the nearest build before it: that is where a failed review sends the task. A repo with `lifecycles:` gets one titled diagram per lifecycle, with the default marked. When the boxes don't fit the terminal, they stack, joined by `↓`. A few short plain lines follow, written by code from the resolved config: who approves specs, each stage's check count, the reviewer count and most review rounds, and when a PR merges by itself or waits for you. Long lists show as counts. That is all the plain command prints. `orbit config --verbose` adds the groups after it: Roles (each role's agent, model and effort), Autonomy (the level, then each switch it sets), Lifecycles, Merge policy, Commit format and Other settings (keep awake, MCP servers, workers, budgets, check timeouts and the like). Each value says where it came from: the default, the autonomy level, `.orbit/workflow.yaml`, `.orbit/config.json` or your personal `~/.config/orbit/config.json`. Your personal file wins over the repo's. Colour is off under `NO_COLOR` or with no terminal, and the diagram still reads. It starts no agent. If the config doesn't load, it prints the error and exits 1. It never writes a file and needs no running Orbit.

`orbit reset` gives the repo a clean start. It lists what it removes, then asks you to type `yes`. `--yes` skips the question. With no terminal and no `--yes`, it removes nothing. It removes task worktrees, local task branches (`orbit/t<n>-...`), task state, the orchestrator's token total, the logs and the budget baseline. It keeps knowledge notes, the roadmap, the config and everything on the remote. It refuses while Orbit runs in the repo.

`orbit budget reset` asks nothing. It prints the counted total before and after. It works while Orbit runs: a running Orbit picks up the new baseline within 2 seconds and starts the tasks that were waiting on the budget.

`orbit prune` removes done and dropped tasks older than `--days N`, with the worktree and local task branch (`orbit/t<n>-...`) each recorded. The default is `pruneAfterDays`, else 30. A task's age is the time since its `task.json` last changed.

- It lists what it removes and asks you to confirm. `--yes` skips the question. With no terminal and no `--yes`, it removes nothing and exits 1. It refuses while Orbit runs in the repo.
- A merged task's local branch is already gone, since Orbit deletes it when the PR merges. Its `origin/` entry goes too, once the branch is gone from the remote. So prune removes the branches left, such as a dropped task's.
- A done task that an unfinished task lists in `after` stays, and so does one with a warning you haven't dismissed.
- It never touches PRs, the remote, the roadmap, knowledge notes or the log.
- On start, `orbit` and `orbit serve` do the same with no question, for tasks older than [`pruneAfterDays`](configuration.md#settings) in your personal `config.json`. The default is 30, and `0` turns it off.
- Task IDs are never reused. Orbit keeps the last one in `.orbit/state/next-task-id`, and `orbit reset` clears it.
