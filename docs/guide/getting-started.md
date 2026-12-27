# First run

## Install

Orbit isn't on npm yet, so you install it by cloning. You need:

- [Bun](https://bun.sh) and git
- The [GitHub CLI](https://cli.github.com/), signed in with `gh auth login`
- Claude Code or Codex, signed in. See [Agents and logins](agents.md#agents-and-logins)

```sh
git clone https://github.com/olimorris/orbit.git
cd orbit
bun install
ln -s "$PWD/bin/orbit" ~/.local/bin/orbit
```

`~/.local/bin` has to exist and be on your PATH. The link points into the clone, so keep the clone where it is.

Each repo you use Orbit in needs a remote named `origin` that's on GitHub. Without it, Orbit refuses to start tasks. Check your setup from inside the repo:

```sh
orbit doctor
```

Doctor prints one line when all is well. Otherwise it prints only the warnings and failures, each with its fix. To move to a newer version later, see [Upgrade](updating.md#upgrade).

## Start in a repo

In the repo you want to work on:

```sh
orbit init      # write .orbit/workflow.yaml and .orbit/config.json
orbit           # open the TUI
```

1. Type `/setup` to [plan the config](#plan-the-config) with the orchestrator.
2. Plan a roadmap with the orchestrator. It writes the roadmap to `docs/ROADMAP.md`, or the `roadmap` path in `config.json`, and splits each feature into tasks. Orbit adds each new task's line to it, and marks each task done or dropped there, with its PR.
3. Press `tab` to open the Tasks tab.
4. Review each task's spec in its thread. Reply to change it. Press `a` to approve it.
5. Walk away. Orbit builds and reviews each approved task, then opens a PR.
6. Answer what's under "Needs you".
7. Read the morning summary with `orbit summary`: PRs in review order, what's blocked and tokens spent.

`orbit init` writes:

- `.orbit/workflow.yaml`. If `~/.config/orbit/workflow.yaml` exists, it is a copy of that file, and a run never reads it. Else it is the built-in template: `done.checks` holds the `test`, `typecheck` and `lint` scripts it finds in `package.json`. It sets no `advance`, so your [autonomy](autonomy.md) level decides who approves specs: you do, by default. The worker is Claude Sonnet, and two reviewers run, Claude Opus and Claude Sonnet. The merge policy is commented out, so you merge every PR.
- `.orbit/config.json`. The orchestrator is Claude Opus, 3 workers run at once and the token budgets are 2,000,000 per task and 20,000,000 per run.

Commit only `workflow.yaml`. `orbit init` adds `.orbit/config.json` and `.orbit/memory.md` to `.git/info/exclude`, so they stay your own.

## Plan the config

`orbit init` writes the same starting files in every repo. `/setup` fits them to yours. It works without `orbit init` too.

1. The orchestrator reads the repo: its language, tests, CI, contributor rules, any Orbit config, your skills and the skills in your installed Claude Code plugins.
2. It asks what it couldn't work out, one question at a time, such as whether you work alone.
3. It suggests a config in the chat, with a reason for each choice. Push back until you're happy with it.
4. It proposes each file as a diff. Orbit writes the file only when you pick yes.
5. It says what takes effect now and what needs `/reload`. Commit `workflow.yaml` yourself.

It may suggest a [plugin](skills-and-tools.md#plugins) when one of its skills fits a stage. The whole plugin loads, hooks included, so it goes on only if you agree, and only for the roles that need it.

Run `/setup` again whenever you want to rethink the config. It starts from the one you have, and suggests only what should change.

The empty chat has a line pointing to `/setup` until the repo is set up. A repo is set up when any of these is true:

- `.orbit/workflow.yaml` exists and isn't what `orbit init` writes. A template where only `done.checks` differs doesn't count, and nor does an exact copy of `~/.config/orbit/workflow.yaml`.
- `.orbit/config.json` exists and isn't what `orbit init` writes.
- You've run `/setup` in this repo, even if you stopped partway.

So a clone with your team's own `workflow.yaml` is already set up.

## Look around first

To look around with sample tasks and nothing running, use `orbit --demo`. `orbit --demo heavy` shows the worst case: 32 tasks, long titles and full threads. `orbit --demo halted` (or `spent`, `reloading`, `outdated`) opens with the header in that state.

## All the guides

- [First run](getting-started.md)
- [How it works](how-it-works.md)
- [The chat](chat.md)
- [Tasks and threads](tasks-and-threads.md)
- [The TUI](tui.md)
- [Keys](keys.md)
- [Autonomy](autonomy.md)
- [Lifecycles](lifecycles.md)
- [Checks and hooks](checks-and-hooks.md)
- [Agents](agents.md)
- [Skills and tools](skills-and-tools.md)
- [Merging](merging.md) and the merge policy
- [Named workflows](named-workflows.md) and `orbit run`
- [Headless](headless.md) and `orbit serve`
- [Updating](updating.md)
- [Troubleshooting](troubleshooting.md)
- [Configuration](configuration.md): settings and `workflow.yaml`
- [Commands](commands.md)
- [Adding an agent](../adding-an-agent.md)
