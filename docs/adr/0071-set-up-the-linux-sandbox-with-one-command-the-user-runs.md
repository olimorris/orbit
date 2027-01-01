---
date: 2026-12-29
topics: ["agents", "permissions"]
paths: ["src/commands/sandbox.ts", "src/sandbox/linux/apparmor.ts", "src/sandbox/sandbox.ts", "src/guard/commands.ts", "src/acp/capability.ts"]
amends: [70]
amended_by: [84]
---

# Set up the Linux sandbox with one command the user runs

## Status

Changes part of [0070](0070-ship-the-sandbox-with-orbit-on-by-default.md): on Linux there is now something to set up, and doctor says whether the machine is ready. Nothing is sandboxed on Linux still, and the rest of 0070 stands.

## Context

`srt` can't run on Ubuntu 24.04 and later as it comes. AppArmor stops a program with no profile using a user namespace, and `bwrap` needs one. `srt`'s own docs say to turn that kernel setting off, which drops the protection for every program. The user has ruled that out ([0028](superseded/0028-seal-every-run-in-the-sandbox-runtime.md)).

The other way is an AppArmor profile for `bwrap`. Writing one by hand means editing system files as root.

Setup has run on a real Ubuntu 24.04.5 machine, and the sandbox check passed. Claude and a check have since been tested in it there ([0084](0084-run-agents-and-checks-inside-the-sandbox-on-linux.md)). [The findings](../findings.md#setting-up-the-sandbox-on-ubuntu-t379-29-dec-2026) say what the design rests on.

## Decision

**The user runs `orbit sandbox setup`.** It installs the missing packages with `apt` and adds an AppArmor profile, then checks that `srt` really holds a command. `orbit sandbox undo` reverts what it added.

**Orbit never changes the kernel setting, and never tells the user to.** An error from `srt` or `bwrap` that suggests it is replaced with a plain cause.

**The profile is for `/usr/bin/bwrap` alone.** It lets `bwrap` make a user namespace and limits nothing else. What `bwrap` starts stays in the profile, so `srt`'s own helper needs none.

**Setup states the profile's risk before it asks.** Any program can then create unprivileged user namespaces through `bwrap`. Ubuntu restricts them because they've been used in kernel attacks.

**A profile that's already there is never changed**, in any file. Setup names the file and carries on without one of its own. The sandbox may then not work, and the user decides what to do.

**Only a person at a terminal runs either command.** They show every command first and ask once, and no flag skips that. The command guard refuses both to every role. Nothing in Orbit starts them.

**Setup records what it added** in `~/.config/orbit/sandbox-setup.json`, and undo removes only that. A package something else now needs stays, and so does an edited profile.

**Linux reviewers stay outside the sandbox**, even where setup worked, until a real agent has been tested in it there.

## Alternatives rejected

- **Turn the kernel setting off.** Every program on the machine would lose the protection, not one.
- **Use Ubuntu's own `bwrap-userns-restrict` profile.** It takes admin rights from everything `bwrap` starts. `srt`'s helper needs them, so it should fail.
- **Replace a profile that blocks the sandbox.** It's there for a reason Orbit can't know.
- **Give the helper its own profile.** It isn't needed, and the helper is in a folder the user can write. Any program could then put itself there.
- **Print the steps for the user to run.** They'd edit system files by hand, and nothing would record what to take back.
- **Run it at install or at launch.** A tool that asks for `sudo` unasked is hard to trust.
- **Other package managers.** Only Ubuntu is known to need the profile, and each one would need its own testing.

## Consequences

- Easier: getting an Ubuntu machine ready is one command, and so is going back.
- Harder: the profile weakens one of Ubuntu's protections for as long as it's there.
- Harder: newer Ubuntu releases may come with their own profile for `bwrap`. Setup then leaves it alone, and the sandbox probably won't work there.
- The command guard is a best effort. It reads the command line, so a script can get past it. The terminal check and `sudo`'s password are the other two barriers.
- The record is the user's own file, so another program can edit it. Undo takes only package names from it, never a path, and shows its commands before it asks.
- Before a Linux reviewer goes in the sandbox: run a review with each agent on a real Ubuntu. That needs its own decision.
