<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo/ratchet-logo.svg">
    <img src="docs/logo/ratchet-logo-light.svg" alt="Ratchet" width="560">
  </picture>
</h1>

<p align="center">Plan with an orchestrator. Ratchet builds, reviews and opens the PRs.</p>

## Features

- :robot: Runs any ACP agent in any role: Claude Code, Codex, OpenCode
- :building_construction: Drives every task through plan, spec, build, review and merge
- :vertical_traffic_light: Moves a task on only when checks run by code pass
- :lock: Keeps each worker to the paths it owns
- :mag: Reviews each task with several agents side by side
- :raising_hand: Brings you only the decisions that need you
- :sunrise: Writes a morning summary: PRs in review order, what's blocked, tokens spent
- :page_facing_up: Keeps all state in plain files you can read and diff
- :desktop_computer: Shows the whole run in one TUI, in your terminal's colours

## Why

Hand a coding agent a long job and it decides for itself when the work is done. You find out how it went when you read the diff.

Ratchet takes that call away from the model. You plan a roadmap with an orchestrator agent and approve each task's spec. Then Ratchet runs each task through a lifecycle you define. Agents do the work inside each stage. Code decides whether a task moves on.

Every agent is driven over the [Agent Client Protocol](https://agentclientprotocol.com), so you can build with Claude and review with Codex in the same run.

## Install

Ratchet isn't on npm yet. You need [Bun](https://bun.sh), git and the GitHub CLI (`gh`).

```sh
git clone https://github.com/olimorris/ratchet.git
cd ratchet
bun install
ln -s "$PWD/bin/ratchet" ~/.local/bin/ratchet
```

Then check your setup from inside a repo:

```sh
ratchet doctor
```

## Usage

In the repo you want to work on:

```sh
ratchet init      # write .ratchet/workflow.yaml and .ratchet/config.json
ratchet           # open the TUI
```

1. Plan a roadmap with the orchestrator. It splits each feature into tasks.
2. Review and approve each task's spec.
3. Walk away. Ratchet builds, reviews and merges each approved task.
4. Answer what waits in the Tasks tab.
5. Read the morning summary with `ratchet summary`.

To look around with sample tasks and nothing running, use `ratchet --demo`. To stop the run and turn merging off, use `ratchet halt`.

[SPEC.md](SPEC.md) describes everything Ratchet does.
