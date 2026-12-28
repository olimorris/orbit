# Orbit

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo/orbit-logo.svg">
    <img src="docs/logo/orbit-logo-light.svg" alt="Orbit" width="560">
  </picture>
</p>

Coding agents can build your roadmap, but you still have to babysit them. Give Orbit your roadmap, and it turns each task into a pull request. One agent writes the spec, another builds it, and others review it. Orbit runs your tests itself, and work that fails them goes back to be fixed.

Orbit talks to every agent through the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), an open standard for coding agents. So you can have Claude Code build and Antigravity review, and one company's model checks another's work.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/tasks.png">
    <img src="docs/images/tasks-light.png" alt="A task's thread in the Tasks tab. Two reviewers have passed the change, and it waits for you to approve or reject it" width="900">
  </picture>
</p>

## :sparkles: Features

- :robot: Uses Claude Code or Codex for any job, and Antigravity for reviews
- :factory: Takes each task from a written spec to a merged pull request
- :vertical_traffic_light: Moves a task on only when your tests and lint pass
- :lock: Limits which files each agent can edit
- :raising_hand: Brings you the decisions that need you
- :jigsaw: Lets each repo set its own steps, such as adding a security review

## :package: Installation

You need [Bun](https://bun.sh), git, the [GitHub CLI](https://cli.github.com/) signed in with `gh auth login`, and Claude Code or Codex, signed in. Each repo you use Orbit in needs a remote named `origin` that's on GitHub.

Paste this into your coding agent to ask about Orbit, install it, update it, or use it:

```text
Read https://raw.githubusercontent.com/olimorris/orbit/main/README.md and help me with Orbit. I might want to ask about it, install it, update it, or use it. Ask me which, and show me each command before you run it.
```

Once it's pasted, ask for things like:

- "Install Orbit and check my setup"
- "Set up Orbit for this repo"
- "Add another reviewer"
- "Which PRs would Orbit merge by itself?"

To install it by hand:

```sh
bun install -g @olimorris/orbit
```

The [install steps](docs/guide/getting-started.md#install) say what else you need. Then pick from [all the guides](docs/guide/getting-started.md#all-the-guides).

## :camera: Screenshots

Plan with the orchestrator in the Chat tab while your tasks run beside it:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/chat.png">
    <img src="docs/images/chat-light.png" alt="Orbit's Chat tab. The orchestrator has split a request into tasks, and the task list shows what needs you, what's running, and what's queued" width="900">
  </picture>
</p>

See the whole run in the Orbit tab, with each task on the ring for its stage:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/orbit.png">
    <img src="docs/images/orbit-light.png" alt="The Orbit tab. Rings for spec, research, design, build, review, and merge, with tasks placed on them and the selected task's status below" width="900">
  </picture>
</p>

## :mag: How it works

Orbit is a terminal app, built with Bun and TypeScript, that runs your agents. You plan with one agent, the orchestrator, and it splits the plan into tasks. For each task, a spec agent writes the acceptance criteria, a worker builds it in its own git worktree, and reviewers judge the change. Only Orbit's code commits, pushes, and merges, and by default no PR merges until you approve it. Orbit keeps each repo's state in plain files in its `.orbit` folder.

To run Orbit from source or work on it, read the [development guide](docs/development.md). To send a change, read [CONTRIBUTING.md](CONTRIBUTING.md).

## :scroll: License

Orbit uses the [MIT License](LICENSE).
