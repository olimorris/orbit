---
date: 2026-12-29
topics: ["agents", "permissions", "config"]
paths: ["package.json", "src/sandbox/sandbox.ts", "src/config/sandbox-settings.ts", "src/acp/session.ts", "src/acp/capability.ts", "src/runtime.ts", "src/commands/doctor.ts"]
amends: [69]
amended_by: [71, 72, 74, 75, 81]
---

# Ship the sandbox with Orbit, on by default

## Status

Changed in part by [0071](0071-set-up-the-linux-sandbox-with-one-command-the-user-runs.md): `orbit sandbox setup` gets a Linux machine ready, and doctor says whether it is. Where the text below says there's nothing to fix on Linux, 0071 replaces it. Nothing is sandboxed there still.

Changes part of [0069](0069-run-reviewers-inside-the-sandbox-where-its-installed.md): the sandbox comes with Orbit, instead of being the user's to install, and a setting can turn it off in one repo. The check, the policy and the rest of 0069 stand.

[0072](0072-let-any-acp-agent-review-inside-the-sandbox.md) adds the first agents with no lock of their own, and enforces what's said about them here.

Changed in part by [0074](0074-run-every-agent-that-only-reads-inside-the-sandbox.md): `reposWithoutSandbox`, the check and the warnings cover spec, research, design and helper agents too, not only reviewers.

[0075](0075-run-workers-and-orbits-checks-inside-the-sandbox.md) adds workers and checks, and a second list, `reposWithoutWorkerSandbox`, that turns it off for them. `reposWithoutSandbox` covers every other role.

Changed in part by [0081](0081-run-the-orchestrator-inside-the-sandbox.md): `reposWithoutSandbox`, the check and the warnings cover the orchestrator too.

## Context

Under 0069 a reviewer ran in the sandbox only for a user who had heard of `srt` and installed it. Everyone else had each agent's own lock alone.

`srt` is a small npm package with no install script. [0028](superseded/0028-seal-every-run-in-the-sandbox-runtime.md) said it needs `ripgrep` on macOS. It doesn't: [a live run](../findings.md#the-sandbox-shipped-with-orbit-t378-29-dec-2026) with no `rg` on PATH was sandboxed. It does need Node.js 22.12 or newer.

## Decision

**Orbit depends on `@anthropic-ai/sandbox-runtime`, and every reviewer that can use the sandbox does.** That's a reviewer on macOS whose guard has `sandbox` data. Nothing has to be installed or turned on.

**The version is exact**, and a test fails if it becomes a range. It's the version the live test ran. `srt` is a research preview, and its policy file and what it holds can change in any release. It moves only with an Orbit release, after a new live test. Orbit never updates it in the background, as it does the adapters ([0064](0064-run-the-newest-adapter-and-install-new-versions-in-the.md)).

**Only that copy runs.** Orbit finds it in its own `node_modules`, or in the one an npm install puts it in, and checks its version. It never looks for `srt` on PATH. It runs on the `node` on PATH. A version manager's shim can pick a `node` by folder, so Orbit asks for the real program once, from the home folder. A repo then can't choose it.

**A sandboxed session can't change its own sandbox.** The policy refuses writes to the `node_modules` that `srt` and its dependencies are in, and to the policy file. Both win over any path the agent may write.

**When it can't run, a reviewer with its own lock still reviews.** The chat warns once each time Orbit starts, and doctor warns too. Both say what's wrong, that macOS isn't stopping the reviewer's writes, and the fix.

**An agent with no lock of its own never starts without the sandbox.** That holds when `srt` can't run, on Linux, and in a repo in `reposWithoutSandbox`. No such agent exists yet. Whoever adds the first one has to enforce this, with a test.

**On Linux nothing is sandboxed.** It hasn't been tested there. Doctor says so as a plain line, not a warning, because there's nothing to fix.

**Only the personal config can turn it off, one repo at a time**, with `reposWithoutSandbox`. The sandbox is there to hold what a repo runs, so a file in the repo mustn't be able to remove it. A single switch would drop it in every repo because of one.

## Alternatives rejected

- **Ask the user to install it**, as 0069 did. Most never would, and Orbit couldn't know which version they had.
- **Use an `srt` on PATH when there is one.** It may be a version nobody has tested, and a program put on PATH could pose as it.
- **A version range.** A new install would get a release that no live test has run.
- **Refuse to review when it can't run.** A missing or old Node.js would stop every task. The lock still holds, so a warning is enough for now.
- **Warn on each review.** The cause is the machine, so it would say the same thing each time.
- **Read `reposWithoutSandbox` from the repo's files too.** A pull request could then turn the sandbox off.
- **Ship `ripgrep`.** macOS doesn't use it.

## Consequences

- Easier: a new install on a Mac is sandboxed with nothing to set up.
- Harder: a fix in `srt` reaches users only with an Orbit release.
- Harder: an install is about 12 MB bigger, on Linux too, where it isn't used yet.
- Harder: Node.js older than 22.12 loses the sandbox, and gets the warning.
- `orbit run` has no engine to pass the setting on, so the session looks it up in the personal config itself. That's why the list is in `src/config/sandbox-settings.ts`, which the supervisor can load without the rest of the config.
- Before a new `srt` version ships: run a review with each sandboxed agent, and check that a held path still refuses a write.
- The user means the sandbox to replace the agents' own locks in time. The way back to the lock alone is for the changeover.
