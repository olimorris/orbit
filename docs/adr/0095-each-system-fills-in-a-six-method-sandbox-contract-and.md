---
date: 2027-01-02
topics: ["agents", "permissions"]
paths: ["src/sandbox/**"]
supersedes: [93]
---

# Each system fills in a six-method sandbox contract and shared code says what a process may do

## Context

[0093](superseded/0093-put-what-differs-between-systems-in-the-sandbox-behind-one.md) put each system in a file of its own, behind a type with 18 members. Many of those were facts about how a system works, such as `mountsPaths` and `opensUnixSockets`, and shared code branched on them. A refusal came under macOS's own names, and the git helpers worked with Linux's placeholders. So the shared code still knew both systems. A third system would have had to look like one of them, and an untested one ran the Mac's code.

## Decision

**A system is six methods, in `src/sandbox/interface.ts`.** Shared code says what one process may do (`Access`), and never how.

| Method | What it answers |
| --- | --- |
| `check` | Does the sandbox work here, and what should the user do when it doesn't? |
| `start` | Puts a command in a sandbox of its own, and gives a `Box` |
| `gaps` | What can't this system do of what was asked? |
| `looksRefused` | Did a program print this because it was refused? |
| `leftovers` | Which untracked files did the sandbox make? |
| `explain` | Why couldn't a worker inside write a path its task owns? |

**A refusal is data.** It's a write, a socket, a port, a site, or a service of the system. `refusals.ts` turns it into words for the user. No field holds a system's own name for anything.

**`check` and `start` go together.** `start` runs the programs that `check` proved for the same environment object, and throws when none was. It never looks for `node` again, because a repo can change which one is found.

**An untested system is an object of its own.** Its `check` says the sandbox hasn't been tested there, whatever the user's settings say. Its `start` throws. Its other methods return nothing. No Mac code runs there.

**The two systems share `srt.ts`.** It knows `srt`'s policy format, command line, debug lines and the names `srt` itself uses. `mac.ts` and `linux/` add what each does differently, and name no agent.

**Advice about a path the task doesn't own is shared.** `notOwned` in `ownership.ts` gives it on every system, in the sandbox or out. `explain` adds only what the sandbox causes.

**`orbit sandbox setup` and `undo` stay out of it,** as before. `src/commands/sandbox.ts` is the one file outside `src/sandbox/` that may ask for the platform and import Linux's files.

## Alternatives rejected

- **Keep the 18 members, and add a Windows side.** It would have to answer questions about mounts and macOS's log that mean nothing there.
- **Fewer methods, with the git and ownership questions left in shared code.** Shared code would import Linux's files again.
- **Pass the checked programs from the decision to the start.** Every caller would carry a value that only `srt` needs.
- **Give each system its own copy of the policy code.** The two would drift, and most of a policy is the same.

## Consequences

- Easier: a third system is one file, and one line in `systems.ts`. It needn't use `srt`.
- Easier: shared code can be read without knowing how either system works.
- Harder: a caller has to give `decideSandbox` and the start the same environment object. A copy makes the start throw.
- Changed from 0093: the git helpers ask `leftovers` on every system. Building a tree, rebasing and removing a worktree each make one more `git ls-files` call on a Mac.
- Changed: some messages no longer name macOS. The log's line for refused Git objects says `create` or `times`, not `file-write-create`.
- Must stay true: no file outside `src/sandbox/` imports a system's file or asks which system it's on to use the sandbox. `test/sandbox-system.test.ts` checks this, and that no system's file names an agent.
- Must stay true: a change to these files needs a full restart, because the supervisor loads them once.
- Not checked: nobody ran this on Linux. Its policies and commands were compared with the old code's and are the same, and its tests use stand-ins. On a Linux machine, run these:
  1. `orbit sandbox setup`
  2. `bun scripts/sandbox-live-test.ts`
  3. `ORBIT_REQUIRE_SANDBOX=1 bun test test/sandbox-shots.test.ts`
