# First run

In the repo you want to work on:

```sh
orbit init      # write .orbit/workflow.yaml and .orbit/config.json
orbit           # open the TUI
```

1. Plan a roadmap with the orchestrator. It writes the roadmap to `docs/ROADMAP.md`, or the `roadmap` path in `config.json`, and splits each feature into tasks. Orbit adds each new task's line to it, and marks each task done or dropped there, with its PR.
2. Press `tab` to open the Tasks tab.
3. Review each task's spec in its thread. Reply to change it. Press `a` to approve it.
4. Walk away. Orbit builds and reviews each approved task, then opens a PR.
5. Answer what's under "Needs you".
6. Read the morning summary with `orbit summary`: PRs in review order, what's blocked and tokens spent.

`orbit init` writes:

- `.orbit/workflow.yaml`. If `~/.config/orbit/workflow.yaml` exists, it is a copy of that file, and a run never reads it. Else it is the built-in template: `done.checks` holds the `test`, `typecheck` and `lint` scripts it finds in `package.json`. You approve each spec. The worker is Claude Sonnet, and two reviewers run, Claude Opus and Claude Sonnet. The merge policy is commented out, so you merge every PR.
- `.orbit/config.json`. The orchestrator is Claude Opus, 3 workers run at once and the token budgets are 2,000,000 per task and 20,000,000 per run.

To look around with sample tasks and nothing running, use `orbit --demo`. `orbit --demo heavy` shows the worst case: 32 tasks, long titles and full threads. `orbit --demo halted` (or `spent`, `reloading`, `outdated`) opens with the header in that state.
