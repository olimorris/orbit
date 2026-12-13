# First run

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
6. Read the morning summary with `ratchet summary`: PRs in review order, what's blocked and tokens spent.

`ratchet init` writes:

- `.ratchet/workflow.yaml`. If `~/.config/ratchet/workflow.yaml` exists, it is a copy of that file, and the rest of this bullet is the built-in template instead. `done.checks` holds the `test`, `typecheck` and `lint` scripts it finds in `package.json`. You approve each spec. The worker is Claude Sonnet, and two reviewers run, Claude Opus and Claude Sonnet. The merge policy is commented out, so you merge every PR.
- `.ratchet/config.json`. The orchestrator is Claude Opus, 3 workers run at once and the token budgets are 2,000,000 per task and 20,000,000 per run.

To look around with sample tasks and nothing running, use `ratchet --demo`. `ratchet --demo heavy` shows the worst case: 32 tasks, long titles and full threads. `ratchet --demo halted` (or `spent`, `reloading`, `outdated`) opens with the header in that state.
