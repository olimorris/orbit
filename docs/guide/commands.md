# Commands

| Command | What it does |
| --- | --- |
| `ratchet` | Open the TUI |
| `ratchet --demo [heavy] [halted\|spent\|reloading\|outdated]` | Open the TUI with sample tasks. Nothing runs. See [First run](getting-started.md) |
| `ratchet init` | Write a starting `workflow.yaml` and `config.json`. `workflow.yaml` is a copy of `~/.config/ratchet/workflow.yaml` when it exists, else the built-in template. `--lifecycle` writes the stages as a [`lifecycle:`](configuration.md#your-own-lifecycle) list. `--lifecycles` writes two [named lifecycles](configuration.md#several-lifecycles), `feature` and `bugfix`. `--force` overwrites |
| `ratchet doctor` | Check git, the remote, `gh`, your agents, adapter versions, logins and config. Prints only the warnings and failures, each with its fix. When all pass, one line: `✓ 14 checks passed`. Exits 1 on a failure. `--all` lists every check, passed ones too, grouped. See below |
| `ratchet config` | Draw the lifecycle and say what it means. `--verbose` adds every setting and where it came from. Changes nothing. See below |
| `ratchet halt` | Stop the run and turn merging off. Tasks it stops wait in Queued. `--lift` (or `--off`) undoes it, and they carry on |
| `ratchet reset` | Remove task worktrees, local task branches and task state, after you confirm. `--yes` skips the question. See below |
| `ratchet budget reset` | Count the run budget from now. See below |
| `ratchet summary` | Print the morning summary |
| `ratchet run <name> <PR number or URL>` | Run a named workflow on one PR. See [Named workflows](named-workflows.md) |
| `ratchet serve` and the commands that drive it, such as `ratchet restart` | See [Headless](headless.md) |
| `ratchet help` (or `--help`, `-h`) | Print the commands |

There's also `ratchet hook pre-tool-use --owned <paths> --role <role>`. Ratchet's guard for Claude runs it. You never do.

`ratchet doctor` is health only. A check that can fail is there: git, the remote, `gh`, logins, adapters, each role's probe, required checks and the config files. A line that only reports a value is in `ratchet config`.

`ratchet config` shows what Ratchet will actually use, after the defaults, your autonomy level and both config files are merged. It draws each lifecycle as boxes joined by `→`, one per stage in order. Each box says who runs the stage (`agent/model`, the reviewer count for a review stage, `merge gate` for merge), what passes it (the check count, and `up to N reviews` for a review) and who moves it on (`auto`, `you approve`, `orchestrator decides`, and for merge `you merge` or `auto or you`). An arrow runs from each review back to the nearest build before it: that is where a failed review sends the task. A repo with `lifecycles:` gets one titled diagram per lifecycle, with the default marked. When the boxes don't fit the terminal, they stack, joined by `↓`. A few short plain lines follow, written by code from the resolved config: who approves specs, each stage's check count, the reviewer count and most review rounds, and when a PR merges by itself or waits for you. Long lists show as counts. That is all the plain command prints. `ratchet config --verbose` adds the groups after it: Roles (each role's agent, model and effort), Autonomy (the level, then each switch it sets), Lifecycles, Merge policy, Commit format and Other settings (keep awake, MCP servers, workers, budgets, check timeouts and the like). Each value says where it came from: the default, the autonomy level, `.ratchet/workflow.yaml`, `.ratchet/config.json` or your personal `~/.config/ratchet/config.json`. Your personal file wins over the repo's. Colour is off under `NO_COLOR` or with no terminal, and the diagram still reads. It starts no agent. If the config doesn't load, it prints the error and exits 1. It never writes a file and needs no running Ratchet.

`ratchet reset` gives the repo a clean start. It lists what it removes, then asks you to type `yes`. `--yes` skips the question. With no terminal and no `--yes`, it removes nothing. It removes task worktrees, local `ratchet/t*` branches, task state, the orchestrator's token total, the logs and the budget baseline. It keeps knowledge notes, the roadmap, the config and everything on the remote. It refuses while Ratchet runs in the repo.

`ratchet budget reset` asks nothing. It prints the counted total before and after. It works while Ratchet runs: a running Ratchet picks up the new baseline within 2 seconds and starts the tasks that were waiting on the budget.
