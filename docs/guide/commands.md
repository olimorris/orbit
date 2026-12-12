# Commands

| Command | What it does |
| --- | --- |
| `ratchet` | Open the TUI |
| `ratchet --demo [heavy] [halted\|spent\|reloading\|outdated]` | Open the TUI with sample tasks. Nothing runs. See [First run](getting-started.md) |
| `ratchet init` | Write a starting `workflow.yaml` and `config.json`. `--lifecycle` writes the stages as a [`lifecycle:`](configuration.md#your-own-lifecycle) list. `--lifecycles` writes two [named lifecycles](configuration.md#several-lifecycles), `feature` and `bugfix`. `--force` overwrites |
| `ratchet doctor` | Check git, the remote, `gh`, your agents, adapter versions, logins and config. Says which agent each role runs and which agents take pasted images. Exits 1 on a problem |
| `ratchet halt` | Stop the run and turn merging off. Tasks it stops wait in Queued. `--lift` (or `--off`) undoes it, and they carry on |
| `ratchet reset` | Remove task worktrees, local task branches and task state, after you confirm. `--yes` skips the question. See below |
| `ratchet budget reset` | Count the run budget from now. See below |
| `ratchet summary` | Print the morning summary |
| `ratchet run <name> <PR number or URL>` | Run a named workflow on one PR. See [Named workflows](named-workflows.md) |
| `ratchet serve` and the commands that drive it | See [Headless](headless.md) |
| `ratchet help` (or `--help`, `-h`) | Print the commands |

There's also `ratchet hook pre-tool-use --owned <paths> --role <role>`. Ratchet's guard for Claude runs it. You never do.

`ratchet reset` gives the repo a clean start. It lists what it removes, then asks you to type `yes`. `--yes` skips the question. With no terminal and no `--yes`, it removes nothing. It removes task worktrees, local `ratchet/t*` branches, task state, the orchestrator's token total, the logs and the budget baseline. It keeps knowledge notes, the roadmap, the config and everything on the remote. It refuses while Ratchet runs in the repo.

`ratchet budget reset` asks nothing. It prints the counted total before and after. It works while Ratchet runs: a running Ratchet picks up the new baseline within 2 seconds and starts the tasks that were waiting on the budget.
