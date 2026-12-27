# First run

## Install

Orbit isn't on npm yet, so you install it by cloning. You need:

- [Bun](https://bun.sh) and git
- The [GitHub CLI](https://cli.github.com/), signed in with `gh auth login`
- Claude Code or Codex, signed in. See [Agents and logins](#agents-and-logins)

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

Doctor prints one line when all is well. Otherwise it prints only the warnings and failures, each with its fix. To move to a newer version later, see [Upgrade](#upgrade).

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

- `.orbit/workflow.yaml`. If `~/.config/orbit/workflow.yaml` exists, it is a copy of that file, and a run never reads it. Else it is the built-in template: `done.checks` holds the `test`, `typecheck` and `lint` scripts it finds in `package.json`. It sets no `advance`, so your [autonomy](configuration.md#autonomy) level decides who approves specs: you do, by default. The worker is Claude Sonnet, and two reviewers run, Claude Opus and Claude Sonnet. The merge policy is commented out, so you merge every PR.
- `.orbit/config.json`. The orchestrator is Claude Opus, 3 workers run at once and the token budgets are 2,000,000 per task and 20,000,000 per run.

Commit only `workflow.yaml`. `orbit init` adds `.orbit/config.json` and `.orbit/memory.md` to `.git/info/exclude`, so they stay your own.

## Plan the config

`orbit init` writes the same starting files in every repo. `/setup` fits them to yours. It works without `orbit init` too.

1. The orchestrator reads the repo: its language, tests, CI, contributor rules, any Orbit config, your skills and the skills in your installed Claude Code plugins.
2. It asks what it couldn't work out, one question at a time, such as whether you work alone.
3. It suggests a config in the chat, with a reason for each choice. Push back until you're happy with it.
4. It proposes each file as a diff. Orbit writes the file only when you pick yes.
5. It says what takes effect now and what needs `/reload`. Commit `workflow.yaml` yourself.

It may suggest a [plugin](configuration.md#plugins) when one of its skills fits a stage. The whole plugin loads, hooks included, so it goes on only if you agree, and only for the roles that need it.

Run `/setup` again whenever you want to rethink the config. It starts from the one you have, and suggests only what should change.

The empty chat has a line pointing to `/setup` until the repo is set up. A repo is set up when any of these is true:

- `.orbit/workflow.yaml` exists and isn't what `orbit init` writes. A template where only `done.checks` differs doesn't count, and nor does an exact copy of `~/.config/orbit/workflow.yaml`.
- `.orbit/config.json` exists and isn't what `orbit init` writes.
- You've run `/setup` in this repo, even if you stopped partway.

So a clone with your team's own `workflow.yaml` is already set up.

## Look around first

To look around with sample tasks and nothing running, use `orbit --demo`. `orbit --demo heavy` shows the worst case: 32 tasks, long titles and full threads. `orbit --demo halted` (or `spent`, `reloading`, `outdated`) opens with the header in that state.

## Agents and logins

Orbit never signs you in. It uses the login each agent already has:

| Agent | Runs | Login |
| --- | --- | --- |
| Claude Code | Any role | Run `claude` and log in, or set `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` |
| Codex | Any role | Run `codex login`, or set `CODEX_API_KEY` |
| Antigravity (`agy`) | Reviewer only | Run `agy` and log in |

`orbit doctor` says whether each agent you use is logged in. For Antigravity it also says whether `agy` is on your PATH, and its version.

**Adapters.** Orbit runs the Claude and Codex adapters from your PATH when they're there, so a global upgrade (a new model, say) needs no new Orbit. Otherwise it runs the copy it bundles. `orbit doctor` says which copy each agent runs and its version. A PATH copy that isn't the version Orbit pins gets a warning that it's untested, never a failure. With no PATH copy, doctor fails when the bundled one isn't the pinned version.

**Antigravity** can read files and hand in its verdict, with no edits and no shell. Before each review Orbit makes it prove that its guard blocks a write, which takes one short prompt. Without that proof its session doesn't start, and the review goes to the review stage's `fallback` when one is set. With none, the task blocks. Name it in any other role and `orbit doctor` fails the role and Orbit won't start it.

**Gemini CLI** is known to Orbit but can run no role yet. No guard for it has been checked live, so `orbit doctor` fails any role that names it. [Findings](../findings.md) has the details, and [Adding an agent](adding-an-agent.md) says what a guard needs.

## Who does what

Orbit is a factory, and you're its owner. By default, each task goes through `spec -> build -> review -> merge`.

- **You** bring the vision. You plan with the orchestrator and answer what's under "Needs you".
- **The orchestrator** is your floor manager. It splits the plan into tasks, gets them going and reports back.
- **A spec agent** writes each task's spec: its acceptance criteria and the paths it owns. By default, you approve it. A small task can skip the spec agent.
- **A worker** builds it in its own git worktree. It can only edit its owned paths.
- **Reviewers** judge the change side by side. What they find goes back to a worker.
- **Code** runs your checks. A stage passes only when they do.
- **The merge gate** is code too. It merges a PR only when it meets your [merge policy](merging.md#merge-policy). Otherwise the PR waits for you. By default, you merge every PR.

## Upgrade

In your clone of Orbit:

```sh
git pull
bun install
```

The `orbit` command runs the code in the clone, so there's nothing to link again. If Orbit is open, type `/restart` in the chat to run the new version. It waits for running agent turns to end first. `orbit --version` prints the commit you're on.

Orbit tells you when it's [behind origin](tui.md#behind-origin). It never pulls for you.

## All the guides

- [Tasks and threads](tasks-and-threads.md)
- [Merging](merging.md) and the merge policy
- [The TUI](tui.md): keys, chat, reload and tokens
- [Configuration](configuration.md): settings, `workflow.yaml`, hooks and your own lifecycle
- [Named workflows](named-workflows.md) and `orbit run`
- [Headless](headless.md) and `orbit serve`
- [Commands](commands.md)
- [Adding an agent](adding-an-agent.md)
