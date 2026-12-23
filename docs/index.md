---
layout: home

hero:
  name: Orbit
  tagline: "Your software factory: each project shapes its own harness, agents build and review, code decides what merges."
  image:
    light: /orbit-logo-light.svg
    dark: /orbit-logo.svg
    alt: Orbit logo
  actions:
    - theme: brand
      text: First run
      link: /guide/getting-started
    - theme: alt
      text: Tasks and threads
      link: /guide/tasks-and-threads
---

## What Orbit is

Orbit runs coding agents on your repo and shows them in one terminal screen. One agent writes the code. Another reviews it. Code decides whether it merges. Claude and Codex can run any role, and Antigravity can run as a reviewer only.

A task goes through `spec -> build -> review -> merge` by default:

- **You** set the vision. You plan with the orchestrator and answer what needs you.
- **The orchestrator** splits the plan into tasks, gets them going and reports back.
- **A spec agent** writes each task's acceptance criteria and the paths it may edit. By default, you approve it. A small task can skip the spec agent.
- **A worker** builds the task in its own git worktree. It can only edit those paths.
- **Reviewers** judge the change side by side. What they find goes back to a worker.
- **Code** runs your checks. A stage passes only when they do.
- **The merge gate** is code too. It merges a PR only when your merge policy allows it. By default, you merge every PR.

## Who it's for

Hand a coding agent a long job and it decides for itself when it's done. You find out how it went when you read the diff. Orbit is for you if you want code to check the work before it moves on.

You're the factory's owner. Each repo sets its own stages, reviewers and merge rules in files you commit. You also choose [how often the orchestrator comes to you](./guide/configuration.md#autonomy).

It isn't on npm yet. You need [Bun](https://bun.sh), git, the GitHub CLI (`gh`) and a repo whose `origin` is on GitHub.

[Start with your first run](./guide/getting-started.md).
