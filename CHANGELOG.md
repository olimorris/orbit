# Changelog

## 0.1.0 (2026-12-28)

The first release of Orbit, a terminal app that takes your coding agents' work from spec to merge and checks each step with code.

- Plan with one agent, and Orbit runs the tasks side by side
- A task moves on only when its checks pass
- Mix agents over the Agent Client Protocol: Claude and Codex in any role, Antigravity as a reviewer
- Each worker can edit only the paths it owns
- By default, no PR merges until you approve it
- Each repo sets its own stages, reviewers and merge rules

Runs on macOS and Linux. You need Bun, git, the GitHub CLI, and Claude Code or Codex.

    bun install -g @olimorris/orbit

Then follow [First run](https://github.com/olimorris/orbit/blob/main/docs/guide/getting-started.md).
