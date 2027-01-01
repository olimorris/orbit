---
date: 2026-12-31
topics: ["agents", "permissions"]
paths: ["src/sandbox/sandbox.ts", "src/sandbox/linux/linux.mjs", "src/sandbox/linux/linux-relay.mjs", "src/sandbox/linux/placeholders.ts", "src/agents/claude.ts", "src/sandbox/refusals.ts", "src/acp/capability.ts", "src/acp/session.ts", "src/tasks/git.ts"]
amends: [71]
---

# Run agents and checks inside the sandbox on Linux

## Status

Changes part of [0071](0071-set-up-the-linux-sandbox-with-one-command-the-user-runs.md): agents on Linux no longer stay outside where setup worked. The rest of 0071 stands, and so does its rule on the kernel setting.

## Context

On a Mac, `srt` holds every role and every check on a task's code. On Linux nothing was in it, because no agent had been tested there.

`srt` works differently on Linux. It mounts each path the command may write, so a path has to exist and there are no patterns. The command has a network of its own, so nothing on this machine's `localhost` can be reached. A filter refuses Unix sockets. Nothing reports what was refused.

Two of these stop Orbit's work as they come:

- A worktree is in `.orbit/`, which is hidden. `srt` mounts a worker's own files for writing, then the whole worktree over them for reading. The worker can then write nothing.
- An agent hands in through Orbit's port, which it can't reach.

## Decision

**Where the sandbox check passes on Linux, everything that's inside on a Mac is inside there too.** The same two settings turn it off. Where the check fails, sessions and checks run as before, and doctor and the chat name `orbit sandbox setup`.

**Orbit loads one file into `srt` on Linux,** `src/sandbox/linux/linux.mjs`. It mounts a build's own files again after the worktree, and it answers for Orbit's ports. `srt`'s version is pinned. If `srt` moves what the file needs, the writes and ports stay shut.

**A session reaches only the ports in its policy.** A relay inside listens on each one and asks `srt`'s proxy for it, and `linux.mjs` joins it to the port outside. No other port opens, for a worker either.

**A file the task owns by name gets an empty placeholder** when it isn't there yet. Its modified time is the ID of the process that made it, which no real file has. Orbit's git calls leave out one that nothing wrote, and it goes when the session or check ends. A new folder has to be owned as `dir/` or `dir/**`, because a bare name is taken for a file.

**What Linux can't express opens less, never more.** Orbit asks `isOwned` about each path it opens. A new file that only a pattern such as `src/*.ts` covers is refused.

**A worker whose files were replaced from outside starts again.** Git replaces a file as it rebases, and the sandbox then no longer has it. The session resumes in a new process before its next prompt.

**No setting opens a Unix socket on Linux.** `srt` can open all of them or none, and all would include Docker's and Orbit's own.

**Messages say the sandbox may be why, from the output alone.** Orbit never states it as something it saw, because nothing reports it.

## Alternatives rejected

- **Make the whole worktree writable and revert after the turn.** A write to a path the task doesn't own would land, and a script could use it before the revert.
- **Open the folder a new file goes in.** Every other file there would open with it.
- **Keep worktrees outside `.orbit/`.** `srt`'s order would then work, but it moves every task's folder on every machine to suit one platform.
- **Allow `localhost` in `srt`'s site list.** The rules that keep GitHub read-only refuse a connection they can't see into, and Orbit's is one.
- **`allowAllUnixSockets`.** One that reaches Docker controls the machine.
- **Change `srt`.** Orbit ships the published version, and a patched copy would have to be kept up with it.

## Consequences

- Easier: Linux has the same protection as a Mac, with the same settings.
- Harder: a file owned by its full name can't be deleted, renamed or replaced inside. A task that needs that has to own its folder.
- Harder: tests that need Docker, a socket or a server outside the sandbox fail inside it.
- Harder: Claude can read its login file and not write it, so it can't renew a login that runs out.
- An upgrade of `srt` has to pass `test/linux-sandbox.test.ts`, which runs the real one, and `scripts/sandbox-live-test.ts` on a real Linux machine.
- Tested live on Ubuntu 24.04.5 with Claude as orchestrator, spec agent, worker and reviewer, and with a check. [The findings](../findings.md#the-sandbox-on-linux-t418-31-dec-2026) have the result.
- Antigravity and added agents go in on Linux too, with no live test there.
