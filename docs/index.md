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
      text: How it works
      link: /guide/how-it-works
---

## What Orbit is

You tell Orbit what you want built. It splits the work into tasks, and coding agents build and review each one. You watch it all in one terminal screen, approve each spec and merge each pull request.

A task goes through `spec -> build -> review -> merge` by default. Orbit's code runs your checks, such as tests and lint, and a task moves on only when they pass.

Claude and Codex can take any role. Antigravity can only review.

## Who it's for

Hand a coding agent a long job and it decides for itself when it's done. You find out how it went when you read the diff. Orbit is for you if you want code to check the work before it moves on.

Each repo sets its own stages, reviewers and merge rules in a file you commit. You also choose [how often Orbit comes to you](./guide/autonomy.md).

It isn't for you if:

- You're on Windows. Orbit runs on macOS and Linux.
- Your repo isn't on GitHub.
- You need every agent in a sandbox. On a Mac, most agents and the checks [are in one](./guide/how-it-works.md#the-sandbox). Codex and the orchestrator aren't, and nothing is on Linux.
- You want the cheapest run. A task uses several agent sessions, and [that costs more](./guide/how-it-works.md#what-orbit-costs) than one.

[Start with your first run](./guide/getting-started.md).
