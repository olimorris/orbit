---
date: 2026-12-29
topics: ["agents", "permissions", "checks", "config"]
paths: ["src/sandbox/sandbox.ts", "src/sandbox/owned-policy.ts", "src/sandbox/new-folders.mjs", "src/sandbox/refusals.ts", "src/config/sandbox-settings.ts", "src/acp/session.ts", "src/tasks/git.ts", "src/tasks/results/checks.ts", "src/tasks/engine.ts", "src/tasks/results/hand-in.ts"]
amends: [23, 69, 70, 73, 74]
amended_by: [77]
---

# Run workers and Orbit's checks inside the sandbox

## Status

Changes part of five decisions:

- [0069](0069-run-reviewers-inside-the-sandbox-where-its-installed.md) and [0070](0070-ship-the-sandbox-with-orbit-on-by-default.md) put only reviewers in the sandbox. A worker and the checks are now in it too.
- [0074](0074-run-every-agent-that-only-reads-inside-the-sandbox.md) added the roles that only read, and left workers out. `reposWithoutSandbox` covers those roles and no worker.
- [0073](0073-move-to-one-sandbox-for-every-agent-in-place-of-each-agents.md) listed workers, Orbit's checks and the setting that turns the sandbox off for them as not built. On macOS they are now. What holds such a worker once the locks are gone is still open.
- [0023](0023-orbit-owns-every-check-run.md) ran each check as the user, with Orbit's full environment. Its slots, priority, timer and reuse stand.

## Context

A worker's lock reads its edits and commands. It doesn't see what a script does, so a test could write anywhere on the machine, or push.

[A live run](../findings.md#the-sandbox-runtime-around-a-worker-t377-29-dec-2026) showed that Claude can build a task inside `srt` on macOS. It also showed that a sandbox around the worker alone is worth little. The worker writes a test, calls `run_checks`, and Orbit runs that test outside. So the two have to go in together.

`srt` reads some owned paths differently from `isOwned`, and a build needs more open than a review does.

## Decision

**On macOS, a Claude worker and every check the engine runs for a task are inside the sandbox.** That includes `run_checks` and the checks on the base commit. A check is sandboxed whichever agent wrote the code. `orbit run`'s checks aren't.

**Both have the same writes:** the task's owned paths, `owned.alsoEditable`, files a rebase opened, `node_modules`, the task's temp folder, and the names bash and Bun need for their temp files. The worker can also write where its session, and the long output of its commands, are saved. The worktree's `.git` is shut, even to a task that owns `**`.

**The policy never opens more than `isOwned` allows**, apart from a name that differs only in case, because macOS ignores case. Owned paths are translated, not passed on. Where the two can't be made equal, the sandbox opens less.

**A new folder can be made where an owned file could be.** `srt` has no way to say that, so Orbit loads a small file into `srt`'s process that adds one rule. The rule allows a folder and nothing else. If `srt`'s output isn't what that file expects, no rule is added and `mkdir` is refused.

**Both reach the package registries for npm, Python, Rust and Go, and every local port.** They can also use Unix sockets, but only in the task's temp folder. The worker also reaches its model. Neither reaches GitHub. There's no setting for the list.

**Logins are taken out.** Neither gets GitHub's or `SSH_AUTH_SOCK`. A check doesn't get any agent's. Everything else is passed on, because a check may need the user's own keys.

**A failure says when the sandbox may be why**, with what was refused and the setting that turns it off. It's a "may be", since a program can be refused something it didn't need. What common tools and Claude itself try on every run is left out, so an ordinary failing test doesn't get the message. [The live run](../findings.md#workers-and-checks-in-the-sandbox-through-orbit-t381-29-dec-2026) found these.

**A check that the sandbox refused something on the base commit creates no main-fix task.** The base's code may be fine.

**Nothing that fails inside is run again outside.** That would give a script a way out: fail once, then run free.

**`reposWithoutWorkerSandbox` turns it off for one repo's workers and checks.** It's a second list, apart from `reposWithoutSandbox`. The reasons to turn one off, such as Docker in the tests, don't apply to the other. It's read from the personal config only, for the reason in 0070.

**When the sandbox can't run, work carries on as before**, with the warning from 0070.

## Alternatives rejected

- **Sandbox only the worker.** Its checks would undo it.
- **Open the whole worktree, and leave owned paths to the diff check.** It's simpler. But a script could change a file git ignores, or one that runs before the diff is read.
- **Pass owned paths to `srt` as they're written.** `**/__tests__/**` would open nothing, and `[!a]` would open the opposite of what it says.
- **Make every folder that an owned glob could need before the worker starts.** There's no end to the names a glob can match.
- **Open `dist/` and other build folders by default.** A list of names would be wrong for some repos, and what's built there can run later, outside the sandbox.
- **One list for all three.** A repo whose tests need a browser would lose the sandbox around its other agents too.
- **Run a refused check again outside it.** See above.
- **Take every variable that looks like a secret out of a check's environment.** Tests that need a key would break with no way to give it back.

## Consequences

- Easier: a script a worker wrote can't change the user's other files, their copy of the repo, or `.orbit/`, and can't push.
- Harder: a check that writes to an unowned folder such as `dist/` fails until the user opens it or lists the repo.
- Harder: headless browsers, Docker, SwiftPM and anything with its own sandbox don't work inside. Orbit's own live tests are one of these.
- Harder: package caches are in the task's temp folder, so each task downloads its packages again.
- Harder: `srt` starts once more for each check, about a second in all.
- A new `srt` version needs its output checked against `new-folders.mjs`. A test runs it on what `srt` really writes. `ALWAYS_SHUT` in `owned-policy.ts` has a test like it.

**Still open:**

- Local ports reach every service on the machine, such as a database. A sandboxed script can also use the repo's knowledge notes.
- A hard link that's already there gets past the sandbox. pnpm makes these from `node_modules` to a store that all projects share.
- Code can read most of the disk, and a package registry takes uploads. So it could send out what it reads.
- The user's hooks, `worktreeSetup` included, and Orbit's own git commands run outside. A hook that uses the worktree's `node_modules` runs what a worker may have changed.
- Linux, and Codex as a worker.
