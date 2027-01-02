---
date: 2027-01-01
topics: ["agents", "permissions"]
paths: ["src/sandbox/**"]
superseded_by: [97]
---

# Put what differs between systems in the sandbox behind one interface

## Context

The sandbox runs on macOS and Linux, and the two differ in about a dozen ways: how a build's files open, what a policy holds, what is loaded into `srt`, how a refusal is found and what the messages say. Each difference was an `onLinux()` branch or a `linux` flag, spread over the sandbox, the git helpers, the engine, the sessions and doctor. To add a system, or to see what one does, a reader had to find them all.

## Decision

**Each system fills in one type, `SandboxSystem`, in a file of its own.** `src/sandbox/system.ts` has the type, the list of systems and `sandboxSystem()`, which picks one. `mac.ts` and `linux/linux.ts` are the two sides. Everything else in `src/sandbox/` is shared and asks the system that was picked. So does the code outside that folder.

**Every part is required.** A system that has none of something says `undefined`, `false` or an empty value. The typecheck then finds a part that was forgotten.

**The system is picked at each call,** from `machine.platform`. Tests change that while they run.

**A system nobody has tested is refused, and has no side of its own.** `checkSandbox` refuses it before it looks at the user's settings. Shared code that still runs there gets the Mac's side, which makes no placeholders and mounts nothing. It acted that way before.

**`orbit sandbox setup` and `undo` stay out of it.** They ask for the platform themselves, because it decides which steps they have.

[0084](../0084-run-agents-and-checks-inside-the-sandbox-on-linux.md) stands. This changes where its code is, and nothing it decides.

## Alternatives rejected

- **Keep the branches.** Each new system would touch every one.
- **Make the parts optional.** A forgotten part would pass the typecheck, and act as if the system had none.
- **An empty side for untested systems.** The shared code acts there as it does on a Mac, so it would copy the Mac's side or change what happens.
- **Pick the system once, as the module loads.** Tests run both systems in one process.

## Consequences

- Easier: a third system is one file and one entry in `SYSTEMS`.
- Easier: one file holds all that a system does differently.
- Harder: a system with a log of refusals has to report them under macOS's names, such as `file-write-create`, because the shared code reads those.
- Must stay true: no shared file asks for the platform or takes a flag for one. `test/sandbox-system.test.ts` checks this.
- Must stay true: on a Mac the git helpers run no `git ls-files` to look for placeholders. They ask first whether the system makes any.
- Must stay true: a change to these files needs a full restart, because the supervisor loads them once.
