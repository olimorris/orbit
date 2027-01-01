---
date: 2026-12-29
topics: ["agents", "permissions"]
paths: ["src/agents/**", "src/guard/**", "src/sandbox/**", "src/acp/session.ts", "src/acp/capability.ts", "src/commands/doctor.ts"]
amends: [67]
amended_by: [70, 72, 74, 75, 83]
---

# Run reviewers inside the sandbox where it's installed

## Status

Changed in part by [0070](0070-ship-the-sandbox-with-orbit-on-by-default.md): `srt` now ships with Orbit at one exact version and is on by default, only that copy runs, and `reposWithoutSandbox` turns it off for a repo. Where the text below says the user installs it, that it's found on PATH or that there's no setting, 0070 replaces it. The check, the policy and the rest stand.

Changes part of [0067](0067-describe-every-agents-guard-in-one-shape.md): a guard can also say what its agent needs inside a sandbox. Each agent's own lock and its proof stand. It takes up one part of [0028](superseded/0028-seal-every-run-in-the-sandbox-runtime.md), which stays declined: reviewers, on macOS, when the user has installed the sandbox.

Partly changed by [0072](0072-let-any-acp-agent-review-inside-the-sandbox.md): an agent the user adds has no lock of its own, so it never starts without the sandbox. The user says which sites and folders it opens.

Changed in part by [0074](0074-run-every-agent-that-only-reads-inside-the-sandbox.md): spec, research, design and helper agents are sandboxed too, and can reach more than their agent's own sites. Where the text below says no other role is sandboxed, 0074 replaces it.

[0075](0075-run-workers-and-orbits-checks-inside-the-sandbox.md) puts Claude workers and the checks Orbit runs for a task in the sandbox too. Where the text below says only a reviewer runs in it, 0075 replaces it.

Changed in part by [0083](0083-let-a-reviewer-read-its-tasks-screenshots-inside-the-sandbox.md): a reviewer can also read its own task's screenshots. Where the text below says it can open nothing in `.orbit/` but its worktree, 0083 replaces it.

## Context

A reviewer's own lock trusts that agent's own code. A hook sees only the tool calls the agent sends it, and a repo's own hooks and scripts run where it never looks.

Anthropic's sandbox runtime (`srt`) holds a whole process tree to one policy in the operating system. The user declined it for every run, because Ubuntu needs a system setting changed. On macOS it needs no such change, and [T362](../findings.md#the-sandbox-runtime-around-a-reviewer-t362-29-dec-2026) showed it stops every write a hostile repo tried.

## Decision

**On macOS, a Claude or Antigravity reviewer starts inside `srt` when it's installed and works.** Its own lock and proof stay. No other role is sandboxed.

**It's optional.** Orbit never installs `srt`. Without it, or off macOS, a reviewer starts with its own lock alone. The session's log line says why, and doctor says it's off.

**Orbit believes only a check on this machine.** `srt` counts as working when a write the policy forbids is refused and one it allows lands. Every reviewer that can be sandboxed runs the check as it starts, and doctor runs the same one.

**A failure inside a working sandbox is never tried again outside it.** It's an ordinary failed review, and its error says where it ran. Otherwise a repo could break the sandbox on purpose to get a session without one.

**The policy is the same shape for every agent:**

- It hides the repo's `.orbit/`, except the task's own worktree.
- It hides what the lock says to. For Antigravity that's the hooks of earlier processes, which a resumed session would load too.
- It allows writes to a temp folder made for the session, the file the lock's proof writes, and the agent's own paths. The worktree isn't writable.
- It allows only the agent's sites, and Orbit's own port.

**What an agent needs is data on its guard**, as `sandbox` in `src/guard/guard.ts`: its sites, its own paths, three switches that loosen the policy, and settings such as turning its own sandbox off. An agent with none isn't sandboxed. No shared code names an agent for this.

**An agent's own paths are the narrowest that let a review and a resume work**, and never hold config or code that could run later outside the sandbox. For both agents that's only where the session itself is saved.

## Alternatives rejected

- **Refuse to start without `srt`.** Reviews would stop for everyone on Linux, and for anyone who hasn't installed it.
- **Drop the agent's own lock inside the sandbox.** The lock tells the agent at once what it can't do, and it covers what the policy doesn't, such as Orbit's other tools.
- **Trust that `srt` is on PATH.** A broken one would look like a working one, and doctor would say the sandbox is on.
- **Check once and remember.** `srt` can be removed or updated while Orbit is open. The check takes about 0.2 seconds.
- **Open the agent's whole folder.** It holds settings, hooks and skills, which run later with no sandbox.
- **A setting to turn it on or off.** Installing `srt` is the choice.

## Consequences

- Easier: a hostile repo's hooks and scripts can't change the worktree or the repo from a reviewer's session.
- Harder: a reviewer can't open anything in `.orbit/` but its worktree. That includes the screenshots a worker handed in.
- Harder: a login that uses other sites, or one of the user's own MCP servers, may not work inside it.
- Harder: `srt` is a research preview. If a new version stops taking the policy, the check fails and reviews run without it.
- It doesn't stop a reviewer reading the rest of the disk and sending it to a site it's allowed. Antigravity can also reach every port on localhost.
- A change to the policy or to an agent's data needs a full restart, because the supervisor loads `src/guard/` and `src/sandbox/` once.
- The user means the sandbox to replace the agents' own locks in time, for every role. That needs evidence for workers and Linux first, and its own decision.
- Must stay true: doctor never says the sandbox is on when a session would start without it.
