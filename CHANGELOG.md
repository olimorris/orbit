# Changelog

## [0.1.1](https://github.com/olimorris/orbit/compare/v0.1.0...v0.1.1) (2026-12-28)


### Features

* go past the worker limit while the machine is quiet ([#512](https://github.com/olimorris/orbit/issues/512)) ([a4b1d11](https://github.com/olimorris/orbit/commit/a4b1d11cb24fef493ba1a9c5aa86465cd3ea9b9c))
* hold new work while the machine is short of CPU or memory ([#510](https://github.com/olimorris/orbit/issues/510)) ([c0bb3e9](https://github.com/olimorris/orbit/commit/c0bb3e974ecd8437745f31c45a5b33e3248e100e))
* keep agent adapters on the newest version ([#520](https://github.com/olimorris/orbit/issues/520)) ([331d1e8](https://github.com/olimorris/orbit/commit/331d1e8fbda3b8007343ca923b9fbf6451342289))
* rename 20 config settings to say what they do ([#518](https://github.com/olimorris/orbit/issues/518)) ([15eb5f2](https://github.com/olimorris/orbit/commit/15eb5f23365298e8260f27d4df2efe42b0472905))
* rename writeFolders to orchestrator.editableFolders ([#513](https://github.com/olimorris/orbit/issues/513)) ([fb1cf2e](https://github.com/olimorris/orbit/commit/fb1cf2e1ebc1f88e5044d03bac07904f17666fbe))


### Bug Fixes

* fix the dismissed-warning test that fails at random ([#517](https://github.com/olimorris/orbit/issues/517)) ([a07a4cc](https://github.com/olimorris/orbit/commit/a07a4cc416f9cfd5206c896fb5e09b4ff05451e1))
* fix the tests that fail at random on a busy machine ([#516](https://github.com/olimorris/orbit/issues/516)) ([ab85b81](https://github.com/olimorris/orbit/commit/ab85b81d4112e0c6367d0f2f7d5bf40e6f05a1b7))
* report a bad workers.max instead of dropping the limit ([#515](https://github.com/olimorris/orbit/issues/515)) ([9136ad3](https://github.com/olimorris/orbit/commit/9136ad368bf35d0b8140afed0766a1f3e4dad2e3))
* report a mistyped key under instructions.rules ([#514](https://github.com/olimorris/orbit/issues/514)) ([b9f571f](https://github.com/olimorris/orbit/commit/b9f571f7f91d2039177057514c33f3c3be6ee72d))
* stop doctor counting an agent named only in a comment ([#519](https://github.com/olimorris/orbit/issues/519)) ([2ef3159](https://github.com/olimorris/orbit/commit/2ef3159dae0de3b620b6a773079c476921713b5b))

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
