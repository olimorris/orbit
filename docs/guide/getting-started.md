# First run

Install Orbit, open it in a repo and take one small change from a request to a merged pull request.

## Install

Orbit runs on macOS and Linux. Windows isn't supported. Three things work only on macOS: the [sandbox](agents.md#sandbox), keeping the machine awake while tasks run, and pasting an image from the clipboard.

You need:

- [Bun](https://bun.sh) 1.4.5 or newer. Orbit is tested with 1.4.5
- [Node.js](https://nodejs.org) 22.12 or newer, with `node` on your PATH. The Claude and Codex adapters run on it, and so does the sandbox
- git
- The [GitHub CLI](https://cli.github.com/), signed in with `gh auth login`
- Claude Code or Codex, signed in. The setup below uses Claude. See [Agents and logins](agents.md#agents-and-logins)

Install Orbit from npm:

```sh
bun install -g @olimorris/orbit
```

On a Mac, this also brings the [sandbox](agents.md#sandbox) that agents and checks run in. There's nothing else to install.

Bun puts the `orbit` command in its global bin folder, `~/.bun/bin` by default. That folder has to be on your PATH. `bun pm bin -g` prints it. To get a newer version later, see [Upgrade](updating.md#upgrade).

To look around before you set anything up, run `orbit --demo`. It shows sample tasks, and none of them run.

## Start in a repo

The repo needs at least one commit and a remote named `origin` on GitHub. In that repo:

```sh
orbit init      # write a starting config
orbit doctor    # check your setup
orbit           # open Orbit
```

Doctor prints one line when all is well. Otherwise it lists each problem with its fix.

`orbit init` writes two files:

- **`.orbit/workflow.yaml`** holds the stages, checks and reviewers. Commit it. If you have a `~/.config/orbit/workflow.yaml`, it's a copy of that. Otherwise Claude Sonnet builds, and Claude Opus and Claude Sonnet review. The checks are the `test`, `typecheck` and `lint` scripts in your `package.json`. If you have none of those, add your own under `done.checks`.
- **`.orbit/config.json`** holds your own settings, such as 3 workers at once and a budget of 2,000,000 tokens a task. Orbit keeps it out of git.

Agents run on your machine as you. Orbit guards what they do, but [the guard isn't a sandbox](how-it-works.md#what-agents-can-do-on-your-machine). On a Mac, Claude workers, most reviewers and checks have [one as well](how-it-works.md#the-sandbox).

## Your first task

Say your project is a command-line tool, and you want its `status` command to print JSON. With the default setup, you approve the spec and merge the PR.

The task list shows beside the chat when your terminal is at least 126 columns wide. From 96 columns, `ctrl+r` shows it. In a narrower one, the Tasks tab has the same list.

1. **Ask for it.** Orbit opens on the Chat tab, with `Tell the orchestrator what to build` in the input. Type `Add a --json flag to the status command` and press `enter`. The reply shows under `ORCHESTRATOR`. If it's a question with lettered options, move with `↑`/`↓` and press `enter` to pick one.
2. **Watch the task appear.** Once you've agreed the work, the orchestrator creates `T1`. The chat says `The spec agent is drafting T1's spec.`, and `T1` shows under **Running** in the task list. For a small task, Orbit may use the orchestrator's brief as the spec instead.
3. **Approve the spec.** `T1` moves to **Needs you** with `approve the spec`, and the Tasks tab shows `◆ 1`. Press `tab` to open its thread. If the list was hidden, `tab` shows the list first, so press `enter` on `T1`. You see the acceptance criteria and the paths the task owns. Press `a` to approve. To change something, press `i`, say what and press `enter`. The spec agent then writes a new version.
4. **Leave it to build.** The stages at the top of the thread move on to `build`. The last line shows the agent, the round and the time. When the worker hands in, Orbit runs your checks. If your change breaks one, the worker gets another go.
5. **Let the reviewers read it.** The thread moves on to `review` and shows each reviewer's verdict. If one wants changes, the task goes back to the worker. When both pass, the chat says so, such as `T1 passed review (low risk). Opening a PR.`
6. **Merge the PR.** `T1` is under **Needs you** again, now with its PR number and `PR held for you`. Above the keys you see its size, its GitHub checks and each review. Press `w` to walk through the change, or click the PR's number to open it on GitHub. Press `a` to merge, or `r` to leave the PR open.
7. **See it land.** The chat says `Merging T1's PR as you asked.`, then `T1 merged:` and the PR's link. The task moves to **Done**, and its thread says `Merged by Orbit, as you approved.`

If a task stops along the way, it's under **Needs you** with the reason and the keys you can press. Press `?` for every key.

Each task builds in a fresh git worktree, without your installed packages or `.env`. If your checks need them, set [`worktreeSetup`](checks-and-hooks.md#hooks).

Next, ask for something bigger. The orchestrator splits it into tasks and keeps the plan in `docs/ROADMAP.md`. Orbit adds each new task to that file, and moves finished ones to its `## Done` section. After a long run, `orbit summary` lists the PRs to review, what's blocked and the tokens spent.

## Plan the config

`orbit init` writes the same starting files in every repo. Type `/setup` in the chat to fit them to yours. It works without `orbit init` too.

1. The orchestrator reads your repo, its tests and your skills.
2. It asks what it couldn't work out, one question at a time.
3. It suggests a config, with a reason for each choice. Push back until you're happy with it.
4. It shows each file as a diff. Orbit writes the file only when you pick yes.
5. It says what takes effect now. If the rest needs a reload, Orbit [reloads by itself](updating.md#after-a-config-change). Commit `workflow.yaml` yourself.

It may suggest a Claude Code [plugin](skills-and-tools.md#plugins). The whole plugin loads, hooks included, so it goes on only if you agree.

Run `/setup` again whenever you want to rethink the config. It starts from the one you have. If your team already committed a `workflow.yaml`, you can skip it.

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
